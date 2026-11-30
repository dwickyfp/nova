//! Durable write intents.
//!
//! The coordinator records each transaction before any external effect. Every
//! update is a compare-and-swap on the intent's `version`: a coordinator whose
//! copy is stale (another process advanced the transaction, for example after
//! a lease loss) gets an error and must reload, never overwrite.
//!
//! Two stores share this contract. PostgreSQL ([`IntentStore::postgres`],
//! schema `nova_engine`, NOVA-TXN-002 §5) is the durable store; the JSON-file
//! store ([`IntentStore::open`]) is for single-process tests.

use std::collections::BTreeMap;
use std::fmt;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use iceberg::{Error, ErrorKind, Result};
use serde::{Deserialize, Serialize};

/// Marker in the error of a lost compare-and-swap.
pub const STALE_INTENT: &str = "stale intent";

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
    /// Compare-and-swap version: 0 before the first write, then the stored
    /// version. Managed by the store.
    #[serde(default)]
    pub version: u64,
}

impl Intent {
    pub fn transition(&mut self, to: TxnState, note: &str) {
        self.history
            .push(format!("{:?} -> {to:?}: {note}", self.state));
        self.state = to;
    }
}

/// Where intents are kept.
#[derive(Clone)]
pub enum IntentStore {
    File(FileIntentStore),
    Postgres(PgIntentStore),
}

impl fmt::Debug for IntentStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::File(s) => f.debug_tuple("File").field(&s.dir).finish(),
            Self::Postgres(s) => f.debug_tuple("Postgres").field(&s.schema).finish(),
        }
    }
}

fn stale(txn_id: &str, expected: u64) -> Error {
    Error::new(
        ErrorKind::DataInvalid,
        format!(
            "{STALE_INTENT}: transaction {txn_id} is no longer at version {expected}; reload it"
        ),
    )
}

impl IntentStore {
    /// A JSON-file store in `dir` (single process, tests).
    pub fn open(dir: impl Into<PathBuf>) -> Result<Self> {
        Ok(Self::File(FileIntentStore::open(dir)?))
    }

    /// The PostgreSQL store, as the engine's data-only login. The schema is
    /// created by the owner login (`engine/catalog-stack/bootstrap.sh`),
    /// never by this process.
    pub async fn postgres(config: &str) -> Result<Self> {
        Ok(Self::Postgres(PgIntentStore::connect(config).await?))
    }

    /// Durably writes `intent` if the stored copy is still at
    /// `intent.version` (absent for version 0), then advances the version.
    /// Fails with [`STALE_INTENT`] otherwise.
    pub async fn put(&self, intent: &mut Intent) -> Result<()> {
        match self {
            Self::File(s) => s.put(intent),
            Self::Postgres(s) => s.put(intent).await,
        }
    }

    pub async fn get(&self, txn_id: &str) -> Result<Intent> {
        match self {
            Self::File(s) => s.get(txn_id),
            Self::Postgres(s) => s.get(txn_id).await,
        }
    }

    /// Every intent, by transaction id.
    pub async fn all(&self) -> Result<BTreeMap<String, Intent>> {
        match self {
            Self::File(s) => s.all(),
            Self::Postgres(s) => s.all().await,
        }
    }
}

/// Intents as one JSON file each, replaced atomically.
#[derive(Debug, Clone)]
pub struct FileIntentStore {
    dir: PathBuf,
}

fn io(e: std::io::Error) -> Error {
    Error::new(ErrorKind::Unexpected, format!("intent store: {e}"))
}

impl FileIntentStore {
    pub fn open(dir: impl Into<PathBuf>) -> Result<Self> {
        let dir = dir.into();
        fs::create_dir_all(&dir).map_err(io)?;
        Ok(Self { dir })
    }

    fn path(&self, txn_id: &str) -> PathBuf {
        self.dir.join(format!("{txn_id}.json"))
    }

    /// Durably replaces the intent (compare-and-swap within one process).
    fn put(&self, intent: &mut Intent) -> Result<()> {
        let stored = match fs::read(self.path(&intent.txn_id)) {
            Ok(b) => Some(
                serde_json::from_slice::<Intent>(&b)
                    .map_err(|e| Error::new(ErrorKind::DataInvalid, e.to_string()))?
                    .version,
            ),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => return Err(io(e)),
        };
        let current = intent.version;
        if stored != (current > 0).then_some(current) {
            return Err(stale(&intent.txn_id, current));
        }
        let mut next = intent.clone();
        next.version = current + 1;
        let tmp = self.dir.join(format!(".{}.tmp", intent.txn_id));
        let bytes = serde_json::to_vec_pretty(&next)
            .map_err(|e| Error::new(ErrorKind::Unexpected, e.to_string()))?;
        let mut f = File::create(&tmp).map_err(io)?;
        f.write_all(&bytes).map_err(io)?;
        f.sync_all().map_err(io)?;
        fs::rename(&tmp, self.path(&intent.txn_id)).map_err(io)?;
        sync_dir(&self.dir)?;
        intent.version = next.version;
        Ok(())
    }

    fn get(&self, txn_id: &str) -> Result<Intent> {
        let bytes = fs::read(self.path(txn_id)).map_err(io)?;
        serde_json::from_slice(&bytes)
            .map_err(|e| Error::new(ErrorKind::DataInvalid, e.to_string()))
    }

    fn all(&self) -> Result<BTreeMap<String, Intent>> {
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

/// Intents in PostgreSQL (`nova_engine.write_intents`).
#[derive(Clone)]
pub struct PgIntentStore {
    client: Arc<tokio_postgres::Client>,
    schema: String,
}

fn pg(e: tokio_postgres::Error) -> Error {
    // Database errors name the statement and constraint, never the password.
    Error::new(ErrorKind::Unexpected, format!("intent store: {e}"))
}

fn body(intent: &Intent) -> Result<serde_json::Value> {
    serde_json::to_value(intent).map_err(|e| Error::new(ErrorKind::Unexpected, e.to_string()))
}

fn parse(v: serde_json::Value, version: i64) -> Result<Intent> {
    let mut i: Intent =
        serde_json::from_value(v).map_err(|e| Error::new(ErrorKind::DataInvalid, e.to_string()))?;
    i.version =
        u64::try_from(version).map_err(|e| Error::new(ErrorKind::DataInvalid, e.to_string()))?;
    Ok(i)
}

impl PgIntentStore {
    /// Connects with a libpq-style configuration string. The connection task
    /// runs on the current Tokio runtime; a lost connection fails every later
    /// call (closed, never silently reconnected mid-transaction).
    pub async fn connect(config: &str) -> Result<Self> {
        let (client, connection) = tokio_postgres::connect(config, tokio_postgres::NoTls)
            .await
            .map_err(pg)?;
        tokio::spawn(async move {
            if let Err(e) = connection.await {
                log::warn!("intent store connection closed: {e}");
            }
        });
        Ok(Self {
            client: Arc::new(client),
            schema: "nova_engine".into(),
        })
    }

    async fn put(&self, intent: &mut Intent) -> Result<()> {
        let expected = intent.version;
        let next = expected + 1;
        let mut stored = intent.clone();
        stored.version = next;
        let json = body(&stored)?;
        let state = serde_json::to_value(intent.state)
            .ok()
            .and_then(|v| v.as_str().map(str::to_string))
            .unwrap_or_default();
        let (next_i, expected_i) = (next as i64, expected as i64);
        let n = if expected == 0 {
            self.client
                .execute(
                    &format!(
                        "INSERT INTO {}.write_intents (txn_id, table_name, operation, state, version, body) \
                         VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (txn_id) DO NOTHING",
                        self.schema
                    ),
                    &[&intent.txn_id, &intent.table, &intent.operation, &state, &next_i, &json],
                )
                .await
                .map_err(pg)?
        } else {
            self.client
                .execute(
                    &format!(
                        "UPDATE {}.write_intents SET state = $2, version = $3, body = $4, updated_at = now() \
                         WHERE txn_id = $1 AND version = $5",
                        self.schema
                    ),
                    &[&intent.txn_id, &state, &next_i, &json, &expected_i],
                )
                .await
                .map_err(pg)?
        };
        if n != 1 {
            return Err(stale(&intent.txn_id, expected));
        }
        intent.version = next;
        Ok(())
    }

    async fn get(&self, txn_id: &str) -> Result<Intent> {
        let row = self
            .client
            .query_opt(
                &format!(
                    "SELECT body, version FROM {}.write_intents WHERE txn_id = $1",
                    self.schema
                ),
                &[&txn_id],
            )
            .await
            .map_err(pg)?
            .ok_or_else(|| {
                Error::new(
                    ErrorKind::DataInvalid,
                    format!("no intent for transaction {txn_id}"),
                )
            })?;
        parse(row.get(0), row.get(1))
    }

    async fn all(&self) -> Result<BTreeMap<String, Intent>> {
        let rows = self
            .client
            .query(
                &format!(
                    "SELECT txn_id, body, version FROM {}.write_intents ORDER BY txn_id",
                    self.schema
                ),
                &[],
            )
            .await
            .map_err(pg)?;
        rows.into_iter()
            .map(|r| Ok((r.get::<_, String>(0), parse(r.get(1), r.get(2))?)))
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn intent(txn_id: &str) -> Intent {
        Intent {
            txn_id: txn_id.into(),
            table: "ns.t".into(),
            operation: "append".into(),
            state: TxnState::Open,
            base_snapshot_id: None,
            base_schema_id: 0,
            write_prefix: "file:/tmp/x".into(),
            data_files: vec![],
            delete_files: vec![],
            change_json: None,
            attempts: vec![],
            committed_snapshot_id: None,
            history: vec![],
            version: 0,
        }
    }

    #[tokio::test]
    async fn file_store_refuses_stale_copies() {
        let dir = tempfile::tempdir().unwrap();
        let store = IntentStore::open(dir.path()).unwrap();
        let mut a = intent("t1");
        store.put(&mut a).await.unwrap();
        assert_eq!(a.version, 1);
        let mut again = intent("t1");
        assert!(store.put(&mut again).await.is_err());
        let mut b = store.get("t1").await.unwrap();
        a.transition(TxnState::Committing, "fixed");
        store.put(&mut a).await.unwrap();
        b.transition(TxnState::Aborted, "stale");
        let e = store.put(&mut b).await.unwrap_err();
        assert!(e.to_string().contains(STALE_INTENT), "{e}");
        assert_eq!(b.version, 1);
        let stored = store.get("t1").await.unwrap();
        assert_eq!((stored.state, stored.version), (TxnState::Committing, 2));
        assert_eq!(store.all().await.unwrap().len(), 1);
    }
}
