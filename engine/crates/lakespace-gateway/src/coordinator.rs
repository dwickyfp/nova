//! The gateway's statement coordinator on one host (M6-002): durable query
//! records, readiness and the drain at shutdown.
//!
//! - **Records.** With `coordinator` configured, every admitted statement
//!   is recorded in the engine database before it runs and closed when it
//!   ends ([`crate::queries`]). A statement that cannot be recorded does
//!   not run (`LAKESPACE_STORAGE_UNAVAILABLE`, retryable). Ends are written in
//!   order by one task, so recording never holds up a client.
//! - **Fencing.** A newer instance of the same name fences this one; the
//!   heartbeat notices, the gateway turns not ready, refuses statements
//!   and stops ([`Coordinator::fenced`]).
//! - **Readiness.** [`Coordinator::ready`] is what `GET /ready` answers:
//!   listening, not draining or fenced, the query records reachable at the
//!   last heartbeat and, with a policy store, its last reconciler pass
//!   good.
//! - **Drain.** On SIGTERM the gateway turns not ready and refuses new
//!   statements; running ones get `drain` to finish, then the rest are
//!   cancelled (reason `shutdown`) and the instance records `stopped`,
//!   closing what is still open.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use lakespace_sql::error::{ErrorCode, LakeSpaceError, Result};
use lakespace_sql::plan::progress::{StatementObserver, StatementPlan};
use lakespace_sql::plan::queries::{QueryRow, Statistics};
use tokio::sync::{Notify, mpsc, oneshot};
use uuid::Uuid;

use crate::audit::AuditRecord;
use crate::queries::{Begin, Closed, Liveness, Outcome, QueryLog};
use crate::query_history::{Receipts, Snapshot};
use crate::sessions::Sessions;

/// The rows each user function of a statement evaluated, by qualified name
/// (`DESCRIBE QUERY`'s `function_calls`).
type FunctionCalls = BTreeMap<String, u64>;

/// How finished records older than this are removed, at start and daily.
const PURGE_EVERY: Duration = Duration::from_secs(24 * 3600);

enum Write {
    Finish(
        Uuid,
        Outcome,
        Receipts,
        Option<Statistics>,
        Option<FunctionCalls>,
    ),
    Flush(oneshot::Sender<()>),
}

/// Whether the gateway serves, and why not.
#[derive(Debug, Default)]
pub struct Readiness {
    listening: AtomicBool,
    draining: AtomicBool,
    fenced: AtomicBool,
    /// With query records: whether the last heartbeat reached them.
    records: Option<AtomicBool>,
    /// Whether a policy store reconciler runs, and whether its last pass
    /// succeeded.
    policy_store_expected: AtomicBool,
    policy_store: AtomicBool,
}

impl Readiness {
    /// Ready, or the first reason it is not.
    pub fn check(&self) -> std::result::Result<(), &'static str> {
        if !self.listening.load(Ordering::SeqCst) {
            return Err("not listening yet");
        }
        if self.fenced.load(Ordering::SeqCst) {
            return Err("fenced by a newer instance");
        }
        if self.draining.load(Ordering::SeqCst) {
            return Err("draining");
        }
        if let Some(r) = &self.records
            && !r.load(Ordering::SeqCst)
        {
            return Err("query records unreachable");
        }
        if self.policy_store_expected.load(Ordering::SeqCst)
            && !self.policy_store.load(Ordering::SeqCst)
        {
            return Err("policy store unreachable");
        }
        Ok(())
    }
}

/// Statements' records, readiness and the drain.
pub struct Coordinator {
    log: Option<Arc<QueryLog>>,
    ready: Readiness,
    writes: Option<mpsc::UnboundedSender<Write>>,
    fenced: Notify,
    /// The plans of this instance's recorded queries still running, for
    /// their progress; a query's final counts go to its record.
    live: std::sync::Mutex<BTreeMap<Uuid, StatementPlan>>,
}

impl std::fmt::Debug for Coordinator {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Coordinator")
            .field("log", &self.log)
            .field("ready", &self.ready)
            .finish_non_exhaustive()
    }
}

fn no_records() -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::FeatureUnsupported,
        "this gateway keeps no query records",
    )
    .with_hint("query records need the gateway's coordinator setting")
}

fn draining() -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::ResourceExhausted,
        "this gateway is stopping and takes no new statement",
    )
    .with_hint("try again; another gateway instance serves new statements")
}

/// Audits each statement a start or a stop closed.
pub fn audit_closed(closed: &[Closed], reason: &str) {
    for c in closed {
        let id = c.query_id.to_string();
        AuditRecord {
            event: "statement",
            outcome: &c.state,
            principal: Some(&c.principal),
            role: Some(&c.role),
            session: Some(&c.session_id),
            pool: Some(&c.pool),
            query_id: Some(&id),
            reason: Some(reason),
            ..AuditRecord::default()
        }
        .emit();
    }
}

impl Coordinator {
    /// A coordinator without query records: readiness and drain only.
    pub fn without_records() -> Arc<Self> {
        Arc::new(Coordinator {
            log: None,
            ready: Readiness::default(),
            writes: None,
            fenced: Notify::new(),
            live: Default::default(),
        })
    }

    /// A coordinator recording in `log`, renewing its heartbeat every
    /// `heartbeat` and removing records finished more than `retain` ago.
    pub fn new(log: Option<QueryLog>, heartbeat: Duration, retain: Duration) -> Arc<Self> {
        let log = log.map(Arc::new);
        let (writes, rx) = match &log {
            Some(_) => {
                let (tx, rx) = mpsc::unbounded_channel();
                (Some(tx), Some(rx))
            }
            None => (None, None),
        };
        let coordinator = Arc::new(Coordinator {
            ready: Readiness {
                records: log.as_ref().map(|_| AtomicBool::new(true)),
                ..Readiness::default()
            },
            log: log.clone(),
            writes,
            fenced: Notify::new(),
            live: Default::default(),
        });
        if let (Some(log), Some(rx)) = (log, rx) {
            tokio::spawn(writer(log.clone(), rx));
            let weak = Arc::downgrade(&coordinator);
            tokio::spawn(async move {
                let mut ticks = tokio::time::interval(heartbeat);
                ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                let mut purged = tokio::time::Instant::now() - PURGE_EVERY;
                loop {
                    ticks.tick().await;
                    let Some(c) = weak.upgrade() else { return };
                    match log.heartbeat().await {
                        Ok(Liveness::Live) => c.records_reachable(true),
                        Ok(Liveness::Fenced) => {
                            c.fence();
                            return;
                        }
                        Err(_) => c.records_reachable(false),
                    }
                    if purged.elapsed() >= PURGE_EVERY && log.purge(retain).await.is_ok() {
                        purged = tokio::time::Instant::now();
                    }
                }
            });
        }
        coordinator
    }

    fn records_reachable(&self, ok: bool) {
        if let Some(r) = &self.ready.records {
            r.store(ok, Ordering::SeqCst);
        }
    }

    fn fence(&self) {
        self.ready.fenced.store(true, Ordering::SeqCst);
        self.fenced.notify_waiters();
        self.fenced.notify_one();
    }

    /// Whether the gateway is ready to serve, or why not.
    pub fn ready(&self) -> std::result::Result<(), &'static str> {
        self.ready.check()
    }

    /// The gateway accepts connections.
    pub fn listening(&self) {
        self.ready.listening.store(true, Ordering::SeqCst);
    }

    /// A policy store reconciler runs: readiness waits for its first good
    /// pass.
    pub fn expect_policy_store(&self) {
        self.ready
            .policy_store_expected
            .store(true, Ordering::SeqCst);
    }

    /// The last ownership reconciler pass succeeded or failed.
    pub fn policy_store_reachable(&self, ok: bool) {
        self.ready.policy_store.store(ok, Ordering::SeqCst);
    }

    /// Whether a newer instance has fenced this one.
    pub fn is_fenced(&self) -> bool {
        self.ready.fenced.load(Ordering::SeqCst)
    }

    /// Resolves once a newer instance has fenced this one.
    pub async fn fenced(&self) {
        let notified = self.fenced.notified();
        if self.ready.fenced.load(Ordering::SeqCst) {
            return;
        }
        notified.await;
    }

    /// Records a statement as running before it runs. Refused while
    /// draining or fenced, or when the record cannot be written.
    pub async fn begin(self: &Arc<Self>, b: &Begin<'_>) -> Result<Open> {
        if self.ready.draining.load(Ordering::SeqCst) || self.ready.fenced.load(Ordering::SeqCst) {
            return Err(draining());
        }
        if let Some(log) = &self.log {
            log.begin(b).await?;
        }
        Ok(Open {
            coordinator: self.clone(),
            query_id: b.query_id,
            receipts: Receipts::new(),
            done: false,
            merge: Default::default(),
        })
    }

    pub(crate) async fn snapshot(
        &self,
        id: Uuid,
        table_uuid: &str,
        user: Option<&str>,
    ) -> Result<Snapshot> {
        let log = self.log.as_ref().ok_or_else(no_records)?;
        self.flush().await;
        log.snapshot(id, table_uuid, user).await
    }

    fn finish(&self, query_id: Uuid, outcome: Outcome, receipts: Receipts) {
        let plan = self.live.lock().ok().and_then(|mut l| l.remove(&query_id));
        let statistics = plan.as_ref().map(|p| Statistics::from(p.progress()));
        let calls = plan.and_then(|p| p.function_calls());
        if let Some(w) = &self.writes {
            let _ = w.send(Write::Finish(
                query_id, outcome, receipts, statistics, calls,
            ));
        }
    }

    /// The counts so far of `query_id`, if it runs on this instance.
    pub fn live_statistics(&self, query_id: Uuid) -> Option<Statistics> {
        let plan = self.live.lock().ok()?.get(&query_id).cloned()?;
        Some(Statistics::from(plan.progress()))
    }

    /// The rows each user function of `query_id` evaluated so far, if it
    /// runs on this instance.
    pub fn live_function_calls(&self, query_id: Uuid) -> Option<FunctionCalls> {
        let plan = self.live.lock().ok()?.get(&query_id).cloned()?;
        plan.function_calls()
    }

    /// `rows` with the counts so far of those still running here.
    pub(crate) fn with_live_statistics(&self, mut rows: Vec<QueryRow>) -> Vec<QueryRow> {
        for row in rows.iter_mut().filter(|r| r.state == "running") {
            if let Ok(id) = Uuid::parse_str(&row.query_id) {
                row.statistics = self.live_statistics(id).or(row.statistics);
                row.function_calls = self.live_function_calls(id).or(row.function_calls.take());
            }
        }
        rows
    }

    pub(crate) async fn record_merge(
        &self,
        id: Uuid,
        catalog: &str,
        table: &str,
        txn: &str,
    ) -> Result<()> {
        self.log
            .as_ref()
            .ok_or_else(no_records)?
            .record_merge(id, catalog, table, txn)
            .await
    }

    pub(crate) async fn lineage(
        &self,
        key: &crate::lineage::Endpoint,
        visible: &[&crate::lineage::Endpoint],
    ) -> Result<Vec<crate::lineage::Edge>> {
        self.flush().await;
        self.log
            .as_ref()
            .ok_or_else(no_records)?
            .lineage(key, visible)
            .await
    }

    pub(crate) async fn bind_lineage(
        &self,
        id: Uuid,
        target: &str,
        kind: &str,
        sources: &std::collections::BTreeSet<crate::lineage::Endpoint>,
    ) -> Result<()> {
        self.log
            .as_ref()
            .ok_or_else(no_records)?
            .bind_lineage(id, target, kind, sources)
            .await
    }

    pub(crate) fn has_records(&self) -> bool {
        self.log.is_some()
    }

    pub(crate) async fn resolve_merge(
        &self,
        row: QueryRow,
        tables: &dyn lakespace_sql::plan::dml::TableWrite,
    ) -> Result<QueryRow> {
        self.log
            .as_ref()
            .ok_or_else(no_records)?
            .resolve_merge(row, tables)
            .await
    }

    /// The newest `limit` records, of `user` when given; the ends recorded
    /// so far are written first. `LAKESPACE_FEATURE_UNSUPPORTED` without records.
    pub async fn records(&self, user: Option<&str>, limit: usize) -> Result<Vec<QueryRow>> {
        let log = self.log.as_ref().ok_or_else(no_records)?;
        self.flush().await;
        log.list(user, limit).await
    }

    /// The record of `query_id`, if there is one.
    pub async fn record(&self, query_id: Uuid) -> Result<Option<QueryRow>> {
        let log = self.log.as_ref().ok_or_else(no_records)?;
        self.flush().await;
        log.get(query_id).await
    }

    /// Waits until every end recorded so far is written.
    pub async fn flush(&self) {
        if let Some(w) = &self.writes {
            let (tx, rx) = oneshot::channel();
            if w.send(Write::Flush(tx)).is_ok() {
                let _ = rx.await;
            }
        }
    }

    /// Stops taking statements and turns not ready; statements running in
    /// `sessions`' pools get up to `drain` to finish; the rest are then
    /// cancelled (reason `shutdown`). Returns how many were cancelled.
    pub async fn drain(&self, sessions: &Sessions, drain: Duration) -> usize {
        self.ready.draining.store(true, Ordering::SeqCst);
        if let Some(log) = &self.log {
            let _ = log.drain().await;
        }
        let until = tokio::time::Instant::now() + drain;
        while sessions.pools().busy() > 0 && tokio::time::Instant::now() < until {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let cancelled = sessions.cancel_everything(crate::cancel::SHUTDOWN);
        self.flush().await;
        cancelled
    }

    /// Records the instance stopped: what is still open is closed and
    /// audited (`failed` reads, `interrupted` writes).
    pub async fn stop(&self) -> Result<()> {
        self.ready.draining.store(true, Ordering::SeqCst);
        self.flush().await;
        if let Some(log) = &self.log {
            let closed = log.stop().await?;
            audit_closed(&closed, crate::queries::STOPPED);
        }
        Ok(())
    }
}

/// The most running plans kept for progress. Query IDs are time-ordered
/// (UUIDv7), so past it the oldest goes first: a plan whose record never
/// ended cannot hold memory for ever.
const LIVE_PLANS: usize = 4096;

/// Keeps the plan of each recorded query while it runs. Only a statement
/// with a record is kept: its record's end ([`Open`]) removes it.
impl StatementObserver for Coordinator {
    fn planned(&self, query_id: &str, plan: StatementPlan) {
        if self.log.is_none() {
            return;
        }
        if let (Ok(id), Ok(mut live)) = (Uuid::parse_str(query_id), self.live.lock()) {
            live.insert(id, plan);
            while live.len() > LIVE_PLANS {
                live.pop_first();
            }
        }
    }
}

/// Writes ends in the order they came.
async fn writer(log: Arc<QueryLog>, mut rx: mpsc::UnboundedReceiver<Write>) {
    while let Some(w) = rx.recv().await {
        match w {
            Write::Finish(id, outcome, receipts, statistics, calls) => {
                // A record left open is closed by the next stop or start.
                if log
                    .finish_with_snapshots(id, outcome, receipts, statistics, calls)
                    .await
                    .is_err()
                {
                    log::warn!("a query record could not be closed");
                }
            }
            Write::Flush(done) => {
                let _ = done.send(());
            }
        }
    }
}

/// A recorded statement. Dropping its call closes it according to the writer
/// phase already reached, even if the client disconnected before its response.
#[derive(Debug)]
pub struct Open {
    pub(crate) merge: crate::merge_receipt::Progress,
    coordinator: Arc<Coordinator>,
    query_id: Uuid,
    pub(crate) receipts: Receipts,
    done: bool,
}

impl Open {
    pub fn query_id(&self) -> Uuid {
        self.query_id
    }

    /// Records how the statement ended.
    pub fn finish(mut self, outcome: Outcome) {
        self.done = true;
        let outcome = match outcome {
            Outcome::Failed(lakespace_sql::ErrorCode::CommitOutcomeUnknown)
                if self.merge.committing() =>
            {
                Outcome::Interrupted("commit_outcome_unknown")
            }
            Outcome::Cancelled(reason) => self.merge.stopped(reason, !self.receipts.is_empty()),
            other => other,
        };
        self.coordinator
            .finish(self.query_id, outcome, std::mem::take(&mut self.receipts));
    }
}

impl Drop for Open {
    fn drop(&mut self) {
        if !self.done {
            self.coordinator.finish(
                self.query_id,
                self.merge
                    .stopped(crate::cancel::DISCONNECTED, !self.receipts.is_empty()),
                std::mem::take(&mut self.receipts),
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn begin(id: Uuid) -> Begin<'static> {
        Begin {
            query_id: id,
            session_id: "s",
            principal: "alice",
            role: "analyst",
            pool: "default",
            kind: crate::queries::Kind::Read,
        }
    }

    #[tokio::test]
    async fn readiness_follows_listening_draining_fencing_and_the_policy_store() {
        let c = Coordinator::new(None, Duration::from_secs(1), Duration::from_secs(1));
        assert_eq!(c.ready(), Err("not listening yet"));
        c.listening();
        assert_eq!(c.ready(), Ok(()));
        c.expect_policy_store();
        assert_eq!(c.ready(), Err("policy store unreachable"));
        c.policy_store_reachable(true);
        assert_eq!(c.ready(), Ok(()));
        c.begin(&begin(Uuid::now_v7()))
            .await
            .unwrap()
            .finish(Outcome::Succeeded);
        let sessions = Sessions::new(Duration::from_secs(60));
        assert_eq!(c.drain(&sessions, Duration::ZERO).await, 0);
        assert_eq!(c.ready(), Err("draining"));
        let e = c.begin(&begin(Uuid::now_v7())).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::ResourceExhausted);
        c.fence();
        assert_eq!(c.ready(), Err("fenced by a newer instance"));
        // Resolves at once once fenced.
        tokio::time::timeout(Duration::from_secs(1), c.fenced())
            .await
            .unwrap();
        let plain = Coordinator::without_records();
        plain.listening();
        assert_eq!(plain.ready(), Ok(()));
    }
}
