//! Manifest rewrite and metadata retention (M4-007).
//!
//! Many small appends leave many small manifests, and planning reads every
//! one. [`rewrite_manifests`] merges, per (content, spec), the manifests
//! below the target size into target-size manifests whose entries are sorted
//! by partition, so a partition filter skips most of them. It commits a
//! `replace` snapshot with no data change:
//!
//! - entries keep their snapshot id, data and file sequence numbers and (v3)
//!   first row id, so every scan, time travel and row lineage is unchanged;
//! - deleted entries are dropped;
//! - the merge is computed on the parent each commit attempt is produced
//!   on, so a concurrent commit is never a conflict: a retry merges what
//!   is live then.
//!
//! Old manifests stay referenced by older snapshots until snapshot expiry
//! removes those, after which the orphan sweep deletes them.
//!
//! Old metadata files: [`retain_metadata_versions`] sets the table's
//! `write.metadata.previous-versions-max` (and
//! `write.metadata.delete-after-commit.enabled`). The catalog then trims the
//! metadata log on each commit; a metadata file that leaves the log (and that
//! no active snapshot pin reads) is no longer referenced, and the orphan
//! sweep deletes it after its grace period.
//!
//! Every run is recorded in the maintenance audit (`REWRITE_MANIFESTS`).

use std::collections::BTreeMap;

use iceberg::spec::{ManifestContentType, Operation};
use iceberg::table::Table;
use iceberg::{Error, ErrorKind, Result};
use serde_json::json;

use crate::alter::{AlterReport, set_properties};
use crate::intent::MaintenanceRun;
use crate::producer::{
    Change, ENTRIES_PROCESSED, MANIFESTS_CREATED, MANIFESTS_KEPT, MANIFESTS_REPLACED,
    ManifestRewrite, manifest_rewrite_groups,
};
use crate::txn::{Coordinator, parse_ident};

/// Table property for the manifest target size (Iceberg's name).
pub const TARGET_SIZE_PROPERTY: &str = "commit.manifest.target-size-bytes";
/// Iceberg's default manifest target size: 8 MiB.
pub const DEFAULT_TARGET_SIZE: u64 = 8 << 20;
pub const PREVIOUS_VERSIONS_MAX: &str = "write.metadata.previous-versions-max";
pub const DELETE_AFTER_COMMIT: &str = "write.metadata.delete-after-commit.enabled";

#[derive(Debug, Clone)]
pub struct ManifestOptions {
    /// Output manifest size; default the table's
    /// `commit.manifest.target-size-bytes`, else 8 MiB.
    pub target_bytes: Option<u64>,
    /// Merge a (content, spec) group only with at least this many small
    /// manifests (at least 2).
    pub min_manifests: usize,
    pub dry_run: bool,
}

impl Default for ManifestOptions {
    fn default() -> Self {
        Self {
            target_bytes: None,
            min_manifests: 2,
            dry_run: false,
        }
    }
}

/// One (content, spec) group of small manifests the rewrite merges.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct ManifestGroup {
    pub content: &'static str,
    pub spec_id: i32,
    pub manifests: usize,
    pub bytes: u64,
}

#[derive(Debug, Clone, Default, serde::Serialize)]
pub struct ManifestReport {
    pub table: String,
    pub dry_run: bool,
    pub base_snapshot_id: Option<i64>,
    /// Manifests of the base snapshot.
    pub manifests_before: usize,
    /// The groups planned on the base snapshot.
    pub groups: Vec<ManifestGroup>,
    /// The committed snapshot, and what its commit did (its summary).
    pub snapshot_id: Option<i64>,
    pub replaced: usize,
    pub created: usize,
    pub kept: usize,
    pub entries_processed: usize,
}

fn target_bytes(t: &Table, o: &ManifestOptions) -> Result<u64> {
    if let Some(b) = o.target_bytes {
        return Ok(b.max(1));
    }
    match t.metadata().properties().get(TARGET_SIZE_PROPERTY) {
        None => Ok(DEFAULT_TARGET_SIZE),
        Some(v) => v.parse::<u64>().map(|b| b.max(1)).map_err(|_| {
            Error::new(
                ErrorKind::DataInvalid,
                format!("{TARGET_SIZE_PROPERTY} is not a byte count: {v}"),
            )
        }),
    }
}

fn rewrite_for(t: &Table, o: &ManifestOptions) -> Result<ManifestRewrite> {
    Ok(ManifestRewrite {
        target_bytes: target_bytes(t, o)?,
        min_manifests: o.min_manifests.max(2),
    })
}

/// The groups a rewrite of `t`'s current snapshot would merge.
pub(crate) async fn plan_for(
    t: &Table,
    o: &ManifestOptions,
) -> Result<(usize, Vec<ManifestGroup>)> {
    let Some(snapshot) = t.metadata().current_snapshot() else {
        return Ok((0, vec![]));
    };
    let list = t.manifest_list_reader(snapshot).load().await?;
    let manifests = list.entries().to_vec();
    let groups = manifest_rewrite_groups(&manifests, &rewrite_for(t, o)?)
        .into_iter()
        .map(|((_, spec_id), mfs)| ManifestGroup {
            content: match mfs[0].content {
                ManifestContentType::Data => "data",
                ManifestContentType::Deletes => "deletes",
            },
            spec_id,
            manifests: mfs.len(),
            bytes: mfs.iter().map(|m| m.manifest_length.max(0) as u64).sum(),
        })
        .collect();
    Ok((manifests.len(), groups))
}

/// The groups a rewrite of `table` would merge now.
pub async fn plan(c: &Coordinator, table: &str, o: &ManifestOptions) -> Result<Vec<ManifestGroup>> {
    let t = c.load(&parse_ident(table)?).await?;
    Ok(plan_for(&t, o).await?.1)
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or_default()
}

/// Rewrites `table`'s small manifests per `o`, and records the run in the
/// maintenance audit.
pub async fn rewrite_manifests(
    c: &Coordinator,
    table: &str,
    o: &ManifestOptions,
) -> Result<ManifestReport> {
    let started_at_ms = now_ms();
    let mut report = ManifestReport {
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
            kind: "REWRITE_MANIFESTS".into(),
            dry_run: o.dry_run,
            outcome: outcome.into(),
            reason,
            stats: json!({
                "base_snapshot_id": report.base_snapshot_id,
                "manifests_before": report.manifests_before,
                "groups": report.groups.len(),
                "snapshot_id": report.snapshot_id,
                "manifests_replaced": report.replaced,
                "manifests_created": report.created,
                "manifests_kept": report.kept,
                "entries_processed": report.entries_processed,
            }),
            started_at_ms,
        })
        .await?;
    result.map(|()| report)
}

async fn run(
    c: &Coordinator,
    table: &str,
    o: &ManifestOptions,
    report: &mut ManifestReport,
) -> Result<()> {
    let ident = parse_ident(table)?;
    let base = c.load(&ident).await?;
    report.base_snapshot_id = base.metadata().current_snapshot_id();
    (report.manifests_before, report.groups) = plan_for(&base, o).await?;
    if o.dry_run || report.groups.is_empty() {
        return Ok(());
    }
    let mut txn = c.begin(table, "rewrite-manifests").await?;
    let change = Change {
        operation: Some(Operation::Replace),
        rewrite_manifests: Some(rewrite_for(&txn.base, o)?),
        ..Default::default()
    };
    let r = c.commit(&mut txn, change).await?;
    report.snapshot_id = r.snapshot_id;
    let t = c.load(&ident).await?;
    let summary = r
        .snapshot_id
        .and_then(|id| t.metadata().snapshot_by_id(id))
        .map(|s| s.summary().additional_properties.clone())
        .unwrap_or_default();
    let n = |k: &str| {
        summary
            .get(k)
            .and_then(|v| v.parse::<usize>().ok())
            .unwrap_or(0)
    };
    report.replaced = n(MANIFESTS_REPLACED);
    report.created = n(MANIFESTS_CREATED);
    report.kept = n(MANIFESTS_KEPT);
    report.entries_processed = n(ENTRIES_PROCESSED);
    Ok(())
}

/// Keeps at most `max_versions` previous metadata files in `table`'s
/// metadata log (from its next commit on); see the module notes.
pub async fn retain_metadata_versions(
    c: &Coordinator,
    table: &str,
    max_versions: u32,
) -> Result<AlterReport> {
    let props = BTreeMap::from([
        (
            PREVIOUS_VERSIONS_MAX.to_string(),
            max_versions.max(1).to_string(),
        ),
        (DELETE_AFTER_COMMIT.to_string(), "true".to_string()),
    ]);
    set_properties(c, table, &props).await
}
