//! Acceptance evidence: which executor process read which ranges.
//!
//! Each executor installs an [`ExecutorIdentity`] and an [`EvidenceSink`] in its
//! own session configuration. When a scan partition finishes, the executor
//! appends one JSON line naming itself, its process id, the Ballista task and
//! the ranges it read. Lines carry file paths and counts only.

use std::fs::OpenOptions;
use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;

/// The executor's own label (set once per executor process or instance).
#[derive(Debug, Clone)]
pub struct ExecutorIdentity {
    pub label: String,
}

/// Appends evidence lines to a file. Safe across threads; each line is written
/// with one `write_all` on an append-mode handle, so lines from several
/// processes do not interleave.
#[derive(Debug)]
pub struct EvidenceSink {
    path: PathBuf,
    lock: Mutex<()>,
}

impl EvidenceSink {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self {
            path: path.into(),
            lock: Mutex::new(()),
        }
    }

    pub fn record(&self, evidence: &PartitionEvidence) {
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut line = serde_json::to_vec(evidence).expect("evidence serializes");
        line.push(b'\n');
        match OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.path)
        {
            Ok(mut f) => {
                if let Err(e) = f.write_all(&line) {
                    log::warn!("could not write scan evidence: {e}");
                }
            }
            Err(e) => log::warn!("could not open scan evidence file: {e}"),
        }
    }
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq)]
pub struct PartitionEvidence {
    pub executor: String,
    pub pid: u32,
    pub task: Option<String>,
    pub table: String,
    pub snapshot_id: i64,
    pub partition: usize,
    pub partitions: usize,
    pub works: Vec<WorkEvidence>,
    pub rows: u64,
    pub batches: u64,
    pub elapsed_micros: u128,
    /// Bytes the reader fetched from storage (data and delete files).
    #[serde(default)]
    pub bytes_read: u64,
}

#[derive(
    Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq, Hash, PartialOrd, Ord,
)]
pub struct WorkEvidence {
    pub file: String,
    pub start: u64,
    pub length: u64,
    pub first_row_group: u32,
    pub row_group_count: u32,
    pub delete_files: u32,
}
