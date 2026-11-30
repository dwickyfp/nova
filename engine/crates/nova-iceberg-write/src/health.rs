//! Table health collector (M4-001).
//!
//! [`collect_health`] measures one table from its metadata and the live
//! files of its current snapshot, read once:
//! - snapshots: count, oldest, how many snapshot expiry would remove now
//!   under the table's retention, metadata log length;
//! - data files: count, bytes, rows, a file size histogram and the files
//!   smaller than compaction's small-file threshold;
//! - deletes: position-delete files, equality-delete files and deletion
//!   vectors, the rows they delete and the share of data files they touch;
//! - manifests: data and delete manifests, their bytes, and the small
//!   manifests a manifest rewrite would merge;
//! - planning time: how long reading the manifest list and every manifest
//!   of the current snapshot (a full-table plan) took;
//! - statistics: whether the current snapshot has NDV statistics;
//! - stream lag: for each stream offset the caller passes (the stream's
//!   last consumed snapshot), the snapshots and milliseconds it is behind,
//!   or that its snapshot is gone;
//! - maintenance: the last successful run of each kind (the audit).
//!
//! Recommendations come from the maintenance planners themselves with their
//! default options (compaction, delete-file rewrite, manifest rewrite,
//! snapshot expiry) and from the statistics check, so a recommended action
//! is one that would do work. Each collection is appended to the health
//! history (`table_health`) when the store is PostgreSQL; collecting
//! changes nothing in the table.

use std::collections::BTreeMap;
use std::time::Instant;

use iceberg::spec::{DataContentType, DataFileFormat, ManifestContentType, TableMetadata};
use iceberg::{Error, ErrorKind, Result};
use serde::{Deserialize, Serialize};

use crate::compaction::{self, CompactionOptions};
use crate::deletes::{self, DeleteOptions};
use crate::expire::{self, ExpireOptions};
use crate::manifests::{self, ManifestOptions};
use crate::producer::live_files;
use crate::txn::{Coordinator, parse_ident};

/// Upper bounds (exclusive) of the file size histogram buckets; the last
/// bucket is everything from 512 MiB up.
pub const SIZE_BUCKETS: [(u64, &str); 7] = [
    (1 << 20, "<1MiB"),
    (8 << 20, "1-8MiB"),
    (32 << 20, "8-32MiB"),
    (64 << 20, "32-64MiB"),
    (128 << 20, "64-128MiB"),
    (256 << 20, "128-256MiB"),
    (512 << 20, "256-512MiB"),
];
pub const SIZE_BUCKET_LAST: &str = ">=512MiB";

/// Where a stream has read `table` up to.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StreamOffset {
    pub stream: String,
    pub snapshot_id: i64,
}

#[derive(Debug, Clone, Default)]
pub struct HealthOptions {
    /// "Now" for age-based measures; default the clock.
    pub now_ms: Option<i64>,
    /// Offsets of the streams on the table.
    pub streams: Vec<StreamOffset>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StreamLag {
    pub stream: String,
    pub snapshot_id: i64,
    /// Snapshots of the main branch committed after the offset.
    pub snapshots_behind: Option<u64>,
    /// Commit time of the current snapshot minus the offset's.
    pub ms_behind: Option<i64>,
    /// The offset's snapshot is no longer in the table, or not an ancestor
    /// of the current snapshot: the stream cannot resume from it.
    pub stale: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Recommendation {
    /// `OPTIMIZE`, `REWRITE DELETE FILES`, `REWRITE MANIFESTS`,
    /// `EXPIRE SNAPSHOTS` or `REFRESH STATISTICS`.
    pub action: String,
    pub reason: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct TableHealth {
    pub table: String,
    pub collected_at_ms: i64,
    pub format_version: u8,
    pub current_snapshot_id: Option<i64>,

    pub snapshot_count: usize,
    pub oldest_snapshot_at_ms: Option<i64>,
    /// Snapshots expiry would remove now under the table's retention.
    pub expirable_snapshots: usize,
    pub metadata_log_entries: usize,

    pub data_file_count: u64,
    pub data_bytes: u64,
    pub data_records: u64,
    /// The table's target file size and compaction's small-file threshold.
    pub target_file_size: u64,
    pub small_file_threshold: u64,
    pub small_file_count: u64,
    pub small_file_ratio: f64,
    /// Data files per [`SIZE_BUCKETS`] bucket, in order.
    pub file_size_histogram: BTreeMap<String, u64>,

    pub position_delete_files: u64,
    pub equality_delete_files: u64,
    pub deletion_vectors: u64,
    /// Rows the live delete files delete (as they record).
    pub deleted_records: u64,
    /// Data files a position delete or deletion vector applies to.
    pub data_files_with_deletes: u64,
    /// `data_files_with_deletes / data_file_count`.
    pub delete_vector_ratio: f64,
    /// `deleted_records / data_records`.
    pub deleted_row_ratio: f64,

    pub data_manifests: usize,
    pub delete_manifests: usize,
    pub manifest_bytes: u64,
    /// Small manifests a manifest rewrite would merge now.
    pub mergeable_manifests: usize,

    /// Reading the manifest list and every manifest of the current snapshot.
    pub planning_ms: u64,

    /// The current snapshot has NDV statistics.
    pub statistics_current: bool,

    pub streams: Vec<StreamLag>,

    /// Groups compaction would rewrite now, and their files.
    pub compaction_groups: usize,
    pub compaction_files: usize,
    /// Data files a delete-file rewrite would rewrite the deletes of.
    pub delete_rewrite_files: usize,

    /// Last successful (non-dry) run per maintenance kind, epoch ms.
    pub last_maintenance_ms: BTreeMap<String, i64>,
    pub recommendations: Vec<Recommendation>,
}

impl TableHealth {
    /// The first recommendation's action, or `NONE`.
    pub fn recommended_action(&self) -> &str {
        self.recommendations
            .first()
            .map_or("NONE", |r| r.action.as_str())
    }

    /// When the table was last compacted.
    pub fn last_optimize_at_ms(&self) -> Option<i64> {
        self.last_maintenance_ms.get("REWRITE_DATA_FILES").copied()
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or_default()
}

fn ratio(n: u64, d: u64) -> f64 {
    if d == 0 { 0.0 } else { n as f64 / d as f64 }
}

fn bucket(size: u64) -> &'static str {
    SIZE_BUCKETS
        .iter()
        .find(|(upper, _)| size < *upper)
        .map_or(SIZE_BUCKET_LAST, |(_, label)| label)
}

/// The lag of `offset` behind the current snapshot of the main branch.
pub fn stream_lag(md: &TableMetadata, offset: &StreamOffset) -> StreamLag {
    let mut lag = StreamLag {
        stream: offset.stream.clone(),
        snapshot_id: offset.snapshot_id,
        snapshots_behind: None,
        ms_behind: None,
        stale: true,
    };
    let (Some(current), Some(at)) = (md.current_snapshot(), md.snapshot_by_id(offset.snapshot_id))
    else {
        return lag;
    };
    let mut behind = 0;
    let mut s = Some(current.clone());
    while let Some(snap) = s {
        if snap.snapshot_id() == offset.snapshot_id {
            lag.snapshots_behind = Some(behind);
            lag.ms_behind = Some(current.timestamp_ms() - at.timestamp_ms());
            lag.stale = false;
            break;
        }
        behind += 1;
        s = snap
            .parent_snapshot_id()
            .and_then(|p| md.snapshot_by_id(p).cloned());
    }
    lag
}

/// Measures `table` now, and appends it to the health history (PostgreSQL
/// store).
pub async fn collect_health(
    c: &Coordinator,
    table: &str,
    o: &HealthOptions,
) -> Result<TableHealth> {
    let now = o.now_ms.unwrap_or_else(now_ms);
    let t = c.load(&parse_ident(table)?).await?;
    let md = t.metadata();
    let mut h = TableHealth {
        table: table.to_string(),
        collected_at_ms: now,
        format_version: md.format_version() as u8,
        current_snapshot_id: md.current_snapshot_id(),
        snapshot_count: md.snapshots().count(),
        oldest_snapshot_at_ms: md.snapshots().map(|s| s.timestamp_ms()).min(),
        metadata_log_entries: md.metadata_log().len(),
        ..Default::default()
    };
    h.expirable_snapshots = expire::candidates(md, now, &ExpireOptions::default())?
        .candidates
        .len();

    // One full read of the current snapshot's files: the planning time.
    let started = Instant::now();
    let live = live_files(&t).await?;
    h.planning_ms = started.elapsed().as_millis() as u64;

    let compaction = CompactionOptions::default();
    let groups = compaction::plan_live(&t, &live, &compaction)?;
    h.compaction_groups = groups.len();
    h.compaction_files = groups.iter().map(|g| g.data_files.len()).sum();
    h.target_file_size = crate::files::WriteOptions::from_table(md)?.target_file_size as u64;
    h.small_file_threshold = compaction
        .min_file_size
        .unwrap_or(h.target_file_size / 4 * 3);

    for label in SIZE_BUCKETS
        .iter()
        .map(|(_, l)| *l)
        .chain([SIZE_BUCKET_LAST])
    {
        h.file_size_histogram.insert(label.to_string(), 0);
    }
    for e in &live.data {
        let size = e.file.file_size_in_bytes();
        h.data_file_count += 1;
        h.data_bytes += size;
        h.data_records += e.file.record_count();
        if size < h.small_file_threshold {
            h.small_file_count += 1;
        }
        *h.file_size_histogram
            .get_mut(bucket(size))
            .expect("every bucket is present") += 1;
    }
    h.small_file_ratio = ratio(h.small_file_count, h.data_file_count);

    let mut touched = std::collections::BTreeSet::new();
    for d in &live.deletes {
        h.deleted_records += d.file.record_count();
        match d.file.content_type() {
            DataContentType::EqualityDeletes => h.equality_delete_files += 1,
            _ if d.file.file_format() == DataFileFormat::Puffin => h.deletion_vectors += 1,
            _ => h.position_delete_files += 1,
        }
        if let Some(target) = crate::files::scoped_data_file(&d.file) {
            touched.insert(target);
        } else if d.file.content_type() == DataContentType::PositionDeletes {
            // A partition-scoped position delete may touch any file of its
            // partition; count the files it can apply to.
            for e in &live.data {
                if e.spec_id == d.spec_id
                    && e.file.partition() == d.file.partition()
                    && e.sequence_number <= d.sequence_number
                {
                    touched.insert(e.file.file_path().to_string());
                }
            }
        }
    }
    h.data_files_with_deletes = touched
        .iter()
        .filter(|p| live.data_file(p).is_some())
        .count() as u64;
    h.delete_vector_ratio = ratio(h.data_files_with_deletes, h.data_file_count);
    h.deleted_row_ratio = ratio(h.deleted_records, h.data_records);
    h.delete_rewrite_files = deletes::plan_for(&t, &live, &DeleteOptions::default())
        .data_files
        .len();

    if let Some(snapshot) = md.current_snapshot() {
        let list = t.manifest_list_reader(snapshot).load().await?;
        for m in list.entries() {
            h.manifest_bytes += m.manifest_length.max(0) as u64;
            match m.content {
                ManifestContentType::Data => h.data_manifests += 1,
                ManifestContentType::Deletes => h.delete_manifests += 1,
            }
        }
        h.statistics_current = md.statistics_for_snapshot(snapshot.snapshot_id()).is_some();
    }
    h.mergeable_manifests = manifests::plan_for(&t, &ManifestOptions::default())
        .await?
        .1
        .iter()
        .map(|g| g.manifests)
        .sum();

    h.streams = o.streams.iter().map(|s| stream_lag(md, s)).collect();

    match c.store.maintenance_runs(table).await {
        Ok(runs) => {
            for r in runs.iter().filter(|r| r.outcome == "DONE" && !r.dry_run) {
                let at = h.last_maintenance_ms.entry(r.kind.clone()).or_default();
                *at = (*at).max(r.started_at_ms);
            }
        }
        // The file store keeps no audit.
        Err(e) if e.kind() == ErrorKind::FeatureUnsupported => {}
        Err(e) => return Err(e),
    }

    h.recommendations = recommend(&h);
    match c.store.record_health(&h).await {
        Ok(()) => Ok(h),
        Err(e) if e.kind() == ErrorKind::FeatureUnsupported => Ok(h),
        Err(e) => Err(e),
    }
}

/// The actions that would do work now, most pressing first.
pub fn recommend(h: &TableHealth) -> Vec<Recommendation> {
    let mut out = Vec::new();
    let mut add = |action: &str, reason: String| {
        out.push(Recommendation {
            action: action.into(),
            reason,
        })
    };
    if h.compaction_groups > 0 {
        add(
            "OPTIMIZE",
            format!(
                "{} small, oversized or heavily deleted data files in {} groups \
                 ({:.0}% of files are small)",
                h.compaction_files,
                h.compaction_groups,
                h.small_file_ratio * 100.0
            ),
        );
    }
    if h.delete_rewrite_files > 0 {
        add(
            "REWRITE DELETE FILES",
            format!(
                "{} data files carry several or legacy delete files",
                h.delete_rewrite_files
            ),
        );
    }
    if h.mergeable_manifests > 0 {
        add(
            "REWRITE MANIFESTS",
            format!("{} small manifests can be merged", h.mergeable_manifests),
        );
    }
    if h.expirable_snapshots > 0 {
        add(
            "EXPIRE SNAPSHOTS",
            format!(
                "{} snapshots are outside the table's retention",
                h.expirable_snapshots
            ),
        );
    }
    if h.current_snapshot_id.is_some() && !h.statistics_current && h.data_file_count > 0 {
        add(
            "REFRESH STATISTICS",
            "the current snapshot has no NDV statistics".into(),
        );
    }
    out
}

pub(crate) fn health_json(h: &TableHealth) -> Result<String> {
    serde_json::to_string(h)
        .map_err(|e| Error::new(ErrorKind::Unexpected, format!("table health: {e}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn size_buckets() {
        assert_eq!(bucket(0), "<1MiB");
        assert_eq!(bucket((1 << 20) - 1), "<1MiB");
        assert_eq!(bucket(1 << 20), "1-8MiB");
        assert_eq!(bucket(100 << 20), "64-128MiB");
        assert_eq!(bucket((512 << 20) - 1), "256-512MiB");
        assert_eq!(bucket(512 << 20), SIZE_BUCKET_LAST);
    }

    #[test]
    fn recommendations_follow_the_planners() {
        let mut h = TableHealth {
            current_snapshot_id: Some(1),
            data_file_count: 3,
            statistics_current: true,
            ..Default::default()
        };
        assert!(recommend(&h).is_empty());
        h.expirable_snapshots = 2;
        h.mergeable_manifests = 4;
        h.compaction_groups = 1;
        h.compaction_files = 3;
        h.statistics_current = false;
        let actions: Vec<String> = recommend(&h).into_iter().map(|r| r.action).collect();
        assert_eq!(
            actions,
            [
                "OPTIMIZE",
                "REWRITE MANIFESTS",
                "EXPIRE SNAPSHOTS",
                "REFRESH STATISTICS"
            ]
        );
        // An empty table needs no statistics.
        h.data_file_count = 0;
        assert!(
            !recommend(&h)
                .iter()
                .any(|r| r.action == "REFRESH STATISTICS")
        );
    }
}
