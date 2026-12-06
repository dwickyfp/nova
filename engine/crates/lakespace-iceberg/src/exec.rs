//! `LakeSpaceDistributedIcebergScanExec`: a DataFusion leaf with one output partition
//! per planned group of row-group ranges (Master spec §6.3, steps 10-12).

use std::fmt;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Instant;

use datafusion::arrow::compute::{CastOptions, cast_with_options};
use datafusion::arrow::datatypes::SchemaRef;
use datafusion::arrow::record_batch::{RecordBatch, RecordBatchOptions};
use datafusion::common::Statistics;
use datafusion::common::tree_node::TreeNodeRecursion;
use datafusion::error::{DataFusionError, Result};
use datafusion::execution::TaskContext;
use datafusion::physical_expr::{EquivalenceProperties, PhysicalExpr};
use datafusion::physical_plan::execution_plan::{Boundedness, EmissionType};
use datafusion::physical_plan::metrics::{
    BaselineMetrics, ExecutionPlanMetricsSet, MetricBuilder, MetricsSet,
};
use datafusion::physical_plan::stream::RecordBatchStreamAdapter;
use datafusion::physical_plan::{
    ChildrenPropertiesMode, DisplayAs, DisplayFormatType, ExecutionPlan, Partitioning,
    PlanProperties, ReplaceChildrenOptions, SendableRecordBatchStream,
};
use futures::{StreamExt, TryStreamExt, stream};
use iceberg::Runtime;
use iceberg::arrow::{ArrowReaderBuilder, ArrowReaderOptions, ParquetReadOptions, ScanMetrics};

use ballista_core::execution_plans::plan_algebra::{
    PartitionSliceable, PartitionSliceableResolver,
};

use crate::descriptor::ScanDescriptor;
use crate::evidence::{EvidenceSink, ExecutorIdentity, PartitionEvidence, WorkEvidence};
use crate::planner::{decode_schema, ice};
use crate::storage::StorageProfiles;
use crate::task::TaskDecoder;

/// Bytes read from the end of a data file to find its Parquet footer.
pub const FOOTER_PREFETCH_BYTES: usize = 64 * 1024;

/// The distributed Iceberg scan leaf.
pub struct LakeSpaceDistributedIcebergScanExec {
    descriptor: Arc<ScanDescriptor>,
    schema: SchemaRef,
    properties: Arc<PlanProperties>,
    metrics: ExecutionPlanMetricsSet,
    /// Planner statistics; unknown for an exec decoded from the wire.
    statistics: Arc<Statistics>,
}

impl LakeSpaceDistributedIcebergScanExec {
    /// Builds the exec from a descriptor, validating its shape.
    pub fn try_new(descriptor: ScanDescriptor) -> Result<Self> {
        if descriptor.table.is_none() {
            return Err(DataFusionError::Internal(
                "scan descriptor has no table".into(),
            ));
        }
        for (i, p) in descriptor.partitions.iter().enumerate() {
            if p.partition_id as usize != i {
                return Err(DataFusionError::Internal(
                    "scan descriptor partitions are not numbered 0..n".into(),
                ));
            }
        }
        if descriptor.partitions.len() > descriptor.total_partitions as usize
            || descriptor
                .partitions
                .iter()
                .any(|p| p.global_partition_id >= descriptor.total_partitions)
        {
            return Err(DataFusionError::Internal(
                "scan descriptor partition ids are out of range".into(),
            ));
        }
        let schema = decode_schema(&descriptor.arrow_schema)?;
        let properties = PlanProperties::new(
            EquivalenceProperties::new(schema.clone()),
            // A scan with nothing to read (an empty table, or every file
            // pruned) still has one empty partition: operators that merge or
            // require a single partition refuse an input with none.
            Partitioning::UnknownPartitioning(descriptor.partitions.len().max(1)),
            EmissionType::Incremental,
            Boundedness::Bounded,
        );
        Ok(Self {
            descriptor: Arc::new(descriptor),
            statistics: Arc::new(Statistics::new_unknown(&schema)),
            schema,
            properties: Arc::new(properties),
            metrics: ExecutionPlanMetricsSet::new(),
        })
    }

    /// Attaches the planner's statistics for the optimizer. They must have
    /// one column entry per output column.
    pub fn with_statistics(mut self, statistics: Statistics) -> Result<Self> {
        if statistics.column_statistics.len() != self.schema.fields().len() {
            return Err(DataFusionError::Internal(
                "scan statistics do not match the scan schema".into(),
            ));
        }
        self.statistics = Arc::new(statistics);
        Ok(self)
    }

    pub fn descriptor(&self) -> &ScanDescriptor {
        &self.descriptor
    }
}

impl fmt::Debug for LakeSpaceDistributedIcebergScanExec {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let t = self.descriptor.table.as_ref().expect("validated");
        f.debug_struct("LakeSpaceDistributedIcebergScanExec")
            .field("table", &t.table_ident)
            .field("snapshot_id", &t.snapshot_id)
            .field("partitions", &self.descriptor.partitions.len())
            .finish()
    }
}

impl DisplayAs for LakeSpaceDistributedIcebergScanExec {
    fn fmt_as(&self, _t: DisplayFormatType, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let t = self.descriptor.table.as_ref().expect("validated");
        let works: usize = self
            .descriptor
            .partitions
            .iter()
            .map(|p| p.work.len())
            .sum();
        write!(
            f,
            "LakeSpaceDistributedIcebergScanExec: table={}, snapshot={}, partitions={}, ranges={}",
            t.table_ident,
            t.snapshot_id,
            self.descriptor.partitions.len(),
            works
        )
    }
}

impl ExecutionPlan for LakeSpaceDistributedIcebergScanExec {
    fn name(&self) -> &'static str {
        "LakeSpaceDistributedIcebergScanExec"
    }

    /// Per partition: `output_rows`, `elapsed_compute` (time spent polling
    /// the reader, including decode), `scan_wall_time` (first poll to end,
    /// including waits on storage) and `bytes_scanned`.
    /// The whole scan's statistics; per partition they are not known.
    fn partition_statistics(&self, partition: Option<usize>) -> Result<Arc<Statistics>> {
        match partition {
            None => Ok(self.statistics.clone()),
            Some(_) => Ok(Arc::new(Statistics::new_unknown(&self.schema))),
        }
    }

    fn metrics(&self) -> Option<MetricsSet> {
        Some(self.metrics.clone_inner())
    }

    fn properties(&self) -> &Arc<PlanProperties> {
        &self.properties
    }

    fn children(&self) -> Vec<&Arc<dyn ExecutionPlan>> {
        vec![]
    }

    fn apply_expressions(
        &self,
        _f: &mut dyn FnMut(&Arc<dyn PhysicalExpr>) -> Result<TreeNodeRecursion>,
    ) -> Result<TreeNodeRecursion> {
        Ok(TreeNodeRecursion::Continue)
    }

    fn replace_children(
        self: Arc<Self>,
        _: Vec<Arc<dyn ExecutionPlan>>,
        _: ReplaceChildrenOptions,
    ) -> Result<Arc<dyn ExecutionPlan>> {
        Ok(self)
    }

    fn with_new_children(
        self: Arc<Self>,
        children: Vec<Arc<dyn ExecutionPlan>>,
    ) -> Result<Arc<dyn ExecutionPlan>> {
        self.replace_children(
            children,
            ReplaceChildrenOptions::new(ChildrenPropertiesMode::Recompute),
        )
    }

    fn execute(
        &self,
        partition: usize,
        context: Arc<TaskContext>,
    ) -> Result<SendableRecordBatchStream> {
        if partition == 0 && self.descriptor.partitions.is_empty() {
            return Ok(Box::pin(RecordBatchStreamAdapter::new(
                self.schema.clone(),
                stream::empty(),
            )));
        }
        let part = self.descriptor.partitions.get(partition).ok_or_else(|| {
            DataFusionError::Internal(format!("scan partition {partition} does not exist"))
        })?;
        let table = self.descriptor.table.as_ref().expect("validated");

        // Storage is resolved here, from this process's own profiles. A vended
        // profile loads the table's credentials when the stream first polls.
        let profiles = StorageProfiles::from_config(context.session_config())?;
        profiles.check_location(&table.storage_profile, &table.metadata_location)?;

        let decoder = TaskDecoder::new(&self.descriptor)?;
        let mut tasks = Vec::with_capacity(part.work.len());
        for work in &part.work {
            profiles.check_location(&table.storage_profile, &work.data_file_path)?;
            let task = decoder.task(work)?;
            for d in task.deletes() {
                profiles.check_location(&table.storage_profile, d.file_path())?;
            }
            tasks.push(task);
        }

        let runtime = Runtime::try_current().map_err(ice)?;
        // One planned range opens its file once, so a large footer prefetch is
        // paid per range. Footers here are tens of KiB; 64 KiB covers them and
        // the parquet reader fetches more when a footer is larger.
        let options = ArrowReaderOptions::builder()
            .with_data_file_concurrency_limit(4)
            .with_parquet_options(
                ParquetReadOptions::builder()
                    .with_metadata_size_hint(FOOTER_PREFETCH_BYTES)
                    .build(),
            )
            .build();
        let scan_metrics: Arc<OnceLock<ScanMetrics>> = Arc::new(OnceLock::new());
        let opened = {
            let scan_metrics = scan_metrics.clone();
            let (profile, ident, location) = (
                table.storage_profile.clone(),
                table.table_ident.clone(),
                table.metadata_location.clone(),
            );
            async move {
                let file_io = profiles.table_file_io(&profile, &ident, &location).await?;
                let reader = ArrowReaderBuilder::new(file_io, runtime)
                    .with_options(options)
                    .build();
                let result = reader
                    .read(Box::pin(stream::iter(tasks.into_iter().map(Ok))))
                    .map_err(ice)?;
                let _ = scan_metrics.set(result.metrics().clone());
                Ok::<_, DataFusionError>(result.stream().map_err(ice))
            }
        };
        let batches = Box::pin(stream::once(opened).try_flatten());

        let schema = self.schema.clone();
        let rows = Arc::new(AtomicU64::new(0));
        let batches_seen = Arc::new(AtomicU64::new(0));
        let baseline = BaselineMetrics::new(&self.metrics, partition);
        let wall = MetricBuilder::new(&self.metrics).subset_time("scan_wall_time", partition);
        let bytes = MetricBuilder::new(&self.metrics).counter("bytes_scanned", partition);
        let counted = {
            let schema = schema.clone();
            let rows = rows.clone();
            let batches_seen = batches_seen.clone();
            let baseline = baseline.clone();
            let produced = baseline.output_rows().clone();
            let mut batches = batches;
            // Times each poll of the reader (decode and planning work done on
            // this task), not the time spent waiting between polls.
            stream::poll_fn(move |cx| {
                let _timer = baseline.elapsed_compute().timer();
                batches.poll_next_unpin(cx)
            })
            .and_then(move |batch| {
                let out = conform(&schema, batch);
                if let Ok(b) = &out {
                    // Counted as batches go, so a running query's progress
                    // moves while the scan reads.
                    produced.add(b.num_rows());
                    rows.fetch_add(b.num_rows() as u64, Ordering::Relaxed);
                    batches_seen.fetch_add(1, Ordering::Relaxed);
                }
                futures::future::ready(out)
            })
        };

        let started = Instant::now();
        let sink = context.session_config().get_extension::<EvidenceSink>();
        let identity = context.session_config().get_extension::<ExecutorIdentity>();
        let evidence = PartitionEvidence {
            executor: identity
                .map(|i| i.label.clone())
                .unwrap_or_else(|| "unlabelled".into()),
            pid: std::process::id(),
            task: context.task_id(),
            table: table.table_ident.clone(),
            snapshot_id: table.snapshot_id,
            partition: part.global_partition_id as usize,
            partitions: self.descriptor.total_partitions as usize,
            works: part
                .work
                .iter()
                .map(|w| WorkEvidence {
                    file: w.data_file_path.clone(),
                    start: w.start,
                    length: w.length,
                    first_row_group: w.first_row_group,
                    row_group_count: w.row_group_count,
                    delete_files: w.delete_file_count,
                })
                .collect(),
            rows: 0,
            batches: 0,
            elapsed_micros: 0,
            bytes_read: 0,
        };
        let finish = stream::once(async move {
            let bytes_read = scan_metrics.get().map_or(0, ScanMetrics::bytes_read);
            wall.add_duration(started.elapsed());
            bytes.add(bytes_read as usize);
            baseline.done();
            if let Some(sink) = sink {
                let mut evidence = evidence;
                evidence.rows = rows.load(Ordering::Relaxed);
                evidence.batches = batches_seen.load(Ordering::Relaxed);
                evidence.elapsed_micros = started.elapsed().as_micros();
                evidence.bytes_read = bytes_read;
                sink.record(&evidence);
            }
        })
        .filter_map(|_| futures::future::ready(None));

        Ok(Box::pin(RecordBatchStreamAdapter::new(
            schema,
            counted.chain(finish),
        )))
    }
}

impl PartitionSliceable for LakeSpaceDistributedIcebergScanExec {
    /// Keeps only the planned partitions a Ballista task runs, so each task
    /// (and each executor) receives the ranges it reads and nothing else.
    fn restrict_to_partitions(
        &self,
        children: Vec<Arc<dyn ExecutionPlan>>,
        partitions: &[usize],
    ) -> Result<Arc<dyn ExecutionPlan>> {
        if !children.is_empty() {
            return Err(DataFusionError::Internal(
                "LakeSpace scan has no children".into(),
            ));
        }
        if self.descriptor.partitions.is_empty() && partitions == [0] {
            return Ok(Arc::new(Self::try_new((*self.descriptor).clone())?));
        }
        let mut descriptor = (*self.descriptor).clone();
        let mut kept = Vec::with_capacity(partitions.len());
        for (i, &p) in partitions.iter().enumerate() {
            let mut part = self.descriptor.partitions.get(p).cloned().ok_or_else(|| {
                DataFusionError::Internal(format!("scan has no partition {p} to restrict to"))
            })?;
            part.partition_id = i as u32;
            kept.push(part);
        }
        descriptor.partitions = kept;
        Ok(Arc::new(Self::try_new(descriptor)?))
    }
}

/// Lets the Ballista scheduler restrict LakeSpace scans; register it with
/// `SessionConfig::with_ballista_partition_sliceable_resolver`.
#[derive(Debug, Default)]
pub struct LakeSpaceSliceableResolver;

impl PartitionSliceableResolver for LakeSpaceSliceableResolver {
    fn restrict_to_partitions(
        &self,
        plan: &Arc<dyn ExecutionPlan>,
        children: Vec<Arc<dyn ExecutionPlan>>,
        partitions: &[usize],
    ) -> Option<Result<Arc<dyn ExecutionPlan>>> {
        plan.downcast_ref::<LakeSpaceDistributedIcebergScanExec>()
            .map(|scan| scan.restrict_to_partitions(children, partitions))
    }
}

/// Rebuilds a reader batch with the exec's declared schema.
fn conform(schema: &SchemaRef, batch: RecordBatch) -> Result<RecordBatch> {
    if batch.num_columns() != schema.fields().len() {
        return Err(DataFusionError::Internal(format!(
            "reader returned {} columns where the scan declares {}",
            batch.num_columns(),
            schema.fields().len()
        )));
    }
    // The reader may return a different physical encoding for a column (for
    // example run-end encoding for constant metadata columns); cast it to the
    // declared type. A cast that would change values fails instead.
    let columns = batch
        .columns()
        .iter()
        .zip(schema.fields())
        .map(|(col, field)| {
            if col.data_type() == field.data_type() {
                Ok(col.clone())
            } else {
                Ok(cast_with_options(
                    col,
                    field.data_type(),
                    &CastOptions {
                        safe: false,
                        ..Default::default()
                    },
                )?)
            }
        })
        .collect::<Result<Vec<_>>>()?;
    let options = RecordBatchOptions::new().with_row_count(Some(batch.num_rows()));
    Ok(RecordBatch::try_new_with_options(
        schema.clone(),
        columns,
        &options,
    )?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::descriptor::TableBinding;
    use crate::planner::encode_schema;
    use datafusion::arrow::datatypes::{DataType, Field, Schema};
    use datafusion::catalog::{Session, TableProvider};
    use datafusion::datasource::TableType;
    use datafusion::logical_expr::Expr;
    use datafusion::prelude::SessionContext;

    /// The scan an empty table plans: a table and no partitions.
    #[derive(Debug)]
    struct Empty(SchemaRef);

    #[async_trait::async_trait]
    impl TableProvider for Empty {
        fn schema(&self) -> SchemaRef {
            self.0.clone()
        }
        fn table_type(&self) -> TableType {
            TableType::Base
        }
        async fn scan(
            &self,
            _: &dyn Session,
            projection: Option<&[usize]>,
            _: &[Expr],
            _: Option<usize>,
        ) -> Result<Arc<dyn ExecutionPlan>> {
            let schema = match projection {
                Some(p) => self.0.project(p)?,
                None => self.0.as_ref().clone(),
            };
            let descriptor = ScanDescriptor {
                table: Some(TableBinding::default()),
                arrow_schema: encode_schema(&schema)?,
                ..ScanDescriptor::default()
            };
            Ok(Arc::new(LakeSpaceDistributedIcebergScanExec::try_new(
                descriptor,
            )?))
        }
    }

    /// A table without rows reads as no rows under every operator, including
    /// those that merge partitions, rather than failing the statement.
    #[tokio::test]
    async fn an_empty_scan_reads_as_no_rows() {
        let schema = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, true),
            Field::new("v", DataType::Int64, true),
        ]));
        let ctx = SessionContext::new();
        ctx.register_table("t", Arc::new(Empty(schema))).unwrap();
        for sql in [
            "SELECT id, v FROM t",
            "SELECT id, v FROM t ORDER BY id",
            "SELECT count(*) FROM t",
            "SELECT id FROM t GROUP BY id ORDER BY id LIMIT 3",
        ] {
            let batches = ctx
                .sql(sql)
                .await
                .unwrap()
                .collect()
                .await
                .unwrap_or_else(|e| panic!("{sql}: {e}"));
            let rows: usize = batches.iter().map(|b| b.num_rows()).sum();
            assert_eq!(rows, usize::from(sql.contains("count")), "{sql}");
        }
    }

    /// The empty partition survives a distributed scheduler restricting the
    /// scan to it, and no other partition is invented.
    #[test]
    fn an_empty_scan_restricts_to_its_one_partition() {
        let schema = Schema::new(vec![Field::new("id", DataType::Int64, true)]);
        let exec = LakeSpaceDistributedIcebergScanExec::try_new(ScanDescriptor {
            table: Some(TableBinding::default()),
            arrow_schema: encode_schema(&schema).unwrap(),
            ..ScanDescriptor::default()
        })
        .unwrap();
        assert_eq!(exec.properties().partitioning.partition_count(), 1);
        let only = exec.restrict_to_partitions(vec![], &[0]).unwrap();
        assert_eq!(only.properties().partitioning.partition_count(), 1);
        assert!(exec.restrict_to_partitions(vec![], &[1]).is_err());
    }
}
