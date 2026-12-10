//! Change publication for change-tracked tables (M5-001/002; NOVA-CDC-002
//! §2) and the change reader streams build on.
//!
//! A table is change-tracked when its `lakespace.change-tracking` property is
//! `true`. Every LakeSpace commit to such a table records its logical changes
//! before the catalog commit:
//!
//! - **Row-level changes** (DELETE, UPDATE, MERGE, INSERT OVERWRITE) write an
//!   immutable event file under the transaction's write prefix: the before
//!   image of every deleted row, and for an update the before and after
//!   images as a pair with `lakespace$is_update = TRUE`. Copy-on-write rows that
//!   were only carried into a new file are not events.
//! - **Appends** record the data files they add; their rows are the events.
//!   The rows are read back from the snapshot that added the files, where no
//!   later delete applies to them.
//! - **Rewrites** (`replace`: compaction, manifest and delete-file rewrites)
//!   record zero events.
//!
//! A JSON change manifest lists the artifact files with their record counts,
//! sizes and SHA-256 digests. Its own digest, path and event count go into
//! the snapshot summary (`lakespace.changes`) of every commit attempt, and are
//! kept in the transaction's stored change, so an attempt made by recovery
//! carries the same marker. A LakeSpace commit to a tracked table without a
//! change record is refused ([`CHANGES_REQUIRED`]) before COMMITTING.
//!
//! The artifacts live under the write prefix: an aborted transaction removes
//! them with the prefix, a finished one keeps them, and the orphan sweep
//! keeps the artifacts of every retained snapshot.
//!
//! [`read_changes`] returns the events of the snapshots after one snapshot
//! up to another, in commit order. It checks every digest and fails closed:
//! a range whose history was expired is [`STREAM_STALE`]; a snapshot it
//! cannot account for (an external writer's overwrite or delete, or any
//! unmarked snapshot in `ALL` mode) is [`BROKEN_SOURCE`]. `APPEND_ONLY`
//! accepts unmarked appends (their added files are the inserted rows) and
//! skips unmarked `replace` snapshots, which by the Iceberg spec change no
//! rows.
//!
//! Not yet: column masks and row filters on events are the stream
//! reader's (M5-003); events are projected to the table's current columns by
//! name, so a renamed column reads as NULL in older events.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use datafusion::arrow::array::{
    Array, ArrayRef, AsArray, BooleanArray, Int64Array, RecordBatch, StringArray, new_null_array,
};
use datafusion::arrow::compute::{cast, concat_batches, filter_record_batch};
use datafusion::arrow::datatypes::{DataType, Field, Schema as ArrowSchema, SchemaRef};
use futures::{TryStreamExt, stream};
use iceberg::arrow::{ArrowReaderBuilder, schema_to_arrow_schema};
use iceberg::metadata_columns::RESERVED_COL_NAME_ROW_ID;
use iceberg::scan::FileScanTask;
use iceberg::spec::{
    FormatVersion, ManifestContentType, ManifestStatus, Operation, Snapshot, TableMetadata,
};
use iceberg::table::Table;
use iceberg::{Error, ErrorKind, Result, Runtime};
use lakespace_iceberg::legacy;
use parquet::arrow::ArrowWriter;
use parquet::arrow::arrow_reader::ParquetRecordBatchReaderBuilder;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::files::err;
use crate::producer::{Change, TXN_PROPERTY};
use crate::txn::{Coordinator, Txn};

/// Table property: `true` makes the table change-tracked.
pub const CHANGE_TRACKING: &str = "lakespace.change-tracking";
/// Snapshot summary property: the commit's change marker (JSON).
pub const CHANGES_PROPERTY: &str = "lakespace.changes";
/// Directory under a transaction's write prefix that holds its artifacts.
pub const CHANGE_DIR: &str = "_changes";

/// Marker: the stream's range starts before the retained history.
pub const STREAM_STALE: &str = "LAKESPACE_STREAM_STALE";
/// Marker: a snapshot in the range has no verifiable change record.
pub const BROKEN_SOURCE: &str = "LAKESPACE_STREAM_BROKEN_SOURCE";
/// Marker: a commit to a tracked table came without its change record.
pub const CHANGES_REQUIRED: &str = "LAKESPACE_CHANGES_REQUIRED";

/// Event columns. `lakespace$ordinal` orders events within one commit and is
/// stored only in event files.
pub const ACTION: &str = "lakespace$action";
pub const IS_UPDATE: &str = "lakespace$is_update";
pub const ROW_ID: &str = "lakespace$row_id";
pub const COMMIT_SEQUENCE: &str = "lakespace$commit_sequence";
const ORDINAL: &str = "lakespace$ordinal";

pub const INSERT: &str = "INSERT";
pub const DELETE: &str = "DELETE";

const VERSION: u32 = 1;

/// Whether LakeSpace commits to the table must publish their changes.
pub fn tracked(md: &TableMetadata) -> bool {
    legacy::get(md.properties(), CHANGE_TRACKING).is_some_and(|v| v.eq_ignore_ascii_case("true"))
}

/// What a stream returns.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChangeMode {
    /// Every insert and delete event; an update is a delete and an insert.
    All,
    /// Inserts only, never re-emitted by rewrites.
    AppendOnly,
}

/// The `lakespace.changes` summary value.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Marker {
    pub v: u32,
    pub events: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manifest: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ArtifactKind {
    /// Event files written by the commit.
    Events,
    /// The data files the commit appended; every row is an insert.
    Appended,
}

/// One file a change manifest covers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ArtifactFile {
    pub path: String,
    pub records: u64,
    pub size: u64,
    /// Event files only: the digest of the file's bytes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
}

/// The change manifest of one commit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChangeManifest {
    pub v: u32,
    pub txn_id: String,
    pub operation: String,
    pub schema_id: i32,
    pub kind: ArtifactKind,
    pub events: u64,
    pub files: Vec<ArtifactFile>,
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn sha256(bytes: &[u8]) -> String {
    hex(&Sha256::digest(bytes))
}

fn stale(msg: impl std::fmt::Display) -> Error {
    Error::new(ErrorKind::DataInvalid, format!("{STREAM_STALE}: {msg}"))
}

fn broken(msg: impl std::fmt::Display) -> Error {
    Error::new(ErrorKind::DataInvalid, format!("{BROKEN_SOURCE}: {msg}"))
}

fn changes_dir(txn: &Txn) -> String {
    format!("{}/{CHANGE_DIR}", txn.intent.write_prefix)
}

/// Whether `path` is a change artifact under `write_prefix`.
pub(crate) fn is_artifact(write_prefix: &str, path: &str) -> bool {
    path.starts_with(&format!("{write_prefix}/{CHANGE_DIR}/"))
}

/// The marker of a snapshot, if it carries one.
pub fn marker(snapshot: &Snapshot) -> Result<Option<Marker>> {
    legacy::get(&snapshot.summary().additional_properties, CHANGES_PROPERTY)
        .map(|v| serde_json::from_str(v).map_err(|e| broken(format!("unreadable marker: {e}"))))
        .transpose()
}

fn set_marker(change: &mut Change, m: &Marker) -> Result<()> {
    change.summary.insert(
        CHANGES_PROPERTY.to_string(),
        serde_json::to_string(m).map_err(err)?,
    );
    Ok(())
}

/// Columns of a stored event file: the event columns, then the table's.
fn event_file_schema(table: &ArrowSchema) -> SchemaRef {
    let mut fields = vec![
        Field::new(ACTION, DataType::Utf8, false),
        Field::new(IS_UPDATE, DataType::Boolean, false),
        Field::new(ORDINAL, DataType::Int64, false),
        Field::new(ROW_ID, DataType::Int64, true),
    ];
    fields.extend(
        table
            .fields()
            .iter()
            .map(|f| Field::new(f.name(), f.data_type().clone(), true)),
    );
    Arc::new(ArrowSchema::new(fields))
}

/// `batch`'s columns in `target`'s order, by name; a missing column is
/// NULL and a differing type is cast.
fn project(batch: &RecordBatch, target: &[Arc<Field>]) -> Result<Vec<ArrayRef>> {
    target
        .iter()
        .map(|f| match batch.column_by_name(f.name()) {
            Some(c) if c.data_type() == f.data_type() => Ok(c.clone()),
            Some(c) => cast(c, f.data_type()).map_err(err),
            None => Ok(new_null_array(f.data_type(), batch.num_rows())),
        })
        .collect()
}

/// The row-level events of one commit, collected while it is computed.
pub struct ChangeSet {
    table: SchemaRef,
    schema: SchemaRef,
    batches: Vec<RecordBatch>,
    buffered_bytes: usize,
    files: Vec<ArtifactFile>,
    next: i64,
}

impl ChangeSet {
    /// A change set when the table is tracked.
    pub fn for_table(md: &TableMetadata) -> Result<Option<Self>> {
        if !tracked(md) {
            return Ok(None);
        }
        let table = Arc::new(schema_to_arrow_schema(md.current_schema())?);
        Ok(Some(Self {
            schema: event_file_schema(&table),
            table,
            batches: vec![],
            buffered_bytes: 0,
            files: vec![],
            next: 0,
        }))
    }

    pub fn events(&self) -> u64 {
        self.next as u64
    }

    /// Before images of deleted rows (table columns, `_row_id` on v3).
    pub fn deleted(&mut self, rows: &RecordBatch, is_update: bool) -> Result<()> {
        self.push(DELETE, is_update, rows)
    }

    /// After images of inserted rows.
    pub fn inserted(&mut self, rows: &RecordBatch, is_update: bool) -> Result<()> {
        self.push(INSERT, is_update, rows)
    }

    fn push(&mut self, action: &str, is_update: bool, rows: &RecordBatch) -> Result<()> {
        let n = rows.num_rows();
        if n == 0 {
            return Ok(());
        }
        let row_id: ArrayRef = match rows.column_by_name(RESERVED_COL_NAME_ROW_ID) {
            Some(c) => cast(c, &DataType::Int64).map_err(err)?,
            None => Arc::new(Int64Array::new_null(n)),
        };
        let mut cols: Vec<ArrayRef> = vec![
            Arc::new(StringArray::from(vec![action; n])),
            Arc::new(BooleanArray::from(vec![is_update; n])),
            Arc::new(Int64Array::from_iter_values(
                self.next..self.next + n as i64,
            )),
            row_id,
        ];
        cols.extend(project(rows, self.table.fields())?);
        let batch = RecordBatch::try_new(self.schema.clone(), cols).map_err(err)?;
        self.buffered_bytes = self
            .buffered_bytes
            .saturating_add(batch.get_array_memory_size());
        self.batches.push(batch);
        self.next += n as i64;
        Ok(())
    }

    pub(crate) async fn flush_if_full(&mut self, c: &Coordinator, txn: &Txn) -> Result<()> {
        if self.buffered_bytes >= 16 * 1024 * 1024 {
            self.flush(c, txn).await?;
        }
        Ok(())
    }

    async fn flush(&mut self, c: &Coordinator, txn: &Txn) -> Result<()> {
        if self.batches.is_empty() {
            return Ok(());
        }
        let records = self.batches.iter().map(|b| b.num_rows() as u64).sum();
        let mut buf = Vec::new();
        {
            let mut w = ArrowWriter::try_new(&mut buf, self.schema.clone(), None).map_err(err)?;
            for b in &self.batches {
                w.write(b).map_err(err)?;
            }
            w.close().map_err(err)?;
        }
        let dir = changes_dir(txn);
        let path = format!("{dir}/events-{}.parquet", uuid::Uuid::now_v7().simple());
        let file = ArtifactFile {
            path: path.clone(),
            records,
            size: buf.len() as u64,
            sha256: Some(sha256(&buf)),
        };
        let io = c.file_io(&txn.intent.table, &dir).await?;
        io.new_output(&path)?.write(buf.into()).await?;
        self.files.push(file);
        self.batches.clear();
        self.buffered_bytes = 0;
        Ok(())
    }

    pub async fn publish(mut self, c: &Coordinator, txn: &Txn, change: &mut Change) -> Result<()> {
        if self.next == 0 {
            return set_marker(change, &Marker::empty());
        }
        self.flush(c, txn).await?;
        let manifest = ChangeManifest {
            v: VERSION,
            txn_id: txn.intent.txn_id.clone(),
            operation: change.operation().as_str().to_string(),
            schema_id: txn.base.metadata().current_schema_id(),
            kind: ArtifactKind::Events,
            events: self.next as u64,
            files: self.files,
        };
        write_manifest(c, txn, change, &manifest).await
    }
}

impl Marker {
    fn empty() -> Self {
        Self {
            v: VERSION,
            events: 0,
            manifest: None,
            sha256: None,
        }
    }
}

async fn write_manifest(
    c: &Coordinator,
    txn: &Txn,
    change: &mut Change,
    manifest: &ChangeManifest,
) -> Result<()> {
    let dir = changes_dir(txn);
    let path = format!("{dir}/manifest-{}.json", uuid::Uuid::now_v7().simple());
    let bytes = serde_json::to_vec(manifest).map_err(err)?;
    let digest = sha256(&bytes);
    let io = c.file_io(&txn.intent.table, &dir).await?;
    io.new_output(&path)?.write(bytes.into()).await?;
    set_marker(
        change,
        &Marker {
            v: VERSION,
            events: manifest.events,
            manifest: Some(path),
            sha256: Some(digest),
        },
    )
}

/// The record a commit without a change set gets on a tracked table: zero
/// events for a rewrite, the appended files for a pure append. Any other
/// change is refused with [`CHANGES_REQUIRED`].
pub(crate) async fn record_implicit(c: &Coordinator, txn: &Txn, change: &mut Change) -> Result<()> {
    match change.operation() {
        Operation::Replace => set_marker(change, &Marker::empty()),
        Operation::Append
            if change.removed_data.is_empty()
                && change.added_deletes.is_empty()
                && change.removed_deletes.is_empty() =>
        {
            let files: Vec<ArtifactFile> = change
                .added_data
                .iter()
                .map(|f| ArtifactFile {
                    path: f.file.file_path().to_string(),
                    records: f.file.record_count(),
                    size: f.file.file_size_in_bytes(),
                    sha256: None,
                })
                .collect();
            let events = files.iter().map(|f| f.records).sum();
            let manifest = ChangeManifest {
                v: VERSION,
                txn_id: txn.intent.txn_id.clone(),
                operation: Operation::Append.as_str().to_string(),
                schema_id: txn.base.metadata().current_schema_id(),
                kind: ArtifactKind::Appended,
                events,
                files,
            };
            write_manifest(c, txn, change, &manifest).await
        }
        op => Err(Error::new(
            ErrorKind::DataInvalid,
            format!(
                "{CHANGES_REQUIRED}: {} is change-tracked and this {} commit has no change record",
                txn.intent.table,
                op.as_str()
            ),
        )),
    }
}

/// Reads and verifies the manifest a marker names.
pub async fn load_manifest(table: &Table, m: &Marker) -> Result<Option<ChangeManifest>> {
    let (Some(path), Some(want)) = (&m.manifest, &m.sha256) else {
        if m.events == 0 {
            return Ok(None);
        }
        return Err(broken("marker with events names no manifest"));
    };
    let bytes = table.file_io().new_input(path)?.read().await?;
    if sha256(&bytes) != *want {
        return Err(broken(format!(
            "change manifest {path} does not match its digest"
        )));
    }
    let manifest: ChangeManifest = serde_json::from_slice(&bytes).map_err(err)?;
    if manifest.events != m.events || manifest.v != VERSION {
        return Err(broken(format!(
            "change manifest {path} disagrees with its marker"
        )));
    }
    Ok(Some(manifest))
}

/// Paths the retained snapshots' change records need (manifests and event
/// files), for the orphan sweep. Any unreadable record is an error.
pub async fn referenced_artifacts(table: &Table) -> Result<BTreeSet<String>> {
    let mut out = BTreeSet::new();
    for s in table.metadata().snapshots() {
        let Some(m) = marker(s)? else { continue };
        let Some(manifest) = load_manifest(table, &m).await? else {
            continue;
        };
        out.extend(m.manifest.clone());
        if manifest.kind == ArtifactKind::Events {
            out.extend(manifest.files.into_iter().map(|f| f.path));
        }
    }
    Ok(out)
}

/// The output schema of [`read_changes`]: the table's current columns (with
/// their Iceberg field IDs, so a policy bound to a column finds it), then
/// the event columns.
pub fn output_schema(md: &TableMetadata) -> Result<SchemaRef> {
    let table = schema_to_arrow_schema(md.current_schema())?;
    let mut fields: Vec<Field> = table
        .fields()
        .iter()
        .map(|f| {
            Field::new(f.name(), f.data_type().clone(), true).with_metadata(f.metadata().clone())
        })
        .collect();
    fields.extend([
        Field::new(ACTION, DataType::Utf8, false),
        Field::new(IS_UPDATE, DataType::Boolean, false),
        Field::new(ROW_ID, DataType::Int64, true),
        Field::new(COMMIT_SEQUENCE, DataType::Int64, false),
    ]);
    Ok(Arc::new(ArrowSchema::new(fields)))
}

/// The snapshots after `from` (exclusive; `None` for the table's start) up
/// to `to`, oldest first.
fn range(md: &TableMetadata, from: Option<i64>, to: i64) -> Result<Vec<Arc<Snapshot>>> {
    let mut chain = Vec::new();
    let mut cur = md
        .snapshot_by_id(to)
        .cloned()
        .ok_or_else(|| stale(format!("snapshot {to} is not retained")))?;
    loop {
        if Some(cur.snapshot_id()) == from {
            break;
        }
        let parent = cur.parent_snapshot_id();
        chain.push(cur);
        match parent {
            None if from.is_none() => break,
            None => {
                let from = from.unwrap_or_default();
                return Err(if md.snapshot_by_id(from).is_some() {
                    broken(format!("snapshot {from} is not an ancestor of {to}"))
                } else {
                    stale(format!("snapshot {from} is no longer retained"))
                });
            }
            Some(p) => {
                cur = md
                    .snapshot_by_id(p)
                    .cloned()
                    .ok_or_else(|| stale(format!("history before snapshot {p} was expired")))?;
            }
        }
    }
    chain.reverse();
    Ok(chain)
}

/// Returns the source files that can be scanned as an append-only delta.
/// None means the retained history or manifests do not establish this proof.
pub async fn appended_data_files(
    table: &Table,
    from: Option<i64>,
    to: i64,
) -> Result<Option<Vec<String>>> {
    let md = table.metadata();
    let Ok(history) = range(md, from, to) else {
        return Ok(None);
    };
    if history
        .iter()
        .any(|s| s.summary().operation != Operation::Append)
    {
        return Ok(None);
    }
    let before =
        crate::producer::live_files_at(table, from.and_then(|id| md.snapshot_by_id(id))).await?;
    let after = crate::producer::live_files_at(table, md.snapshot_by_id(to)).await?;
    if !before.deletes.is_empty() || !after.deletes.is_empty() {
        return Ok(None);
    }
    let mut files = BTreeMap::new();
    for entry in &after.data {
        if files.insert(entry.file.file_path(), entry).is_some() {
            return Ok(None);
        }
    }
    for entry in &before.data {
        if files.remove(entry.file.file_path()) != Some(entry) {
            return Ok(None);
        }
    }
    Ok(Some(files.into_keys().map(str::to_owned).collect()))
}

/// How many snapshots of `main` follow `from` (exclusive; `None` for the
/// table's start). Fails with [`STREAM_STALE`] when the history after
/// `from` is no longer retained, and with [`BROKEN_SOURCE`] when `from` is
/// not an ancestor of the current snapshot.
pub fn pending_commits(md: &TableMetadata, from: Option<i64>) -> Result<usize> {
    match md.current_snapshot_id() {
        None if from.is_none() => Ok(0),
        None => Err(stale(format!(
            "snapshot {} is no longer retained",
            from.unwrap_or_default()
        ))),
        Some(to) => Ok(range(md, from, to)?.len()),
    }
}

/// The oldest retained snapshot of `main`: a stream that starts before the
/// first snapshot needs the whole branch.
pub fn main_root(md: &TableMetadata) -> Option<i64> {
    let mut cur = md.current_snapshot()?.clone();
    while let Some(p) = cur.parent_snapshot_id().and_then(|p| md.snapshot_by_id(p)) {
        cur = p.clone();
    }
    Some(cur.snapshot_id())
}

/// Paths of the data files `snapshot` added, with their record counts.
async fn added_files(table: &Table, snapshot: &Arc<Snapshot>) -> Result<BTreeMap<String, u64>> {
    let mut out = BTreeMap::new();
    let list = table.manifest_list_reader(snapshot).load().await?;
    for mf in list.entries() {
        if mf.content != ManifestContentType::Data || mf.added_snapshot_id != snapshot.snapshot_id()
        {
            continue;
        }
        let manifest = table.manifest_reader().read(mf).await?;
        for e in manifest.entries() {
            if e.status() == ManifestStatus::Added
                && e.snapshot_id() == Some(snapshot.snapshot_id())
            {
                out.insert(
                    e.data_file().file_path().to_string(),
                    e.data_file().record_count(),
                );
            }
        }
    }
    Ok(out)
}

/// The rows of `files` as `snapshot` saw them (no later delete applies),
/// as insert events.
async fn appended_events(
    table: &Table,
    snapshot: &Snapshot,
    files: &BTreeMap<String, u64>,
    events: &SchemaRef,
) -> Result<Vec<RecordBatch>> {
    let md = table.metadata();
    let schema = snapshot
        .schema_id()
        .and_then(|id| md.schema_by_id(id))
        .unwrap_or_else(|| md.current_schema());
    let mut columns: Vec<String> = schema
        .as_struct()
        .fields()
        .iter()
        .map(|f| f.name.clone())
        .collect();
    if md.format_version() >= FormatVersion::V3 {
        columns.push(RESERVED_COL_NAME_ROW_ID.into());
    }
    let tasks: Vec<FileScanTask> = table
        .scan()
        .snapshot_id(snapshot.snapshot_id())
        .select(columns)
        .build()?
        .plan_files()
        .await?
        .try_filter(|t| futures::future::ready(files.contains_key(t.data_file_path())))
        .try_collect()
        .await?;
    let seen: BTreeSet<&str> = tasks.iter().map(|t| t.data_file_path()).collect();
    if seen.len() != files.len() {
        return Err(broken(format!(
            "snapshot {} plans {} of its {} added files",
            snapshot.snapshot_id(),
            seen.len(),
            files.len()
        )));
    }
    let reader = ArrowReaderBuilder::new(table.file_io().clone(), Runtime::try_current()?).build();
    let rows: Vec<RecordBatch> = reader
        .read(Box::pin(stream::iter(tasks.into_iter().map(Ok))))?
        .stream()
        .try_collect()
        .await?;
    let read: u64 = rows.iter().map(|b| b.num_rows() as u64).sum();
    let want: u64 = files.values().sum();
    if read != want {
        return Err(broken(format!(
            "snapshot {} added {want} rows but {read} were read",
            snapshot.snapshot_id()
        )));
    }
    let mut out = Vec::new();
    for b in rows {
        let n = b.num_rows();
        let row_id: ArrayRef = match b.column_by_name(RESERVED_COL_NAME_ROW_ID) {
            Some(c) => cast(c, &DataType::Int64).map_err(err)?,
            None => Arc::new(Int64Array::new_null(n)),
        };
        let mut cols = project(&b, &events.fields()[..events.fields().len() - 4])?;
        cols.push(Arc::new(StringArray::from(vec![INSERT; n])));
        cols.push(Arc::new(BooleanArray::from(vec![false; n])));
        cols.push(row_id);
        cols.push(Arc::new(Int64Array::from(vec![
            snapshot.sequence_number();
            n
        ])));
        out.push(RecordBatch::try_new(events.clone(), cols).map_err(err)?);
    }
    Ok(out)
}

/// Events of a verified event file, in ordinal order.
async fn event_file_events(
    table: &Table,
    snapshot: &Snapshot,
    file: &ArtifactFile,
    events: &SchemaRef,
) -> Result<Vec<RecordBatch>> {
    let bytes = table.file_io().new_input(&file.path)?.read().await?;
    if Some(sha256(&bytes)) != file.sha256 || bytes.len() as u64 != file.size {
        return Err(broken(format!(
            "event file {} does not match its digest",
            file.path
        )));
    }
    let reader = ParquetRecordBatchReaderBuilder::try_new(bytes)
        .map_err(err)?
        .build()
        .map_err(err)?;
    let mut out = Vec::new();
    let mut records = 0u64;
    let table_fields = &events.fields()[..events.fields().len() - 4];
    for b in reader {
        let b = b.map_err(err)?;
        let n = b.num_rows();
        records += n as u64;
        let col = |name: &str| {
            b.column_by_name(name)
                .cloned()
                .ok_or_else(|| broken(format!("event file {} has no {name}", file.path)))
        };
        let mut cols = project(&b, table_fields)?;
        cols.push(col(ACTION)?);
        cols.push(col(IS_UPDATE)?);
        cols.push(col(ROW_ID)?);
        cols.push(Arc::new(Int64Array::from(vec![
            snapshot.sequence_number();
            n
        ])));
        out.push(RecordBatch::try_new(events.clone(), cols).map_err(err)?);
    }
    if records != file.records {
        return Err(broken(format!(
            "event file {} holds {records} events, its manifest says {}",
            file.path, file.records
        )));
    }
    Ok(out)
}

/// Only inserts that are not half of an update.
fn plain_inserts(b: &RecordBatch) -> Result<RecordBatch> {
    let action = b
        .column_by_name(ACTION)
        .ok_or_else(|| err("no action column"))?
        .as_string::<i32>();
    let update = b
        .column_by_name(IS_UPDATE)
        .ok_or_else(|| err("no update column"))?
        .as_boolean();
    let keep: BooleanArray = (0..b.num_rows())
        .map(|i| Some(action.value(i) == INSERT && !update.value(i)))
        .collect();
    filter_record_batch(b, &keep).map_err(err)
}

/// The changes of `table` after snapshot `from` (exclusive; `None` for the
/// table's start) up to `to` (`None` for the current `main`), in commit
/// order, with the [`output_schema`] columns. Fails with [`STREAM_STALE`]
/// or [`BROKEN_SOURCE`] rather than skip a change it cannot verify.
pub async fn read_changes(
    table: &Table,
    from: Option<i64>,
    to: Option<i64>,
    mode: ChangeMode,
) -> Result<RecordBatch> {
    let md = table.metadata();
    let events = output_schema(md)?;
    let Some(to) = to.or_else(|| md.current_snapshot_id()) else {
        return Ok(RecordBatch::new_empty(events));
    };
    let mut out = Vec::new();
    for s in range(md, from, to)? {
        let op = s.summary().operation.clone();
        let batches = match marker(&s)? {
            Some(m) => {
                let txn = legacy::get(&s.summary().additional_properties, TXN_PROPERTY);
                match load_manifest(table, &m).await? {
                    None => vec![],
                    Some(manifest) if txn != Some(&manifest.txn_id) => {
                        return Err(broken(format!(
                            "snapshot {} carries another transaction's change record",
                            s.snapshot_id()
                        )));
                    }
                    Some(manifest) => match manifest.kind {
                        ArtifactKind::Appended => {
                            let added = added_files(table, &s).await?;
                            let listed: BTreeMap<String, u64> = manifest
                                .files
                                .iter()
                                .map(|f| (f.path.clone(), f.records))
                                .collect();
                            if added != listed {
                                return Err(broken(format!(
                                    "snapshot {} added other files than its change record lists",
                                    s.snapshot_id()
                                )));
                            }
                            appended_events(table, &s, &added, &events).await?
                        }
                        ArtifactKind::Events => {
                            let mut v = Vec::new();
                            for f in &manifest.files {
                                v.extend(event_file_events(table, &s, f, &events).await?);
                            }
                            v
                        }
                    },
                }
            }
            None => match (mode, op) {
                (ChangeMode::AppendOnly, Operation::Append) => {
                    let added = added_files(table, &s).await?;
                    appended_events(table, &s, &added, &events).await?
                }
                (ChangeMode::AppendOnly, Operation::Replace) => vec![],
                (_, op) => {
                    return Err(broken(format!(
                        "snapshot {} ({}) has no change record",
                        s.snapshot_id(),
                        op.as_str()
                    )));
                }
            },
        };
        for b in batches {
            out.push(match mode {
                ChangeMode::All => b,
                ChangeMode::AppendOnly => plain_inserts(&b)?,
            });
        }
    }
    concat_batches(&events, &out).map_err(err)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn markers_round_trip_and_omit_absent_fields() {
        let empty = Marker::empty();
        let text = serde_json::to_string(&empty).unwrap();
        assert_eq!(text, r#"{"v":1,"events":0}"#);
        assert_eq!(serde_json::from_str::<Marker>(&text).unwrap(), empty);
        let full = Marker {
            v: 1,
            events: 3,
            manifest: Some("s3://b/t/data/lakespace-txn-1/_changes/manifest-a.json".into()),
            sha256: Some(sha256(b"x")),
        };
        let back: Marker = serde_json::from_str(&serde_json::to_string(&full).unwrap()).unwrap();
        assert_eq!(back, full);
    }

    #[test]
    fn artifacts_are_recognized_only_under_their_own_prefix() {
        let p = "s3://b/t/data/lakespace-txn-1";
        assert!(is_artifact(p, &format!("{p}/_changes/events-a.parquet")));
        assert!(!is_artifact(p, &format!("{p}/part-0.parquet")));
        assert!(!is_artifact(p, "s3://b/t/data/lakespace-txn-10/_changes/x"));
        assert!(!is_artifact(p, &format!("{p}/_changesx/y")));
    }

    #[test]
    fn digests_are_lowercase_hex_sha256() {
        assert_eq!(
            sha256(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn append_only_keeps_plain_inserts() {
        let schema = Arc::new(ArrowSchema::new(vec![
            Field::new(ACTION, DataType::Utf8, false),
            Field::new(IS_UPDATE, DataType::Boolean, false),
        ]));
        let b = RecordBatch::try_new(
            schema,
            vec![
                Arc::new(StringArray::from(vec![INSERT, INSERT, DELETE, DELETE])),
                Arc::new(BooleanArray::from(vec![false, true, true, false])),
            ],
        )
        .unwrap();
        let kept = plain_inserts(&b).unwrap();
        assert_eq!(kept.num_rows(), 1);
    }
}
