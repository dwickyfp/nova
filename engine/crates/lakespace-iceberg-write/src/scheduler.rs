//! Durable maintenance scheduler (M4-003).
//!
//! Maintenance jobs live in PostgreSQL (`maintenance_jobs`), so they survive
//! restarts and are shared by every scheduler process:
//!
//! - **Deduplication.** A job has a key (by default its kind and table). While
//!   a job with that key is pending, leased or on hold, enqueuing the same
//!   key returns the open job instead of a second one.
//! - **Compute-pool quotas.** Every job belongs to a pool, and a pool caps
//!   how many of its jobs hold a lease at once. Claims of one pool serialize
//!   on the pool's row, so the cap holds across processes.
//! - **One job per table.** A table has at most one leased job (a unique
//!   index), so two maintenance jobs never rewrite the same table together.
//! - **Fenced leases.** A claim leases one job to one worker for a TTL and
//!   advances the job's fence. The worker heartbeats to keep the lease and
//!   finishes the job with its fence. Once a lease lapses, the next claim
//!   puts the job back in the queue (or fails it after its last attempt),
//!   and the old worker's heartbeat and finish are refused with
//!   [`JOB_FENCED`].
//! - **Retries.** A retryable failure re-queues the job after an
//!   exponential backoff with jitter, until its attempts run out. A job that
//!   needs an operator (for example an unknown commit outcome that could not
//!   be reconciled) goes to `SAFE_HOLD` and is never retried by itself.
//!
//! A job lease decides who runs maintenance. It does not fence catalog
//! commits: those stay behind the table's commit gate and the snapshot-pin
//! expiry gate, which a lapsed worker still has to pass. Each maintenance
//! operation re-plans from the table's current metadata, so running a job
//! again after a lost worker is safe.
//!
//! The scheduler holds its own connection, because a claim is a
//! multi-statement transaction.

use std::fmt;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use iceberg::{Error, ErrorKind, Result};
use serde::{Deserialize, Serialize};
use tokio::sync::Mutex;
use tokio::task::JoinHandle;
use tokio_postgres::error::SqlState;

/// This worker's lease on the job was lost or taken over; it must stop.
pub const JOB_FENCED: &str = "LAKESPACE_JOB_FENCED";
/// The job names a pool that has no quota.
pub const UNKNOWN_POOL: &str = "LAKESPACE_UNKNOWN_POOL";
/// Default job lease; a worker heartbeats every third of it.
pub const DEFAULT_LEASE_TTL: Duration = Duration::from_secs(60);
/// Default attempts of a job.
pub const DEFAULT_MAX_ATTEMPTS: i32 = 3;

/// The maintenance a job runs (the kinds of the `maintenance_runs` audit).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum JobKind {
    ExpireSnapshots,
    RemoveOrphans,
    RewriteDataFiles,
    RewriteManifests,
    RewriteDeleteFiles,
    RowTtl,
    RefreshStatistics,
}

impl JobKind {
    pub const ALL: [JobKind; 7] = [
        Self::ExpireSnapshots,
        Self::RemoveOrphans,
        Self::RewriteDataFiles,
        Self::RewriteManifests,
        Self::RewriteDeleteFiles,
        Self::RowTtl,
        Self::RefreshStatistics,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::ExpireSnapshots => "EXPIRE_SNAPSHOTS",
            Self::RemoveOrphans => "REMOVE_ORPHANS",
            Self::RewriteDataFiles => "REWRITE_DATA_FILES",
            Self::RewriteManifests => "REWRITE_MANIFESTS",
            Self::RewriteDeleteFiles => "REWRITE_DELETE_FILES",
            Self::RowTtl => "ROW_TTL",
            Self::RefreshStatistics => "REFRESH_STATISTICS",
        }
    }

    pub fn parse(s: &str) -> Result<Self> {
        Self::ALL
            .into_iter()
            .find(|k| k.as_str() == s)
            .ok_or_else(|| invalid(format!("unknown maintenance job kind {s}")))
    }
}

impl fmt::Display for JobKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum JobState {
    Pending,
    Leased,
    Succeeded,
    Skipped,
    Failed,
    Cancelled,
    SafeHold,
}

impl JobState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "PENDING",
            Self::Leased => "LEASED",
            Self::Succeeded => "SUCCEEDED",
            Self::Skipped => "SKIPPED",
            Self::Failed => "FAILED",
            Self::Cancelled => "CANCELLED",
            Self::SafeHold => "SAFE_HOLD",
        }
    }

    pub fn parse(s: &str) -> Result<Self> {
        [
            Self::Pending,
            Self::Leased,
            Self::Succeeded,
            Self::Skipped,
            Self::Failed,
            Self::Cancelled,
            Self::SafeHold,
        ]
        .into_iter()
        .find(|k| k.as_str() == s)
        .ok_or_else(|| invalid(format!("unknown maintenance job state {s}")))
    }

    /// No further attempt will run.
    pub fn is_terminal(self) -> bool {
        matches!(
            self,
            Self::Succeeded | Self::Skipped | Self::Failed | Self::Cancelled
        )
    }
}

/// A job to enqueue.
#[derive(Debug, Clone)]
pub struct JobSpec {
    pub table: String,
    pub kind: JobKind,
    pub pool: String,
    /// Lower runs first.
    pub priority: i32,
    /// Operation options (for example a dry run); opaque to the scheduler.
    pub params: serde_json::Value,
    /// Defaults to `<kind>:<table>`.
    pub dedup_key: Option<String>,
    pub max_attempts: i32,
    /// Do not run before this delay has passed.
    pub delay: Duration,
}

impl JobSpec {
    pub fn new(table: impl Into<String>, kind: JobKind, pool: impl Into<String>) -> Self {
        Self {
            table: table.into(),
            kind,
            pool: pool.into(),
            priority: 100,
            params: serde_json::json!({}),
            dedup_key: None,
            max_attempts: DEFAULT_MAX_ATTEMPTS,
            delay: Duration::ZERO,
        }
    }

    fn key(&self) -> String {
        self.dedup_key
            .clone()
            .unwrap_or_else(|| format!("{}:{}", self.kind, self.table))
    }
}

/// The result of [`MaintenanceScheduler::enqueue`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Enqueued {
    New(String),
    /// An open job with the same key already exists.
    Duplicate(String),
}

impl Enqueued {
    pub fn job_id(&self) -> &str {
        match self {
            Self::New(id) | Self::Duplicate(id) => id,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Job {
    pub job_id: String,
    pub table: String,
    pub kind: JobKind,
    pub pool: String,
    pub priority: i32,
    pub params: serde_json::Value,
    pub state: JobState,
    pub attempts: i32,
    pub max_attempts: i32,
    pub fence: i64,
    pub lease_owner: Option<String>,
    pub last_error: Option<String>,
    pub run_id: Option<String>,
}

/// A worker's lease on one job.
#[derive(Debug, Clone, PartialEq)]
pub struct JobLease {
    pub job: Job,
    pub owner: String,
    pub fence: i64,
}

/// How a job ended, as its runner reports it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum JobResult {
    /// The maintenance ran; `run_id` names its audit row.
    Succeeded { run_id: Option<String> },
    /// There was nothing to do (or a policy disables it).
    Skipped { reason: String },
    /// It must not run again without an operator.
    Hold { reason: String },
}

/// Runs one leased job. A runner checks [`LeaseWatch::is_fenced`] before
/// each external effect it can still avoid.
#[async_trait]
pub trait JobRunner: Send + Sync {
    async fn run(&self, job: &Job, lease: &LeaseWatch) -> Result<JobResult>;
}

/// A runner error that is worth another attempt is marked with this text;
/// any other error fails the job at once.
pub const RETRYABLE: &str = "LAKESPACE_RETRYABLE";

/// Backoff of retried jobs: `base * 2^(attempt-1)`, capped, with ±20 % jitter.
#[derive(Debug, Clone, Copy)]
pub struct Backoff {
    pub base: Duration,
    pub max: Duration,
}

impl Default for Backoff {
    fn default() -> Self {
        Self {
            base: Duration::from_secs(30),
            max: Duration::from_secs(3600),
        }
    }
}

impl Backoff {
    /// The delay before attempt `attempts + 1`, with `jitter` in [0, 1).
    pub fn delay(&self, attempts: i32, jitter: f64) -> Duration {
        let exp = u32::try_from(attempts.saturating_sub(1).clamp(0, 30)).unwrap_or(30);
        let raw = self.base.saturating_mul(1_u32 << exp).min(self.max);
        raw.mul_f64(0.8 + 0.4 * jitter.clamp(0.0, 1.0))
    }
}

fn invalid(msg: String) -> Error {
    Error::new(ErrorKind::DataInvalid, msg)
}

fn pg(e: tokio_postgres::Error) -> Error {
    // A row another scheduler holds past `lock_timeout`, or a statement past
    // `statement_timeout`: worth another try once the holder lets go.
    if matches!(
        e.code(),
        Some(&SqlState::LOCK_NOT_AVAILABLE) | Some(&SqlState::QUERY_CANCELED)
    ) {
        return Error::new(
            ErrorKind::Unexpected,
            "maintenance scheduler: another scheduler holds the queue; try again",
        )
        .with_retryable(true);
    }
    // Database errors name the statement and constraint, never the password.
    Error::new(ErrorKind::Unexpected, format!("maintenance scheduler: {e}"))
}

/// Limits on the scheduler's database session. A claim holds its pool's row
/// `FOR UPDATE` across several round trips, so a process that stalls inside
/// one would block every other scheduler on that pool: the server ends a
/// transaction left idle for `idle_in_transaction_session_timeout` (and with
/// it the stalled session), and a waiter gives up after `lock_timeout`
/// instead of queueing behind it.
pub const SESSION_LIMITS: &str = "SET lock_timeout = '5s'; \
     SET statement_timeout = '60s'; \
     SET idle_in_transaction_session_timeout = '30s'";

fn fenced(lease: &JobLease) -> Error {
    invalid(format!(
        "{JOB_FENCED}: {} no longer holds job {} at fence {}",
        lease.owner, lease.job.job_id, lease.fence
    ))
}

fn jitter() -> f64 {
    f64::from(uuid::Uuid::new_v4().as_bytes()[0]) / 256.0
}

const COLUMNS: &str = "job_id, table_name, kind, pool, priority, params, state, attempts, \
                       max_attempts, fence, lease_owner, last_error, run_id";

fn job(r: &tokio_postgres::Row) -> Result<Job> {
    Ok(Job {
        job_id: r.get(0),
        table: r.get(1),
        kind: JobKind::parse(r.get(2))?,
        pool: r.get(3),
        priority: r.get(4),
        params: r.get(5),
        state: JobState::parse(r.get(6))?,
        attempts: r.get(7),
        max_attempts: r.get(8),
        fence: r.get(9),
        lease_owner: r.get(10),
        last_error: r.get(11),
        run_id: r.get(12),
    })
}

/// The durable scheduler (PostgreSQL only).
pub struct MaintenanceScheduler {
    client: Mutex<tokio_postgres::Client>,
    schema: String,
    lease_ttl: Duration,
    backoff: Backoff,
    /// libpq settings the connection is made again from. Never printed.
    config: String,
    retry: std::sync::Mutex<crate::pg_connection::Backoff>,
}

impl fmt::Debug for MaintenanceScheduler {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MaintenanceScheduler")
            .field("schema", &self.schema)
            .field("lease_ttl", &self.lease_ttl)
            .finish()
    }
}

impl MaintenanceScheduler {
    /// Connects as the engine's data-only login (libpq-style configuration).
    /// The schema is created by the owner login, never by this process.
    pub async fn connect(config: &str) -> Result<Self> {
        Ok(Self {
            client: Mutex::new(Self::dial(config).await?),
            schema: "lakespace_engine".into(),
            lease_ttl: DEFAULT_LEASE_TTL,
            backoff: Backoff::default(),
            config: config.to_owned(),
            retry: std::sync::Mutex::new(Default::default()),
        })
    }

    async fn dial(config: &str) -> Result<tokio_postgres::Client> {
        let client = crate::pg_connection::dial(config, "maintenance scheduler")
            .await
            .map_err(pg)?;
        client.batch_execute(SESSION_LIMITS).await.map_err(pg)?;
        Ok(client)
    }

    /// The connection, made again first when the engine database closed it.
    /// A failed reconnect is not tried again until its backoff passes.
    async fn client(&self) -> Result<tokio::sync::MutexGuard<'_, tokio_postgres::Client>> {
        let mut client = self.client.lock().await;
        if !client.is_closed() {
            return Ok(client);
        }
        let ready = self
            .retry
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .ready(std::time::Instant::now());
        if !ready {
            return Err(Error::new(
                ErrorKind::Unexpected,
                format!(
                    "maintenance scheduler: {}",
                    crate::pg_connection::Unavailable::Waiting
                ),
            ));
        }
        match Self::dial(&self.config).await {
            Ok(fresh) => {
                *client = fresh;
                self.retry.lock().unwrap_or_else(|e| e.into_inner()).reset();
                Ok(client)
            }
            Err(e) => {
                self.retry
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .failed(std::time::Instant::now());
                Err(e)
            }
        }
    }

    pub fn with_lease_ttl(mut self, ttl: Duration) -> Self {
        self.lease_ttl = ttl;
        self
    }

    pub fn with_backoff(mut self, backoff: Backoff) -> Self {
        self.backoff = backoff;
        self
    }

    pub fn lease_ttl(&self) -> Duration {
        self.lease_ttl
    }

    /// Creates or changes a pool's quota: how many of its jobs may hold a
    /// lease at once (0 pauses the pool).
    ///
    /// A quota that already has this value is left alone without taking its
    /// row lock, so a process restarting with the same quota never waits on
    /// a claim in progress. A change waits at most the session's
    /// `lock_timeout` ([`SESSION_LIMITS`]) and then fails as retryable.
    pub async fn set_pool(&self, pool: &str, max_running: i32) -> Result<()> {
        let s = &self.schema;
        let c = self.client().await?;
        let current: Option<i32> = c
            .query_opt(
                &format!("SELECT max_running FROM {s}.maintenance_pools WHERE pool = $1"),
                &[&pool],
            )
            .await
            .map_err(pg)?
            .map(|r| r.get(0));
        if current == Some(max_running) {
            return Ok(());
        }
        c.execute(
            &format!(
                "INSERT INTO {s}.maintenance_pools (pool, max_running) VALUES ($1, $2) \
                     ON CONFLICT (pool) DO UPDATE SET max_running = EXCLUDED.max_running, \
                       updated_at = now()"
            ),
            &[&pool, &max_running],
        )
        .await
        .map_err(pg)?;
        Ok(())
    }

    /// Adds a job, unless an open job with the same key exists.
    pub async fn enqueue(&self, spec: &JobSpec) -> Result<Enqueued> {
        if spec.max_attempts < 1 {
            return Err(invalid("a job needs at least one attempt".into()));
        }
        let s = &self.schema;
        let key = spec.key();
        let job_id = uuid::Uuid::now_v7().to_string();
        let delay = spec.delay.as_secs_f64();
        let c = self.client().await?;
        // A concurrent finish can close the open job between the two
        // statements; then the insert is tried again.
        for _ in 0..3 {
            let inserted = c
                .query_opt(
                    &format!(
                        "INSERT INTO {s}.maintenance_jobs (job_id, table_name, kind, dedup_key, \
                           pool, priority, params, state, max_attempts, not_before) \
                         VALUES ($1, $2, $3, $4, $5, $6, $7, 'PENDING', $8, \
                           now() + make_interval(secs => $9)) \
                         ON CONFLICT (dedup_key) WHERE state IN ('PENDING', 'LEASED', 'SAFE_HOLD') \
                         DO NOTHING RETURNING job_id"
                    ),
                    &[
                        &job_id,
                        &spec.table,
                        &spec.kind.as_str(),
                        &key,
                        &spec.pool,
                        &spec.priority,
                        &spec.params,
                        &spec.max_attempts,
                        &delay,
                    ],
                )
                .await
                .map_err(|e| {
                    if e.code() == Some(&SqlState::FOREIGN_KEY_VIOLATION) {
                        invalid(format!("{UNKNOWN_POOL}: pool {} has no quota", spec.pool))
                    } else {
                        pg(e)
                    }
                })?;
            if inserted.is_some() {
                return Ok(Enqueued::New(job_id));
            }
            let open = c
                .query_opt(
                    &format!(
                        "SELECT job_id FROM {s}.maintenance_jobs WHERE dedup_key = $1 \
                         AND state IN ('PENDING', 'LEASED', 'SAFE_HOLD')"
                    ),
                    &[&key],
                )
                .await
                .map_err(pg)?;
            if let Some(r) = open {
                return Ok(Enqueued::Duplicate(r.get(0)));
            }
        }
        Err(Error::new(
            ErrorKind::Unexpected,
            format!("job key {key} kept changing; try again"),
        ))
    }

    /// Leases the next ready job of `pool` to `owner`, if the pool has room
    /// and a ready job's table has no leased job. Lapsed leases are put back
    /// in the queue first (or failed, after their last attempt). The lease
    /// runs a full TTL from when it is granted, however long the claim
    /// waited for the pool or swept lapsed leases.
    pub async fn claim(&self, pool: &str, owner: &str) -> Result<Option<JobLease>> {
        let s = &self.schema;
        let ttl = self.lease_ttl.as_secs_f64();
        let mut c = self.client().await?;
        // A job of another pool can take a table's lease between the
        // candidate read and the update; that claim is then tried again.
        for _ in 0..5 {
            let tx = c.transaction().await.map_err(pg)?;
            let max: i32 = tx
                .query_opt(
                    &format!(
                        "SELECT max_running FROM {s}.maintenance_pools WHERE pool = $1 FOR UPDATE"
                    ),
                    &[&pool],
                )
                .await
                .map_err(pg)?
                .ok_or_else(|| invalid(format!("{UNKNOWN_POOL}: pool {pool} has no quota")))?
                .get(0);
            tx.execute(
                &format!(
                    "UPDATE {s}.maintenance_jobs SET \
                       state = CASE WHEN attempts >= max_attempts THEN 'FAILED' ELSE 'PENDING' END, \
                       lease_owner = NULL, lease_until = NULL, not_before = now(), \
                       last_error = 'lease of ' || lease_owner || ' expired (worker lost)', \
                       updated_at = now() \
                     WHERE state = 'LEASED' AND lease_until < now()"
                ),
                &[],
            )
            .await
            .map_err(pg)?;
            let running: i64 = tx
                .query_one(
                    &format!(
                        "SELECT count(*) FROM {s}.maintenance_jobs \
                         WHERE pool = $1 AND state = 'LEASED'"
                    ),
                    &[&pool],
                )
                .await
                .map_err(pg)?
                .get(0);
            if running >= i64::from(max) {
                tx.commit().await.map_err(pg)?;
                return Ok(None);
            }
            let leased = tx
                .query_opt(
                    &format!(
                        "WITH next AS ( \
                           SELECT job_id FROM {s}.maintenance_jobs j \
                           WHERE pool = $1 AND state = 'PENDING' AND not_before <= now() \
                             AND NOT EXISTS (SELECT 1 FROM {s}.maintenance_jobs l \
                               WHERE l.table_name = j.table_name AND l.state = 'LEASED') \
                           ORDER BY priority, not_before, created_at \
                           LIMIT 1 FOR UPDATE SKIP LOCKED) \
                         UPDATE {s}.maintenance_jobs j SET state = 'LEASED', \
                           attempts = attempts + 1, fence = fence + 1, lease_owner = $2, \
                           lease_until = clock_timestamp() + make_interval(secs => $3), \
                           updated_at = now() \
                         FROM next WHERE j.job_id = next.job_id \
                         RETURNING {}",
                        COLUMNS
                            .split(", ")
                            .map(|c| format!("j.{c}"))
                            .collect::<Vec<_>>()
                            .join(", ")
                    ),
                    &[&pool, &owner, &ttl],
                )
                .await;
            match leased {
                Ok(row) => {
                    tx.commit().await.map_err(pg)?;
                    return row
                        .map(|r| {
                            let job = job(&r)?;
                            Ok(JobLease {
                                owner: owner.to_string(),
                                fence: job.fence,
                                job,
                            })
                        })
                        .transpose();
                }
                Err(e) if e.code() == Some(&SqlState::UNIQUE_VIOLATION) => {
                    tx.rollback().await.map_err(pg)?;
                }
                Err(e) => return Err(pg(e)),
            }
        }
        Ok(None)
    }

    /// Extends the lease. Fails with [`JOB_FENCED`] once the lease lapsed
    /// and was put back in the queue or taken over.
    pub async fn heartbeat(&self, lease: &JobLease) -> Result<()> {
        let s = &self.schema;
        let n = self
            .client()
            .await?
            .execute(
                &format!(
                    "UPDATE {s}.maintenance_jobs SET \
                       lease_until = clock_timestamp() + make_interval(secs => $3), \
                       updated_at = now() \
                     WHERE job_id = $1 AND fence = $2 AND state = 'LEASED'"
                ),
                &[
                    &lease.job.job_id,
                    &lease.fence,
                    &self.lease_ttl.as_secs_f64(),
                ],
            )
            .await
            .map_err(pg)?;
        if n == 1 { Ok(()) } else { Err(fenced(lease)) }
    }

    /// Ends a leased job with `state`, fenced.
    async fn finish(
        &self,
        lease: &JobLease,
        state: JobState,
        error: Option<&str>,
        run_id: Option<&str>,
        delay: Duration,
    ) -> Result<()> {
        let s = &self.schema;
        let n = self
            .client()
            .await?
            .execute(
                &format!(
                    "UPDATE {s}.maintenance_jobs SET state = $3, lease_owner = NULL, \
                       lease_until = NULL, last_error = coalesce($4, last_error), \
                       run_id = coalesce($5, run_id), \
                       not_before = now() + make_interval(secs => $6), updated_at = now() \
                     WHERE job_id = $1 AND fence = $2 AND state = 'LEASED'"
                ),
                &[
                    &lease.job.job_id,
                    &lease.fence,
                    &state.as_str(),
                    &error,
                    &run_id,
                    &delay.as_secs_f64(),
                ],
            )
            .await
            .map_err(pg)?;
        if n == 1 { Ok(()) } else { Err(fenced(lease)) }
    }

    pub async fn succeed(&self, lease: &JobLease, run_id: Option<&str>) -> Result<()> {
        self.finish(lease, JobState::Succeeded, None, run_id, Duration::ZERO)
            .await
    }

    pub async fn skip(&self, lease: &JobLease, reason: &str) -> Result<()> {
        self.finish(lease, JobState::Skipped, Some(reason), None, Duration::ZERO)
            .await
    }

    /// Puts the job on hold for an operator; it is never retried by itself.
    pub async fn hold(&self, lease: &JobLease, reason: &str) -> Result<()> {
        self.finish(
            lease,
            JobState::SafeHold,
            Some(reason),
            None,
            Duration::ZERO,
        )
        .await
    }

    /// Records a failed attempt. A retryable failure with attempts left
    /// re-queues the job after the backoff; otherwise the job fails. Returns
    /// the job's new state.
    pub async fn fail(&self, lease: &JobLease, error: &str, retryable: bool) -> Result<JobState> {
        if retryable && lease.job.attempts < lease.job.max_attempts {
            let delay = self.backoff.delay(lease.job.attempts, jitter());
            self.finish(lease, JobState::Pending, Some(error), None, delay)
                .await?;
            Ok(JobState::Pending)
        } else {
            self.finish(lease, JobState::Failed, Some(error), None, Duration::ZERO)
                .await?;
            Ok(JobState::Failed)
        }
    }

    /// An operator returns a held job to the queue, with one more attempt.
    pub async fn release_hold(&self, job_id: &str) -> Result<bool> {
        let s = &self.schema;
        let n = self
            .client()
            .await?
            .execute(
                &format!(
                    "UPDATE {s}.maintenance_jobs SET state = 'PENDING', not_before = now(), \
                       max_attempts = greatest(max_attempts, attempts + 1), updated_at = now() \
                     WHERE job_id = $1 AND state = 'SAFE_HOLD'"
                ),
                &[&job_id],
            )
            .await
            .map_err(pg)?;
        Ok(n == 1)
    }

    /// Cancels a pending or held job. A leased job is not cancelled: its
    /// worker owns it until it finishes or its lease lapses.
    pub async fn cancel(&self, job_id: &str) -> Result<bool> {
        let s = &self.schema;
        let n = self
            .client()
            .await?
            .execute(
                &format!(
                    "UPDATE {s}.maintenance_jobs SET state = 'CANCELLED', updated_at = now() \
                     WHERE job_id = $1 AND state IN ('PENDING', 'SAFE_HOLD')"
                ),
                &[&job_id],
            )
            .await
            .map_err(pg)?;
        Ok(n == 1)
    }

    pub async fn job(&self, job_id: &str) -> Result<Job> {
        let s = &self.schema;
        let row = self
            .client()
            .await?
            .query_opt(
                &format!("SELECT {COLUMNS} FROM {s}.maintenance_jobs WHERE job_id = $1"),
                &[&job_id],
            )
            .await
            .map_err(pg)?
            .ok_or_else(|| invalid(format!("no maintenance job {job_id}")))?;
        job(&row)
    }

    /// A table's jobs, newest first.
    pub async fn jobs(&self, table: &str) -> Result<Vec<Job>> {
        let s = &self.schema;
        let rows = self
            .client()
            .await?
            .query(
                &format!(
                    "SELECT {COLUMNS} FROM {s}.maintenance_jobs WHERE table_name = $1 \
                     ORDER BY created_at DESC, job_id DESC"
                ),
                &[&table],
            )
            .await
            .map_err(pg)?;
        rows.iter().map(job).collect()
    }
}

/// Watches one lease while its job runs: heartbeats every third of the TTL
/// and reports when the lease was lost.
pub struct LeaseWatch {
    fenced: Arc<AtomicBool>,
    task: JoinHandle<()>,
}

impl LeaseWatch {
    fn start(scheduler: Arc<MaintenanceScheduler>, lease: JobLease) -> Self {
        let fenced = Arc::new(AtomicBool::new(false));
        let flag = fenced.clone();
        // A fixed cadence from the grant: a slow heartbeat does not push the
        // next one later, so database latency never adds up past the TTL.
        let mut every = tokio::time::interval(scheduler.lease_ttl / 3);
        every.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let task = tokio::spawn(async move {
            // The first tick is immediate; the claim just granted the lease.
            every.tick().await;
            loop {
                every.tick().await;
                match scheduler.heartbeat(&lease).await {
                    Ok(()) => {}
                    Err(e) if e.to_string().contains(JOB_FENCED) => {
                        flag.store(true, Ordering::SeqCst);
                        return;
                    }
                    // A database error is retried until the lease lapses.
                    Err(e) => log::warn!("job {} heartbeat failed: {e}", lease.job.job_id),
                }
            }
        });
        Self { fenced, task }
    }

    /// True once the lease was lost: the runner must stop before its next
    /// effect.
    pub fn is_fenced(&self) -> bool {
        self.fenced.load(Ordering::SeqCst)
    }
}

impl Drop for LeaseWatch {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// What [`run_next`] did.
#[derive(Debug, Clone, PartialEq)]
pub struct Ran {
    pub job_id: String,
    pub state: JobState,
    pub error: Option<String>,
}

/// Claims one job of `pool`, runs it with `runner` while heartbeating, and
/// records the outcome with the lease's fence. Returns `None` when there was
/// nothing to claim. A runner error containing [`RETRYABLE`] is retried
/// with backoff. If the lease was lost while the job ran, recording the
/// outcome fails with [`JOB_FENCED`] and the job stays with its new owner.
pub async fn run_next(
    scheduler: &Arc<MaintenanceScheduler>,
    pool: &str,
    owner: &str,
    runner: &dyn JobRunner,
) -> Result<Option<Ran>> {
    let Some(lease) = scheduler.claim(pool, owner).await? else {
        return Ok(None);
    };
    let watch = LeaseWatch::start(scheduler.clone(), lease.clone());
    let result = runner.run(&lease.job, &watch).await;
    drop(watch);
    let job_id = lease.job.job_id.clone();
    let (state, error) = match result {
        Ok(JobResult::Succeeded { run_id }) => {
            scheduler.succeed(&lease, run_id.as_deref()).await?;
            (JobState::Succeeded, None)
        }
        Ok(JobResult::Skipped { reason }) => {
            scheduler.skip(&lease, &reason).await?;
            (JobState::Skipped, Some(reason))
        }
        Ok(JobResult::Hold { reason }) => {
            scheduler.hold(&lease, &reason).await?;
            (JobState::SafeHold, Some(reason))
        }
        Err(e) => {
            let msg = e.to_string();
            let state = scheduler
                .fail(&lease, &msg, msg.contains(RETRYABLE))
                .await?;
            (state, Some(msg))
        }
    };
    Ok(Some(Ran {
        job_id,
        state,
        error,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_grows_caps_and_jitters() {
        let b = Backoff {
            base: Duration::from_secs(10),
            max: Duration::from_secs(60),
        };
        assert_eq!(b.delay(1, 0.5), Duration::from_secs(10));
        assert_eq!(b.delay(2, 0.5), Duration::from_secs(20));
        assert_eq!(b.delay(3, 0.5), Duration::from_secs(40));
        assert_eq!(b.delay(4, 0.5), Duration::from_secs(60));
        assert_eq!(b.delay(40, 0.5), Duration::from_secs(60));
        assert_eq!(b.delay(1, 0.0), Duration::from_secs(8));
        assert!(b.delay(1, 0.999) < Duration::from_secs(12));
        assert_eq!(b.delay(0, 0.5), Duration::from_secs(10));
    }

    #[test]
    fn kinds_and_states_round_trip() {
        for k in JobKind::ALL {
            assert_eq!(JobKind::parse(k.as_str()).unwrap(), k);
            assert_eq!(
                serde_json::to_value(k).unwrap(),
                serde_json::json!(k.as_str())
            );
        }
        assert!(JobKind::parse("VACUUM").is_err());
        assert!(JobState::parse("LEASED").unwrap() == JobState::Leased);
        assert!(JobState::Failed.is_terminal() && !JobState::SafeHold.is_terminal());
    }

    #[test]
    fn default_dedup_key_is_kind_and_table() {
        let mut s = JobSpec::new("ns.t", JobKind::RewriteDataFiles, "maintenance");
        assert_eq!(s.key(), "REWRITE_DATA_FILES:ns.t");
        s.dedup_key = Some("custom".into());
        assert_eq!(s.key(), "custom");
    }
}
