//! Signed-in sessions.
//!
//! A session is created at sign-in and found again by its bearer token: 128
//! random bits, opaque to the client, valid until it expires. Statements of
//! one session are planned one at a time, in order. A query's rows wait,
//! unproduced, under a handle until the client reads them, once; only the
//! same session can read them.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use arrow::datatypes::SchemaRef;
use datafusion::execution::session_state::SessionStateBuilder;
use lakespace_sql::plan::{LakeSpaceSession, Parameters, RowStream};

use crate::assertion::AssertedIdentity;
use crate::auth::Principal;
use crate::cancel::{self, Cancel};
use crate::pools::{Pool, Pools};

/// Results a session keeps unread at most; keeping another drops the
/// oldest, which frees its place in the workload pool.
pub const MAX_KEPT_RESULTS: usize = 8;

/// Builds the LakeSpace session a principal signs in to: its catalogs and policy
/// provider. The gateway then sets the user and the active role.
pub type SessionFactory = dyn Fn(&Principal) -> LakeSpaceSession + Send + Sync;

/// One signed-in session.
pub struct GatewaySession {
    /// The session's ID for audit and logs: random, and unrelated to the
    /// bearer token, so it cannot be used as one.
    pub id: String,
    pub principal: Principal,
    /// The verified assertion the session was opened with, for audit:
    /// kind, security context version, LakeSpace session and purpose.
    pub asserted: Option<AssertedIdentity>,
    /// The LakeSpace session; one statement at a time.
    pub lakespace: tokio::sync::Mutex<LakeSpaceSession>,
    transaction_connection: Mutex<Option<uuid::Uuid>>,
    /// The workload pool the session's statements run in.
    pub pool: Arc<Pool>,
    results: Mutex<VecDeque<KeptRows>>,
    /// The cancellation of each statement whose rows are kept or being
    /// read, by handle; gone once its rows are.
    running: Mutex<HashMap<String, Weak<Cancel>>>,
    prepared: Mutex<HashMap<String, Prepared>>,
    expires: Instant,
}

pub(crate) struct KeptRows {
    handle: String,
    pub(crate) schema: SchemaRef,
    pub(crate) rows: RowStream,
    pub(crate) owner: Option<(
        uuid::Uuid,
        lakespace_sql::plan::transactions::TransactionRead,
    )>,
}

/// A prepared statement: its text and the values bound to it last.
#[derive(Debug, Clone)]
pub struct Prepared {
    pub sql: String,
    pub parameters: Parameters,
}

impl GatewaySession {
    /// Whether this is a syntax analysis service session, which may only ask
    /// for analysis that reads no catalog and no data (W5 R11).
    pub fn syntax_only(&self) -> bool {
        self.service_purpose(crate::assertion::SYNTAX_ANALYSIS)
    }

    /// Whether this is a monitoring service session, which may only read the
    /// gateway's metrics.
    pub fn metrics_only(&self) -> bool {
        self.service_purpose(crate::assertion::MONITORING)
    }

    fn service_purpose(&self, purpose: &str) -> bool {
        self.asserted.as_ref().is_some_and(|a| {
            a.kind == crate::assertion::Kind::Service && a.purpose.as_deref() == Some(purpose)
        })
    }

    pub(crate) async fn sql_session(
        self: &Arc<Self>,
        connection: Option<&crate::connection::Connection>,
        sql: &str,
    ) -> Result<tokio::sync::MutexGuard<'_, LakeSpaceSession>, tonic::Status> {
        let lakespace = self.lakespace.lock().await;
        let id = connection.map(|c| c.attach(self)).transpose()?;
        let mut owner = self
            .transaction_connection
            .lock()
            .expect("transaction owner");
        if lakespace.in_transaction() && *owner != id {
            return Err(tonic::Status::failed_precondition(
                "the open transaction belongs to another Flight connection",
            ));
        }
        if id.is_none()
            && lakespace_sql::LakeSpaceParser::new()
                .parse_one(sql)
                .is_ok_and(|stmt| matches!(stmt.statement, lakespace_sql::ast::Statement::Begin))
        {
            return Err(tonic::Status::unimplemented(
                "this transport cannot track transaction disconnects",
            ));
        }
        *owner = id;
        Ok(lakespace)
    }

    pub(crate) async fn disconnect(&self, id: uuid::Uuid) {
        let mut lakespace = self.lakespace.lock().await;
        let mut owner = self
            .transaction_connection
            .lock()
            .expect("transaction owner");
        if *owner == Some(id) {
            if lakespace.in_transaction() {
                self.cancel_all(cancel::DISCONNECTED);
                lakespace.rollback_on_disconnect();
            }
            *owner = None;
        }
    }

    /// Keeps a query's rows until they are read; beyond
    /// [`MAX_KEPT_RESULTS`], the oldest unread result is dropped.
    pub fn keep(&self, handle: String, schema: SchemaRef, rows: RowStream) {
        self.keep_for(handle, schema, rows, None);
    }

    pub(crate) fn keep_for(
        &self,
        handle: String,
        schema: SchemaRef,
        rows: RowStream,
        owner: Option<(
            uuid::Uuid,
            lakespace_sql::plan::transactions::TransactionRead,
        )>,
    ) {
        let evicted = {
            let Ok(mut r) = self.results.lock() else {
                return;
            };
            if owner.as_ref().is_some_and(|(_, t)| t.ended()) {
                return;
            }
            let mut out = Vec::new();
            if let Some(at) = r.iter().position(|r| r.handle == handle) {
                out.extend(r.remove(at));
            }
            while r.len() >= MAX_KEPT_RESULTS {
                out.extend(r.pop_front());
            }
            r.push_back(KeptRows {
                handle: handle.clone(),
                schema,
                rows,
                owner,
            });
            out
        };
        // Dropped outside the lock: dropping rows reports their stop.
        for result in evicted {
            // A result replaced under its own handle is not evicted.
            if result.handle != handle
                && let Some(c) = self.cancel_of(&result.handle)
            {
                c.cancel(cancel::EVICTED);
            }
            drop(result);
        }
    }

    pub(crate) fn discard_ended_results(&self) {
        let ended = {
            let Ok(mut kept) = self.results.lock() else {
                return;
            };
            if !kept
                .iter()
                .any(|r| r.owner.as_ref().is_some_and(|(_, t)| t.ended()))
            {
                return;
            }
            let (ended, live): (VecDeque<_>, _) = kept
                .drain(..)
                .partition(|r| r.owner.as_ref().is_some_and(|(_, t)| t.ended()));
            *kept = live;
            ended
        };
        drop(ended);
    }

    /// Tracks the cancellation of the statement of `handle`.
    pub fn track(&self, handle: String, cancel: &Arc<Cancel>) {
        if let Ok(mut r) = self.running.lock() {
            r.retain(|_, c| c.strong_count() > 0);
            r.insert(handle, Arc::downgrade(cancel));
        }
    }

    fn cancel_of(&self, handle: &str) -> Option<Arc<Cancel>> {
        self.running.lock().ok()?.get(handle)?.upgrade()
    }

    /// Cancels the statement of `handle` for `reason`, whether its rows are
    /// kept or being read; false if it has none left to read.
    pub fn cancel(&self, handle: &str, reason: &'static str) -> bool {
        let Some(c) = self.cancel_of(handle) else {
            return false;
        };
        c.cancel(reason);
        // Kept rows are dropped at once, which frees their place.
        let kept = self.results.lock().ok().and_then(|mut r| {
            let at = r.iter().position(|r| r.handle == handle)?;
            r.remove(at)
        });
        drop(kept);
        true
    }

    /// Cancels every statement of the session that has rows left; returns
    /// how many.
    pub fn cancel_all(&self, reason: &'static str) -> usize {
        let handles: Vec<String> = match self.running.lock() {
            Ok(r) => r.keys().cloned().collect(),
            Err(_) => return 0,
        };
        handles.iter().filter(|h| self.cancel(h, reason)).count()
    }

    /// Keeps a prepared statement; returns its handle.
    pub fn prepare(&self, sql: String) -> String {
        let handle = uuid::Uuid::new_v4().simple().to_string();
        if let Ok(mut p) = self.prepared.lock() {
            p.insert(
                handle.clone(),
                Prepared {
                    sql,
                    parameters: Parameters::default(),
                },
            );
        }
        handle
    }

    /// A prepared statement of this session.
    pub fn prepared(&self, handle: &str) -> Option<Prepared> {
        self.prepared.lock().ok()?.get(handle).cloned()
    }

    /// Binds values to a prepared statement; false if there is none.
    pub fn bind(&self, handle: &str, parameters: Parameters) -> bool {
        match self.prepared.lock() {
            Ok(mut p) => match p.get_mut(handle) {
                Some(s) => {
                    s.parameters = parameters;
                    true
                }
                None => false,
            },
            Err(_) => false,
        }
    }

    /// Closes a prepared statement.
    pub fn unprepare(&self, handle: &str) {
        if let Ok(mut p) = self.prepared.lock() {
            p.remove(handle);
        }
    }

    /// Takes a result; a handle can be read once.
    pub fn take(&self, handle: &str) -> Option<(SchemaRef, RowStream)> {
        self.take_for(handle, None).map(|r| (r.schema, r.rows))
    }

    pub(crate) fn take_for(
        &self,
        handle: &str,
        connection: Option<uuid::Uuid>,
    ) -> Option<KeptRows> {
        let mut r = self.results.lock().ok()?;
        let at = r.iter().position(|r| r.handle == handle)?;
        if let Some((owner, _)) = &r[at].owner
            && Some(*owner) != connection
        {
            return None;
        }
        let result = r.remove(at)?;
        if result.owner.as_ref().is_some_and(|(_, t)| t.ended()) {
            return None;
        }
        Some(result)
    }
}

/// The signed-in sessions of a gateway.
pub struct Sessions {
    ttl: Duration,
    pools: Arc<Pools>,
    result_cache: Arc<lakespace_sql::plan::result_cache::ResultCache>,
    /// Runs eligible reads of every session ([`lakespace_sql::plan::cluster`]).
    cluster: Option<Arc<dyn lakespace_sql::plan::cluster::Cluster>>,
    open: Mutex<HashMap<String, Arc<GatewaySession>>>,
}

impl Sessions {
    /// Sessions that expire `ttl` after sign-in, all in the built-in
    /// `default` workload pool.
    pub fn new(ttl: Duration) -> Self {
        Sessions::with_pools(ttl, Arc::new(Pools::builtin()))
    }

    /// Sessions that expire `ttl` after sign-in, each in its user's
    /// workload pool.
    pub fn with_pools(ttl: Duration, pools: Arc<Pools>) -> Self {
        Sessions {
            ttl,
            pools,
            result_cache: Arc::new(lakespace_sql::plan::result_cache::ResultCache::new(
                Arc::new(
                    lakespace_sql::plan::distributed::LakeSpaceLogicalCodec::new(Arc::new(
                        lakespace_iceberg::codec::LakeSpaceLogicalCodec::default(),
                    )),
                ),
                crate::iceberg_source::pin_for_result,
            )),
            cluster: None,
            open: Mutex::new(HashMap::new()),
        }
    }

    /// Sends every session's eligible reads to the cluster `config` names.
    pub fn with_cluster(mut self, config: &crate::config::DistributedConfig) -> Self {
        self.cluster = Some(Arc::new(lakespace_worker::ClusterClient::new(
            config.scheduler.clone(),
            config.partitions,
            config
                .databases
                .iter()
                .map(|d| crate::iceberg_source::profile_name(d)),
            crate::iceberg_source::pin_for_result,
        )));
        self
    }

    /// Opens a session for `principal`; returns its bearer token. The
    /// session may switch roles with `USE ROLE`.
    pub fn open(&self, principal: Principal, lakespace: LakeSpaceSession) -> String {
        self.open_with(principal, lakespace, false, None)
    }

    /// Opens a session whose role is fixed: `USE ROLE` is refused. For
    /// sessions opened by an identity assertion, which binds the role to the
    /// caller's security context version (IDENTITY_ASSERTION.md).
    pub fn open_fixed_role(&self, principal: Principal, lakespace: LakeSpaceSession) -> String {
        self.open_with(principal, lakespace, true, None)
    }

    /// Opens the session of a verified identity assertion: its role is
    /// fixed, and the assertion's context is kept for audit.
    pub fn open_asserted(&self, identity: AssertedIdentity, lakespace: LakeSpaceSession) -> String {
        let principal = identity.principal.clone();
        self.open_with(principal, lakespace, true, Some(identity))
    }

    fn open_with(
        &self,
        principal: Principal,
        mut lakespace: LakeSpaceSession,
        fixed: bool,
        asserted: Option<AssertedIdentity>,
    ) -> String {
        lakespace.set_user(principal.user.clone());
        if let Some(identity) = &asserted
            && identity.kind == crate::assertion::Kind::Service
            && let Some(purpose) = &identity.purpose
        {
            lakespace.set_service_purpose(purpose.clone());
        }
        lakespace.set_role(principal.role.clone());
        if fixed {
            lakespace.fix_role();
        }
        // The session's plans run on its pool's memory and spill limits.
        let pool = self.pools.of(&principal.user);
        let runtime = pool.runtime();
        if lakespace
            .with_state(|state| {
                let mut config = state.config().clone();
                let reserve = pool.sort_spill_reservation(config.target_partitions());
                config.options_mut().execution.sort_spill_reservation_bytes = reserve;
                Ok(SessionStateBuilder::new_from_existing(state)
                    .with_config(config)
                    .with_runtime_env(runtime)
                    .build())
            })
            .is_err()
        {
            // The rebuild above cannot fail; say so if it ever does.
            eprintln!(
                "lakespace-gateway: workload pool {} runtime was not installed",
                pool.name
            );
        }
        let token = uuid::Uuid::new_v4().simple().to_string();
        let id = uuid::Uuid::new_v4().simple().to_string();
        let (sid, scv) = asserted.as_ref().map_or((id.as_str(), 1), |identity| {
            (identity.sid.as_str(), identity.scv)
        });
        lakespace.set_reader_identity(sid.to_owned(), scv);
        lakespace.set_result_cache(self.result_cache.clone(), id.clone());
        if let Some(cluster) = &self.cluster {
            lakespace.set_cluster(cluster.clone());
        }
        let session = Arc::new(GatewaySession {
            id,
            principal,
            asserted,
            lakespace: tokio::sync::Mutex::new(lakespace),
            transaction_connection: Mutex::default(),
            pool,
            results: Mutex::new(VecDeque::new()),
            running: Mutex::new(HashMap::new()),
            prepared: Mutex::new(HashMap::new()),
            expires: Instant::now() + self.ttl,
        });
        if let Ok(mut open) = self.open.lock() {
            open.retain(|_, s| s.expires > Instant::now());
            open.insert(token.clone(), session);
        }
        token
    }

    /// Completed query results reused across statements.
    pub fn result_cache_hits(&self) -> u64 {
        self.result_cache.hits()
    }

    /// The workload pools sessions run in.
    pub fn pools(&self) -> &Pools {
        &self.pools
    }

    /// The live session of `token`. An expired session is closed.
    pub fn find(&self, token: &str) -> Option<Arc<GatewaySession>> {
        let mut open = self.open.lock().ok()?;
        let session = open.get(token)?.clone();
        if session.expires <= Instant::now() {
            open.remove(token);
            return None;
        }
        Some(session)
    }

    /// Closes a session; its unread results are dropped. Returns the
    /// session that was open.
    pub fn close(&self, token: &str) -> Option<Arc<GatewaySession>> {
        let session = self.open.lock().ok()?.remove(token)?;
        session.cancel_all(cancel::SESSION_CLOSED);
        Some(session)
    }

    /// Cancels every statement with rows left in every open session, for
    /// `reason`; returns how many.
    pub fn cancel_everything(&self, reason: &'static str) -> usize {
        let all: Vec<Arc<GatewaySession>> = match self.open.lock() {
            Ok(open) => open.values().cloned().collect(),
            Err(_) => return 0,
        };
        all.iter().map(|s| s.cancel_all(reason)).sum()
    }

    /// Cancels the statement of `handle` in any open session of `user`;
    /// false if no such session has it with rows left.
    pub fn cancel(&self, user: &str, handle: &str) -> bool {
        let mine: Vec<Arc<GatewaySession>> = match self.open.lock() {
            Ok(open) => open
                .values()
                .filter(|s| s.principal.user == user && s.expires > Instant::now())
                .cloned()
                .collect(),
            Err(_) => return false,
        };
        mine.iter().any(|s| s.cancel(handle, cancel::CLIENT))
    }

    /// `CANCEL QUERY`: cancels the running statement `query_id` in any
    /// open session, of `whose` user only when given. The reason is
    /// `client` when `actor` cancels their own statement, `accountadmin`
    /// otherwise. False if no such statement has rows left.
    pub fn cancel_query(
        &self,
        query_id: &str,
        whose: Option<&str>,
        actor: &str,
        active_role: Option<&str>,
    ) -> bool {
        let candidates: Vec<Arc<GatewaySession>> = match self.open.lock() {
            Ok(open) => open
                .values()
                .filter(|s| whose.is_none_or(|u| s.principal.user == u))
                .filter(|s| s.expires > Instant::now())
                .cloned()
                .collect(),
            Err(_) => return false,
        };
        candidates.iter().any(|s| {
            let reason = if s.principal.user == actor {
                cancel::CLIENT
            } else {
                match active_role {
                    Some(lakespace_sql::plan::queries::OPS_ADMIN) => {
                        lakespace_sql::plan::queries::OPS_ADMIN
                    }
                    Some(lakespace_sql::plan::queries::ACCOUNTADMIN) => cancel::ACCOUNTADMIN,
                    _ => return false,
                }
            };
            s.cancel(query_id, reason)
        })
    }

    /// How many sessions have not expired.
    pub fn active(&self) -> usize {
        let Ok(open) = self.open.lock() else {
            return 0;
        };
        let now = Instant::now();
        open.values().filter(|s| s.expires > now).count()
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::time::Duration;

    use arrow::datatypes::Schema;
    use lakespace_sql::plan::LakeSpaceSession;

    use super::Sessions;
    use crate::auth::Principal;

    fn alice() -> Principal {
        Principal {
            user: "alice".into(),
            role: "analyst".into(),
        }
    }

    #[test]
    fn tokens_are_opaque_and_expire() {
        let live = Sessions::new(Duration::from_secs(60));
        let a = live.open(alice(), LakeSpaceSession::new());
        let b = live.open(alice(), LakeSpaceSession::new());
        assert_ne!(a, b);
        assert_eq!(a.len(), 32);
        let session = live.find(&a).unwrap();
        assert_eq!(session.principal, alice());
        assert_eq!(session.id.len(), 32);
        assert_ne!(session.id, a, "the audit ID is not the token");
        assert_eq!(live.active(), 2);
        assert_eq!(live.close(&a).unwrap().id, session.id);
        assert!(live.find(&a).is_none());
        assert!(live.find(&b).is_some());
        assert_eq!(live.active(), 1);

        let expired = Sessions::new(Duration::ZERO);
        let t = expired.open(alice(), LakeSpaceSession::new());
        assert_eq!(expired.active(), 0);
        assert!(expired.find(&t).is_none());
    }

    #[test]
    fn a_fixed_role_session_refuses_use_role() {
        // Statements run with the gateway's runtime thread stack (main.rs):
        // an unoptimized build plans deeper than a test thread's 2 MiB.
        let role = std::thread::Builder::new()
            .stack_size(16 << 20)
            .spawn(|| {
                let live = Sessions::new(Duration::from_secs(60));
                let fixed = live
                    .find(&live.open_fixed_role(alice(), LakeSpaceSession::new()))
                    .unwrap();
                let rt = tokio::runtime::Builder::new_current_thread()
                    .build()
                    .unwrap();
                let mut lakespace = rt.block_on(fixed.lakespace.lock());
                let refused = rt
                    .block_on(lakespace.execute("use role auditor"))
                    .unwrap_err();
                assert_eq!(refused.code, lakespace_sql::ErrorCode::PermissionDenied);
                let role = rt
                    .block_on(lakespace.execute("select current_role()"))
                    .unwrap();
                arrow::util::display::ArrayFormatter::try_new(
                    role[0].column(0).as_ref(),
                    &Default::default(),
                )
                .unwrap()
                .value(0)
                .to_string()
            })
            .unwrap()
            .join()
            .unwrap();
        assert_eq!(role, "analyst");
    }

    #[test]
    fn a_result_is_taken_once() {
        let live = Sessions::new(Duration::from_secs(60));
        let s = live
            .find(&live.open(alice(), LakeSpaceSession::new()))
            .unwrap();
        s.keep(
            "q".into(),
            Arc::new(Schema::empty()),
            Box::pin(futures::stream::empty()),
        );
        assert!(s.take("q").is_some());
        assert!(s.take("q").is_none());
    }

    /// Unread results are capped; keeping one more drops the oldest, and
    /// with it the statement's place in its pool.
    #[test]
    fn unread_results_are_capped_oldest_first() {
        let live = Sessions::new(Duration::from_secs(60));
        let s = live
            .find(&live.open(alice(), LakeSpaceSession::new()))
            .unwrap();
        let dropped = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        struct Count(Arc<std::sync::atomic::AtomicUsize>);
        impl Drop for Count {
            fn drop(&mut self) {
                self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            }
        }
        for i in 0..=super::MAX_KEPT_RESULTS {
            let guard = Count(dropped.clone());
            let rows = futures::stream::poll_fn(move |_| {
                let _ = &guard;
                std::task::Poll::Ready(None)
            });
            s.keep(format!("q{i}"), Arc::new(Schema::empty()), Box::pin(rows));
        }
        assert_eq!(dropped.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert!(s.take("q0").is_none(), "the oldest was dropped");
        for i in 1..=super::MAX_KEPT_RESULTS {
            assert!(s.take(&format!("q{i}")).is_some(), "q{i}");
        }
    }

    /// Rows that report why they stopped, for the cancellation tests.
    fn tracked(
        s: &super::GatewaySession,
        handle: &str,
        seen: &Arc<std::sync::Mutex<Vec<(String, &'static str)>>>,
    ) {
        let cancel = Arc::new(crate::cancel::Cancel::default());
        s.track(handle.to_owned(), &cancel);
        let admission = futures::executor::block_on(s.pool.admit()).unwrap();
        let record = {
            let (seen, handle) = (seen.clone(), handle.to_owned());
            move |end| {
                if let crate::pools::End::Stopped(r) = end {
                    seen.lock().unwrap().push((handle, r))
                }
            }
        };
        let rows = admission.hold_with(Box::pin(futures::stream::pending()), None, cancel, record);
        s.keep(handle.to_owned(), Arc::new(Schema::empty()), rows);
    }

    /// A kept result is cancelled by its handle, only by its own principal,
    /// and closing a session cancels what it kept; an evicted one says so.
    #[test]
    fn kept_results_are_cancelled_by_handle_close_and_eviction() {
        use crate::cancel::{CLIENT, EVICTED, SESSION_CLOSED};
        let live = Sessions::new(Duration::from_secs(60));
        let token = live.open(alice(), LakeSpaceSession::new());
        let s = live.find(&token).unwrap();
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        tracked(&s, "q1", &seen);
        tracked(&s, "q2", &seen);
        // Bob cannot cancel alice's statement, nor learn it exists.
        assert!(!live.cancel("bob", "q1"));
        assert!(!live.cancel("alice", "nope"));
        // Another session of alice can.
        let other = live.open(alice(), LakeSpaceSession::new());
        assert!(live.find(&other).is_some());
        assert!(live.cancel("alice", "q1"));
        assert!(s.take("q1").is_none(), "cancelled rows are dropped");
        assert!(!live.cancel("alice", "q1"), "only once");
        for i in 0..super::MAX_KEPT_RESULTS {
            tracked(&s, &format!("e{i}"), &seen);
        }
        live.close(&token).unwrap();
        let seen = seen.lock().unwrap().clone();
        assert_eq!(seen[0], ("q1".into(), CLIENT));
        assert_eq!(seen[1], ("q2".into(), EVICTED));
        assert_eq!(seen.len(), 2 + super::MAX_KEPT_RESULTS);
        assert!(
            seen[2..].iter().all(|(_, r)| *r == SESSION_CLOSED),
            "{seen:?}"
        );
        assert_eq!(s.pool.name, "default");
    }

    /// A session runs on its user's pool runtime.
    #[test]
    fn a_session_runs_on_its_pools_runtime() {
        use crate::pools::{Pools, builtin_default};
        let etl = crate::config::PoolConfig {
            name: "etl".into(),
            memory_bytes: 32 << 20,
            ..builtin_default()
        };
        let pools = Arc::new(
            Pools::new(
                &[builtin_default(), etl],
                [("alice".to_owned(), "etl".to_owned())],
            )
            .unwrap(),
        );
        let live = Sessions::with_pools(Duration::from_secs(60), pools.clone());
        let s = live
            .find(&live.open(alice(), LakeSpaceSession::new()))
            .unwrap();
        assert_eq!(s.pool.name, "etl");
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        let lakespace = rt.block_on(s.lakespace.lock());
        assert!(Arc::ptr_eq(
            &lakespace.context().runtime_env(),
            &pools.of("alice").runtime()
        ));
        let state = lakespace.context().state();
        let partitions = state.config().target_partitions();
        assert_eq!(
            state
                .config()
                .options()
                .execution
                .sort_spill_reservation_bytes,
            ((32 << 20) / 4 / partitions).clamp(64 << 10, 10 << 20)
        );
        let bob = Principal {
            user: "bob".into(),
            role: "analyst".into(),
        };
        let b = live.find(&live.open(bob, LakeSpaceSession::new())).unwrap();
        assert_eq!(b.pool.name, "default");
    }
}
