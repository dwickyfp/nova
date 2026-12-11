//! Pipes in the session (grammar/pipelines.md §3): `CREATE PIPE` checks its
//! load and privileges and records a task of kind pipe whose body is the
//! load, bound to its table and stage by ID; `ALTER PIPE`, `SHOW PIPES` and
//! `DROP PIPE` act on pipes only (NSQL-STG-007, session half). The
//! gateway's runner runs the recorded load as the pipe's owner.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use arrow::array::{Array, StringArray};
use async_trait::async_trait;
use datafusion::common::TableReference;
use lakespace_sql::ErrorCode;
use lakespace_sql::error::{LakeSpaceError, Result};
use lakespace_sql::plan::ddl::{Created, NewTable, TableChange, TableDdl};
use lakespace_sql::plan::loads::{LoadFile, LoadRecord, LoadRun, LoadScope};
use lakespace_sql::plan::policy::{
    Actor, OwnerLookup, PolicyProvider, Privilege, Securable, TablePolicy,
};
use lakespace_sql::plan::schedule::Schedule;
use lakespace_sql::plan::stages::{NewStage, StageCatalog, StageChange, StageInfo, StageLocation};
use lakespace_sql::plan::tasks::{
    NewTask, Overlap, TaskChange, TaskKind, TaskRun, TaskState, TaskStatus, render_statement,
};
use lakespace_sql::plan::{LakeSpaceSession, Output};

/// `loader` may create pipes in `sales.public`, insert into `t`, read the
/// stage `landing` and owns the pipes; `blind` may do all but read the
/// stage; `reader` all but insert; `watcher` may only monitor pipes.
#[derive(Debug)]
struct Grants;

impl PolicyProvider for Grants {
    fn table_policy(&self, _: &TableReference, _: &str) -> Result<TablePolicy> {
        Ok(TablePolicy::default())
    }

    fn may_activate(&self, _: &str, _: &str) -> Result<bool> {
        Ok(false)
    }

    fn revision(&self) -> Result<String> {
        Ok("r".into())
    }

    fn may(&self, role: &str, privilege: Privilege, object: &Securable) -> Result<bool> {
        let loads = matches!(role, "loader" | "blind" | "reader");
        Ok(match (privilege, object) {
            (Privilege::CreatePipe, Securable::Schema { schema, .. }) => {
                loads && schema == "public"
            }
            (Privilege::Insert, Securable::Table(t)) => {
                matches!(role, "loader" | "blind") && t.table() == "t"
            }
            (Privilege::Read, Securable::Stage(s)) => {
                matches!(role, "loader" | "reader") && s.table() == "landing"
            }
            (Privilege::Ownership | Privilege::Operate, Securable::Pipe(_)) => role == "loader",
            (Privilege::Monitor, Securable::Pipe(_)) => role == "watcher",
            (Privilege::Operate, Securable::Task(_)) => role == "operator",
            _ => false,
        })
    }
}

/// One stage, `sales.public.landing`.
#[derive(Debug)]
struct Stages;

#[async_trait]
impl StageCatalog for Stages {
    async fn create_stage(
        &self,
        _: &TableReference,
        _: &NewStage,
        _: Option<&StageInfo>,
    ) -> Result<()> {
        unreachable!()
    }
    async fn alter_stage(&self, _: &StageInfo, _: &StageChange) -> Result<()> {
        unreachable!()
    }
    async fn drop_stage(&self, _: &StageInfo) -> Result<()> {
        unreachable!()
    }
    async fn stages(&self, _: &str, _: Option<&TableReference>) -> Result<Vec<StageInfo>> {
        Ok(vec![StageInfo {
            name: TableReference::full("sales", "public", "landing"),
            id: "stage-1".into(),
            revision: 1,
            location: StageLocation::Internal {
                prefix: "memory://lake/_stages/stage-1/".into(),
                profile: "lake".into(),
            },
            path: None,
            format: None,
            owner_role: Some("loader".into()),
            comment: None,
            created_at: None,
        }])
    }
}

/// The recorded tasks and pipes, by name, and what was asked of them.
#[derive(Debug, Default)]
struct Store {
    defined: Mutex<BTreeMap<String, (String, NewTask, TaskState)>>,
    calls: Mutex<Vec<String>>,
    /// Recorded runs, by task ID, and the task IDs each `task_runs` asked for.
    runs: Mutex<Vec<(String, TaskRun)>>,
    asked: Mutex<Vec<Vec<String>>>,
    /// Recorded loads, and the scope each `loads` was asked with.
    loads: Mutex<Vec<LoadRecord>>,
    load_scopes: Mutex<Vec<String>>,
}

impl Store {
    fn pipe(&self, name: &str) -> (String, NewTask, TaskState) {
        self.defined.lock().unwrap()[name].clone()
    }
}

#[async_trait]
impl TableDdl for Store {
    async fn create_table(&self, _: &TableReference, _: &NewTable) -> Result<Created> {
        unreachable!()
    }

    async fn alter_table(&self, _: &TableReference, _: &TableChange) -> Result<()> {
        unreachable!()
    }

    async fn drop_table(&self, _: &TableReference, _: bool) -> Result<()> {
        unreachable!()
    }

    async fn object_ids(&self, objects: &[TableReference]) -> Result<Vec<String>> {
        objects
            .iter()
            .map(|o| match o.table() {
                "t" => Ok("table-t".to_owned()),
                _ => Err(LakeSpaceError::new(ErrorCode::ObjectNotFound, "missing")),
            })
            .collect()
    }

    async fn create_task(
        &self,
        task: &TableReference,
        new: &NewTask,
        replace: Option<&str>,
    ) -> Result<()> {
        let mut defined = self.defined.lock().unwrap();
        let key = task.to_string();
        let id = match (defined.get(&key), replace) {
            (Some((id, ..)), Some(r)) if id == r => id.clone(),
            (Some(_), _) => {
                return Err(LakeSpaceError::new(ErrorCode::ObjectExists, "exists"));
            }
            (None, _) => format!("id-{}", defined.len() + 1),
        };
        defined.insert(key, (id, new.clone(), TaskState::Suspended));
        Ok(())
    }

    async fn task_status(
        &self,
        _: &str,
        task: Option<&TableReference>,
        kind: TaskKind,
    ) -> Result<Vec<TaskStatus>> {
        Ok(self
            .defined
            .lock()
            .unwrap()
            .iter()
            .filter(|(name, (_, new, _))| {
                new.kind == kind && task.is_none_or(|t| t.to_string() == **name)
            })
            .map(|(name, (id, new, state))| {
                let mut parts = name.split('.');
                let (d, s, n) = (
                    parts.next().unwrap(),
                    parts.next().unwrap(),
                    parts.next().unwrap(),
                );
                TaskStatus {
                    id: id.clone(),
                    name: TableReference::full(d, s, n),
                    owner_role: Some(new.run_role.clone()),
                    owner_principal: new.owner_principal.clone(),
                    run_role: new.run_role.clone(),
                    state: *state,
                    schedule: new
                        .schedule
                        .as_ref()
                        .map(lakespace_sql::plan::tasks::schedule_text),
                    condition: None,
                    after: None,
                    finalizer_of: None,
                    overlap: new.overlap,
                    retries: new.retries,
                    timeout_seconds: None,
                    definition: new.body[0].clone(),
                    comment: new.comment.clone(),
                    created_at: None,
                    next_run_at: None,
                    last_run_state: None,
                    last_run_at: None,
                    last_scheduled_at: None,
                }
            })
            .collect())
    }

    async fn loads(
        &self,
        database: &str,
        scope: LoadScope<'_>,
        limit: usize,
    ) -> Result<Vec<LoadRecord>> {
        self.load_scopes.lock().unwrap().push(format!("{scope:?}"));
        let mut loads: Vec<LoadRecord> = self
            .loads
            .lock()
            .unwrap()
            .iter()
            .filter(|l| l.table.catalog() == Some(database))
            .filter(|l| match scope {
                LoadScope::Everyone => true,
                LoadScope::Visible { user, pipes } => {
                    l.user == user || l.run.as_ref().is_some_and(|r| pipes.contains(&r.task_id))
                }
            })
            .cloned()
            .collect();
        loads.sort_by_key(|l| std::cmp::Reverse(l.finished_at));
        loads.truncate(limit);
        Ok(loads)
    }

    async fn task_runs(
        &self,
        _: &str,
        tasks: &[String],
        kind: TaskKind,
        limit: usize,
    ) -> Result<Vec<TaskRun>> {
        self.asked.lock().unwrap().push(tasks.to_vec());
        let mut runs: Vec<TaskRun> = self
            .runs
            .lock()
            .unwrap()
            .iter()
            .filter(|(id, run)| run.kind == kind && tasks.contains(id))
            .map(|(_, run)| run.clone())
            .collect();
        runs.sort_by_key(|r| std::cmp::Reverse(r.scheduled_at));
        runs.truncate(limit);
        Ok(runs)
    }

    async fn alter_task(&self, task: &TableReference, id: &str, change: &TaskChange) -> Result<()> {
        let mut defined = self.defined.lock().unwrap();
        let entry = defined
            .get_mut(&task.to_string())
            .filter(|(known, ..)| known == id)
            .ok_or_else(|| LakeSpaceError::new(ErrorCode::ObjectNotFound, "missing"))?;
        entry.2 = match change {
            TaskChange::Resume | TaskChange::ResumeAfter(_) => TaskState::Started,
            TaskChange::Suspend => TaskState::Suspended,
            TaskChange::Owner(role) => {
                entry.1.run_role = role.clone();
                entry.2
            }
            TaskChange::RunAs(user) => {
                entry.1.owner_principal = user.clone();
                entry.2
            }
            other => unreachable!("{other:?}"),
        };
        self.calls
            .lock()
            .unwrap()
            .push(format!("{change:?} {task}"));
        Ok(())
    }

    async fn drop_task(&self, task: &TableReference, id: &str) -> Result<()> {
        let mut defined = self.defined.lock().unwrap();
        match defined.get(&task.to_string()) {
            Some((known, ..)) if known == id => {
                defined.remove(&task.to_string());
                Ok(())
            }
            _ => Err(LakeSpaceError::new(ErrorCode::ObjectNotFound, "missing")),
        }
    }

    async fn execute_task(
        &self,
        task: &TableReference,
        id: &str,
        request: &lakespace_sql::plan::tasks::ManualRun,
    ) -> Result<String> {
        if self
            .defined
            .lock()
            .unwrap()
            .get(&task.to_string())
            .is_none_or(|(known, ..)| known != id)
        {
            return Err(LakeSpaceError::new(ErrorCode::ObjectNotFound, "missing"));
        }
        self.calls.lock().unwrap().push(format!(
            "execute {task} by {} as {}",
            request.user,
            if request.as_requester {
                "requester"
            } else {
                "run-as user"
            }
        ));
        Ok("run-1".into())
    }
}

fn session(role: &str, store: &Arc<Store>) -> LakeSpaceSession {
    let mut s = LakeSpaceSession::new();
    s.set_policy_provider(Arc::new(Grants));
    s.set_user("alice");
    s.set_role(role);
    s.set_stages(Arc::new(Stages));
    s.set_table_ddl(store.clone());
    s
}

async fn run(role: &str, store: &Arc<Store>, sql: &str) -> Result<LakeSpaceSession> {
    let mut s = session(role, store);
    s.execute(sql).await?;
    Ok(s)
}

const PIPE: &str = "create pipe sales.public.p auto_ingest = true comment = 'daily' \
                    as copy into sales.public.t from @sales.public.landing/daily \
                    format = (type = csv header = true)";

/// NSQL-STG-007 (session half): the pipe is a task of kind pipe owned by
/// the creating user and role, polling every minute, its load bound to the
/// table and stage by ID and skipping a bad file; `AUTO_INGEST` starts it.
#[tokio::test]
async fn nsql_stg_007_create_pipe_records_its_load_for_the_owner() {
    let store = Arc::new(Store::default());
    run("loader", &store, PIPE).await.unwrap();
    let (_, new, state) = store.pipe("sales.public.p");
    assert_eq!(new.kind, TaskKind::Pipe);
    assert_eq!(
        (new.owner_principal.as_str(), new.run_role.as_str()),
        ("alice", "loader")
    );
    assert_eq!(
        new.schedule,
        Some(Schedule::every(Duration::from_secs(60)).unwrap())
    );
    assert_eq!(new.overlap, Overlap::Skip);
    assert_eq!(new.comment.as_deref(), Some("daily"));
    assert_eq!(
        new.bindings,
        BTreeMap::from([
            ("sales.public.landing".to_owned(), "stage-1".to_owned()),
            ("sales.public.t".to_owned(), "table-t".to_owned()),
        ])
    );
    assert_eq!(new.body.len(), 1);
    let body = new.body[0].to_ascii_lowercase();
    assert!(body.starts_with("copy into sales.public.t"), "{body}");
    assert!(body.contains("on_error = skip_file"), "{body}");
    assert_eq!(state, TaskState::Started);
    assert_eq!(*store.calls.lock().unwrap(), ["Resume sales.public.p"]);

    // At run time the load names the table and stage as they are now.
    let renamed = render_statement(
        &new.body[0],
        &HashMap::from([
            (
                "sales.public.t".to_owned(),
                TableReference::full("sales", "public", "orders"),
            ),
            (
                "sales.public.landing".to_owned(),
                TableReference::full("sales", "public", "inbox"),
            ),
        ]),
    )
    .unwrap()
    .to_ascii_lowercase();
    assert!(
        renamed.starts_with(
            "copy into \"sales\".\"public\".\"orders\" from @\"sales\".\"public\".\"inbox\"/daily"
        ),
        "{renamed}"
    );

    // A pipe is not a task, and a task is not a pipe.
    let mut s = session("loader", &store);
    let names = |out: Vec<arrow::array::RecordBatch>| -> Vec<String> {
        out.iter()
            .flat_map(|b| {
                let c = b.column_by_name("name").unwrap();
                let c = c.as_any().downcast_ref::<StringArray>().unwrap();
                (0..c.len())
                    .map(|i| c.value(i).to_owned())
                    .collect::<Vec<_>>()
            })
            .collect()
    };
    assert_eq!(
        names(s.execute("show pipes in database sales").await.unwrap()),
        ["p"]
    );
    assert!(names(s.execute("show tasks in database sales").await.unwrap()).is_empty());
    // DROP TASK asks for a task's privileges, which a pipe's owner does not
    // hold on a task of that name, and leaves the pipe.
    let e = s.execute("drop task sales.public.p").await.err().unwrap();
    assert_eq!(e.code, ErrorCode::PermissionDenied, "{e:?}");
    assert_eq!(store.defined.lock().unwrap().len(), 1);

    // REFRESH loads now; SUSPEND stops the schedule; DROP removes it.
    let out = s
        .execute_stream("alter pipe sales.public.p refresh")
        .await
        .unwrap();
    assert!(matches!(out, Output::Done));
    assert_eq!(
        s.notice().as_deref(),
        Some("pipe sales.public.p queued load run-1")
    );
    s.execute("alter pipe sales.public.p suspend")
        .await
        .unwrap();
    assert_eq!(store.pipe("sales.public.p").2, TaskState::Suspended);
    assert_eq!(
        store.calls.lock().unwrap()[1..],
        [
            "execute sales.public.p by alice as run-as user".to_owned(),
            "Suspend sales.public.p".to_owned()
        ]
    );
    s.execute("drop pipe sales.public.p").await.unwrap();
    assert!(store.defined.lock().unwrap().is_empty());
    s.execute("drop pipe if exists sales.public.p")
        .await
        .unwrap();
}

/// Without `AUTO_INGEST` the pipe waits for `RESUME`; `OR REPLACE` keeps
/// its ID and `IF NOT EXISTS` leaves it alone.
#[tokio::test]
async fn a_pipe_without_auto_ingest_waits_and_replaces_in_place() {
    let store = Arc::new(Store::default());
    let plain = "create pipe sales.public.p as copy into sales.public.t \
                 from @sales.public.landing format = (type = json) on_error = abort";
    run("loader", &store, plain).await.unwrap();
    let (id, new, state) = store.pipe("sales.public.p");
    assert_eq!(state, TaskState::Suspended);
    assert!(store.calls.lock().unwrap().is_empty());
    // The written ON_ERROR stays.
    let body = new.body[0].to_ascii_lowercase();
    assert!(
        body.contains("on_error = abort") && !body.contains("skip_file"),
        "{body}"
    );

    let e = run("loader", &store, plain).await.err().unwrap();
    assert_eq!(e.code, ErrorCode::ObjectExists, "{e:?}");
    let s = run(
        "loader",
        &store,
        &plain.replace("create pipe", "create pipe if not exists"),
    )
    .await
    .unwrap();
    assert!(s.notice().unwrap().contains("already exists"));
    run(
        "loader",
        &store,
        &plain.replace("create pipe", "create or replace pipe"),
    )
    .await
    .unwrap();
    assert_eq!(store.pipe("sales.public.p").0, id);
    run("loader", &store, "alter pipe sales.public.p resume")
        .await
        .unwrap();
    assert_eq!(store.pipe("sales.public.p").2, TaskState::Started);
}

/// The privileges come first, and a load a pipe cannot run is refused at
/// `CREATE`.
#[tokio::test]
async fn create_pipe_refuses_what_it_cannot_run() {
    let store = Arc::new(Store::default());
    let into = "copy into sales.public.t from @sales.public.landing format = (type = csv)";
    for (role, sql, code) in [
        (
            "watcher",
            format!("create pipe sales.public.p as {into}"),
            ErrorCode::PermissionDenied,
        ),
        (
            "loader",
            format!("create pipe sales.other.p as {into}"),
            ErrorCode::PermissionDenied,
        ),
        (
            "reader",
            format!("create pipe sales.public.p as {into}"),
            ErrorCode::PermissionDenied,
        ),
        (
            "blind",
            format!("create pipe sales.public.p as {into}"),
            ErrorCode::ObjectNotFound,
        ),
        (
            "loader",
            format!("create pipe sales.public.p as {into} force = true"),
            ErrorCode::InvalidProperty,
        ),
        (
            "loader",
            format!("create pipe sales.public.p as {into} max_file_size = 10"),
            ErrorCode::InvalidProperty,
        ),
        (
            "loader",
            "create pipe sales.public.p as copy into @sales.public.landing from sales.public.t"
                .to_owned(),
            ErrorCode::FeatureUnsupported,
        ),
        (
            "loader",
            "create pipe sales.public.p as copy into sales.public.nope \
             from @sales.public.landing"
                .to_owned(),
            ErrorCode::PermissionDenied,
        ),
    ] {
        let e = run(role, &store, &sql).await.err().unwrap();
        assert_eq!(e.code, code, "{role}: {sql}: {e:?}");
    }
    assert!(store.defined.lock().unwrap().is_empty());

    // Operating a pipe needs OPERATE on it; monitoring only lists it.
    run(
        "loader",
        &store,
        &format!("create pipe sales.public.p as {into}"),
    )
    .await
    .unwrap();
    let e = run("watcher", &store, "alter pipe sales.public.p refresh")
        .await
        .err()
        .unwrap();
    assert_eq!(e.code, ErrorCode::PermissionDenied, "{e:?}");
    let mut s = session("watcher", &store);
    let out = s.execute("describe pipe sales.public.p").await.unwrap();
    assert!(!out.is_empty());
    let e = run("watcher", &store, "drop pipe sales.public.p")
        .await
        .err()
        .unwrap();
    assert_eq!(e.code, ErrorCode::PermissionDenied, "{e:?}");
}

/// [`Grants`] with the policy store: owners that record each transfer,
/// who may activate which role, and who holds `IMPERSONATE` on whom.
/// `bob` may activate `analyst`; `carol` nothing. `loader` and `deputy`
/// hold `IMPERSONATE` on `bob`, and `deputy` owns no pipe.
#[derive(Debug, Default)]
struct PolicyStoreLog {
    transfers: Mutex<Vec<String>>,
}

#[derive(Debug)]
struct PolicyStore(Arc<PolicyStoreLog>);

/// How a transfer is recorded: `DROP CURRENT GRANTS` is marked.
fn dropping(drop_grants: bool) -> &'static str {
    if drop_grants { " dropping grants" } else { "" }
}

#[async_trait]
impl OwnerLookup for PolicyStore {
    async fn owner(&self, _: &Securable) -> Result<Option<String>> {
        Ok(None)
    }

    async fn transfer_catalog_object(
        &self,
        kind: lakespace_sql::ast::ObjectKind,
        object: &Securable,
        role: &str,
        actor: &Actor,
        drop_grants: bool,
    ) -> Result<()> {
        self.0.transfers.lock().unwrap().push(format!(
            "{kind} {object} to {role} by {}/{}{}",
            actor.user,
            actor.role,
            dropping(drop_grants)
        ));
        Ok(())
    }

    async fn transfer(
        &self,
        object: &Securable,
        role: &str,
        actor: &Actor,
        drop_grants: bool,
    ) -> Result<()> {
        self.0.transfers.lock().unwrap().push(format!(
            "{object} to {role} by {}/{}{}",
            actor.user,
            actor.role,
            dropping(drop_grants)
        ));
        Ok(())
    }
}

#[derive(Debug)]
struct Governed(Arc<PolicyStoreLog>);

impl PolicyProvider for Governed {
    fn table_policy(&self, t: &TableReference, role: &str) -> Result<TablePolicy> {
        Grants.table_policy(t, role)
    }

    fn may_activate(&self, user: &str, role: &str) -> Result<bool> {
        Ok(matches!(
            (user, role),
            ("bob", "analyst") | ("bob", "loader")
        ))
    }

    fn revision(&self) -> Result<String> {
        Ok("r".into())
    }

    fn may(&self, role: &str, privilege: Privilege, object: &Securable) -> Result<bool> {
        Grants.may(role, privilege, object)
    }

    fn may_impersonate(&self, role: &str, user: &str) -> Result<bool> {
        Ok(matches!((role, user), ("loader" | "deputy", "bob")))
    }

    fn owners(&self) -> Option<Arc<dyn OwnerLookup>> {
        Some(Arc::new(PolicyStore(self.0.clone())))
    }
}

async fn governed(
    role: &str,
    store: &Arc<Store>,
    policy: &Arc<PolicyStoreLog>,
    sql: &str,
) -> Result<()> {
    let mut s = session(role, store);
    s.set_policy_provider(Arc::new(Governed(policy.clone())));
    s.execute(sql).await.map(|_| ())
}

#[tokio::test]
async fn ownership_dispatch_preserves_kind_actor_and_current_grants() {
    let store = Arc::new(Store::default());
    let policy = Arc::new(PolicyStoreLog::default());
    for kind in [
        "schema",
        "table",
        "view",
        "stream",
        "stage",
        "task",
        "dynamic table",
        "function",
    ] {
        for (suffix, recorded) in [
            ("", ""),
            (" keep current grants", ""),
            (" drop current grants", " dropping grants"),
        ] {
            let name = if kind == "schema" {
                "sales.public"
            } else {
                "sales.public.object_name"
            };
            let sql = format!("grant ownership on {kind} {name} to role Analyst{suffix}");
            governed("accountadmin", &store, &policy, &sql)
                .await
                .unwrap();
            let events = policy.transfers.lock().unwrap();
            let event = events.last().unwrap().to_ascii_lowercase();
            assert!(
                event.starts_with(kind)
                    && event.contains(name)
                    && event.ends_with(&format!("to analyst by alice/accountadmin{recorded}")),
                "{event}"
            );
        }
    }
    let count = policy.transfers.lock().unwrap().len();
    for (target, suffix, reason) in [
        ("database sales", "", "object ID"),
        ("connection account_connection", "", "object ID"),
        ("database sales", " drop current grants", "object ID"),
    ] {
        let sql = format!("grant ownership on {target} to role analyst{suffix}");
        let error = governed("accountadmin", &store, &policy, &sql)
            .await
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::FeatureUnsupported);
        assert!(error.message.contains(reason), "{error:?}");
    }
    let error = governed(
        "watcher",
        &store,
        &policy,
        "grant ownership on table sales.public.t to role watcher",
    )
    .await
    .unwrap_err();
    assert_eq!(error.code, ErrorCode::PermissionDenied);
    assert_eq!(policy.transfers.lock().unwrap().len(), count);
}

/// The W5 migration of a pipe (W5_CUTOVER_PLAN R8): the cutover operator
/// creates it, gives its ownership to the original owner role in the
/// policy store and makes it run as the original owner, so it never runs
/// as `accountadmin`.
#[tokio::test]
async fn grant_ownership_and_run_as_user_move_a_pipe_to_its_owner() {
    let (store, policy) = (
        Arc::new(Store::default()),
        Arc::new(PolicyStoreLog::default()),
    );
    run("loader", &store, PIPE).await.unwrap();
    let p = "sales.public.p";
    governed(
        "accountadmin",
        &store,
        &policy,
        &format!("grant ownership on pipe {p} to role Analyst"),
    )
    .await
    .unwrap();
    assert_eq!(
        policy.transfers.lock().unwrap().as_slice(),
        [format!("pipe {p} to analyst by alice/accountadmin")]
    );
    assert_eq!(store.pipe(p).1.run_role, "analyst");
    // DROP CURRENT GRANTS reaches the store with the pipe's transfer.
    governed(
        "accountadmin",
        &store,
        &policy,
        &format!("grant ownership on pipe {p} to role analyst drop current grants"),
    )
    .await
    .unwrap();
    assert_eq!(
        policy.transfers.lock().unwrap().last().unwrap(),
        &format!("pipe {p} to analyst by alice/accountadmin dropping grants")
    );
    assert_eq!(store.pipe(p).1.run_role, "analyst");
    // The run-as user must be able to activate the pipe's role.
    let e = governed(
        "accountadmin",
        &store,
        &policy,
        &format!("alter pipe {p} set run_as_user = carol"),
    )
    .await
    .unwrap_err();
    assert_eq!(e.code, ErrorCode::PermissionDenied, "{e:?}");
    assert_eq!(store.pipe(p).1.owner_principal, "alice");
    governed(
        "accountadmin",
        &store,
        &policy,
        &format!("alter pipe {p} set run_as_user = bob"),
    )
    .await
    .unwrap();
    assert_eq!(store.pipe(p).1.owner_principal, "bob");
    let out = session("loader", &store)
        .execute(&format!("describe pipe {p}"))
        .await
        .unwrap();
    assert!(!out.is_empty());
}

#[tokio::test]
async fn changing_a_pipes_owner_or_run_as_user_needs_both_privileges() {
    let (store, policy) = (
        Arc::new(Store::default()),
        Arc::new(PolicyStoreLog::default()),
    );
    run("loader", &store, PIPE).await.unwrap();
    let p = "sales.public.p";
    for (role, sql, code) in [
        // Not the owner.
        (
            "watcher",
            format!("grant ownership on pipe {p} to role watcher"),
            ErrorCode::PermissionDenied,
        ),
        // IMPERSONATE on bob, but not OWNERSHIP of the pipe.
        (
            "deputy",
            format!("alter pipe {p} set run_as_user = bob"),
            ErrorCode::PermissionDenied,
        ),
        // OWNERSHIP of the pipe, but not IMPERSONATE on carol.
        (
            "loader",
            format!("alter pipe {p} set run_as_user = carol"),
            ErrorCode::PermissionDenied,
        ),
        (
            "loader",
            format!("alter pipe {p} set auto_ingest = false"),
            ErrorCode::InvalidProperty,
        ),
        (
            "loader",
            format!("alter pipe {p} set run_as_user = bob comment = 'x'"),
            ErrorCode::InvalidProperty,
        ),
        (
            "loader",
            "grant ownership on pipe sales.public.nope to role analyst".to_owned(),
            ErrorCode::ObjectNotFound,
        ),
    ] {
        let e = governed(role, &store, &policy, &sql).await.unwrap_err();
        assert_eq!(e.code, code, "{role}: {sql}: {e:?}");
    }
    assert!(policy.transfers.lock().unwrap().is_empty());
    assert_eq!(store.pipe(p).1.owner_principal, "alice");
    assert_eq!(store.pipe(p).1.run_role, "loader");

    // The owner that holds IMPERSONATE on bob, who may activate its role.
    governed(
        "loader",
        &store,
        &policy,
        &format!("alter pipe {p} set run_as_user = bob"),
    )
    .await
    .unwrap();
    assert_eq!(store.pipe(p).1.owner_principal, "bob");

    // A new pipe runs as its creator; without the policy store nothing transfers.
    let e = run(
        "loader",
        &store,
        "create pipe sales.public.q run_as_user = bob as copy into sales.public.t \
         from @sales.public.landing format = (type = csv)",
    )
    .await
    .err()
    .unwrap();
    assert_eq!(e.code, ErrorCode::InvalidProperty, "{e:?}");
    let e = run(
        "loader",
        &store,
        &format!("grant ownership on pipe {p} to role analyst"),
    )
    .await
    .err()
    .unwrap();
    assert_eq!(e.code, ErrorCode::FeatureUnsupported, "{e:?}");
}

/// W5 R7 (decided 2026-12-06): a migrated task's scheduled runs are pinned
/// to an execution account with `ALTER TASK ... SET RUN_AS_USER`, under the
/// same checks as a pipe's; `EXECUTE TASK` is the requester's run under the
/// requester's active role, admitted on `OPERATE`; `RESUME AFTER` takes an
/// RFC 3339 instant.
#[tokio::test]
async fn a_tasks_schedule_is_pinned_and_execute_task_is_the_requesters() {
    let (store, policy) = (
        Arc::new(Store::default()),
        Arc::new(PolicyStoreLog::default()),
    );
    let k = "sales.public.k";
    store.defined.lock().unwrap().insert(
        k.to_owned(),
        (
            "id-k".to_owned(),
            NewTask {
                kind: TaskKind::Task,
                owner_principal: "alice".into(),
                service_purpose: None,
                after: vec![],
                finalizer_of: None,
                run_role: "analyst".into(),
                body: vec!["SELECT 1".into()],
                bindings: BTreeMap::new(),
                schedule: Some(Schedule::every(Duration::from_secs(3600)).unwrap()),
                when_streams: vec![],
                when_connectives: vec![],
                overlap: Overlap::Skip,
                retries: 0,
                timeout: None,
                comment: None,
            },
            TaskState::Suspended,
        ),
    );
    for (sql, code) in [
        // carol cannot activate analyst.
        (
            format!("alter task {k} set run_as_user = carol"),
            ErrorCode::PermissionDenied,
        ),
        (
            format!("alter task {k} set run_as_user = bob comment = 'x'"),
            ErrorCode::InvalidProperty,
        ),
        (
            format!("alter task {k} resume after 'yesterday'"),
            ErrorCode::InvalidProperty,
        ),
        (
            format!("alter task {k} resume after '2026-12-06 09:00:00'"),
            ErrorCode::InvalidProperty,
        ),
    ] {
        let e = governed("accountadmin", &store, &policy, &sql)
            .await
            .unwrap_err();
        assert_eq!(e.code, code, "{sql}: {e:?}");
    }
    assert_eq!(store.pipe(k).1.owner_principal, "alice");
    governed(
        "accountadmin",
        &store,
        &policy,
        &format!("alter task {k} set run_as_user = bob"),
    )
    .await
    .unwrap();
    assert_eq!(store.pipe(k).1.owner_principal, "bob");

    // Not the owner and no IMPERSONATE: refused.
    let e = governed(
        "watcher",
        &store,
        &policy,
        &format!("alter task {k} set run_as_user = bob"),
    )
    .await
    .unwrap_err();
    assert_eq!(e.code, ErrorCode::PermissionDenied, "{e:?}");

    run("operator", &store, &format!("execute task {k}"))
        .await
        .unwrap();
    assert_eq!(
        store.calls.lock().unwrap().last().unwrap(),
        &format!("execute {k} by alice as requester")
    );
    let e = run("watcher", &store, &format!("execute task {k}"))
        .await
        .err()
        .unwrap();
    assert_eq!(e.code, ErrorCode::PermissionDenied, "{e:?}");

    run(
        "operator",
        &store,
        &format!("alter task {k} resume after '2026-12-06T09:00:00+07:00'"),
    )
    .await
    .unwrap();
    let last = store.calls.lock().unwrap().last().unwrap().clone();
    assert!(last.starts_with("ResumeAfter("), "{last}");
    assert_eq!(store.pipe(k).2, TaskState::Started);
}

fn recorded_run(store: &Store, pipe: &str, run: &str, minute: u64, state: &str) {
    let (id, new, _) = store.pipe(&format!("sales.public.{pipe}"));
    store.runs.lock().unwrap().push((
        id,
        TaskRun {
            run_id: run.into(),
            name: TableReference::full("sales", "public", pipe),
            kind: TaskKind::Pipe,
            trigger: "schedule".into(),
            state: state.into(),
            run_as_user: new.owner_principal.clone(),
            run_as_role: new.run_role.clone(),
            requested_by: None,
            scheduled_at: std::time::UNIX_EPOCH + Duration::from_secs(minute * 60),
            started_at: None,
            finished_at: None,
            attempt: 1,
            failed_statement: None,
            error_code: (state == "failed").then(|| "LAKESPACE_LOAD_FAILED".into()),
            reason: None,
        },
    ));
}

fn column(out: &[arrow::array::RecordBatch], name: &str) -> Vec<String> {
    out.iter()
        .flat_map(|b| {
            let c = b.column_by_name(name).unwrap();
            let c = c.as_any().downcast_ref::<StringArray>().unwrap();
            (0..c.len())
                .map(|i| c.value(i).to_owned())
                .collect::<Vec<_>>()
        })
        .collect()
}

/// NSQL-TASK-010: `SHOW TASK RUNS` and `information_schema.task_runs` list
/// the recorded runs (a pipe's loads included) of the tasks and pipes the
/// active role may monitor or operate, newest first. The visible tasks are
/// decided before any run is read, so the hook is never asked for another's.
#[tokio::test]
async fn nsql_task_010_task_runs_list_what_the_role_may_monitor_newest_first() {
    let store = Arc::new(Store::default());
    run("loader", &store, PIPE).await.unwrap();
    let other = PIPE.replace("sales.public.p ", "sales.public.q ");
    run("loader", &store, &other).await.unwrap();
    recorded_run(&store, "p", "r1", 1, "succeeded");
    recorded_run(&store, "q", "r2", 2, "failed");
    recorded_run(&store, "p", "r3", 3, "running");

    // The owner (and a role that may only monitor pipes) sees every run.
    for role in ["loader", "watcher"] {
        let mut s = session(role, &store);
        let out = s.execute("show task runs in database sales").await.unwrap();
        assert_eq!(column(&out, "run_id"), ["r3", "r2", "r1"], "{role}");
        assert_eq!(column(&out, "name"), ["p", "q", "p"], "{role}");
        assert_eq!(column(&out, "kind"), ["pipe", "pipe", "pipe"], "{role}");
        assert_eq!(column(&out, "state"), ["running", "failed", "succeeded"]);
        assert_eq!(column(&out, "run_as_role"), ["loader", "loader", "loader"]);
    }

    // LIKE names the task; LIMIT keeps the newest.
    let mut s = session("loader", &store);
    let out = s
        .execute("show task runs like 'Q' in database sales")
        .await
        .unwrap();
    assert_eq!(column(&out, "run_id"), ["r2"]);
    let out = s
        .execute("show task runs in database sales limit 2")
        .await
        .unwrap();
    assert_eq!(column(&out, "run_id"), ["r3", "r2"]);

    // The view holds the same rows as SHOW for the database.
    let shown = s.execute("show task runs in database sales").await.unwrap();
    let viewed = s
        .execute("select * from sales.information_schema.task_runs")
        .await
        .unwrap();
    assert_eq!(column(&viewed, "run_id"), column(&shown, "run_id"));
    assert_eq!(viewed[0].schema().fields(), shown[0].schema().fields());

    // A role that may only operate tasks sees no pipe's runs, and the hook
    // is never asked for a pipe it may not see.
    store.asked.lock().unwrap().clear();
    let mut s = session("operator", &store);
    let out = s.execute("show task runs in database sales").await.unwrap();
    assert!(column(&out, "run_id").is_empty());
    assert!(store.asked.lock().unwrap().iter().all(Vec::is_empty));
}

fn recorded_load(
    store: &Store,
    id: &str,
    user: &str,
    table: &str,
    minute: u64,
    pipe: Option<&str>,
) {
    let run = pipe.map(|p| LoadRun {
        task_id: store.pipe(&format!("sales.public.{p}")).0,
        run_id: format!("run-{id}"),
    });
    let at = std::time::UNIX_EPOCH + Duration::from_secs(minute * 60);
    store.loads.lock().unwrap().push(LoadRecord {
        load_id: id.into(),
        table: TableReference::full("sales", "public", table),
        stage: TableReference::full("sales", "public", "landing"),
        user: user.into(),
        role: "loader".into(),
        run,
        pipe: pipe.map(|p| TableReference::partial("public", p)),
        state: "loaded".into(),
        error_code: None,
        rows_loaded: 2,
        rows_rejected: 0,
        first_rejected: None,
        files: vec![LoadFile {
            file: "daily/a.csv".into(),
            status: "LOADED".into(),
            rows_loaded: 2,
            rows_rejected: 0,
            note: None,
        }],
        started_at: at,
        finished_at: at,
    });
}

/// NSQL-STG-009 (listing): `SHOW LOADS` and `information_schema.loads`
/// list, newest first, the loads of the signed-in user, every load under
/// `accountadmin`, and a pipe's loads for a role that may monitor or
/// operate the pipe. A role that only reads the table sees none of them.
#[tokio::test]
async fn nsql_stg_009_loads_are_listed_to_who_may_see_them() {
    let store = Arc::new(Store::default());
    run("loader", &store, PIPE).await.unwrap();
    recorded_load(&store, "l1", "alice", "t", 1, None);
    recorded_load(&store, "l2", "bob", "t", 2, Some("p"));
    recorded_load(&store, "l3", "carol", "u", 3, None);

    let shown = |role: &str, user: &str, sql: &str| {
        let store = store.clone();
        let (role, user, sql) = (role.to_owned(), user.to_owned(), sql.to_owned());
        async move {
            let mut s = session(&role, &store);
            s.set_user(user);
            let out = s.execute(&sql).await.unwrap();
            column(&out, "load_id")
        }
    };
    let all = "show loads in database sales";
    // Everything under accountadmin.
    assert_eq!(shown("accountadmin", "root", all).await, ["l3", "l2", "l1"]);
    // alice's own load, and the pipe's load for a role that monitors it.
    assert_eq!(shown("watcher", "alice", all).await, ["l2", "l1"]);
    assert_eq!(shown("loader", "alice", all).await, ["l2", "l1"]);
    // A role that cannot see the pipe: only alice's own.
    assert_eq!(shown("operator", "alice", all).await, ["l1"]);
    // dave reads the table but neither loaded nor monitors: nothing.
    assert!(shown("reader", "dave", all).await.is_empty());
    let scopes = store.load_scopes.lock().unwrap().clone();
    assert!(
        scopes.iter().any(|s| s.starts_with("Everyone")),
        "{scopes:?}"
    );
    assert!(
        scopes
            .iter()
            .any(|s| s.contains("user: \"dave\", pipes: []")),
        "{scopes:?}"
    );

    // LIKE names the table; the view holds what SHOW lists.
    assert_eq!(
        shown(
            "accountadmin",
            "root",
            "show loads like 'U' in database sales"
        )
        .await,
        ["l3"]
    );
    let mut s = session("watcher", &store);
    let shown = s.execute(all).await.unwrap();
    let viewed = s
        .execute("select * from sales.information_schema.loads")
        .await
        .unwrap();
    assert_eq!(column(&viewed, "load_id"), column(&shown, "load_id"));
    assert_eq!(viewed[0].schema().fields(), shown[0].schema().fields());
    // A null pipe name reads as empty here: alice's load was not a pipe's.
    assert_eq!(column(&shown, "pipe_name"), ["p", ""]);
    assert_eq!(column(&shown, "pipe_schema"), ["public", ""]);
}
