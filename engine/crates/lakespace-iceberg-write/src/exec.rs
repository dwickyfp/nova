//! Distributed append through Ballista: `INSERT INTO <target> SELECT ...`.
//!
//! The client registers a [`LakeSpaceIcebergWriteTarget`] for an OPEN transaction.
//! The scheduler plans the DML through `TableProvider::insert_into`, which
//! returns a [`LakeSpaceIcebergWriteExec`] over the input partitions. Each task
//! attempt writes Parquet files named by partition and a fresh attempt id
//! under the transaction prefix, with its executor's own storage keys, then
//! leaves a commit fragment listing them. The coordinator, not the job,
//! decides which attempt per partition commits. Plans carry the profile name
//! and prefix only, never storage configuration.

use std::collections::{BTreeMap, HashMap};
use std::fmt;
use std::sync::Arc;

use async_trait::async_trait;
use ballista_core::execution_plans::plan_algebra::{
    PartitionSliceable, PartitionSliceableResolver,
};
use datafusion::arrow::array::UInt64Array;
use datafusion::arrow::compute::SortOptions;
use datafusion::arrow::datatypes::{DataType, Field, Schema as ArrowSchema, SchemaRef};
use datafusion::arrow::record_batch::RecordBatch;
use datafusion::catalog::{Session, TableProvider};
use datafusion::common::TableReference;
use datafusion::common::tree_node::TreeNodeRecursion;
use datafusion::datasource::TableType;
use datafusion::error::{DataFusionError, Result};
use datafusion::execution::TaskContext;
use datafusion::logical_expr::dml::InsertOp;
use datafusion::logical_expr::{Expr, Extension, LogicalPlan};
use datafusion::physical_expr::{EquivalenceProperties, PhysicalExpr};
use datafusion::physical_expr::{LexRequirement, OrderingRequirements, PhysicalSortRequirement};
use datafusion::physical_plan::execution_plan::{Boundedness, EmissionType};
use datafusion::physical_plan::stream::RecordBatchStreamAdapter;
use datafusion::physical_plan::{
    ChildrenPropertiesMode, DisplayAs, DisplayFormatType, ExecutionPlan, Partitioning,
    PlanProperties, ReplaceChildrenOptions, SendableRecordBatchStream,
};
use datafusion_proto::logical_plan::LogicalExtensionCodec;
use datafusion_proto::physical_plan::{PhysicalExtensionCodec, PhysicalProtoConverterExtension};
use futures::{StreamExt, stream};
use iceberg::spec::{FormatVersion, PartitionSpec, Schema};
use lakespace_iceberg::descriptor::{self, KIND_WRITE_EXEC, KIND_WRITE_TARGET};
use lakespace_iceberg::evidence::ExecutorIdentity;
use lakespace_iceberg::planner::{decode_schema, encode_schema};
use lakespace_iceberg::{
    LakeSpaceLogicalCodec, LakeSpacePhysicalCodec, LakeSpaceSliceableResolver, PayloadObserver,
    StorageProfiles,
};
use prost::Message;
use uuid::Uuid;

use crate::files::{self, TableWriter};
use crate::producer::SpecFile;
use crate::txn::{Fragment, Txn};

/// What every write task needs. Carried client -> scheduler -> executors.
#[derive(Clone, PartialEq, Message)]
pub struct WriteBinding {
    #[prost(string, tag = "1")]
    pub txn_id: String,
    #[prost(string, tag = "2")]
    pub storage_profile: String,
    #[prost(string, tag = "3")]
    pub write_prefix: String,
    #[prost(string, tag = "4")]
    pub iceberg_schema_json: String,
    #[prost(string, tag = "5")]
    pub partition_spec_json: String,
    #[prost(uint32, tag = "6")]
    pub format_version: u32,
    /// Arrow schema of the target (what INSERT must produce).
    #[prost(bytes = "vec", tag = "7")]
    pub arrow_schema: Vec<u8>,
    /// Test hook: fail this partition (index + 1) after its fragment is written,
    /// to produce a duplicate, abandoned attempt. 0 = none.
    #[prost(uint32, tag = "8")]
    pub fail_partition_after_fragment: u32,
    /// Global partition ids of this exec's local partitions, set when the
    /// scheduler slices a stage into tasks (empty: local id = global id).
    #[prost(uint32, repeated, tag = "9")]
    pub global_partitions: Vec<u32>,
    /// Partition count of the whole write (0: this exec's own count).
    #[prost(uint32, tag = "10")]
    pub total_partitions: u32,
    /// The table's write properties the writer honours (compression codec,
    /// target file size). No credentials: storage comes from the profile.
    #[prost(btree_map = "string, string", tag = "11")]
    pub write_properties: BTreeMap<String, String>,
    /// The target table (`namespace.name`). A vended storage profile loads this
    /// table's credentials in the write task; the binding never carries them.
    #[prost(string, tag = "12")]
    pub table_ident: String,
    /// The job within the transaction when it runs several (a compaction
    /// rewrites each group as its own job). Fragments sit in a directory per
    /// job, so each job's partitions are collected on their own. Empty: one job.
    #[prost(string, tag = "13")]
    pub job: String,
    /// Clustering: each write task's input must be ordered by these
    /// columns, as `<A|D><F|L>:<column>` (ascending or descending, nulls
    /// first or last). Empty: any order.
    #[prost(string, repeated, tag = "14")]
    pub sort: Vec<String>,
}

/// Table properties a write task reads (see [`files::WriteOptions`]).
const WRITE_PROPERTIES: [&str; 2] = [
    "write.parquet.compression-codec",
    "write.target-file-size-bytes",
];

fn dfe(e: impl fmt::Display) -> DataFusionError {
    DataFusionError::External(e.to_string().into())
}

impl WriteBinding {
    pub fn for_txn(txn: &Txn, storage_profile: &str) -> Result<Self> {
        Self::build(txn, storage_profile, false)
    }

    /// The target of a rewrite (compaction): on v3 the input also carries
    /// `_row_id` and `_last_updated_sequence_number`, which the written files
    /// keep, so moved rows keep their lineage.
    pub fn for_rewrite(txn: &Txn, storage_profile: &str) -> Result<Self> {
        let lineage = txn.base.metadata().format_version() >= FormatVersion::V3;
        Self::build(txn, storage_profile, lineage)
    }

    /// This binding with each task's input ordered by `keys`
    /// (column, descending, nulls first).
    pub fn with_sort(mut self, keys: &[(String, bool, bool)]) -> Self {
        self.sort = keys
            .iter()
            .map(|(c, desc, nulls_first)| {
                format!(
                    "{}{}:{c}",
                    if *desc { 'D' } else { 'A' },
                    if *nulls_first { 'F' } else { 'L' }
                )
            })
            .collect();
        self
    }

    /// This binding for job `job` of its transaction (see [`Self::job`]).
    pub fn with_job(mut self, job: &str) -> Self {
        self.job = job.to_string();
        self
    }

    fn build(txn: &Txn, storage_profile: &str, lineage: bool) -> Result<Self> {
        let md = txn.base.metadata();
        let spec = md.default_partition_spec();
        // Fail at planning, not in a task, on properties the writer rejects.
        files::WriteOptions::from_table(md).map_err(dfe)?;
        let write_properties = WRITE_PROPERTIES
            .iter()
            .filter_map(|k| md.properties().get(*k).map(|v| (k.to_string(), v.clone())))
            .collect();
        let schema = files::write_schema(md.current_schema(), lineage).map_err(dfe)?;
        let arrow = files::arrow_schema(&schema).map_err(dfe)?;
        // The target schema without Iceberg field-id metadata, as SQL sees it.
        let plain = ArrowSchema::new(
            arrow
                .fields()
                .iter()
                .map(|f| {
                    f.as_ref()
                        .clone()
                        .with_metadata(std::collections::HashMap::<String, String>::new())
                })
                .collect::<Vec<_>>(),
        );
        Ok(Self {
            txn_id: txn.intent.txn_id.clone(),
            storage_profile: storage_profile.to_string(),
            write_prefix: txn.intent.write_prefix.clone(),
            iceberg_schema_json: serde_json::to_string(schema.as_ref()).map_err(dfe)?,
            partition_spec_json: serde_json::to_string(spec.as_ref()).map_err(dfe)?,
            format_version: md.format_version() as u32,
            arrow_schema: encode_schema(&plain)?,
            fail_partition_after_fragment: 0,
            global_partitions: vec![],
            total_partitions: 0,
            write_properties,
            table_ident: txn.ident.to_string(),
            job: String::new(),
            sort: vec![],
        })
    }
}

/// A write-only table: the INSERT target of one transaction.
#[derive(Debug, Clone)]
pub struct LakeSpaceIcebergWriteTarget {
    binding: WriteBinding,
    schema: SchemaRef,
}

impl LakeSpaceIcebergWriteTarget {
    pub fn new(binding: WriteBinding) -> Result<Self> {
        let schema = decode_schema(&binding.arrow_schema)?;
        Ok(Self { binding, schema })
    }

    pub fn binding(&self) -> &WriteBinding {
        &self.binding
    }
}

#[async_trait]
impl TableProvider for LakeSpaceIcebergWriteTarget {
    fn schema(&self) -> SchemaRef {
        self.schema.clone()
    }

    fn table_type(&self) -> TableType {
        TableType::Base
    }

    async fn scan(
        &self,
        _state: &dyn Session,
        _projection: Option<&[usize]>,
        _filters: &[Expr],
        _limit: Option<usize>,
    ) -> Result<Arc<dyn ExecutionPlan>> {
        Err(DataFusionError::Plan(
            "a LakeSpace write target cannot be read; read the table instead".into(),
        ))
    }

    async fn insert_into(
        &self,
        _state: &dyn Session,
        input: Arc<dyn ExecutionPlan>,
        insert_op: InsertOp,
    ) -> Result<Arc<dyn ExecutionPlan>> {
        if insert_op != InsertOp::Append {
            return Err(DataFusionError::NotImplemented(format!(
                "{insert_op} through the distributed writer; use the coordinator's overwrite"
            )));
        }
        Ok(Arc::new(LakeSpaceIcebergWriteExec::new(
            self.binding.clone(),
            input,
        )))
    }
}

/// Writes its input partitions as data files and reports row counts.
#[derive(Debug)]
pub struct LakeSpaceIcebergWriteExec {
    binding: Arc<WriteBinding>,
    input: Arc<dyn ExecutionPlan>,
    properties: Arc<PlanProperties>,
}

fn count_schema() -> SchemaRef {
    Arc::new(ArrowSchema::new(vec![Field::new(
        "count",
        DataType::UInt64,
        false,
    )]))
}

impl LakeSpaceIcebergWriteExec {
    pub fn new(binding: WriteBinding, input: Arc<dyn ExecutionPlan>) -> Self {
        let n = input.properties().partitioning.partition_count();
        let properties = PlanProperties::new(
            EquivalenceProperties::new(count_schema()),
            Partitioning::UnknownPartitioning(n),
            EmissionType::Final,
            Boundedness::Bounded,
        );
        Self {
            binding: Arc::new(binding),
            input,
            properties: Arc::new(properties),
        }
    }

    pub fn binding(&self) -> &WriteBinding {
        &self.binding
    }
}

impl DisplayAs for LakeSpaceIcebergWriteExec {
    fn fmt_as(&self, _t: DisplayFormatType, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "LakeSpaceIcebergWriteExec: txn={}", self.binding.txn_id)
    }
}

impl ExecutionPlan for LakeSpaceIcebergWriteExec {
    fn name(&self) -> &'static str {
        "LakeSpaceIcebergWriteExec"
    }

    fn properties(&self) -> &Arc<PlanProperties> {
        &self.properties
    }

    fn children(&self) -> Vec<&Arc<dyn ExecutionPlan>> {
        vec![&self.input]
    }

    fn required_input_ordering(&self) -> Vec<Option<OrderingRequirements>> {
        if self.binding.sort.is_empty() {
            return vec![None];
        }
        let schema = self.input.schema();
        let reqs: Option<Vec<PhysicalSortRequirement>> = self
            .binding
            .sort
            .iter()
            .map(|k| {
                let (flags, column) = k.split_once(':')?;
                let expr = datafusion::physical_expr::expressions::col(column, &schema).ok()?;
                Some(PhysicalSortRequirement::new(
                    expr,
                    Some(SortOptions {
                        descending: flags.starts_with('D'),
                        nulls_first: flags.ends_with('F'),
                    }),
                ))
            })
            .collect();
        vec![
            reqs.and_then(LexRequirement::new)
                .map(OrderingRequirements::new),
        ]
    }

    fn maintains_input_order(&self) -> Vec<bool> {
        vec![false]
    }

    fn apply_expressions(
        &self,
        _f: &mut dyn FnMut(&Arc<dyn PhysicalExpr>) -> Result<TreeNodeRecursion>,
    ) -> Result<TreeNodeRecursion> {
        Ok(TreeNodeRecursion::Continue)
    }

    fn replace_children(
        self: Arc<Self>,
        children: Vec<Arc<dyn ExecutionPlan>>,
        _: ReplaceChildrenOptions,
    ) -> Result<Arc<dyn ExecutionPlan>> {
        let [input] = <[_; 1]>::try_from(children)
            .map_err(|_| DataFusionError::Internal("write exec has one child".into()))?;
        Ok(Arc::new(Self::new((*self.binding).clone(), input)))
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
        let b = self.binding.clone();
        let local = self.properties.partitioning.partition_count();
        let partitions = match b.total_partitions {
            0 => local,
            n => n as usize,
        };
        let global = match b.global_partitions.get(partition) {
            Some(g) => *g as usize,
            None if b.global_partitions.is_empty() => partition,
            None => {
                return Err(DataFusionError::Internal(format!(
                    "write exec has no partition {partition}"
                )));
            }
        };
        // Storage access comes from this executor's own profiles: a keyed
        // profile, or credentials the catalog vends to this process for the table.
        let profiles = StorageProfiles::from_config(context.session_config())?;
        profiles.check_location(&b.storage_profile, &b.write_prefix)?;
        let executor = context
            .session_config()
            .get_extension::<ExecutorIdentity>()
            .map(|e| e.label.clone());
        let mut input = self.input.execute(partition, context)?;
        let partition = global;
        let fut = async move {
            let io = profiles
                .table_file_io(&b.storage_profile, &b.table_ident, &b.write_prefix)
                .await?;
            let schema: Schema = serde_json::from_str(&b.iceberg_schema_json).map_err(dfe)?;
            let schema = Arc::new(schema);
            let spec: PartitionSpec = serde_json::from_str(&b.partition_spec_json).map_err(dfe)?;
            let spec = Arc::new(spec);
            let props: HashMap<String, String> = b.write_properties.clone().into_iter().collect();
            let opts = files::WriteOptions::from_properties(&props).map_err(dfe)?;
            let fv = match b.format_version {
                3 => FormatVersion::V3,
                _ => FormatVersion::V2,
            };
            let attempt = Uuid::now_v7().simple().to_string();
            let name = format!("p{partition:05}-{attempt}");
            let mut w = TableWriter::new(
                &io,
                schema.clone(),
                spec.clone(),
                &b.write_prefix,
                &name,
                &opts,
            )
            .map_err(dfe)?;
            while let Some(batch) = input.next().await {
                w.write(&batch?).await.map_err(dfe)?;
            }
            let rows = w.rows;
            let written = w.close().await.map_err(dfe)?;
            let ptype = spec.partition_type(&schema).map_err(dfe)?;
            let stored = written
                .into_iter()
                .map(|file| {
                    files::store_with(
                        &SpecFile {
                            file,
                            spec_id: spec.spec_id(),
                        },
                        &ptype,
                        fv,
                    )
                })
                .collect::<iceberg::Result<Vec<_>>>()
                .map_err(dfe)?;
            let fragment = Fragment {
                txn_id: b.txn_id.clone(),
                partition,
                partitions,
                attempt: attempt.clone(),
                rows,
                files: stored,
                executor,
            };
            let path = format!(
                "{}/{}/{name}.json",
                b.write_prefix,
                crate::txn::fragment_dir(&b.job)
            );
            io.new_output(&path)
                .map_err(dfe)?
                .write(serde_json::to_vec(&fragment).map_err(dfe)?.into())
                .await
                .map_err(dfe)?;
            if b.fail_partition_after_fragment == partition as u32 + 1 {
                return Err(DataFusionError::Execution(format!(
                    "injected failure after writing partition {partition}"
                )));
            }
            RecordBatch::try_new(
                count_schema(),
                vec![Arc::new(UInt64Array::from(vec![rows]))],
            )
            .map_err(Into::into)
        };
        Ok(Box::pin(RecordBatchStreamAdapter::new(
            count_schema(),
            stream::once(fut),
        )))
    }
}

impl PartitionSliceable for LakeSpaceIcebergWriteExec {
    /// Records the global partition ids of the task's slice, so fragments name
    /// the write partition, not the task-local index.
    fn restrict_to_partitions(
        &self,
        children: Vec<Arc<dyn ExecutionPlan>>,
        partitions: &[usize],
    ) -> Result<Arc<dyn ExecutionPlan>> {
        let [input] = <[_; 1]>::try_from(children)
            .map_err(|_| DataFusionError::Internal("write exec has one child".into()))?;
        if !self.binding.global_partitions.is_empty() {
            return Err(DataFusionError::Internal("write exec sliced twice".into()));
        }
        let mut binding = (*self.binding).clone();
        binding.total_partitions = self.properties.partitioning.partition_count() as u32;
        binding.global_partitions = partitions.iter().map(|&p| p as u32).collect();
        let exec = Self::new(binding, input);
        if exec.properties.partitioning.partition_count() != partitions.len() {
            return Err(DataFusionError::Internal(
                "restricted write input has the wrong partition count".into(),
            ));
        }
        Ok(Arc::new(exec))
    }
}

/// Slices LakeSpace scans and LakeSpace writes; register with
/// `SessionConfig::with_ballista_partition_sliceable_resolver`.
#[derive(Debug, Default)]
pub struct LakeSpaceWriteSliceableResolver;

impl PartitionSliceableResolver for LakeSpaceWriteSliceableResolver {
    fn restrict_to_partitions(
        &self,
        plan: &Arc<dyn ExecutionPlan>,
        children: Vec<Arc<dyn ExecutionPlan>>,
        partitions: &[usize],
    ) -> Option<Result<Arc<dyn ExecutionPlan>>> {
        match plan.downcast_ref::<LakeSpaceIcebergWriteExec>() {
            Some(w) => Some(w.restrict_to_partitions(children, partitions)),
            None => LakeSpaceSliceableResolver.restrict_to_partitions(plan, children, partitions),
        }
    }
}

/// Logical codec: LakeSpace's, plus the write target.
#[derive(Clone, Default)]
pub struct LakeSpaceWriteLogicalCodec {
    inner: LakeSpaceLogicalCodec,
    observer: Option<Arc<dyn PayloadObserver>>,
}

impl LakeSpaceWriteLogicalCodec {
    pub fn with_observer(observer: Arc<dyn PayloadObserver>) -> Self {
        Self {
            inner: LakeSpaceLogicalCodec::with_observer(observer.clone()),
            observer: Some(observer),
        }
    }
}

impl fmt::Debug for LakeSpaceWriteLogicalCodec {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("LakeSpaceWriteLogicalCodec")
    }
}

impl LogicalExtensionCodec for LakeSpaceWriteLogicalCodec {
    fn try_decode(
        &self,
        buf: &[u8],
        inputs: &[LogicalPlan],
        ctx: &TaskContext,
    ) -> Result<Extension> {
        self.inner.try_decode(buf, inputs, ctx)
    }

    fn try_encode(&self, node: &Extension, buf: &mut Vec<u8>) -> Result<()> {
        self.inner.try_encode(node, buf)
    }

    fn try_decode_table_provider(
        &self,
        buf: &[u8],
        table_ref: &TableReference,
        schema: SchemaRef,
        ctx: &TaskContext,
    ) -> Result<Arc<dyn TableProvider>> {
        if descriptor::payload_kind(buf) == Some(KIND_WRITE_TARGET) {
            let body = descriptor::open(KIND_WRITE_TARGET, buf)?;
            let binding = WriteBinding::decode(body.as_slice()).map_err(dfe)?;
            return Ok(Arc::new(LakeSpaceIcebergWriteTarget::new(binding)?));
        }
        self.inner
            .try_decode_table_provider(buf, table_ref, schema, ctx)
    }

    fn try_encode_table_provider(
        &self,
        table_ref: &TableReference,
        node: Arc<dyn TableProvider>,
        buf: &mut Vec<u8>,
    ) -> Result<()> {
        if let Some(t) = node.downcast_ref::<LakeSpaceIcebergWriteTarget>() {
            descriptor::seal(KIND_WRITE_TARGET, t.binding.encode_to_vec(), buf);
            if let Some(o) = &self.observer {
                o.observe("write-target", buf);
            }
            return Ok(());
        }
        self.inner.try_encode_table_provider(table_ref, node, buf)
    }
}

/// Physical codec: LakeSpace's, plus the write exec.
#[derive(Clone, Default)]
pub struct LakeSpaceWritePhysicalCodec {
    inner: LakeSpacePhysicalCodec,
    observer: Option<Arc<dyn PayloadObserver>>,
}

impl LakeSpaceWritePhysicalCodec {
    pub fn with_observer(observer: Arc<dyn PayloadObserver>) -> Self {
        Self {
            inner: LakeSpacePhysicalCodec::with_observer(observer.clone()),
            observer: Some(observer),
        }
    }
}

impl fmt::Debug for LakeSpaceWritePhysicalCodec {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("LakeSpaceWritePhysicalCodec")
    }
}

impl PhysicalExtensionCodec for LakeSpaceWritePhysicalCodec {
    fn try_decode(
        &self,
        buf: &[u8],
        inputs: &[Arc<dyn ExecutionPlan>],
        ctx: &TaskContext,
        proto_converter: &dyn PhysicalProtoConverterExtension,
    ) -> Result<Arc<dyn ExecutionPlan>> {
        if descriptor::payload_kind(buf) == Some(KIND_WRITE_EXEC) {
            let body = descriptor::open(KIND_WRITE_EXEC, buf)?;
            let binding = WriteBinding::decode(body.as_slice()).map_err(dfe)?;
            let [input] = <[_; 1]>::try_from(inputs.to_vec())
                .map_err(|_| DataFusionError::Internal("write exec has one input".into()))?;
            return Ok(Arc::new(LakeSpaceIcebergWriteExec::new(binding, input)));
        }
        self.inner.try_decode(buf, inputs, ctx, proto_converter)
    }

    fn try_encode(
        &self,
        node: Arc<dyn ExecutionPlan>,
        buf: &mut Vec<u8>,
        proto_converter: &dyn PhysicalProtoConverterExtension,
    ) -> Result<()> {
        if let Some(w) = node.downcast_ref::<LakeSpaceIcebergWriteExec>() {
            descriptor::seal(KIND_WRITE_EXEC, w.binding.encode_to_vec(), buf);
            if let Some(o) = &self.observer {
                o.observe("write-exec", buf);
            }
            return Ok(());
        }
        self.inner.try_encode(node, buf, proto_converter)
    }
}
