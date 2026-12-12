//! Scan planning for `LakeSpaceDistributedIcebergScan` (Master spec §6.3, steps 1-9).
//!
//! Planning runs in the coordinator (the Ballista scheduler). It pins one
//! snapshot, asks iceberg-rust for the live data files and the delete files that
//! apply to each, splits every file into row-group-aligned ranges using the
//! manifest's `split_offsets`, and packs the ranges into a deterministic set of
//! output partitions. Executors receive ranges and resolve storage themselves.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Instant;

use datafusion::arrow::datatypes::{DataType, Field, Schema as ArrowSchema, SchemaRef};
use datafusion::error::{DataFusionError, Result};
use datafusion::parquet::arrow::PARQUET_FIELD_ID_META_KEY;
use futures::{StreamExt, TryStreamExt};
use iceberg::TableIdent;
use iceberg::expr::{Bind, Predicate};
use iceberg::metadata_columns;
use iceberg::scan::FileScanTask;
use iceberg::spec::{
    DataContentType, DataFileFormat, FormatVersion, ManifestContentType,
    SchemaRef as IcebergSchemaRef, SnapshotRef,
};
use iceberg::table::{StaticTable, Table};

use crate::descriptor::{ScanDescriptor, ScanPartition, ScanWork, TableBinding};
use crate::stats::{FileStats, scan_statistics};
use crate::storage::StorageProfiles;
use crate::task::{TaskDecoder, TaskEncoder, TaskFields, check_round_trip};

/// Default number of scan partitions when the caller does not choose one.
pub const DEFAULT_TARGET_PARTITIONS: u32 = 8;
/// Default byte size of one scan range before it is closed.
pub const DEFAULT_TARGET_SPLIT_BYTES: u64 = 4 * 1024 * 1024;

/// What planning produced, kept for telemetry and the acceptance report.
#[derive(Debug, Clone, Default, serde::Serialize)]
pub struct PlanMetrics {
    pub data_files: usize,
    pub works: usize,
    pub row_groups: usize,
    pub files_without_split_offsets: usize,
    pub delete_file_refs: usize,
    pub planned_bytes: u64,
    pub data_manifests_read: usize,
    pub partitions: usize,
    pub planning_micros: u128,
    /// Live data files and bytes in the snapshot, before pruning.
    pub live_data_files: usize,
    pub live_data_bytes: u64,
    /// The predicate used for pruning, if any.
    pub pruning_predicate: Option<String>,
}

/// A planned scan: the wire descriptor plus metrics.
#[derive(Debug, Clone)]
pub struct PlannedScan {
    pub descriptor: ScanDescriptor,
    pub schema: SchemaRef,
    /// Optimizer statistics of the kept files (manifest metadata, inexact).
    pub statistics: datafusion::common::Statistics,
    pub metrics: PlanMetrics,
}

/// Loads table metadata from an immutable metadata file through a storage profile.
pub async fn load_table(
    profiles: &StorageProfiles,
    profile: &str,
    metadata_location: &str,
    table_ident: &str,
) -> Result<Table> {
    let file_io = profiles
        .table_file_io(profile, table_ident, metadata_location)
        .await?;
    let ident = TableIdent::from_strs(table_ident.split('.'))
        .map_err(|e| DataFusionError::Plan(format!("invalid table name '{table_ident}': {e}")))?;
    let table = StaticTable::from_metadata_file(metadata_location, ident, file_io)
        .await
        .map_err(ice)?
        .into_table();
    check_format(&table)?;
    Ok(table)
}

/// How a table is bound for one query.
#[derive(Debug, Clone)]
pub struct BindOptions {
    /// Snapshot to read; the current snapshot when `None`. A read without
    /// a snapshot ID is a current read: it uses the table's current schema,
    /// and a table without a snapshot reads no rows.
    pub snapshot_id: Option<i64>,
    /// The schema a read of `snapshot_id` uses (ignored without one).
    pub schema: ReadSchema,
    pub target_partitions: u32,
    pub target_split_bytes: u64,
    /// Expose `_row_id` and `_last_updated_sequence_number` (v3 tables only).
    pub row_lineage: bool,
    /// Read only these data files (each must be live in the snapshot);
    /// empty reads every file.
    pub data_files: Vec<String>,
}

/// The schema a read of an explicit snapshot uses.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ReadSchema {
    /// The schema the snapshot was written with: time travel.
    #[default]
    OfSnapshot,
    /// The table's current schema, applied to that snapshot's files by
    /// field ID: a column added since reads as NULL, a renamed one by its
    /// new name. For internal rewrites (compaction) planned on a snapshot
    /// that a later commit may have superseded; user reads are either
    /// current (no snapshot ID) or time travel ([`ReadSchema::OfSnapshot`]).
    Current,
}

impl Default for BindOptions {
    fn default() -> Self {
        Self {
            snapshot_id: None,
            schema: ReadSchema::default(),
            target_partitions: DEFAULT_TARGET_PARTITIONS,
            target_split_bytes: DEFAULT_TARGET_SPLIT_BYTES,
            row_lineage: false,
            data_files: vec![],
        }
    }
}

/// Names of the v3 row lineage columns, in the order they are appended.
pub const ROW_LINEAGE_COLUMNS: [&str; 2] = ["_row_id", "_last_updated_sequence_number"];

/// Pins a snapshot (the current one when `options.snapshot_id` is `None`).
pub fn bind(
    table: &Table,
    metadata_location: &str,
    storage_profile: &str,
    options: &BindOptions,
) -> Result<TableBinding> {
    let metadata = table.metadata();
    if options.row_lineage && metadata.format_version() < FormatVersion::V3 {
        return Err(DataFusionError::Plan(
            "row lineage columns exist only on Iceberg format v3 tables".into(),
        ));
    }
    // A current read uses the table's current schema, so a column renamed,
    // added or dropped since the last commit reads by its new name; time
    // travel reads a snapshot with the schema it was written with.
    let current = options.snapshot_id.is_none() || options.schema == ReadSchema::Current;
    let (snapshot_id, schema_id) = match options.snapshot_id {
        Some(id) => {
            let snapshot = metadata
                .snapshot_by_id(id)
                .cloned()
                .ok_or_else(|| DataFusionError::Plan("table has no such snapshot".into()))?;
            let schema_id = if current {
                metadata.current_schema_id()
            } else {
                snapshot_schema_id(table, &snapshot)?
            };
            (id, schema_id)
        }
        None => (
            metadata.current_snapshot().map_or(0, |s| s.snapshot_id()),
            metadata.current_schema_id(),
        ),
    };
    Ok(TableBinding {
        table_ident: table.identifier().to_string(),
        metadata_location: metadata_location.to_string(),
        snapshot_id,
        schema_id,
        current,
        storage_profile: storage_profile.to_string(),
        target_partitions: options.target_partitions.max(1),
        target_split_bytes: options.target_split_bytes.max(1),
        table_uuid: metadata.uuid().to_string(),
        row_lineage: options.row_lineage,
        data_files: options.data_files.clone(),
    })
}

/// The Arrow schema a binding reads: the table's current schema for a
/// current read, else the schema the pinned snapshot was written with.
pub fn binding_schema(table: &Table, binding: &TableBinding) -> Result<SchemaRef> {
    let schema = table
        .metadata()
        .schema_by_id(binding.schema_id)
        .ok_or_else(|| DataFusionError::Plan(format!("schema {} is missing", binding.schema_id)))?;
    let arrow = crate::declared::read_schema(schema, table.metadata().properties()).map_err(ice)?;
    if !binding.row_lineage {
        return Ok(Arc::new(arrow));
    }
    let mut fields: Vec<_> = arrow.fields().iter().cloned().collect();
    for f in [
        metadata_columns::row_id_field(),
        metadata_columns::last_updated_sequence_number_field(),
    ] {
        fields.push(Arc::new(
            Field::new(f.name.clone(), DataType::Int64, true).with_metadata(HashMap::from([(
                PARQUET_FIELD_ID_META_KEY.to_string(),
                f.id.to_string(),
            )])),
        ));
    }
    Ok(Arc::new(ArrowSchema::new_with_metadata(
        fields,
        arrow.metadata().clone(),
    )))
}

/// Plans the distributed scan of `binding` projected to `columns` (all when `None`).
pub async fn plan_scan(
    table: &Table,
    binding: &TableBinding,
    columns: Option<&[String]>,
) -> Result<PlannedScan> {
    plan_scan_filtered(table, binding, columns, None).await
}

/// The schema a binding reads with (see [`binding_schema`]).
pub fn snapshot_schema(table: &Table, binding: &TableBinding) -> Result<IcebergSchemaRef> {
    table
        .metadata()
        .schema_by_id(binding.schema_id)
        .cloned()
        .ok_or_else(|| DataFusionError::Plan(format!("schema {} is missing", binding.schema_id)))
}

/// Like [`plan_scan`], pruning files and row groups with `predicate`.
///
/// The predicate never decides which rows a query returns: the caller keeps
/// its filters above the scan. A predicate that does not bind to the
/// snapshot's schema is dropped, so the scan prunes less rather than failing.
pub async fn plan_scan_filtered(
    table: &Table,
    binding: &TableBinding,
    columns: Option<&[String]>,
    predicate: Option<&Predicate>,
) -> Result<PlannedScan> {
    let started = Instant::now();
    let metadata = table.metadata();
    if metadata.uuid().to_string() != binding.table_uuid {
        return Err(DataFusionError::Plan(
            "table UUID changed since the query was bound; refusing to read".into(),
        ));
    }
    // Step 1: the bound state must still be the one read. A current-schema
    // read loads the same immutable metadata file, so its current schema
    // (and, without a snapshot, its lack of one) are the bound ones.
    if binding.current {
        let changed = metadata.current_schema_id() != binding.schema_id
            || (binding.snapshot_id == 0 && metadata.current_snapshot().is_some());
        if changed {
            return Err(DataFusionError::Plan(
                "table metadata changed since bind; refusing to read".into(),
            ));
        }
        if binding.snapshot_id == 0 {
            return empty_scan(table, binding, columns, started);
        }
    }
    let snapshot = metadata
        .snapshot_by_id(binding.snapshot_id)
        .cloned()
        .ok_or_else(|| {
            DataFusionError::Plan(format!(
                "snapshot {} is missing or expired; refusing to read",
                binding.snapshot_id
            ))
        })?;
    if !binding.current && snapshot_schema_id(table, &snapshot)? != binding.schema_id {
        return Err(DataFusionError::Plan(
            "snapshot schema changed since bind".into(),
        ));
    }

    // Steps 2-6: manifests, pruning and delete association are iceberg-rust's.
    // Without a snapshot ID iceberg-rust scans the current snapshot with the
    // current schema; with one, the snapshot with its own schema. A
    // current-schema read of an older snapshot scans a view of the metadata
    // whose main branch is that snapshot.
    let view;
    let older = binding.current && metadata.current_snapshot_id() != Some(binding.snapshot_id);
    let builder = if older {
        view = with_main_at(table, binding.snapshot_id)?;
        view.scan()
    } else if binding.current {
        table.scan()
    } else {
        table.scan().snapshot_id(binding.snapshot_id)
    };
    // Pruning an older snapshot's files on columns they may predate is not
    // attempted: such a rewrite reads its files whole.
    let predicate = predicate.filter(|_| !older);
    let all_columns;
    let columns = match columns {
        Some(cols) => Some(cols),
        None if binding.row_lineage => {
            all_columns = scan_columns(table, binding)?;
            Some(all_columns.as_slice())
        }
        None => None,
    };
    let builder = match columns {
        Some([]) => builder.select_empty(),
        Some(cols) => builder.select(cols.iter().cloned()),
        None => builder.select_all(),
    };
    let snap_schema = snapshot_schema(table, binding)?;
    let predicate = predicate.filter(|p| match p.bind(snap_schema.clone(), true) {
        Ok(_) => true,
        Err(e) => {
            log::warn!("pruning predicate dropped: {e}");
            false
        }
    });
    let builder = match predicate {
        Some(p) => builder.with_filter(p.clone()),
        None => builder,
    };
    let scan = builder.build().map_err(ice)?;
    let tasks: Vec<FileScanTask> = scan
        .plan_files()
        .await
        .map_err(ice)?
        .try_collect()
        .await
        .map_err(ice)?;

    let tasks = restrict_to_files(tasks, &binding.data_files)?;
    let mut metrics = PlanMetrics::default();
    for task in &tasks {
        check_task(task)?;
    }

    // Step 6 (row-group hints): split offsets come from the data manifests.
    let live = load_split_offsets(table, &snapshot).await?;
    metrics.data_manifests_read = live.manifests_read;
    metrics.live_data_files = live.files;
    metrics.live_data_bytes = live.bytes;
    metrics.pruning_predicate = predicate.map(|p| p.to_string());
    let split_offsets = live.offsets;
    let file_stats = live.stats;

    let mut works = Vec::new();
    let mut encoder = TaskEncoder::new(snap_schema.clone());
    let mut by_path = HashMap::new();
    for task in &tasks {
        let fields = encoder.add(task)?;
        if by_path
            .insert(task.data_file_path().to_string(), task)
            .is_some()
        {
            return Err(DataFusionError::Internal(
                "a data file was planned twice".into(),
            ));
        }
        metrics.data_files += 1;
        metrics.delete_file_refs += task.deletes().len();
        let offsets = split_offsets
            .get(task.data_file_path())
            .and_then(|o| usable_offsets(o, task.file_size_in_bytes()));
        if offsets.is_none() {
            metrics.files_without_split_offsets += 1;
        }
        for range in split_task(
            offsets.as_deref(),
            task.file_size_in_bytes(),
            binding.target_split_bytes,
        ) {
            metrics.row_groups += range.row_group_count as usize;
            works.push(make_work(task, &fields, range));
        }
    }

    // Steps 7-8: deterministic packing.
    let partitions = pack(works, binding.target_partitions as usize);
    metrics.works = partitions.iter().map(|p| p.work.len()).sum();
    metrics.planned_bytes = partitions.iter().map(|p| p.estimated_bytes).sum();
    metrics.partitions = partitions.len();

    let projected_field_ids = projected_field_ids(table, binding, columns)?;
    let schema = projected_schema(table, binding, columns)?;
    let kept: Vec<&FileStats> = tasks
        .iter()
        .filter_map(|t| file_stats.get(t.data_file_path()))
        .collect();
    let statistics = if kept.len() == tasks.len() {
        scan_statistics(&schema, &projected_field_ids, &kept)
    } else {
        datafusion::common::Statistics::new_unknown(&schema)
    };
    let arrow_schema = encode_schema(&schema)?;
    metrics.planning_micros = started.elapsed().as_micros();

    let mut descriptor = ScanDescriptor {
        table: Some(binding.clone()),
        projected_field_ids,
        arrow_schema,
        total_partitions: partitions.len() as u32,
        partitions,
        ..ScanDescriptor::default()
    };
    encoder.finish(predicate, &mut descriptor)?;

    // Every range must rebuild into exactly the task iceberg-rust planned.
    let decoder = TaskDecoder::new(&descriptor)?;
    for work in descriptor.partitions.iter().flat_map(|p| &p.work) {
        let original = by_path
            .get(&work.data_file_path)
            .ok_or_else(|| DataFusionError::Internal("range without a task".into()))?;
        check_round_trip(original, &decoder.task(work)?)?;
    }
    metrics.planning_micros = started.elapsed().as_micros();

    Ok(PlannedScan {
        descriptor,
        schema,
        statistics,
        metrics,
    })
}

/// `table` as if `snapshot_id` were its current snapshot, keeping the
/// current schema: an in-memory view of the same metadata file, never
/// committed.
fn with_main_at(table: &Table, snapshot_id: i64) -> Result<Table> {
    use iceberg::spec::{MAIN_BRANCH, SnapshotReference, SnapshotRetention, TableMetadataBuilder};
    let metadata = TableMetadataBuilder::new_from_metadata(table.metadata().clone(), None)
        .set_ref(
            MAIN_BRANCH,
            SnapshotReference::new(snapshot_id, SnapshotRetention::branch(None, None, None)),
        )
        .map_err(ice)?
        .build()
        .map_err(ice)?
        .metadata;
    let mut view = Table::builder()
        .metadata(metadata)
        .identifier(table.identifier().clone())
        .file_io(table.file_io().clone())
        .runtime(iceberg::Runtime::try_current().map_err(ice)?)
        .readonly(true);
    if let Some(location) = table.metadata_location() {
        view = view.metadata_location(location);
    }
    view.build().map_err(ice)
}

/// The scan of a table without a snapshot: no partitions, no rows.
fn empty_scan(
    table: &Table,
    binding: &TableBinding,
    columns: Option<&[String]>,
    started: Instant,
) -> Result<PlannedScan> {
    let projected_field_ids = projected_field_ids(table, binding, columns)?;
    let schema = projected_schema(table, binding, columns)?;
    let mut descriptor = ScanDescriptor {
        table: Some(binding.clone()),
        projected_field_ids,
        arrow_schema: encode_schema(&schema)?,
        total_partitions: 0,
        partitions: vec![],
        ..ScanDescriptor::default()
    };
    TaskEncoder::new(snapshot_schema(table, binding)?).finish(None, &mut descriptor)?;
    let metrics = PlanMetrics {
        planning_micros: started.elapsed().as_micros(),
        ..PlanMetrics::default()
    };
    Ok(PlannedScan {
        descriptor,
        statistics: datafusion::common::Statistics::new_unknown(&schema),
        schema,
        metrics,
    })
}

/// The projected Arrow schema, in the order the reader emits columns.
pub fn projected_schema(
    table: &Table,
    binding: &TableBinding,
    columns: Option<&[String]>,
) -> Result<SchemaRef> {
    let full = binding_schema(table, binding)?;
    match columns {
        None => Ok(full),
        Some(cols) => {
            let fields = cols
                .iter()
                .map(|c| {
                    full.field_with_name(c)
                        .cloned()
                        .map_err(DataFusionError::from)
                })
                .collect::<Result<Vec<_>>>()?;
            Ok(Arc::new(ArrowSchema::new_with_metadata(
                fields,
                full.metadata().clone(),
            )))
        }
    }
}

fn projected_field_ids(
    table: &Table,
    binding: &TableBinding,
    columns: Option<&[String]>,
) -> Result<Vec<i32>> {
    let schema = table
        .metadata()
        .schema_by_id(binding.schema_id)
        .expect("checked in bind");
    let id_of = |c: &str| -> Result<i32> {
        if binding.row_lineage && ROW_LINEAGE_COLUMNS.contains(&c) {
            return metadata_columns::get_metadata_field_id(c).map_err(ice);
        }
        schema
            .field_id_by_name(c)
            .ok_or_else(|| DataFusionError::Plan(format!("unknown column {c}")))
    };
    match columns {
        None => scan_columns(table, binding)?
            .iter()
            .map(|c| id_of(c))
            .collect(),
        Some(cols) => cols.iter().map(|c| id_of(c)).collect(),
    }
}

/// Every column a full scan of `binding` reads, lineage columns last.
fn scan_columns(table: &Table, binding: &TableBinding) -> Result<Vec<String>> {
    let schema = table
        .metadata()
        .schema_by_id(binding.schema_id)
        .expect("checked in bind");
    let mut cols: Vec<String> = schema
        .as_struct()
        .fields()
        .iter()
        .map(|f| f.name.clone())
        .collect();
    if binding.row_lineage {
        cols.extend(ROW_LINEAGE_COLUMNS.iter().map(|c| c.to_string()));
    }
    Ok(cols)
}

fn snapshot_schema_id(table: &Table, snapshot: &SnapshotRef) -> Result<i32> {
    Ok(snapshot.schema(table.metadata()).map_err(ice)?.schema_id())
}

/// Table-level gate (spec §6.5, ICE-006). Every format version iceberg-rust
/// models is listed explicitly, so a new version fails to compile here until
/// someone decides whether it is read correctly.
fn check_format(table: &Table) -> Result<()> {
    match table.metadata().format_version() {
        FormatVersion::V1 | FormatVersion::V2 | FormatVersion::V3 => {}
    }
    if table
        .metadata()
        .properties()
        .keys()
        .any(|k| k.starts_with("encryption."))
    {
        return Err(DataFusionError::NotImplemented(
            "LAKESPACE_UNSUPPORTED_ENCRYPTION: encrypted tables are not supported".into(),
        ));
    }
    Ok(())
}

/// Keeps the tasks of `files` (all when empty); every listed file must be
/// live in the snapshot, so a caller never silently reads less than asked.
fn restrict_to_files(tasks: Vec<FileScanTask>, files: &[String]) -> Result<Vec<FileScanTask>> {
    if files.is_empty() {
        return Ok(tasks);
    }
    let wanted: std::collections::BTreeSet<&str> = files.iter().map(String::as_str).collect();
    let kept: Vec<FileScanTask> = tasks
        .into_iter()
        .filter(|t| wanted.contains(t.data_file_path()))
        .collect();
    let found: std::collections::BTreeSet<&str> = kept.iter().map(|t| t.data_file_path()).collect();
    if let Some(missing) = wanted.iter().find(|f| !found.contains(*f)) {
        return Err(DataFusionError::Plan(format!(
            "data file {missing} is not live in the bound snapshot"
        )));
    }
    Ok(kept)
}

fn check_task(task: &FileScanTask) -> Result<()> {
    if task.data_file_format() != DataFileFormat::Parquet {
        return Err(DataFusionError::NotImplemented(format!(
            "LAKESPACE_UNSUPPORTED_FILE_FORMAT: {:?} data files are not supported",
            task.data_file_format()
        )));
    }
    if task.key_metadata().is_some() {
        // Key metadata can hold a plaintext data key and would travel in the plan.
        return Err(DataFusionError::NotImplemented(
            "LAKESPACE_UNSUPPORTED_ENCRYPTION: encrypted data files are not supported".into(),
        ));
    }
    for delete in task.deletes() {
        match (delete.file_type(), delete.file_format()) {
            // v2 position delete files and v2/v3 equality delete files.
            (
                DataContentType::PositionDeletes | DataContentType::EqualityDeletes,
                DataFileFormat::Parquet,
            ) if delete.content_offset().is_none() => {}
            // v3 deletion vector: one Puffin blob that must name this data file.
            (DataContentType::PositionDeletes, DataFileFormat::Puffin) => {
                if delete.content_offset().is_none()
                    || delete.content_size_in_bytes().is_none()
                    || delete.referenced_data_file() != Some(task.data_file_path())
                {
                    return Err(DataFusionError::Plan(
                        "LAKESPACE_INVALID_DELETE_FILE: deletion vector without a blob range for this data file".into(),
                    ));
                }
            }
            (content, format) => {
                return Err(DataFusionError::NotImplemented(format!(
                    "LAKESPACE_UNSUPPORTED_DELETE_FORMAT: {content:?} delete files in {format:?} are not supported"
                )));
            }
        }
        if delete.key_metadata().is_some() {
            return Err(DataFusionError::NotImplemented(
                "LAKESPACE_UNSUPPORTED_ENCRYPTION: encrypted delete files are not supported".into(),
            ));
        }
    }
    Ok(())
}

struct LiveFiles {
    offsets: HashMap<String, Vec<i64>>,
    stats: HashMap<String, FileStats>,
    manifests_read: usize,
    files: usize,
    bytes: u64,
}

/// Data manifests read at the same time while collecting split offsets.
const MANIFEST_READS_AT_ONCE: usize = 16;

async fn load_split_offsets(table: &Table, snapshot: &SnapshotRef) -> Result<LiveFiles> {
    let list = table
        .manifest_list_reader(snapshot)
        .load()
        .await
        .map_err(ice)?;
    let mut offsets = HashMap::new();
    let mut stats = HashMap::new();
    let mut read = 0;
    let (mut files, mut bytes) = (0, 0);
    // Each manifest is one object-store round trip; read a bounded number at
    // once instead of one after another. The result is keyed by file path,
    // so the order the manifests arrive in does not matter.
    let data: Vec<_> = list
        .entries()
        .iter()
        .filter(|m| m.content == ManifestContentType::Data)
        .cloned()
        .collect();
    let mut manifests = futures::stream::iter(data)
        .map(|m| {
            let reader = table.manifest_reader();
            async move { reader.read(&m).await }
        })
        .buffer_unordered(MANIFEST_READS_AT_ONCE);
    while let Some(manifest) = manifests.next().await {
        let manifest = manifest.map_err(ice)?;
        read += 1;
        for entry in manifest.entries() {
            if !entry.is_alive() {
                continue;
            }
            let file = entry.data_file();
            files += 1;
            bytes += file.file_size_in_bytes();
            if let Some(o) = file.split_offsets() {
                offsets.insert(file.file_path().to_string(), o.to_vec());
            }
            stats.insert(
                file.file_path().to_string(),
                FileStats::from_data_file(file),
            );
        }
    }
    Ok(LiveFiles {
        offsets,
        stats,
        manifests_read: read,
        files,
        bytes,
    })
}

/// Returns strictly increasing offsets inside the file, or `None` when the
/// manifest's offsets cannot be trusted (then the whole file is one range).
fn usable_offsets(offsets: &[i64], file_size: u64) -> Option<Vec<u64>> {
    if offsets.is_empty() {
        return None;
    }
    let mut out = Vec::with_capacity(offsets.len());
    for &o in offsets {
        let o = u64::try_from(o).ok()?;
        if o >= file_size || out.last().is_some_and(|&prev| o <= prev) {
            return None;
        }
        out.push(o);
    }
    Some(out)
}

/// One planned byte range of a file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SplitRange {
    pub start: u64,
    pub length: u64,
    pub first_row_group: u32,
    /// Zero when the file had no usable split offsets (whole-file range).
    pub row_group_count: u32,
}

/// Splits a file at row-group boundaries into ranges of about `target` bytes.
///
/// Ranges tile `[offsets[0], file_size)` contiguously, so under the reader's
/// midpoint ownership rule every row group belongs to exactly one range.
pub fn split_task(offsets: Option<&[u64]>, file_size: u64, target: u64) -> Vec<SplitRange> {
    let Some(offsets) = offsets else {
        return vec![SplitRange {
            start: 0,
            length: file_size,
            first_row_group: 0,
            row_group_count: 0,
        }];
    };
    let mut ranges = Vec::new();
    let mut group_start = 0usize;
    for i in 0..offsets.len() {
        let end = offsets.get(i + 1).copied().unwrap_or(file_size);
        let bytes = end - offsets[group_start];
        let last = i + 1 == offsets.len();
        if bytes >= target || last {
            let start = if group_start == 0 {
                0
            } else {
                offsets[group_start]
            };
            ranges.push(SplitRange {
                start,
                length: end - start,
                first_row_group: group_start as u32,
                row_group_count: (i + 1 - group_start) as u32,
            });
            group_start = i + 1;
        }
    }
    ranges
}

fn make_work(task: &FileScanTask, fields: &TaskFields, range: SplitRange) -> ScanWork {
    let whole_file = range.start == 0 && range.length == task.file_size_in_bytes();
    ScanWork {
        data_file_path: task.data_file_path().to_string(),
        start: range.start,
        length: range.length,
        first_row_group: range.first_row_group,
        row_group_count: range.row_group_count,
        delete_file_count: fields.delete_indexes.len() as u32,
        file_size_in_bytes: fields.file_size_in_bytes,
        // record_count describes the whole file only.
        record_count: if whole_file {
            fields.record_count
        } else {
            None
        },
        first_row_id: fields.first_row_id,
        data_sequence_number: fields.data_sequence_number,
        partition_spec_id: fields.partition_spec_id,
        partition_json: fields.partition_json.clone(),
        delete_indexes: fields.delete_indexes.clone(),
    }
}

/// Estimated cost of a range: its bytes, plus the delete files it must load.
fn cost(work: &ScanWork) -> u64 {
    work.length + 256 * 1024 * u64::from(work.delete_file_count)
}

/// Longest-processing-time packing into at most `target` partitions.
/// Deterministic: equal inputs always give identical partitions.
pub fn pack(mut works: Vec<ScanWork>, target: usize) -> Vec<ScanPartition> {
    let n = target.max(1).min(works.len().max(1));
    works.sort_by(|a, b| {
        cost(b)
            .cmp(&cost(a))
            .then_with(|| a.data_file_path.cmp(&b.data_file_path))
            .then_with(|| a.start.cmp(&b.start))
    });
    let mut partitions: Vec<ScanPartition> = (0..n)
        .map(|i| ScanPartition {
            partition_id: i as u32,
            work: Vec::new(),
            estimated_bytes: 0,
            global_partition_id: i as u32,
        })
        .collect();
    for work in works {
        let target = partitions
            .iter_mut()
            .min_by_key(|p| (p.estimated_bytes, p.partition_id))
            .expect("at least one partition");
        target.estimated_bytes += cost(&work);
        target.work.push(work);
    }
    // Read each partition's ranges in file order.
    for p in &mut partitions {
        p.work.sort_by(|a, b| {
            a.data_file_path
                .cmp(&b.data_file_path)
                .then(a.start.cmp(&b.start))
        });
    }
    partitions
}

pub fn encode_schema(schema: &ArrowSchema) -> Result<Vec<u8>> {
    use prost::Message;
    let proto: datafusion_proto::protobuf::Schema = schema.try_into()?;
    Ok(proto.encode_to_vec())
}

pub fn decode_schema(bytes: &[u8]) -> Result<SchemaRef> {
    use prost::Message;
    let proto = datafusion_proto::protobuf::Schema::decode(bytes)
        .map_err(|e| DataFusionError::Internal(format!("bad schema: {e}")))?;
    Ok(Arc::new((&proto).try_into()?))
}

pub(crate) fn ice(e: iceberg::Error) -> DataFusionError {
    DataFusionError::External(Box::new(e))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranges_tile_the_file_on_row_group_boundaries() {
        // Row groups at 4, 100, 200, 300; file ends at 420 (footer included).
        let r = split_task(Some(&[4, 100, 200, 300]), 420, 150);
        assert_eq!(
            r,
            vec![
                SplitRange {
                    start: 0,
                    length: 200,
                    first_row_group: 0,
                    row_group_count: 2
                },
                SplitRange {
                    start: 200,
                    length: 220,
                    first_row_group: 2,
                    row_group_count: 2
                },
            ]
        );
        let total: u64 = r.iter().map(|x| x.length).sum();
        assert_eq!(total, 420);
    }

    #[test]
    fn one_range_per_row_group_with_a_tiny_target() {
        let r = split_task(Some(&[4, 100, 200]), 300, 1);
        assert_eq!(r.len(), 3);
        assert_eq!(r[0].start, 0);
        assert_eq!(r[2].start + r[2].length, 300);
    }

    #[test]
    fn whole_file_without_offsets() {
        let r = split_task(None, 999, 10);
        assert_eq!(
            r,
            vec![SplitRange {
                start: 0,
                length: 999,
                first_row_group: 0,
                row_group_count: 0
            }]
        );
    }

    #[test]
    fn bad_offsets_are_ignored() {
        assert!(usable_offsets(&[4, 4], 100).is_none());
        assert!(usable_offsets(&[4, 200], 100).is_none());
        assert!(usable_offsets(&[-1], 100).is_none());
        assert_eq!(usable_offsets(&[4, 50], 100), Some(vec![4, 50]));
    }

    fn work(path: &str, start: u64, length: u64) -> ScanWork {
        ScanWork {
            data_file_path: path.into(),
            start,
            length,
            first_row_group: 0,
            row_group_count: 1,
            delete_file_count: 0,
            ..ScanWork::default()
        }
    }

    #[test]
    fn packing_is_deterministic_and_balanced() {
        let works: Vec<_> = (0..10)
            .map(|i| work(&format!("f{i}"), 0, 100 + i))
            .collect();
        let a = pack(works.clone(), 4);
        let mut shuffled = works;
        shuffled.reverse();
        let b = pack(shuffled, 4);
        assert_eq!(a, b);
        assert_eq!(a.len(), 4);
        let sizes: Vec<_> = a.iter().map(|p| p.estimated_bytes).collect();
        let (min, max) = (sizes.iter().min().unwrap(), sizes.iter().max().unwrap());
        assert!(max - min <= 110, "{sizes:?}");
        assert_eq!(a.iter().map(|p| p.work.len()).sum::<usize>(), 10);
    }

    #[test]
    fn never_more_partitions_than_work() {
        assert_eq!(pack(vec![work("a", 0, 1)], 8).len(), 1);
        assert_eq!(pack(vec![], 8).len(), 1);
    }
}
