//! Runs durable task occurrences through an owner-bound LakeSpace session.
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use datafusion::common::TableReference;
use futures::TryStreamExt;
use lakespace_sql::ast::Statement;
use lakespace_sql::error::{CommitOutcome, ErrorCode, LakeSpaceError, Result, Retry};
use lakespace_sql::plan::policy::PolicyProvider;
use lakespace_sql::plan::tasks::{TaskKind, render_statement};
use lakespace_sql::plan::{LakeSpaceSession, Output};
use tokio::task::{JoinHandle, JoinSet};

use crate::assertion::{Kind, PrincipalStore};
use crate::coordinator::Coordinator;
use crate::objects::tasks::{RunOutcome, TaskRun};
use crate::objects::{Kind as ObjectKind, ObjectCatalog};
use crate::static_policy::Built;
use crate::{Principal, SessionFactory, Sessions};

const LEASE_SECONDS: i32 = 30;
const MAX_IN_FLIGHT: usize = 8;

#[derive(Clone)]
pub struct Runner {
    factory: Arc<SessionFactory>,
    refresh: Option<Arc<crate::iceberg_source::IcebergDdl>>,
    principals: Arc<dyn PrincipalStore>,
    policy: Arc<dyn PolicyProvider>,
    sessions: Arc<Sessions>,
    coordinator: Arc<Coordinator>,
}

impl Runner {
    pub fn new(built: &Built, sessions: Arc<Sessions>, coordinator: Arc<Coordinator>) -> Self {
        Self {
            factory: built.factory.clone(),
            refresh: built.refresh.clone(),
            principals: built.principals.clone(),
            policy: built.policy.clone(),
            sessions,
            coordinator,
        }
    }

    pub fn start(&self, catalogs: Vec<(String, Arc<ObjectCatalog>)>) -> Vec<JoinHandle<()>> {
        catalogs
            .into_iter()
            .map(|(database, store)| {
                let runner = self.clone();
                tokio::spawn(async move {
                    let worker = uuid::Uuid::now_v7().to_string();
                    let mut active = JoinSet::new();
                    loop {
                        while let Some(done) = active.try_join_next() {
                            if done.is_err() {
                                log::warn!("task execution stopped before recording its outcome");
                            }
                        }
                        if runner.coordinator.ready().is_ok() {
                            if let Err(e) = store.schedule_tasks(&database).await {
                                log::warn!("task schedule: {}", e.code);
                            }
                            if let Some(ddl) = &runner.refresh
                                && let Err(e) = runner
                                    .refresh_tick(&database, &store, ddl, &mut active)
                                    .await
                            {
                                log::warn!("dynamic refresh scheduling: {}", e.code);
                            }
                            while active.len() < MAX_IN_FLIGHT {
                                match store.claim_task(&database, &worker, LEASE_SECONDS).await {
                                    Ok(Some(run)) => {
                                        let (runner, store) = (runner.clone(), store.clone());
                                        active.spawn(async move {
                                            runner.run(&store, &run).await;
                                        });
                                    }
                                    Ok(None) => break,
                                    Err(e) => {
                                        log::warn!("task claim: {}", e.code);
                                        break;
                                    }
                                }
                            }
                        }
                        if runner.coordinator.is_fenced() {
                            break;
                        }
                        tokio::time::sleep(Duration::from_secs(1)).await;
                    }
                })
            })
            .collect()
    }

    async fn refresh_tick(
        &self,
        database: &str,
        store: &Arc<ObjectCatalog>,
        ddl: &Arc<crate::iceberg_source::IcebergDdl>,
        active: &mut JoinSet<()>,
    ) -> Result<()> {
        if let Some(id) = store.next_provision(database).await?
            && let Some(object) = store.by_id(&id).await?
            && let Err(error) = ddl.provision_dynamic(&object).await
        {
            log::warn!("dynamic table provisioning: {}", error.code);
        }
        store.schedule_refreshes(database).await?;
        for run in store.uncertain_refreshes(database, 4).await? {
            if let Err(e) = ddl.reconcile_dynamic(store, &run).await {
                log::warn!("dynamic refresh reconciliation: {}", e.code);
            }
        }
        if active.len() < MAX_IN_FLIGHT
            && let Some(claim) = store.claim_refresh(database, LEASE_SECONDS).await?
        {
            let (runner, store, ddl) = (self.clone(), store.clone(), ddl.clone());
            active.spawn(async move {
                runner.run_refresh(&store, &ddl, &claim).await;
            });
        }
        Ok(())
    }

    async fn run_refresh(
        &self,
        store: &ObjectCatalog,
        ddl: &crate::iceberg_source::IcebergDdl,
        claim: &crate::objects::dynamic::RefreshClaim,
    ) {
        let heartbeat = async {
            loop {
                tokio::time::sleep(Duration::from_secs(LEASE_SECONDS as u64 / 3)).await;
                let renewal = tokio::time::timeout(
                    Duration::from_secs(5),
                    store.renew_refresh(claim, LEASE_SECONDS),
                )
                .await;
                if !matches!(renewal, Ok(Ok(true))) {
                    return;
                }
            }
        };
        let work = async {
            self.check_principal(&claim.owner, &claim.role, &claim.purpose)?;
            let principal = Principal {
                user: claim.owner.clone(),
                role: claim.role.clone(),
            };
            let mut lakespace = (self.factory)(&principal);
            if let Some(purpose) = &claim.purpose {
                lakespace.set_service_purpose(purpose.clone());
            }
            let guard = SessionGuard(
                &self.sessions,
                self.sessions.open_fixed_role(principal, lakespace),
            );
            let session = self.sessions.find(&guard.1).ok_or_else(|| {
                LakeSpaceError::new(
                    ErrorCode::Internal,
                    "the refresh session could not be opened",
                )
            })?;
            let admission = session.pool.admit().await?;
            let lakespace = session.lakespace.lock().await;
            let id = uuid::Uuid::now_v7();
            let mut open = self
                .coordinator
                .begin(&crate::queries::Begin {
                    query_id: id,
                    session_id: &session.id,
                    principal: &claim.owner,
                    role: &claim.role,
                    pool: &session.pool.name,
                    kind: crate::queries::Kind::Write,
                })
                .await?;
            let run = async {
                let work = crate::merge_receipt::STATEMENT.scope(
                    (self.coordinator.clone(), id, open.merge.clone()),
                    ddl.write_refresh(&lakespace, claim),
                );
                let (result, receipts) =
                    crate::query_history::capture(&self.coordinator, work).await;
                open.receipts = receipts;
                open.finish(match &result {
                    Ok(()) => crate::queries::Outcome::Succeeded,
                    Err(e) => crate::queries::Outcome::Failed(e.code),
                });
                result
            };
            match session.pool.statement_timeout() {
                Some(limit) => tokio::time::timeout(limit, run)
                    .await
                    .map_err(|_| admission.timed_out())?,
                None => run.await,
            }
        };
        let result = tokio::select! {
            biased;
            _=self.coordinator.fenced()=>return,
            _=heartbeat=>return,
            result=work=>result,
        };
        if let Err(error) = result
            && let Err(store_error) = store.fail_refresh(claim, error.code).await
        {
            log::warn!("dynamic refresh completion: {}", store_error.code);
        }
    }

    fn check_identity(&self, run: &TaskRun) -> Result<()> {
        self.check_principal(&run.owner, &run.role, &run.service_purpose)
    }

    fn check_principal(&self, owner: &str, role: &str, purpose: &Option<String>) -> Result<()> {
        if self.principals.principal(owner).is_some_and(|p| {
            p.enabled
                && match (purpose, p.kind) {
                    (None, Kind::User) => true,
                    (Some(purpose), Kind::Service) => p.purposes.contains(purpose),
                    _ => false,
                }
        }) && self.policy.may_activate(owner, role)?
        {
            return Ok(());
        }
        Err(LakeSpaceError::new(
            ErrorCode::PermissionDenied,
            "the task owner or execution role is no longer active",
        ))
    }

    async fn run(&self, store: &ObjectCatalog, run: &TaskRun) {
        let timeout = async {
            match run.timeout {
                Some(limit) => tokio::time::sleep(limit).await,
                None => std::future::pending().await,
            }
        };
        let heartbeat = async {
            loop {
                tokio::time::sleep(Duration::from_secs(LEASE_SECONDS as u64 / 3)).await;
                if self.coordinator.ready().is_err() {
                    return Some(RunOutcome::Interrupted);
                }
                let renewed = tokio::time::timeout(
                    Duration::from_secs(5),
                    store.renew_task(run, LEASE_SECONDS),
                )
                .await;
                if !matches!(renewed, Ok(Ok(true))) {
                    return None;
                }
            }
        };
        let outcome = tokio::select! {
            biased;
            _ = self.coordinator.fenced() => RunOutcome::Interrupted,
            _ = timeout => RunOutcome::TimedOut,
            lost = heartbeat => match lost { Some(outcome) => outcome, None => return },
            done = self.execute(store,run) => done,
        };
        if !matches!(store.finish_task(run, outcome).await, Ok(true)) {
            log::warn!("task completion lost its lease or database connection");
        }
    }

    async fn execute(&self, store: &ObjectCatalog, run: &TaskRun) -> RunOutcome {
        let mut dispatched_write = false;
        let mut index = None;
        let work: Result<bool> = async {
            self.check_identity(run)?;
            let principal = Principal {
                user: run.owner.clone(),
                role: run.role.clone(),
            };
            let mut session = (self.factory)(&principal);
            session.set_query_history(self.coordinator.clone());
            // The loads its statements make belong to this run.
            session.set_task_run(Some(lakespace_sql::plan::loads::LoadRun {
                task_id: run.task_id.clone(),
                run_id: run.id.clone(),
            }));
            if let Some(purpose) = &run.service_purpose {
                session.set_service_purpose(purpose.clone());
            }
            let token = self.sessions.open_fixed_role(principal, session);
            let guard = SessionGuard(&self.sessions, token);
            let session = self.sessions.find(&guard.1).ok_or_else(|| {
                LakeSpaceError::new(ErrorCode::Internal, "the task session could not be opened")
            })?;
            let admission = session.pool.admit().await?;
            let mut lakespace = session.lakespace.lock().await;
            let (name, kind) = current_object(store, &run.task_id).await?;
            match &run.manual_root {
                // EXECUTE TASK: the requester under the active role, which
                // still needs OPERATE of the graph root; each statement
                // runs with the requester's own privileges.
                Some(root) => {
                    let (root, _) = current_object(store, root).await?;
                    lakespace.authorize_manual_run(root).await?;
                }
                None => {
                    lakespace
                        .authorize_task_run(
                            name,
                            match kind {
                                ObjectKind::Pipe => TaskKind::Pipe,
                                _ => TaskKind::Task,
                            },
                        )
                        .await?
                }
            }
            let statements = async {
                let mut disjunction = false;
                let mut conjunction = true;
                for (i, id) in run.streams.iter().enumerate() {
                    let name = current_name(store, id).await?;
                    let sql = format!("SELECT 1 FROM {} LIMIT 1", name.to_quoted_string());
                    let ready = discard_rows(&mut lakespace, &sql).await?;
                    if i > 0 && run.connectives[i - 1] == "or" {
                        disjunction |= conjunction;
                        conjunction = ready;
                    } else {
                        conjunction &= ready;
                    }
                }
                if !(disjunction || conjunction) {
                    return Ok(false);
                }
                for (i, sql) in run.body.iter().enumerate() {
                    index = Some(i as i32);
                    self.check_identity(run)?;
                    if !store.renew_task(run, LEASE_SECONDS).await? {
                        return Err(LakeSpaceError::new(
                            ErrorCode::CatalogConflict,
                            "the task lease expired",
                        ));
                    }
                    let mut names = HashMap::new();
                    for (written, id) in &run.bindings {
                        names.insert(written.clone(), current_name(store, id).await?);
                    }
                    let sql = render_statement(sql, &names)?;
                    let is_write = !matches!(
                        lakespace_sql::LakeSpaceParser::new()
                            .parse_one(&sql)?
                            .statement,
                        Statement::Query(_)
                    );
                    dispatched_write |= is_write;
                    if is_write {
                        let id = uuid::Uuid::now_v7();
                        lakespace.set_next_query_id(id);
                        let mut open = self
                            .coordinator
                            .begin(&crate::queries::Begin {
                                query_id: id,
                                session_id: &session.id,
                                principal: &run.owner,
                                role: &run.role,
                                pool: &session.pool.name,
                                kind: crate::queries::Kind::Write,
                            })
                            .await?;
                        let work = crate::merge_receipt::STATEMENT.scope(
                            (self.coordinator.clone(), id, open.merge.clone()),
                            discard_rows(&mut lakespace, &sql),
                        );
                        let (result, receipts) =
                            crate::query_history::capture(&self.coordinator, work).await;
                        open.receipts = receipts;
                        open.finish(match &result {
                            Ok(_) => crate::queries::Outcome::Succeeded,
                            Err(e) => crate::queries::Outcome::Failed(e.code),
                        });
                        result?;
                    } else {
                        discard_rows(&mut lakespace, &sql).await?;
                    }
                }
                Ok(true)
            };
            match session.pool.statement_timeout() {
                Some(limit) => tokio::time::timeout(limit, statements)
                    .await
                    .map_err(|_| admission.timed_out())?,
                None => statements.await,
            }
        }
        .await;
        match work {
            Ok(true) => RunOutcome::Succeeded,
            Ok(false) => RunOutcome::Skipped,
            Err(e) => RunOutcome::Failed {
                code: e.code,
                statement: index,
                safe_to_retry: !dispatched_write
                    && e.commit_outcome == CommitOutcome::None
                    && e.retry() == Retry::Yes,
            },
        }
    }
}

struct SessionGuard<'a>(&'a Sessions, String);
impl Drop for SessionGuard<'_> {
    fn drop(&mut self) {
        self.0.close(&self.1);
    }
}

async fn current_name(store: &ObjectCatalog, id: &str) -> Result<TableReference> {
    Ok(current_object(store, id).await?.0)
}

/// The current name and kind of the live object `id`.
async fn current_object(store: &ObjectCatalog, id: &str) -> Result<(TableReference, ObjectKind)> {
    let object = store
        .by_id(id)
        .await?
        .filter(|o| o.dropped_at.is_none())
        .ok_or_else(|| {
            LakeSpaceError::new(
                ErrorCode::ObjectNotFound,
                "an object bound by the task was dropped",
            )
        })?;
    Ok((
        TableReference::full(object.name.database, object.name.schema, object.name.name),
        object.kind,
    ))
}

async fn discard_rows(lakespace: &mut LakeSpaceSession, sql: &str) -> Result<bool> {
    let mut any = false;
    if let Output::Rows { mut stream, .. } = lakespace.execute_stream(sql).await? {
        while let Some(batch) = stream.try_next().await? {
            any |= batch.num_rows() != 0;
        }
    }
    Ok(any)
}
