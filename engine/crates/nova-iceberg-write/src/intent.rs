//! Durable write intents.
//!
//! The coordinator records each transaction before any external effect: the
//! intent is written to a temporary file, fsynced, renamed into place and the
//! directory fsynced. In Nova the store is PostgreSQL (`nova_meta`); this
//! JSON-file store has the same contract until the PostgreSQL store (M2).

use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};

use iceberg::{Error, ErrorKind, Result};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum TxnState {
    /// Files may be written under the transaction prefix.
    Open,
    /// The file set is fixed; commit attempts may be in flight.
    Committing,
    /// An attempt's outcome is unknown and must be reconciled.
    Unknown,
    /// A snapshot carrying the transaction id is on `main`.
    Committed,
    /// Committed and orphans removed.
    Done,
    /// Will never commit; files removed.
    Aborted,
}

/// One commit attempt: the snapshot it proposed on top of `parent`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Attempt {
    pub number: u32,
    pub snapshot_id: i64,
    pub parent_snapshot_id: Option<i64>,
    /// Manifests and manifest list written for this attempt.
    pub metadata_files: Vec<String>,
    pub outcome: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Intent {
    pub txn_id: String,
    pub table: String,
    pub operation: String,
    pub state: TxnState,
    pub base_snapshot_id: Option<i64>,
    pub base_schema_id: i32,
    /// Every data, delete and fragment file of this transaction lives here.
    pub write_prefix: String,
    /// Fixed at COMMITTING: the data files the commit adds (paths).
    pub data_files: Vec<String>,
    /// Fixed at COMMITTING: the delete files the commit adds (paths).
    pub delete_files: Vec<String>,
    /// Fixed at COMMITTING: the change as JSON, so recovery can resume.
    #[serde(default)]
    pub change_json: Option<String>,
    pub attempts: Vec<Attempt>,
    pub committed_snapshot_id: Option<i64>,
    pub history: Vec<String>,
}

impl Intent {
    pub fn transition(&mut self, to: TxnState, note: &str) {
        self.history
            .push(format!("{:?} -> {to:?}: {note}", self.state));
        self.state = to;
    }
}

/// Intents as one JSON file each, replaced atomically.
#[derive(Debug, Clone)]
pub struct IntentStore {
    dir: PathBuf,
}

fn io(e: std::io::Error) -> Error {
    Error::new(ErrorKind::Unexpected, format!("intent store: {e}"))
}

impl IntentStore {
    pub fn open(dir: impl Into<PathBuf>) -> Result<Self> {
        let dir = dir.into();
        fs::create_dir_all(&dir).map_err(io)?;
        Ok(Self { dir })
    }

    fn path(&self, txn_id: &str) -> PathBuf {
        self.dir.join(format!("{txn_id}.json"))
    }

    /// Durably replaces the intent.
    pub fn put(&self, intent: &Intent) -> Result<()> {
        let tmp = self.dir.join(format!(".{}.tmp", intent.txn_id));
        let bytes = serde_json::to_vec_pretty(intent)
            .map_err(|e| Error::new(ErrorKind::Unexpected, e.to_string()))?;
        let mut f = File::create(&tmp).map_err(io)?;
        f.write_all(&bytes).map_err(io)?;
        f.sync_all().map_err(io)?;
        fs::rename(&tmp, self.path(&intent.txn_id)).map_err(io)?;
        sync_dir(&self.dir)
    }

    pub fn get(&self, txn_id: &str) -> Result<Intent> {
        let bytes = fs::read(self.path(txn_id)).map_err(io)?;
        serde_json::from_slice(&bytes)
            .map_err(|e| Error::new(ErrorKind::DataInvalid, e.to_string()))
    }

    /// Every intent, by transaction id.
    pub fn all(&self) -> Result<BTreeMap<String, Intent>> {
        let mut out = BTreeMap::new();
        for entry in fs::read_dir(&self.dir).map_err(io)? {
            let p = entry.map_err(io)?.path();
            if p.extension().is_some_and(|e| e == "json")
                && let Some(stem) = p.file_stem().and_then(|s| s.to_str())
                && !stem.starts_with('.')
            {
                out.insert(stem.to_string(), self.get(stem)?);
            }
        }
        Ok(out)
    }
}

fn sync_dir(dir: &Path) -> Result<()> {
    File::open(dir).and_then(|d| d.sync_all()).map_err(io)
}
