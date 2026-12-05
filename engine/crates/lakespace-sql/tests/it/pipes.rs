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
use lakespace_sql::plan::policy::{PolicyProvider, Privilege, Securable, TablePolicy};
use lakespace_sql::plan::schedule::Schedule;
use lakespace_sql::plan::stages::{NewStage, StageCatalog, StageChange, StageInfo, StageLocation};
use lakespace_sql::plan::tasks::{
    NewTask, Overlap, TaskChange, TaskKind, TaskState, TaskStatus, render_statement,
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
                }
            })
            .collect())
    }

    async fn alter_task(&self, task: &TableReference, id: &str, change: &TaskChange) -> Result<()> {
        let mut defined = self.defined.lock().unwrap();
        let entry = defined
            .get_mut(&task.to_string())
            .filter(|(known, ..)| known == id)
            .ok_or_else(|| LakeSpaceError::new(ErrorCode::ObjectNotFound, "missing"))?;
        entry.2 = match change {
            TaskChange::Resume => TaskState::Started,
            TaskChange::Suspend => TaskState::Suspended,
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

    async fn execute_task(&self, task: &TableReference, id: &str, actor: &str) -> Result<String> {
        if self
            .defined
            .lock()
            .unwrap()
            .get(&task.to_string())
            .is_none_or(|(known, ..)| known != id)
        {
            return Err(LakeSpaceError::new(ErrorCode::ObjectNotFound, "missing"));
        }
        self.calls
            .lock()
            .unwrap()
            .push(format!("execute {task} by {actor}"));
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
            "execute sales.public.p by alice".to_owned(),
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
