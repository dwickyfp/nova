//! Delete-file compaction (M4-008).
//!
//! Merge-on-read leaves delete files behind: on v2 one position-delete file
//! per data file per DELETE, on a table upgraded to v3 legacy position-delete
//! files (which block merge-on-read, see [`crate::row_level`]), and other
//! writers may add partition-scoped position deletes or equality deletes.
//! [`rewrite_delete_files`] replaces them, per data file, with a single
//! file-scoped delete holding exactly the positions deleted now: one
//! position-delete file on v2, one deletion vector on v3.
//!
//! 1. **Select.** A data file is rewritten when at least `min_delete_files`
//!    file-scoped deletes apply to it, when (v3) a delete other than a DV
//!    applies to it, or when a partition-scoped or equality delete covers
//!    it. A partition-scoped or equality delete is removed only with every
//!    data file it may apply to (same spec and partition, or any partition
//!    for an unpartitioned delete, and not newer than the delete), so no
//!    row it deletes comes back.
//! 2. **Positions.** The deleted positions of a data file are its positions
//!    minus the live rows' `_pos` read at the base snapshot, so every kind
//!    of delete is honoured the same way. A data file with every row
//!    deleted is removed instead.
//! 3. **Dangling deletes**, whose data file is gone, are removed.
//! 4. **Commit.** One `replace` snapshot, validated against the base: a
//!    delete added since to a rewritten data file, or a data file removed
//!    since, makes it a `LAKESPACE_WRITE_CONFLICT`. Rows read by every scan are
//!    unchanged.
//!
//! Every run is recorded in the maintenance audit (`REWRITE_DELETE_FILES`).

use std::collections::{BTreeMap, BTreeSet};

use iceberg::spec::{DataContentType, DataFileFormat, FormatVersion, Operation, PartitionKey};
use iceberg::table::Table;
use iceberg::{Error, ErrorKind, Result};
use roaring::RoaringTreemap;
use serde_json::json;

use crate::dv::{self, DvInput};
use crate::files;
use crate::intent::MaintenanceRun;
use crate::producer::{Change, LiveEntry, LiveFiles, SpecFile, delete_key, live_files};
use crate::txn::{Coordinator, Txn, parse_ident};

#[derive(Debug, Clone)]
pub struct DeleteOptions {
    /// Rewrite a data file's file-scoped deletes from this many on (v2;
    /// at least 2).
    pub min_delete_files: usize,
    pub dry_run: bool,
}

impl Default for DeleteOptions {
    fn default() -> Self {
        Self {
            min_delete_files: 2,
            dry_run: false,
        }
    }
}

/// What a rewrite does, planned on the base snapshot.
#[derive(Debug, Clone, Default, PartialEq, serde::Serialize)]
pub struct DeletePlan {
    /// Data files whose deletes are rewritten.
    pub data_files: Vec<String>,
    /// Delete files removed: the rewritten files' deletes, covered
    /// partition-scoped and equality deletes, dangling deletes.
    pub removed_deletes: Vec<String>,
    pub dangling: usize,
}

#[derive(Debug, Clone, Default, serde::Serialize)]
pub struct DeleteReport {
    pub table: String,
    pub dry_run: bool,
    pub base_snapshot_id: Option<i64>,
    pub plan: DeletePlan,
    pub snapshot_id: Option<i64>,
    /// New delete files (v2 position-delete files or v3 DVs).
    pub deletes_added: usize,
    /// Data files removed because every row was deleted.
    pub data_files_removed: usize,
    pub deleted_rows: u64,
}

fn unpartitioned(t: &Table, spec_id: i32) -> bool {
    t.metadata()
        .partition_spec_by_id(spec_id)
        .is_none_or(|s| s.fields().is_empty())
}

/// Whether delete `d` (not file-scoped) may apply to data file `e`. It may
/// over-approximate: that only rewrites more files.
fn may_apply(t: &Table, d: &LiveEntry, e: &LiveEntry) -> bool {
    let same_partition = unpartitioned(t, d.spec_id)
        || (d.spec_id == e.spec_id && d.file.partition() == e.file.partition());
    same_partition && e.sequence_number <= d.sequence_number
}

pub(crate) fn plan_for(t: &Table, live: &LiveFiles, o: &DeleteOptions) -> DeletePlan {
    let v3 = t.metadata().format_version() >= FormatVersion::V3;
    let mut scoped: BTreeMap<String, Vec<&LiveEntry>> = BTreeMap::new();
    let mut unscoped: Vec<&LiveEntry> = Vec::new();
    for d in &live.deletes {
        match files::scoped_data_file(&d.file) {
            Some(target) => scoped.entry(target).or_default().push(d),
            None => unscoped.push(d),
        }
    }
    let mut targets: BTreeSet<String> = BTreeSet::new();
    let mut removed: BTreeSet<String> = BTreeSet::new();
    let mut dangling = 0;
    for (target, ds) in &scoped {
        if live.data_file(target).is_none() {
            dangling += ds.len();
            removed.extend(ds.iter().map(|d| delete_key(&d.file)));
            continue;
        }
        let legacy = v3
            && ds
                .iter()
                .any(|d| d.file.file_format() != DataFileFormat::Puffin);
        if legacy || ds.len() >= o.min_delete_files.max(2) {
            targets.insert(target.clone());
        }
    }
    for d in unscoped {
        let covered: Vec<&LiveEntry> = live.data.iter().filter(|e| may_apply(t, d, e)).collect();
        if covered.is_empty() {
            dangling += 1;
        }
        targets.extend(covered.iter().map(|e| e.file.file_path().to_string()));
        removed.insert(delete_key(&d.file));
    }
    for target in &targets {
        for d in scoped.get(target).into_iter().flatten() {
            removed.insert(delete_key(&d.file));
        }
    }
    DeletePlan {
        data_files: targets.into_iter().collect(),
        removed_deletes: removed.into_iter().collect(),
        dangling,
    }
}

/// What a rewrite of `table` would do now.
pub async fn plan(c: &Coordinator, table: &str, o: &DeleteOptions) -> Result<DeletePlan> {
    let t = c.load(&parse_ident(table)?).await?;
    let live = live_files(&t).await?;
    Ok(plan_for(&t, &live, o))
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or_default()
}

/// Rewrites `table`'s delete files per `o`, and records the run in the
/// maintenance audit.
pub async fn rewrite_delete_files(
    c: &Coordinator,
    table: &str,
    o: &DeleteOptions,
) -> Result<DeleteReport> {
    let started_at_ms = now_ms();
    let mut report = DeleteReport {
        table: table.to_string(),
        dry_run: o.dry_run,
        ..Default::default()
    };
    let result = run(c, table, o, &mut report).await;
    let (outcome, reason) = match &result {
        Ok(()) if o.dry_run => ("DRY_RUN", None),
        Ok(()) => ("DONE", None),
        Err(e) => ("FAILED", Some(e.to_string())),
    };
    c.store
        .record_maintenance(&MaintenanceRun {
            run_id: uuid::Uuid::now_v7().to_string(),
            table: table.to_string(),
            kind: "REWRITE_DELETE_FILES".into(),
            dry_run: o.dry_run,
            outcome: outcome.into(),
            reason,
            stats: json!({
                "base_snapshot_id": report.base_snapshot_id,
                "data_files": report.plan.data_files.len(),
                "deletes_removed": report.plan.removed_deletes.len(),
                "dangling": report.plan.dangling,
                "snapshot_id": report.snapshot_id,
                "deletes_added": report.deletes_added,
                "data_files_removed": report.data_files_removed,
                "deleted_rows": report.deleted_rows,
            }),
            started_at_ms,
        })
        .await?;
    result.map(|()| report)
}

async fn run(
    c: &Coordinator,
    table: &str,
    o: &DeleteOptions,
    report: &mut DeleteReport,
) -> Result<()> {
    if o.dry_run {
        let t = c.load(&parse_ident(table)?).await?;
        report.base_snapshot_id = t.metadata().current_snapshot_id();
        report.plan = plan_for(&t, &live_files(&t).await?, o);
        return Ok(());
    }
    let mut txn = c.begin(table, "rewrite-delete-files").await?;
    report.base_snapshot_id = txn.base.metadata().current_snapshot_id();
    let built = build(c, &txn, o, report).await;
    let change = match built {
        Ok(Some(change)) => change,
        Ok(None) => {
            c.abort(&mut txn, "no delete files to rewrite").await?;
            return Ok(());
        }
        Err(e) => {
            c.abort(&mut txn, &format!("delete-file rewrite failed: {e}"))
                .await?;
            return Err(e);
        }
    };
    let r = c.commit(&mut txn, change).await?;
    report.snapshot_id = r.snapshot_id;
    Ok(())
}

/// The change for the transaction's base, or `None` when there is nothing
/// to rewrite.
async fn build(
    c: &Coordinator,
    txn: &Txn,
    o: &DeleteOptions,
    report: &mut DeleteReport,
) -> Result<Option<Change>> {
    let base = &txn.base;
    let md = base.metadata();
    let v3 = md.format_version() >= FormatVersion::V3;
    let live = live_files(base).await?;
    report.plan = plan_for(base, &live, o);
    if report.plan.removed_deletes.is_empty() {
        return Ok(None);
    }
    let io = c
        .file_io(&txn.intent.table, &txn.intent.write_prefix)
        .await?;
    let opts = files::WriteOptions::from_table(md)?;
    let mut change = Change {
        operation: Some(Operation::Replace),
        validate_deletes_after: Some(md.last_sequence_number()),
        removed_deletes: report.plan.removed_deletes.iter().cloned().collect(),
        ..Default::default()
    };
    let mut dvs = Vec::new();
    for path in &report.plan.data_files {
        let entry = live.data_file(path).ok_or_else(|| {
            Error::new(
                ErrorKind::DataInvalid,
                format!("{}: {path} is no longer live", crate::producer::CONFLICT),
            )
        })?;
        let rows = entry.file.record_count();
        let mut deleted = RoaringTreemap::new();
        deleted.insert_range(0..rows);
        deleted -= files::live_positions(base, path).await?;
        report.deleted_rows += deleted.len();
        if deleted.len() == rows {
            change.removed_data.insert(path.clone());
            report.data_files_removed += 1;
            continue;
        }
        if deleted.is_empty() {
            continue;
        }
        if v3 {
            dvs.push(DvInput {
                data_file: path.clone(),
                partition: entry.file.partition().clone(),
                partition_spec_id: entry.spec_id,
                positions: deleted,
            });
            continue;
        }
        let spec = md.partition_spec_by_id(entry.spec_id).ok_or_else(|| {
            Error::new(
                ErrorKind::DataInvalid,
                format!("no partition spec {}", entry.spec_id),
            )
        })?;
        let partition = PartitionKey::new(
            spec.as_ref().clone(),
            md.current_schema().clone(),
            entry.file.partition().clone(),
        );
        let name = format!("pos-{}", uuid::Uuid::now_v7().simple());
        for file in files::write_position_deletes(
            &io,
            &txn.intent.write_prefix,
            &name,
            path,
            Some(partition),
            &deleted,
            &opts,
        )
        .await?
        {
            change.added_deletes.push(SpecFile {
                file,
                spec_id: entry.spec_id,
            });
        }
    }
    if !dvs.is_empty() {
        let puffin = format!(
            "{}/dv-{}.puffin",
            txn.intent.write_prefix,
            uuid::Uuid::now_v7().simple()
        );
        change.added_deletes.extend(
            dv::write_puffin(&io, &puffin, &dvs)
                .await?
                .into_iter()
                .zip(&dvs)
                .map(|(file, d)| SpecFile {
                    file,
                    spec_id: d.partition_spec_id,
                }),
        );
    }
    debug_assert!(
        change
            .added_deletes
            .iter()
            .all(|f| f.file.content_type() == DataContentType::PositionDeletes)
    );
    report.deletes_added = change.added_deletes.len();
    Ok(Some(change))
}
