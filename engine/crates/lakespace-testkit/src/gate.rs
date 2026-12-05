//! G2-lite checks over executor evidence and serialized plans.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::Mutex;

use lakespace_iceberg::PayloadObserver;
use lakespace_iceberg::evidence::{PartitionEvidence, WorkEvidence};

/// Evidence lines appended to `path` after byte `offset`.
pub fn evidence_since(path: &Path, offset: u64) -> Vec<PartitionEvidence> {
    let Ok(bytes) = std::fs::read(path) else {
        return Vec::new();
    };
    let tail = &bytes[(offset as usize).min(bytes.len())..];
    String::from_utf8_lossy(tail)
        .lines()
        .filter(|l| !l.is_empty())
        .map(|l| serde_json::from_str(l).expect("evidence line"))
        .collect()
}

pub fn file_len(path: &Path) -> u64 {
    std::fs::metadata(path).map(|m| m.len()).unwrap_or(0)
}

/// How one query's scan was distributed.
#[derive(Debug, Clone, serde::Serialize)]
pub struct Distribution {
    pub partitions: usize,
    pub executors: BTreeSet<String>,
    pub pids: BTreeSet<u32>,
    pub partitions_by_executor: BTreeMap<String, Vec<usize>>,
    pub rows_by_executor: BTreeMap<String, u64>,
    pub ranges: usize,
    pub row_groups: u64,
    pub rows: u64,
    /// Every partition ran exactly once and every planned range was read exactly once.
    pub exactly_once: bool,
}

/// Summarises the scan evidence of one query (one table and snapshot).
pub fn distribution(evidence: &[PartitionEvidence], table: &str, snapshot_id: i64) -> Distribution {
    let mine: Vec<_> = evidence
        .iter()
        .filter(|e| e.table.ends_with(table) && e.snapshot_id == snapshot_id)
        .collect();
    let partitions = mine.first().map(|e| e.partitions).unwrap_or(0);
    let mut seen_partitions = BTreeMap::<usize, usize>::new();
    let mut seen_ranges = BTreeMap::<&WorkEvidence, usize>::new();
    let mut d = Distribution {
        partitions,
        executors: BTreeSet::new(),
        pids: BTreeSet::new(),
        partitions_by_executor: BTreeMap::new(),
        rows_by_executor: BTreeMap::new(),
        ranges: 0,
        row_groups: 0,
        rows: 0,
        exactly_once: false,
    };
    for e in &mine {
        d.executors.insert(e.executor.clone());
        d.pids.insert(e.pid);
        d.partitions_by_executor
            .entry(e.executor.clone())
            .or_default()
            .push(e.partition);
        *d.rows_by_executor.entry(e.executor.clone()).or_default() += e.rows;
        *seen_partitions.entry(e.partition).or_default() += 1;
        d.rows += e.rows;
        for w in &e.works {
            *seen_ranges.entry(w).or_default() += 1;
            d.ranges += 1;
            d.row_groups += u64::from(w.row_group_count);
        }
    }
    for v in d.partitions_by_executor.values_mut() {
        v.sort();
    }
    // Ranges of one file must not overlap: each byte range is owned once.
    let mut by_file = BTreeMap::<&str, Vec<(u64, u64)>>::new();
    for w in seen_ranges.keys() {
        by_file
            .entry(w.file.as_str())
            .or_default()
            .push((w.start, w.start + w.length));
    }
    let disjoint = by_file.values_mut().all(|r| {
        r.sort();
        r.windows(2).all(|w| w[0].1 <= w[1].0)
    });
    d.exactly_once = partitions > 0
        && seen_partitions.len() == partitions
        && seen_partitions.values().all(|&n| n == 1)
        && seen_ranges.values().all(|&n| n == 1)
        && disjoint;
    d
}

/// Records every codec payload, for secret scans.
#[derive(Default)]
pub struct Capture {
    pub payloads: Mutex<Vec<(&'static str, Vec<u8>)>>,
}

impl PayloadObserver for Capture {
    fn observe(&self, kind: &'static str, bytes: &[u8]) {
        self.payloads.lock().unwrap().push((kind, bytes.to_vec()));
    }
}

/// True when `needle` occurs in `haystack`.
pub fn contains(haystack: &[u8], needle: &str) -> bool {
    let n = needle.as_bytes();
    !n.is_empty() && haystack.windows(n.len()).any(|w| w == n)
}
