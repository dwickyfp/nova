//! Durable write intents.
//!
//! The coordinator records each transaction before any external effect. Every
//! update is a compare-and-swap on the intent's `version`: a coordinator whose
//! copy is stale (another process advanced the transaction, for example after
//! a lease loss) gets an error and must reload, never overwrite.
//!
//! Two stores share this contract. PostgreSQL ([`IntentStore::postgres`],
//! schema `lakespace_engine`, NOVA-TXN-002 §5) is the durable store; the JSON-file
//! store ([`IntentStore::open`]) is for single-process tests.

use std::collections::BTreeMap;
use std::fmt;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

use iceberg::{Error, ErrorKind, Result};
use serde::{Deserialize, Serialize};

/// Marker in the error of a lost compare-and-swap.
pub const STALE_INTENT: &str = "stale intent";
/// Marker: another transaction holds the table's commit gate.
pub const GATE_BUSY: &str = "commit gate busy";
/// Marker: a transaction's commit outcome is unresolved; only its recovery
/// may take the table's gate.
pub const GATE_FROZEN: &str = "commit gate frozen";
/// Marker: this coordinator's lease was lost or superseded; it must not send.
pub const FENCED: &str = "fenced";
/// Default lease of a commit gate; each dispatch extends it.
pub const DEFAULT_GATE_TTL: Duration = Duration::from_secs(60);

/// A held commit gate: the epoch a coordinator must still own to dispatch.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Lease {
    pub epoch: i64,
}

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
    /// The identity loaded when the transaction began. Older intents lack this proof.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub table_uuid: Option<String>,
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

/// One audited maintenance run (`maintenance_runs`).
#[derive(Debug, Clone, PartialEq)]
pub struct MaintenanceRun {
    pub run_id: String,
    pub table: String,
    /// `EXPIRE_SNAPSHOTS`, `REMOVE_ORPHANS` or `REWRITE_DATA_FILES`.
    pub kind: String,
    pub dry_run: bool,
    /// `DONE`, `DRY_RUN`, `ABORTED` or `FAILED`.
    pub outcome: String,
    pub reason: Option<String>,
    pub stats: serde_json::Value,
    pub started_at_ms: i64,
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

    /// Unfinished intents (not DONE or ABORTED) last updated at least
    /// `older_than` ago, oldest first: the recovery sweep's input.
    pub async fn unfinished(&self, older_than: Duration) -> Result<Vec<Intent>> {
        match self {
            Self::File(s) => s.unfinished(older_than),
            Self::Postgres(s) => s.unfinished(older_than).await,
        }
    }

    /// Clears every unresolved dispatch whose transaction is DONE or
    /// ABORTED, returning `(table, txn_id)` of each. The file store has no
    /// gates.
    pub async fn unfreeze_terminal(&self) -> Result<Vec<(String, String)>> {
        match self {
            Self::File(_) => Ok(vec![]),
            Self::Postgres(s) => s.unfreeze_terminal().await,
        }
    }

    /// Releases a dead dispatch only after its exact intent has a terminal record.
    pub(crate) async fn release_terminal(&self, table: &str, txn_id: &str) -> Result<()> {
        if let Self::Postgres(s) = self {
            let sql = format!(
                "UPDATE {schema}.mutation_gates g
                 SET dispatching_txn = NULL, lease_until = now(), updated_at = now()
                 WHERE table_name = $1 AND holder_txn = $2
                   AND (dispatching_txn = $2 OR dispatching_txn IS NULL)
                   AND EXISTS (SELECT 1 FROM {schema}.write_intents w
                               WHERE w.txn_id = $2 AND w.table_name = $1
                                 AND w.state IN ('DONE', 'ABORTED'))",
                schema = s.schema,
            );
            s.client
                .get()
                .await
                .map_err(unavailable)?
                .execute(&sql, &[&table, &txn_id])
                .await
                .map_err(pg)?;
        }
        Ok(())
    }

    /// The transaction a request's idempotency key maps to, if any.
    pub async fn idempotent_txn(&self, key: &str) -> Result<Option<String>> {
        match self {
            Self::Postgres(s) => s.idempotent_txn(key).await,
            Self::File(_) => Err(idempotency_unsupported()),
        }
    }

    /// Maps `key` to `txn_id` unless it already maps to another transaction,
    /// which is returned. The intent must exist.
    pub async fn claim_idempotency(&self, key: &str, txn_id: &str) -> Result<Option<String>> {
        match self {
            Self::Postgres(s) => s.claim_idempotency(key, txn_id).await,
            Self::File(_) => Err(idempotency_unsupported()),
        }
    }

    /// Reader snapshot pins in the same database. Only the PostgreSQL store
    /// can protect a snapshot from expiry; the file store refuses.
    pub fn snapshot_pins(&self) -> Result<crate::pins::SnapshotPins> {
        match self {
            Self::Postgres(s) => Ok(crate::pins::SnapshotPins::new(
                s.client.clone(),
                s.schema.clone(),
            )),
            Self::File(_) => Err(Error::new(
                ErrorKind::FeatureUnsupported,
                "snapshot pins need the PostgreSQL store",
            )),
        }
    }

    /// Appends one maintenance run to the audit (PostgreSQL store only;
    /// maintenance refuses to run unaudited).
    pub async fn record_maintenance(&self, run: &MaintenanceRun) -> Result<()> {
        match self {
            Self::Postgres(s) => {
                let stats = run.stats.to_string();
                s.client
                    .get()
                    .await
                    .map_err(unavailable)?
                    .execute(
                        &format!(
                            "INSERT INTO {}.maintenance_runs (run_id, table_name, kind, dry_run, \
                               outcome, reason, stats, started_at) \
                             VALUES ($1, $2, $3, $4, $5, $6, ($7::text)::jsonb, \
                               to_timestamp($8::float8 / 1000))",
                            s.schema
                        ),
                        &[
                            &run.run_id,
                            &run.table,
                            &run.kind,
                            &run.dry_run,
                            &run.outcome,
                            &run.reason,
                            &stats,
                            &(run.started_at_ms as f64),
                        ],
                    )
                    .await
                    .map_err(pg)?;
                Ok(())
            }
            Self::File(_) => Err(Error::new(
                ErrorKind::FeatureUnsupported,
                "table maintenance needs the PostgreSQL store (its audit)",
            )),
        }
    }

    /// The audited maintenance runs of `table`, newest first.
    pub async fn maintenance_runs(&self, table: &str) -> Result<Vec<MaintenanceRun>> {
        match self {
            Self::Postgres(s) => {
                let rows = s
                    .client
                    .get()
                    .await
                    .map_err(unavailable)?
                    .query(
                        &format!(
                            "SELECT run_id, table_name, kind, dry_run, outcome, reason, \
                               stats::text, (extract(epoch FROM started_at) * 1000)::float8 \
                             FROM {}.maintenance_runs WHERE table_name = $1 \
                             ORDER BY started_at DESC, run_id DESC",
                            s.schema
                        ),
                        &[&table],
                    )
                    .await
                    .map_err(pg)?;
                rows.iter()
                    .map(|r| {
                        let stats: String = r.get(6);
                        Ok(MaintenanceRun {
                            run_id: r.get(0),
                            table: r.get(1),
                            kind: r.get(2),
                            dry_run: r.get(3),
                            outcome: r.get(4),
                            reason: r.get(5),
                            stats: serde_json::from_str(&stats).map_err(|e| {
                                Error::new(
                                    ErrorKind::DataInvalid,
                                    format!("maintenance stats: {e}"),
                                )
                            })?,
                            started_at_ms: r.get::<_, f64>(7) as i64,
                        })
                    })
                    .collect()
            }
            Self::File(_) => Ok(vec![]),
        }
    }

    /// Appends one table health collection to the history (PostgreSQL
    /// store only).
    pub async fn record_health(&self, h: &crate::health::TableHealth) -> Result<()> {
        match self {
            Self::Postgres(s) => {
                let health = crate::health::health_json(h)?;
                s.client.get().await.map_err(unavailable)?
                    .execute(
                        &format!(
                            "INSERT INTO {}.table_health (table_name, collected_at, snapshot_id, \
                               recommended_action, health) \
                             VALUES ($1, to_timestamp($2::float8 / 1000), $3, $4, ($5::text)::jsonb)",
                            s.schema
                        ),
                        &[
                            &h.table,
                            &(h.collected_at_ms as f64),
                            &h.current_snapshot_id,
                            &h.recommended_action(),
                            &health,
                        ],
                    )
                    .await
                    .map_err(pg)?;
                Ok(())
            }
            Self::File(_) => Err(Error::new(
                ErrorKind::FeatureUnsupported,
                "the table health history needs the PostgreSQL store",
            )),
        }
    }

    /// The last `limit` health collections of `table`, newest first.
    pub async fn health_history(
        &self,
        table: &str,
        limit: i64,
    ) -> Result<Vec<crate::health::TableHealth>> {
        match self {
            Self::Postgres(s) => {
                let rows = s
                    .client
                    .get()
                    .await
                    .map_err(unavailable)?
                    .query(
                        &format!(
                            "SELECT health::text FROM {}.table_health WHERE table_name = $1 \
                             ORDER BY collected_at DESC, id DESC LIMIT $2",
                            s.schema
                        ),
                        &[&table, &limit],
                    )
                    .await
                    .map_err(pg)?;
                rows.iter()
                    .map(|r| {
                        serde_json::from_str(r.get::<_, &str>(0)).map_err(|e| {
                            Error::new(ErrorKind::DataInvalid, format!("table health: {e}"))
                        })
                    })
                    .collect()
            }
            Self::File(_) => Ok(vec![]),
        }
    }

    /// Sets the commit-gate lease (PostgreSQL store).
    pub fn with_gate_ttl(self, ttl: Duration) -> Self {
        match self {
            Self::Postgres(mut s) => {
                s.gate_ttl = ttl;
                Self::Postgres(s)
            }
            other => other,
        }
    }

    /// Takes `table`'s commit gate for `txn_id` with a new epoch. Fails with
    /// [`GATE_BUSY`] while another lease is valid and with [`GATE_FROZEN`]
    /// while another transaction's dispatch is unresolved. The file store
    /// (one process) has no gate.
    pub async fn acquire_gate(&self, table: &str, txn_id: &str) -> Result<Lease> {
        match self {
            Self::File(_) => Ok(Lease { epoch: 0 }),
            Self::Postgres(s) => s.acquire_gate(table, txn_id).await,
        }
    }

    /// Records that `txn_id` is about to send a catalog commit, if `lease` is
    /// still current and valid (extending it); fails with [`FENCED`] otherwise.
    pub async fn dispatch(&self, table: &str, txn_id: &str, lease: Lease) -> Result<()> {
        match self {
            Self::File(_) => Ok(()),
            Self::Postgres(s) => s.dispatch(table, txn_id, lease).await,
        }
    }

    /// Clears the dispatch once its outcome is known.
    pub async fn resolve(&self, table: &str, txn_id: &str, lease: Lease) -> Result<()> {
        match self {
            Self::File(_) => Ok(()),
            Self::Postgres(s) => s.resolve(table, txn_id, lease).await,
        }
    }

    /// Ends the lease early. An unresolved dispatch keeps the gate frozen.
    pub async fn release(&self, table: &str, lease: Lease) -> Result<()> {
        match self {
            Self::File(_) => Ok(()),
            Self::Postgres(s) => s.release(table, lease).await,
        }
    }
}

/// Intents as one JSON file each, replaced atomically.
#[derive(Debug, Clone)]
pub struct FileIntentStore {
    dir: PathBuf,
}

fn idempotency_unsupported() -> Error {
    Error::new(
        ErrorKind::FeatureUnsupported,
        "request idempotency needs the PostgreSQL store",
    )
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

    /// Age comes from the file's modification time.
    fn unfinished(&self, older_than: Duration) -> Result<Vec<Intent>> {
        let now = std::time::SystemTime::now();
        let mut out: Vec<(std::time::SystemTime, Intent)> = Vec::new();
        for (id, intent) in self.all()? {
            if matches!(intent.state, TxnState::Done | TxnState::Aborted) {
                continue;
            }
            let modified = fs::metadata(self.path(&id))
                .and_then(|m| m.modified())
                .map_err(io)?;
            if now.duration_since(modified).unwrap_or_default() >= older_than {
                out.push((modified, intent));
            }
        }
        out.sort_by_key(|(m, _)| *m);
        Ok(out.into_iter().map(|(_, i)| i).collect())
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

/// Intents in PostgreSQL (`lakespace_engine.write_intents`).
#[derive(Clone)]
pub struct PgIntentStore {
    client: crate::pg_connection::PgConnection,
    schema: String,
    gate_ttl: Duration,
}

fn pg(e: tokio_postgres::Error) -> Error {
    // Database errors name the statement and constraint, never the password.
    Error::new(ErrorKind::Unexpected, format!("intent store: {e}"))
}

fn unavailable(e: crate::pg_connection::Unavailable) -> Error {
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
    /// runs on the current Tokio runtime. A statement running when the
    /// connection closes fails and is never replayed; the next statement
    /// dials again ([`PgConnection`](crate::pg_connection::PgConnection)).
    pub async fn connect(config: &str) -> Result<Self> {
        let client = crate::pg_connection::PgConnection::connect(config, "intent store")
            .await
            .map_err(pg)?;
        Ok(Self {
            client,
            schema: "lakespace_engine".into(),
            gate_ttl: DEFAULT_GATE_TTL,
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
            self.client.get().await.map_err(unavailable)?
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
            self.client.get().await.map_err(unavailable)?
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
            .get()
            .await
            .map_err(unavailable)?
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
            .get()
            .await
            .map_err(unavailable)?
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

impl PgIntentStore {
    async fn unfinished(&self, older_than: Duration) -> Result<Vec<Intent>> {
        let rows = self
            .client
            .get()
            .await
            .map_err(unavailable)?
            .query(
                &format!(
                    "SELECT body, version FROM {}.write_intents \
                     WHERE state NOT IN ('DONE', 'ABORTED') \
                       AND updated_at <= now() - make_interval(secs => $1) \
                     ORDER BY updated_at",
                    self.schema
                ),
                &[&older_than.as_secs_f64()],
            )
            .await
            .map_err(pg)?;
        rows.into_iter()
            .map(|r| parse(r.get(0), r.get(1)))
            .collect()
    }

    async fn unfreeze_terminal(&self) -> Result<Vec<(String, String)>> {
        let rows = self
            .client
            .get()
            .await
            .map_err(unavailable)?
            .query(
                &format!(
                    "UPDATE {s}.mutation_gates g SET dispatching_txn = NULL, updated_at = now() \
                     FROM {s}.write_intents w \
                     WHERE w.txn_id = g.dispatching_txn AND w.state IN ('DONE', 'ABORTED') \
                     RETURNING g.table_name, w.txn_id",
                    s = self.schema
                ),
                &[],
            )
            .await
            .map_err(pg)?;
        Ok(rows.into_iter().map(|r| (r.get(0), r.get(1))).collect())
    }

    async fn idempotent_txn(&self, key: &str) -> Result<Option<String>> {
        let row = self
            .client
            .get()
            .await
            .map_err(unavailable)?
            .query_opt(
                &format!(
                    "SELECT txn_id FROM {}.request_idempotency WHERE idempotency_key = $1",
                    self.schema
                ),
                &[&key],
            )
            .await
            .map_err(pg)?;
        Ok(row.map(|r| r.get(0)))
    }

    async fn claim_idempotency(&self, key: &str, txn_id: &str) -> Result<Option<String>> {
        let claimed = self
            .client
            .get()
            .await
            .map_err(unavailable)?
            .execute(
                &format!(
                    "INSERT INTO {}.request_idempotency (idempotency_key, txn_id) VALUES ($1, $2) \
                     ON CONFLICT (idempotency_key) DO NOTHING",
                    self.schema
                ),
                &[&key, &txn_id],
            )
            .await
            .map_err(pg)?;
        if claimed == 1 {
            return Ok(None);
        }
        match self.idempotent_txn(key).await? {
            Some(other) if other != txn_id => Ok(Some(other)),
            _ => Ok(None),
        }
    }

    fn ttl(&self) -> f64 {
        self.gate_ttl.as_secs_f64()
    }

    async fn acquire_gate(&self, table: &str, txn_id: &str) -> Result<Lease> {
        let g = format!("{}.mutation_gates", self.schema);
        let row = self
            .client
            .get()
            .await
            .map_err(unavailable)?
            .query_opt(
                &format!(
                    "INSERT INTO {g} AS g (table_name, holder_txn, epoch, lease_until) \
                     VALUES ($1, $2, 1, now() + make_interval(secs => $3)) \
                     ON CONFLICT (table_name) DO UPDATE SET holder_txn = EXCLUDED.holder_txn, \
                       epoch = g.epoch + 1, lease_until = EXCLUDED.lease_until, updated_at = now() \
                     WHERE g.lease_until < now() \
                       AND (g.dispatching_txn IS NULL OR g.dispatching_txn = EXCLUDED.holder_txn) \
                     RETURNING epoch"
                ),
                &[&table, &txn_id, &self.ttl()],
            )
            .await
            .map_err(pg)?;
        if let Some(r) = row {
            return Ok(Lease { epoch: r.get(0) });
        }
        let held = self
            .client.get().await.map_err(unavailable)?
            .query_opt(
                &format!(
                    "SELECT holder_txn, dispatching_txn, lease_until > now() FROM {g} WHERE table_name = $1"
                ),
                &[&table],
            )
            .await
            .map_err(pg)?;
        let (holder, dispatching, valid): (String, Option<String>, bool) = held
            .map(|r| (r.get(0), r.get(1), r.get(2)))
            .unwrap_or_default();
        Err(Error::new(
            ErrorKind::DataInvalid,
            match dispatching {
                // The lease ran out with a dispatch unresolved: only recovery may go.
                Some(d) if d != txn_id && !valid => format!(
                    "{GATE_FROZEN}: {table} has an unresolved commit of transaction {d}; recover it first"
                ),
                _ => format!("{GATE_BUSY}: transaction {holder} is committing to {table}"),
            },
        ))
    }

    async fn dispatch(&self, table: &str, txn_id: &str, lease: Lease) -> Result<()> {
        let n = self
            .client.get().await.map_err(unavailable)?
            .execute(
                &format!(
                    "UPDATE {}.mutation_gates SET dispatching_txn = $2, \
                       lease_until = now() + make_interval(secs => $4), updated_at = now() \
                     WHERE table_name = $1 AND holder_txn = $2 AND epoch = $3 AND lease_until > now()",
                    self.schema
                ),
                &[&table, &txn_id, &lease.epoch, &self.ttl()],
            )
            .await
            .map_err(pg)?;
        if n == 1 {
            Ok(())
        } else {
            Err(Error::new(
                ErrorKind::DataInvalid,
                format!(
                    "{FENCED}: transaction {txn_id} lost the commit gate of {table} (epoch {}); not sending",
                    lease.epoch
                ),
            ))
        }
    }

    async fn resolve(&self, table: &str, txn_id: &str, lease: Lease) -> Result<()> {
        let n = self
            .client
            .get()
            .await
            .map_err(unavailable)?
            .execute(
                &format!(
                    "UPDATE {}.mutation_gates SET dispatching_txn = NULL, \
                       lease_until = now() + make_interval(secs => $4), updated_at = now() \
                     WHERE table_name = $1 AND dispatching_txn = $2 AND epoch = $3",
                    self.schema
                ),
                &[&table, &txn_id, &lease.epoch, &self.ttl()],
            )
            .await
            .map_err(pg)?;
        if n == 1 {
            Ok(())
        } else {
            Err(Error::new(
                ErrorKind::DataInvalid,
                format!("{FENCED}: transaction {txn_id} no longer owns the dispatch on {table}"),
            ))
        }
    }

    async fn release(&self, table: &str, lease: Lease) -> Result<()> {
        self.client
            .get()
            .await
            .map_err(unavailable)?
            .execute(
                &format!(
                    "UPDATE {}.mutation_gates SET lease_until = now(), updated_at = now() \
                     WHERE table_name = $1 AND epoch = $2 AND dispatching_txn IS NULL",
                    self.schema
                ),
                &[&table, &lease.epoch],
            )
            .await
            .map_err(pg)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn intent(txn_id: &str) -> Intent {
        Intent {
            table_uuid: None,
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
