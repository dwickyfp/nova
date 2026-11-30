//! Binpack compaction (M4-004): rewrite small files, and files carrying
//! many deletes, into target-size files.
//!
//! 1. **Pin.** The compaction pins its base snapshot (reader pin protocol),
//!    so snapshot expiry cannot remove what it reads while it runs.
//! 2. **Select.** A live data file is selected when it is smaller than
//!    `min_file_size`, larger than `max_file_size`, or when its file-scoped
//!    deletes (v3 deletion vector, or v2 position deletes for that one file)
//!    remove at least `delete_ratio` of its rows.
//! 3. **Group.** Selected files group by their partition spec and partition
//!    value. A group is rewritten when it has at least `min_input_files`
//!    files, its bytes reach the target size, or it holds a file with
//!    deletes. Groups are split at `max_group_bytes`.
//! 4. **Rewrite.** Each group's live rows (deletes applied) are written to
//!    new files in the table's default spec, up to its target file size. On
//!    v3, rows keep `_row_id` and `_last_updated_sequence_number`.
//! 5. **Commit.** A `replace` snapshot removes the group's data files and
//!    the file-scoped deletes that only applied to them, both taken from the
//!    rewrite's own base, which the rows were read from. Partition-scoped
//!    and equality deletes stay; the new files' higher sequence number puts
//!    them out of reach. The commit validates that every removed file is
//!    still live, and that no delete was added to it since that base. A concurrent DELETE, UPDATE or MERGE of a group's rows
//!    therefore wins, and the compaction of that group fails with
//!    `NOVA_WRITE_CONFLICT` instead of bringing deleted rows back.
//!
//! By default all groups commit together, atomically. With
//! `partial_progress`, each group commits on its own, and one group's
//! conflict leaves the others committed. Every run is recorded in the
//! maintenance audit (`REWRITE_DATA_FILES`).
//!
//! The rewrite runs in the coordinator process. The distributed rewrite on
//! Ballista executors uses the same plan and commit.

use std::collections::{BTreeMap, BTreeSet};
use std::time::{SystemTime, UNIX_EPOCH};

use iceberg::spec::{FormatVersion, Operation};
use iceberg::{Error, ErrorKind, Result};
use serde_json::json;

use crate::files;
use crate::intent::MaintenanceRun;
use crate::producer::{Change, LiveEntry, delete_key, live_files};
use crate::txn::{CommitReport, Coordinator};

#[derive(Debug, Clone)]
pub struct CompactionOptions {
    /// Output file size; default the table's `write.target-file-size-bytes`
    /// (512 MiB when unset).
    pub target_file_size: Option<u64>,
    /// Smaller files are selected; default 75% of the target.
    pub min_file_size: Option<u64>,
    /// Larger files are selected (split); default 180% of the target.
    pub max_file_size: Option<u64>,
    /// A group with fewer files is skipped unless it reaches the target
    /// size or holds a file with deletes (default 5).
    pub min_input_files: usize,
    /// A file whose file-scoped deletes remove at least this share of its
    /// rows is selected (default 0.3).
    pub delete_ratio: f64,
    /// Groups are split above this many input bytes (default 100 GiB).
    pub max_group_bytes: u64,
    /// Commit each group on its own (default: one atomic commit).
    pub partial_progress: bool,
    /// Plan and report only.
    pub dry_run: bool,
}

impl Default for CompactionOptions {
    fn default() -> Self {
        Self {
            target_file_size: None,
            min_file_size: None,
            max_file_size: None,
            min_input_files: 5,
            delete_ratio: 0.3,
            max_group_bytes: 100 << 30,
            partial_progress: false,
            dry_run: false,
        }
    }
}

/// One group of files rewritten together.
#[derive(Debug, Clone, PartialEq)]
pub struct Group {
    pub spec_id: i32,
    /// The partition value, for reports.
    pub partition: String,
    pub data_files: Vec<String>,
    pub bytes: u64,
    /// File-scoped deletes the rewrite makes obsolete (delete keys), at
    /// planning time; the rewrite recomputes them from its own base.
    pub obsolete_deletes: Vec<String>,
}

#[derive(Debug, Clone, Default)]
pub struct CompactionReport {
    pub table: String,
    pub dry_run: bool,
    pub base_snapshot_id: Option<i64>,
    pub groups: Vec<Group>,
    /// Groups committed, and the snapshot of each commit.
    pub committed_groups: usize,
    pub snapshots: Vec<i64>,
    /// Groups that failed (partial progress), with the reason.
    pub failed_groups: Vec<(usize, String)>,
    pub files_rewritten: usize,
    pub bytes_rewritten: u64,
    pub files_added: usize,
    pub bytes_added: u64,
    pub deletes_removed: usize,
}

struct Thresholds {
    target: u64,
    min: u64,
    max: u64,
}

fn thresholds(table: &iceberg::table::Table, o: &CompactionOptions) -> Result<Thresholds> {
    let target = match o.target_file_size {
        Some(t) => t,
        None => files::WriteOptions::from_table(table.metadata())?.target_file_size as u64,
    };
    Ok(Thresholds {
        target,
        min: o.min_file_size.unwrap_or(target / 4 * 3),
        max: o.max_file_size.unwrap_or(target / 10 * 18),
    })
}

/// File-scoped deletes per data file.
fn scoped_deletes(deletes: &[LiveEntry]) -> BTreeMap<String, Vec<&LiveEntry>> {
    let mut by_file: BTreeMap<String, Vec<&LiveEntry>> = BTreeMap::new();
    for d in deletes {
        if let Some(target) = files::scoped_data_file(&d.file) {
            by_file.entry(target).or_default().push(d);
        }
    }
    by_file
}

/// Phase 1: which groups the table's live files form.
pub async fn plan(c: &Coordinator, table: &str, o: &CompactionOptions) -> Result<Vec<Group>> {
    let t = c.load(&crate::txn::parse_ident(table)?).await?;
    plan_for(&t, o).await
}

async fn plan_for(t: &iceberg::table::Table, o: &CompactionOptions) -> Result<Vec<Group>> {
    let th = thresholds(t, o)?;
    let live = live_files(t).await?;
    let scoped = scoped_deletes(&live.deletes);
    let mut by_partition: BTreeMap<(i32, String), Vec<(&LiveEntry, bool)>> = BTreeMap::new();
    for e in &live.data {
        let path = e.file.file_path();
        let size = e.file.file_size_in_bytes();
        let deleted: u64 = scoped
            .get(path)
            .map(|ds| ds.iter().map(|d| d.file.record_count()).sum())
            .unwrap_or(0);
        let rows = e.file.record_count().max(1);
        let has_deletes = deleted > 0 && deleted as f64 / rows as f64 >= o.delete_ratio;
        if size < th.min || size > th.max || has_deletes {
            by_partition
                .entry((e.spec_id, format!("{:?}", e.file.partition())))
                .or_default()
                .push((e, has_deletes));
        }
    }
    let mut groups = Vec::new();
    for ((spec_id, partition), mut files_in) in by_partition {
        files_in.sort_by(|a, b| a.0.file.file_path().cmp(b.0.file.file_path()));
        let mut chunks: Vec<Vec<(&LiveEntry, bool)>> = vec![vec![]];
        let mut bytes = 0;
        for f in files_in {
            let size = f.0.file.file_size_in_bytes();
            if bytes + size > o.max_group_bytes && !chunks.last().unwrap().is_empty() {
                chunks.push(vec![]);
                bytes = 0;
            }
            bytes += size;
            chunks.last_mut().unwrap().push(f);
        }
        for chunk in chunks {
            let bytes: u64 = chunk.iter().map(|f| f.0.file.file_size_in_bytes()).sum();
            let any_deletes = chunk.iter().any(|f| f.1);
            let oversized = chunk.iter().any(|f| f.0.file.file_size_in_bytes() > th.max);
            if chunk.len() < o.min_input_files && bytes < th.target && !any_deletes && !oversized {
                continue;
            }
            let data_files: Vec<String> = chunk
                .iter()
                .map(|f| f.0.file.file_path().to_string())
                .collect();
            let obsolete_deletes = data_files
                .iter()
                .flat_map(|p| scoped.get(p).into_iter().flatten())
                .map(|d| delete_key(&d.file))
                .collect::<BTreeSet<_>>()
                .into_iter()
                .collect();
            groups.push(Group {
                spec_id,
                partition: partition.clone(),
                data_files,
                bytes,
                obsolete_deletes,
            });
        }
    }
    Ok(groups)
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or_default()
}

/// Compacts `table` per `o`, and records the run in the maintenance audit.
pub async fn rewrite_data_files(
    c: &Coordinator,
    table: &str,
    o: &CompactionOptions,
) -> Result<CompactionReport> {
    let started_at_ms = now_ms();
    let mut report = CompactionReport {
        table: table.to_string(),
        dry_run: o.dry_run,
        ..Default::default()
    };
    let result = run(c, table, o, &mut report).await;
    let (outcome, reason) = match &result {
        Ok(()) if o.dry_run => ("DRY_RUN", None),
        Ok(()) if report.failed_groups.is_empty() => ("DONE", None),
        Ok(()) => (
            "FAILED",
            Some(format!("{} groups failed", report.failed_groups.len())),
        ),
        Err(e) => ("FAILED", Some(e.to_string())),
    };
    c.store
        .record_maintenance(&MaintenanceRun {
            run_id: uuid::Uuid::now_v7().to_string(),
            table: table.to_string(),
            kind: "REWRITE_DATA_FILES".into(),
            dry_run: o.dry_run,
            outcome: outcome.into(),
            reason,
            stats: json!({
                "base_snapshot_id": report.base_snapshot_id,
                "groups": report.groups.len(),
                "committed_groups": report.committed_groups,
                "failed_groups": report.failed_groups.len(),
                "snapshots": report.snapshots,
                "files_rewritten": report.files_rewritten,
                "bytes_rewritten": report.bytes_rewritten,
                "files_added": report.files_added,
                "bytes_added": report.bytes_added,
                "deletes_removed": report.deletes_removed,
                "partial_progress": o.partial_progress,
            }),
            started_at_ms,
        })
        .await?;
    result.map(|()| report)
}

async fn run(
    c: &Coordinator,
    table: &str,
    o: &CompactionOptions,
    report: &mut CompactionReport,
) -> Result<()> {
    let ident = crate::txn::parse_ident(table)?;
    let base = c.load(&ident).await?;
    report.base_snapshot_id = base.metadata().current_snapshot_id();
    let Some(base_snapshot) = report.base_snapshot_id else {
        return Ok(());
    };
    let pins = c.store.snapshot_pins()?;
    let pin = pins
        .pin(
            table,
            &base.metadata().uuid().to_string(),
            base_snapshot,
            base.metadata_location().unwrap_or_default(),
            "compaction",
        )
        .await?;
    let result = async {
        report.groups = plan_for(&base, o).await?;
        if o.dry_run || report.groups.is_empty() {
            return Ok(());
        }
        if o.partial_progress {
            for (i, g) in report.groups.clone().iter().enumerate() {
                match rewrite(c, table, std::slice::from_ref(g)).await {
                    Ok(r) => record(report, std::slice::from_ref(g), &r),
                    Err(e) => report.failed_groups.push((i, e.to_string())),
                }
            }
            Ok(())
        } else {
            let groups = report.groups.clone();
            let r = rewrite(c, table, &groups).await?;
            record(report, &groups, &r);
            Ok(())
        }
    }
    .await;
    if let Err(e) = pins.release(&pin).await {
        log::warn!("compaction of {table}: releasing the base snapshot pin failed: {e}");
    }
    result
}

struct Rewritten {
    commit: CommitReport,
    files_added: usize,
    bytes_added: u64,
    deletes_removed: usize,
}

fn record(report: &mut CompactionReport, groups: &[Group], r: &Rewritten) {
    report.committed_groups += groups.len();
    report.snapshots.extend(r.commit.snapshot_id);
    report.files_rewritten += groups.iter().map(|g| g.data_files.len()).sum::<usize>();
    report.bytes_rewritten += groups.iter().map(|g| g.bytes).sum::<u64>();
    report.deletes_removed += r.deletes_removed;
    report.files_added += r.files_added;
    report.bytes_added += r.bytes_added;
}

/// Rewrites `groups` in one transaction. The rows are read from the
/// transaction's base, so its file-scoped deletes are what the rewrite
/// removes, and any delete added after that base makes the commit conflict.
async fn rewrite(c: &Coordinator, table: &str, groups: &[Group]) -> Result<Rewritten> {
    let mut txn = c.begin(table, "rewrite-data-files").await?;
    let lineage = txn.base.metadata().format_version() >= FormatVersion::V3;
    let result = async {
        let live = live_files(&txn.base).await?;
        let scoped = scoped_deletes(&live.deletes);
        let mut removed_data = BTreeSet::new();
        let mut removed_deletes = BTreeSet::new();
        let mut rows = Vec::new();
        for path in groups.iter().flat_map(|g| &g.data_files) {
            if live.data_file(path).is_none() {
                return Err(Error::new(
                    ErrorKind::DataInvalid,
                    format!("{}: {path} is no longer live", crate::producer::CONFLICT),
                ));
            }
            removed_data.insert(path.clone());
            for d in scoped.get(path).into_iter().flatten() {
                removed_deletes.insert(delete_key(&d.file));
            }
            rows.extend(files::read_live_rows(&txn.base, path).await?);
        }
        let rows: Vec<_> = rows.into_iter().filter(|b| b.num_rows() > 0).collect();
        let added = if rows.is_empty() {
            vec![]
        } else {
            c.write_local(&txn, "compact", lineage, rows).await?
        };
        Ok((added, removed_data, removed_deletes))
    }
    .await;
    let (added, removed_data, removed_deletes) = match result {
        Ok(r) => r,
        Err(e) => {
            c.abort(&mut txn, &format!("compaction rewrite failed: {e}"))
                .await?;
            return Err(e);
        }
    };
    let files_added = added.len();
    let bytes_added = added.iter().map(|f| f.file.file_size_in_bytes()).sum();
    let deletes_removed = removed_deletes.len();
    let change = Change {
        operation: Some(Operation::Replace),
        validate_deletes_after: Some(txn.base.metadata().last_sequence_number()),
        added_data: added,
        removed_data,
        removed_deletes,
        ..Default::default()
    };
    let commit = c.commit(&mut txn, change).await?;
    Ok(Rewritten {
        commit,
        files_added,
        bytes_added,
        deletes_removed,
    })
}
