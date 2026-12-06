//! Loads the export into its migrated tables (ADR-003 D4).
//!
//! Each target is an Iceberg v3 table that `CREATE TABLE` made through the
//! gateway, with the columns the plan printed, so its ownership is
//! recorded. The load writes the export's rows into it as one snapshot:
//!
//! 1. The export is read once and digested exactly as `verify` does: each
//!    value converts exactly to its LakeSpace type, and the files must hold the
//!    rows the source counted.
//! 2. The target must be format 3 with exactly the mapped columns, and hold
//!    nothing: no rows, or only an earlier load of this same export.
//! 3. The export is read again, written as Parquet data files with the
//!    gateway's writer (`lakespace-iceberg-write`) and committed as one append.
//!    The snapshot carries the export's content digest and source table
//!    ([`EXPORT_DIGEST`], [`SOURCE`]). If the second read differs from the
//!    first, nothing is committed.
//!
//! The targets file may list the files a pipe of the app already loaded into
//! the source table ([`crate::target::LoadedFile`]). Their keys go into the
//! same snapshot ([`lakespace_iceberg_write::loads::LOADED_FILES`]), so the
//! migrated pipe's `COPY INTO` never loads them again. An export without
//! rows then still commits one snapshot, without data files, to hold them.
//!
//! A run is safe to repeat. A table whose current snapshot history holds the
//! digest of this export is already loaded and is not written again, so a
//! rerun after a failure, or after a commit whose outcome was unknown,
//! completes the load without writing rows twice. A target holding other
//! rows, or a load of another export, is refused. Digests compare only
//! between runs of the same tool build (see [`crate::digest`]); a different
//! build refuses an earlier load instead of writing again.
//!
//! The commit goes through the writer's own snapshot producer and commit
//! port: the catalog as its writer principal (`ddl_credential`), or a local
//! warehouse. A conflicting commit and an unknown outcome are reported, never
//! retried blindly; files written by a load that did not commit are left for
//! orphan removal. The load runs in the migration window, with writes to the
//! source stopped and no other writer on the target.

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use datafusion::arrow::datatypes::Schema as ArrowSchema;
use datafusion::arrow::record_batch::RecordBatch;
use iceberg::io::FileIO;
use iceberg::spec::{TableMetadata, TableMetadataBuilder};
use iceberg::table::Table;
use iceberg::{Error, ErrorKind, MetadataLocation, TableIdent, TableRequirement, TableUpdate};
use lakespace_iceberg::catalog::RestCatalogConfig;
use lakespace_iceberg::{StorageProfile, StorageProfiles};
use lakespace_iceberg_write::files::{self, TableWriter, WriteOptions};
use lakespace_iceberg_write::loads;
use lakespace_iceberg_write::producer::{self, Change, SpecFile};
use lakespace_iceberg_write::rest::{CommitOutcome, CommitPort, RestCommitPort};
use lakespace_iceberg_write::txn::parse_ident;
use serde_json::Value;
use uuid::Uuid;

use crate::digest::TableDigest;
use crate::export::{Export, ExportTable};
use crate::mapping::Finding;
use crate::target::{TargetTable, TargetsFile, shape_finding};
use crate::verify::{
    ExportReader, Status, TableReport, check_targets, decided, digest_export, incomplete, report,
};

/// Snapshot summary property: the content digest of the loaded export.
pub const EXPORT_DIGEST: &str = "starrocks-migration.export-digest";
/// Snapshot summary property: the export table loaded, `database.table`.
pub const SOURCE: &str = "starrocks-migration.source";

const PROFILE: &str = "migrate-write";

/// Where a load reads tables and commits.
pub struct Writer {
    port: Arc<dyn CommitPort>,
    io: Io,
}

enum Io {
    /// Vended, table-scoped credentials of the writer principal.
    Catalog(StorageProfiles),
    /// A local warehouse under `root`.
    Local(FileIO),
}

impl Writer {
    /// Connects as the catalog's writer principal, or opens the local
    /// warehouse. Errors never quote a credential.
    pub async fn open(file: &TargetsFile) -> Result<Writer, String> {
        match (&file.catalog, &file.local_root) {
            (Some(db), None) => {
                let i = &db.iceberg;
                let credential = i.ddl_credential.clone().ok_or_else(|| {
                    format!(
                        "database {}: loading needs the catalog's writer credential (ddl_credential)",
                        db.name
                    )
                })?;
                let rest = RestCatalogConfig {
                    uri: i.uri.clone(),
                    warehouse: i.warehouse.clone(),
                    credential,
                    scope: i.scope.clone(),
                };
                let port = RestCommitPort::connect(&rest).await.map_err(|_| {
                    format!(
                        "the catalog of database {} cannot be reached or refused the writer credential",
                        db.name
                    )
                })?;
                let mut profile = StorageProfile::vended(i.lake_root.clone(), rest);
                for (k, v) in &i.storage {
                    profile = profile.with_private_prop(k.clone(), v.clone());
                }
                Ok(Writer {
                    port: Arc::new(port),
                    io: Io::Catalog(StorageProfiles::new().with_profile(PROFILE, profile)),
                })
            }
            (None, Some(root)) => {
                if !root.is_absolute() {
                    return Err("local_root must be an absolute path".into());
                }
                let io = StorageProfile::local_fs(root.clone())
                    .file_io()
                    .map_err(|e| format!("local warehouse: {e}"))?;
                let port = LocalPort::new(root.clone(), &file.tables)?;
                Ok(Writer {
                    port: Arc::new(port),
                    io: Io::Local(io),
                })
            }
            _ => Err("the targets file needs exactly one of catalog and local_root".into()),
        }
    }

    async fn table(&self, ident: &TableIdent) -> Result<Table, String> {
        let name = ident.to_string();
        let io = match &self.io {
            Io::Catalog(profiles) => profiles
                .table_io(PROFILE, &name)
                .await
                .map_err(|e| format!("table {name}: {e}"))?,
            Io::Local(io) => io.clone(),
        };
        let table = self
            .port
            .load(ident, &io)
            .await
            .map_err(|e| format!("table {name}: {e}"))?;
        if let Io::Catalog(profiles) = &self.io {
            profiles
                .check_location(PROFILE, table.metadata().location())
                .map_err(|e| format!("table {name}: {e}"))?;
        }
        Ok(table)
    }
}

/// Loads every target of the file. A refusal of the inputs is an error for
/// the whole run; a table that cannot be loaded is reported. The run is
/// `LOADED` only when every target is.
pub async fn load(export: &Export, file: &TargetsFile) -> Result<(Value, bool), String> {
    check_targets(export, file)?;
    let writer = Writer::open(file).await?;
    let by_source: BTreeMap<&str, &TargetTable> =
        file.tables.iter().map(|t| (t.source.as_str(), t)).collect();
    let mut tables = vec![];
    for t in &export.manifest.tables {
        let Some(target) = by_source.get(t.source().as_str()) else {
            continue;
        };
        let r = load_table(export, t, target, &writer)
            .await
            .unwrap_or_else(|e| TableReport::error(t.source(), e));
        tables.push(r);
    }
    Ok(report("load", tables, Status::Loaded, "LOADED"))
}

fn refuse(mut r: TableReport, code: &'static str, detail: String) -> TableReport {
    r.mismatches.push(Finding {
        column: None,
        code,
        detail,
    });
    r.status = Status::Mismatch;
    r
}

async fn load_table(
    export: &Export,
    t: &ExportTable,
    target: &TargetTable,
    writer: &Writer,
) -> Result<TableReport, String> {
    let (m, mut r) = match decided(export, t, target, Status::Loaded)? {
        Ok(d) => d,
        Err(r) => return Ok(r),
    };
    let columns: Vec<_> = m.columns.iter().map(|c| c.column.clone()).collect();

    // 1. Read and digest the export.
    let Some(exported) = digest_export(export, t, &m, &mut r.mismatches)? else {
        r.status = Status::Mismatch;
        return Ok(r);
    };
    r.export_rows = Some(exported.rows);
    if exported.rows != t.rows {
        r.mismatches.push(incomplete(exported.rows, t.rows));
        r.status = Status::Mismatch;
        return Ok(r);
    }
    let marker = exported.content.hex();
    let keys = target.loaded_keys()?;

    // 2. The target: its shape, and what it holds.
    let ident = parse_ident(&target.table).map_err(|e| format!("table {}: {e}", target.table))?;
    let table = writer.table(&ident).await?;
    let metadata = table.metadata();
    if let Some(f) = shape_finding(&target.table, metadata, metadata.current_schema(), &columns)? {
        r.mismatches.push(f);
        r.status = Status::Mismatch;
        return Ok(r);
    }
    if let Some((snapshot_id, digest, source)) = earlier_load(metadata) {
        if digest == marker && source == t.source() {
            let recorded = loads::history_at(metadata, Some(snapshot_id)).loaded;
            let missing = keys.difference(&recorded).count();
            if missing > 0 {
                return Ok(refuse(
                    r,
                    "loaded_files_not_recorded",
                    format!(
                        "snapshot {snapshot_id} holds this export without {missing} of the loaded files; they cannot be added to a committed load, so drop and recreate the table and load again"
                    ),
                ));
            }
            r.snapshot_id = Some(snapshot_id);
            r.content_digest = Some(marker);
            r.metadata_location = local_location(writer, &table);
            r.info.push(Finding {
                column: None,
                code: "already_loaded",
                detail: format!("snapshot {snapshot_id} holds this export; nothing was written"),
            });
            return Ok(r);
        }
        return Ok(refuse(
            r,
            "target_loaded_from_other_export",
            format!(
                "snapshot {snapshot_id} loaded another export (of {source}, or by another tool build)"
            ),
        ));
    }
    if !is_empty(metadata) {
        return Ok(refuse(
            r,
            "target_not_empty",
            "the table already holds rows; a load writes only into an empty table".into(),
        ));
    }
    if exported.rows == 0 && keys.is_empty() {
        r.content_digest = Some(marker);
        r.info.push(Finding {
            column: None,
            code: "empty_export",
            detail: "the export holds no rows; nothing was written".into(),
        });
        return Ok(r);
    }

    // 3. Write and commit.
    let commit_uuid = Uuid::now_v7();
    let added = if exported.rows == 0 {
        vec![]
    } else {
        match write(export, t, &m, &table, &exported, commit_uuid, &mut r).await? {
            Some(added) => added,
            None => {
                r.status = Status::Mismatch;
                return Ok(r);
            }
        }
    };
    let change = Change {
        added_data: added,
        ..Default::default()
    };
    let mut properties = BTreeMap::from([
        (EXPORT_DIGEST.to_owned(), marker.clone()),
        (SOURCE.to_owned(), t.source()),
    ]);
    if !keys.is_empty() {
        properties.extend([loads::marker(&keys)]);
        r.info.push(Finding {
            column: None,
            code: "loaded_files",
            detail: format!(
                "{} files are recorded as loaded with the rows; the migrated pipe does not load them again",
                keys.len()
            ),
        });
    }
    let produced = producer::produce(&table, &change, &properties, commit_uuid, 1)
        .await
        .map_err(|e| format!("table {}: {e}", target.table))?;
    let outcome = writer
        .port
        .commit(&ident, produced.requirements, produced.updates)
        .await
        .map_err(|e| format!("table {}: {e}", target.table))?;
    match outcome {
        CommitOutcome::Committed => {}
        CommitOutcome::Conflict(_) => {
            return Err(format!(
                "table {}: the table changed during the load, so nothing was committed; run the load again",
                target.table
            ));
        }
        CommitOutcome::Unknown(_) => {
            return Err(format!(
                "table {}: the commit outcome is unknown; run the load again: it finds a commit that landed by its digest and does not write the rows twice",
                target.table
            ));
        }
    }
    let table = writer.table(&ident).await?;
    r.snapshot_id = earlier_load(table.metadata())
        .filter(|(_, digest, _)| digest == &marker)
        .map(|(id, _, _)| id);
    if r.snapshot_id.is_none() {
        return Err(format!(
            "table {}: the commit was accepted but its snapshot is not on main",
            target.table
        ));
    }
    r.content_digest = Some(marker);
    r.metadata_location = local_location(writer, &table);
    Ok(r)
}

/// Writes the export's rows into data files of `table`. `None` (with the
/// reason in `r`) when the second read of the export differs from the first.
async fn write(
    export: &Export,
    t: &ExportTable,
    m: &crate::mapping::Mapping,
    table: &Table,
    exported: &TableDigest,
    commit_uuid: Uuid,
    r: &mut TableReport,
) -> Result<Option<Vec<SpecFile>>, String> {
    let name = table.identifier().to_string();
    let fail = |e: Error| format!("table {name}: {e}");
    let metadata = table.metadata();
    let schema = metadata.current_schema().clone();
    let target = files::arrow_schema(&schema).map_err(fail)?;
    let lakespace = Arc::new(ArrowSchema::new(
        m.columns
            .iter()
            .map(|c| lakespace_sql::plan::types::arrow_field(&c.column.name, &c.column.data_type))
            .collect::<Vec<_>>(),
    ));
    let options = WriteOptions::from_table(metadata).map_err(fail)?;
    let mut w = TableWriter::new(
        table.file_io(),
        schema,
        metadata.default_partition_spec().clone(),
        &format!("{}/data", metadata.location().trim_end_matches('/')),
        &format!("migrate-{commit_uuid}"),
        &options,
    )
    .map_err(fail)?;
    let spec_id = w.spec_id();
    let mut reader = ExportReader::new(m)?;
    let mut changed = vec![];
    for b in export.batches(t) {
        let (file, batch) = b?;
        let Some(columns) = reader.batch(file, &batch, &mut changed)? else {
            break;
        };
        let batch = RecordBatch::try_new(lakespace.clone(), columns)
            .map_err(|e| format!("table {name}: {e}"))?;
        let batch = files::conform(&batch, &target).map_err(fail)?;
        w.write(&batch).await.map_err(fail)?;
    }
    if reader.finish().as_ref() != Some(exported) {
        r.mismatches.extend(changed);
        r.mismatches.push(Finding {
            column: None,
            code: "export_changed",
            detail: "the export files changed while they were loaded; nothing was committed".into(),
        });
        return Ok(None);
    }
    let written = w.close().await.map_err(fail)?;
    Ok(Some(
        written
            .into_iter()
            .map(|file| SpecFile { file, spec_id })
            .collect(),
    ))
}

/// The latest load on `main`: snapshot, export digest and source.
fn earlier_load(metadata: &TableMetadata) -> Option<(i64, String, String)> {
    let mut at = metadata.snapshot_for_ref("main").cloned();
    while let Some(s) = at {
        let props = &s.summary().additional_properties;
        if let Some(digest) = props.get(EXPORT_DIGEST) {
            let source = props.get(SOURCE).cloned().unwrap_or_default();
            return Some((s.snapshot_id(), digest.clone(), source));
        }
        at = s
            .parent_snapshot_id()
            .and_then(|p| metadata.snapshot_by_id(p).cloned());
    }
    None
}

/// Whether `main` holds no rows. A snapshot without a row total is not
/// taken as empty.
fn is_empty(metadata: &TableMetadata) -> bool {
    match metadata.snapshot_for_ref("main") {
        None => true,
        Some(s) => {
            s.summary()
                .additional_properties
                .get("total-records")
                .map(String::as_str)
                == Some("0")
        }
    }
}

fn local_location(writer: &Writer, table: &Table) -> Option<String> {
    match writer.io {
        Io::Local(_) => table.metadata_location().map(str::to_owned),
        Io::Catalog(_) => None,
    }
}

/// Commits to a local warehouse without a catalog: each table's current
/// metadata file is held in memory, starting from the targets file, and a
/// commit writes the next one. For offline rehearsal and tests; one process
/// at a time.
struct LocalPort {
    root: PathBuf,
    current: Mutex<HashMap<String, String>>,
}

impl LocalPort {
    fn new(root: PathBuf, tables: &[TargetTable]) -> Result<Self, String> {
        let root = root
            .canonicalize()
            .map_err(|e| format!("local_root: {e}"))?;
        let mut current = HashMap::new();
        for t in tables {
            let location = t.metadata_location.clone().ok_or_else(|| {
                format!(
                    "table {}: a local warehouse needs its metadata_location",
                    t.table
                )
            })?;
            let path = PathBuf::from(location.trim_start_matches("file://"));
            if !path.starts_with(&root) {
                return Err(format!(
                    "table {}: metadata_location is outside local_root",
                    t.table
                ));
            }
            let ident = parse_ident(&t.table).map_err(|e| format!("table {}: {e}", t.table))?;
            current.insert(ident.to_string(), location);
        }
        Ok(LocalPort {
            root,
            current: Mutex::new(current),
        })
    }

    fn location(&self, ident: &TableIdent) -> iceberg::Result<String> {
        self.current
            .lock()
            .map_err(|_| Error::new(ErrorKind::Unexpected, "local catalog lock"))?
            .get(&ident.to_string())
            .cloned()
            .ok_or_else(|| Error::new(ErrorKind::DataInvalid, format!("no target {ident}")))
    }
}

#[async_trait]
impl CommitPort for LocalPort {
    async fn load(&self, ident: &TableIdent, file_io: &FileIO) -> iceberg::Result<Table> {
        let location = self.location(ident)?;
        let metadata = TableMetadata::read_from(file_io, &location).await?;
        Table::builder()
            .identifier(ident.clone())
            .metadata(metadata)
            .metadata_location(location)
            .file_io(file_io.clone())
            .runtime(iceberg::Runtime::try_current()?)
            .build()
    }

    async fn commit(
        &self,
        ident: &TableIdent,
        requirements: Vec<TableRequirement>,
        updates: Vec<TableUpdate>,
    ) -> iceberg::Result<CommitOutcome> {
        let location = self.location(ident)?;
        let io = StorageProfile::local_fs(self.root.clone())
            .file_io()
            .map_err(|e| Error::new(ErrorKind::Unexpected, e.to_string()))?;
        let metadata = TableMetadata::read_from(&io, &location).await?;
        for r in &requirements {
            if let Err(e) = r.check(Some(&metadata)) {
                return Ok(CommitOutcome::Conflict(e.to_string()));
            }
        }
        let mut builder = TableMetadataBuilder::new_from_metadata(metadata, Some(location.clone()));
        for u in updates {
            builder = u.apply(builder)?;
        }
        let next = builder.build()?.metadata;
        // The next version after the current file, as a catalog names it.
        let path = match location.parse::<MetadataLocation>() {
            Ok(current) => current.with_next_version().try_with_new_metadata(&next)?,
            Err(_) => MetadataLocation::try_new_with_metadata(&next)?,
        };
        if io.exists(path.to_string()).await? {
            return Err(Error::new(
                ErrorKind::DataInvalid,
                format!("metadata file {path} already exists"),
            ));
        }
        next.write_to(&io, &path).await?;
        self.current
            .lock()
            .map_err(|_| Error::new(ErrorKind::Unexpected, "local catalog lock"))?
            .insert(ident.to_string(), path.to_string());
        Ok(CommitOutcome::Committed)
    }
}
