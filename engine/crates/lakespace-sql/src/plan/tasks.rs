//! Tasks (grammar/pipelines.md §5, M5-005): `CREATE | ALTER | DROP TASK`,
//! `SHOW TASKS`, `DESCRIBE TASK` and `EXECUTE TASK`.
//!
//! - **Recorded, not run, here.** The session checks the statement and its
//!   privileges and passes a [`NewTask`] or a [`TaskChange`] to its
//!   [`TableDdl`](super::ddl::TableDdl) hook, which records it. The
//!   gateway's task runner runs it.
//! - **Identity.** A scheduled or stream-triggered run runs as the task's
//!   run-as user (its creator, or the user `ALTER TASK ... SET RUN_AS_USER`
//!   pins), under the role active at `CREATE` or the role `GRANT OWNERSHIP`
//!   gave it; both are checked again before every run. `EXECUTE TASK` runs
//!   as the requesting user under that user's active role, which needs
//!   `OPERATE` (or ownership) of the task; each statement then runs with the
//!   requester's privileges. There is no `EXECUTE AS` and no warehouse.
//! - **Body.** One statement, or a `BEGIN ... END` block whose statements
//!   run in order, each with autocommit, stopping at the first error. The
//!   statements are recorded as written.
//! - **Streams.** `WHEN STREAM s HAS DATA` binds each stream by its ID at
//!   `CREATE`.
//! - **Privileges.** `CREATE TASK` needs `CREATE TASK` on the schema; `RESUME`,
//!   `SUSPEND` and `EXECUTE TASK` need `OPERATE`; `SET` and `UNSET` need
//!   `ALTER`; `DROP` needs `DROP`. The owner holds all of them. `SHOW TASKS`
//!   lists tasks visible through `MONITOR` or `OPERATE`.
//! - Graph predecessors and the finalizer root bind to stable task IDs.
//!   The gateway validates and snapshots the graph before running it.
//! - **Pipes.** A pipe ([`TaskKind::Pipe`], `super::pipes`) runs on the
//!   same schedule and runner. `DROP`, `ALTER ... RESUME | SUSPEND`,
//!   `SHOW` and `DESCRIBE` serve both kinds here, each in its own name
//!   space of privileges: a pipe's are asked on the pipe.

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use std::time::SystemTime;

use arrow::array::{Array, ArrayRef, Int64Array, StringArray, TimestampMicrosecondArray};
use arrow::datatypes::{DataType, Field, Schema, TimeUnit};
use arrow::record_batch::RecordBatch;
use datafusion::common::TableReference;
use sqlparser::ast::ObjectName;

use crate::ast::{
    Alter, AlterAction, Connective, Create, CreateBody, Drop, ObjectKind, Property, PropertyValue,
    Show, TaskBody,
};
use crate::error::{ErrorCode, LakeSpaceError, Result};

use super::discovery::Within;
use super::schedule::Schedule;
use super::{LakeSpaceSession, engine_error, policy};

/// The most retries a task may have.
pub const MAX_RETRIES: u32 = 10;

/// What a scheduled run does while an earlier run of the task is running.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Overlap {
    /// The new run is skipped.
    #[default]
    Skip,
    /// The new run waits for the earlier one.
    Queue,
    /// The new run starts at once.
    Allow,
}

impl Overlap {
    pub fn as_str(self) -> &'static str {
        match self {
            Overlap::Skip => "SKIP",
            Overlap::Queue => "QUEUE",
            Overlap::Allow => "ALLOW",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s.to_ascii_uppercase().as_str() {
            "SKIP" => Some(Overlap::Skip),
            "QUEUE" => Some(Overlap::Queue),
            "ALLOW" => Some(Overlap::Allow),
            _ => None,
        }
    }
}

/// What runs on the task schedule: a task, or a pipe (grammar/pipelines.md
/// §3), which is a task whose body is one `COPY INTO`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum TaskKind {
    #[default]
    Task,
    Pipe,
}

impl TaskKind {
    /// The kind's word in messages: `task` or `pipe`.
    pub fn noun(self) -> &'static str {
        match self {
            TaskKind::Task => "task",
            TaskKind::Pipe => "pipe",
        }
    }

    /// The object privileges are asked on.
    pub fn securable(self, name: TableReference) -> policy::Securable {
        match self {
            TaskKind::Task => policy::Securable::Task(name),
            TaskKind::Pipe => policy::Securable::Pipe(name),
        }
    }

    /// The kind of a statement's object kind, if it runs on the schedule.
    pub(crate) fn of(kind: ObjectKind) -> Option<Self> {
        match kind {
            ObjectKind::Task => Some(TaskKind::Task),
            ObjectKind::Pipe => Some(TaskKind::Pipe),
            _ => None,
        }
    }
}

/// Whether a task's schedule runs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TaskState {
    Suspended,
    Started,
}

impl TaskState {
    pub fn as_str(self) -> &'static str {
        match self {
            TaskState::Suspended => "SUSPENDED",
            TaskState::Started => "STARTED",
        }
    }
}

/// A task `CREATE TASK` defines, ready to record.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewTask {
    /// A task, or a pipe.
    pub kind: TaskKind,
    /// The signed-in user the task runs as.
    pub owner_principal: String,
    pub service_purpose: Option<String>,
    pub after: Vec<String>,
    pub finalizer_of: Option<String>,
    /// The role the task runs under: the creating session's active role.
    /// It also owns the task.
    pub run_role: String,
    /// The statements, as written, in order.
    pub body: Vec<String>,
    /// Object names as written, bound to stable catalog IDs.
    pub bindings: std::collections::BTreeMap<String, String>,
    pub schedule: Option<Schedule>,
    /// The streams of `WHEN`, by object ID, in order.
    pub when_streams: Vec<String>,
    /// Joins `when_streams` in order (one fewer than the streams).
    pub when_connectives: Vec<Connective>,
    pub overlap: Overlap,
    pub retries: u32,
    pub timeout: Option<std::time::Duration>,
    pub comment: Option<String>,
}

/// Settings `ALTER TASK SET | UNSET` changes; `None` leaves one as it is.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TaskSettings {
    pub finalizer_of: Option<Option<String>>,
    pub schedule: Option<Option<Schedule>>,
    pub overlap: Option<Overlap>,
    pub retries: Option<u32>,
    pub timeout: Option<Option<std::time::Duration>>,
    pub comment: Option<Option<String>>,
}

/// A change `ALTER TASK` makes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TaskChange {
    /// Starts the schedule; the first run is the next scheduled time.
    Resume,
    /// Starts the schedule at the first scheduled time strictly after the
    /// instant: when that time has passed, one run is due at once and the
    /// schedule then moves to the next future time (W5 R7 cutover).
    ResumeAfter(SystemTime),
    /// Stops the schedule; a running run finishes.
    Suspend,
    Set(TaskSettings),
    AddAfter(Vec<String>),
    RemoveAfter(Vec<String>),
    /// `GRANT OWNERSHIP` of a pipe: the role it now runs under and the
    /// catalog's display copy of its owner. The policy store, the
    /// authority, was changed first.
    Owner(String),
    /// `ALTER TASK | PIPE ... SET RUN_AS_USER`: the user scheduled runs
    /// (and a pipe's loads) now run as.
    RunAs(String),
}

/// Who asked for one run now, and as whom it runs: `EXECUTE TASK` runs as
/// the requester under the requester's active role; `ALTER PIPE ... REFRESH`
/// runs as the pipe's run-as user and records the requester.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManualRun {
    /// The signed-in user who asked.
    pub user: String,
    /// That user's active role.
    pub role: String,
    /// Whether the run uses `user` and `role` instead of the task's
    /// recorded run-as user and role.
    pub as_requester: bool,
}

/// A task's definition and state, for `SHOW TASKS` and `DESCRIBE TASK`.
#[derive(Debug, Clone, PartialEq)]
pub struct TaskStatus {
    pub id: String,
    pub name: TableReference,
    pub owner_role: Option<String>,
    pub owner_principal: String,
    pub run_role: String,
    pub state: TaskState,
    /// `EVERY 5 MINUTES` or `CRON '0 6 * * *' TIMEZONE 'UTC'`.
    pub schedule: Option<String>,
    /// `STREAM db.s.orders_changes HAS DATA`, with each stream's current
    /// name (`<dropped>` once it was dropped).
    pub condition: Option<String>,
    pub after: Option<String>,
    pub finalizer_of: Option<String>,
    pub overlap: Overlap,
    pub retries: u32,
    pub timeout_seconds: Option<u64>,
    pub definition: String,
    pub comment: Option<String>,
    pub created_at: Option<SystemTime>,
    pub next_run_at: Option<SystemTime>,
    pub last_run_state: Option<String>,
    pub last_run_at: Option<SystemTime>,
    /// The latest scheduled occurrence the gateway recorded (`EXECUTE TASK`
    /// and graph members' runs are not occurrences).
    pub last_scheduled_at: Option<SystemTime>,
}

/// The text of a schedule, as `SHOW TASKS` prints it.
pub fn schedule_text(s: &Schedule) -> String {
    match s {
        Schedule::Every(d) => {
            let secs = d.as_secs();
            let (n, unit) = if secs % 86_400 == 0 {
                (secs / 86_400, "DAY")
            } else if secs % 3_600 == 0 {
                (secs / 3_600, "HOUR")
            } else if secs % 60 == 0 {
                (secs / 60, "MINUTE")
            } else {
                (secs, "SECOND")
            };
            format!("EVERY {n} {unit}{}", if n == 1 { "" } else { "S" })
        }
        Schedule::Cron(c) => format!("CRON '{}' TIMEZONE '{}'", c.expression, c.zone_name()),
    }
}

fn unsupported(what: &str) -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::FeatureUnsupported,
        format!("{what} is not served yet"),
    )
}

fn invalid(msg: impl Into<String>) -> LakeSpaceError {
    LakeSpaceError::new(ErrorCode::InvalidProperty, msg)
}

/// The instant of `RESUME AFTER`: RFC 3339 with an explicit offset, so the
/// cutover watermark never depends on a session time zone.
pub(super) fn resume_instant(text: &str) -> Result<SystemTime> {
    chrono::DateTime::parse_from_rfc3339(text.trim())
        .map(SystemTime::from)
        .map_err(|_| {
            invalid("RESUME AFTER takes an RFC 3339 instant with an offset")
                .with_hint("for example RESUME AFTER '2026-12-06T09:00:00Z'")
        })
}

pub(super) fn no_ddl(kind: TaskKind, name: &TableReference) -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::FeatureUnsupported,
        format!("the database of {} {name} does not take DDL", kind.noun()),
    )
}

fn not_found(kind: TaskKind, name: &TableReference) -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::ObjectNotFound,
        format!("{} {name} does not exist", kind.noun()),
    )
}

impl LakeSpaceSession {
    async fn settings(
        &self,
        task: &TableReference,
        properties: &[Property],
    ) -> Result<TaskSettings> {
        let mut s = TaskSettings::default();
        for p in properties {
            match (p.key.as_str(), &p.value) {
                ("SCHEDULE", v) => s.schedule = Some(Some(Schedule::from_property(v)?)),
                ("OVERLAP", PropertyValue::Name(n)) => {
                    s.overlap = Some(
                        Overlap::parse(&n.to_string())
                            .ok_or_else(|| invalid("OVERLAP is SKIP, QUEUE or ALLOW"))?,
                    );
                }
                ("RETRIES", PropertyValue::Number(n)) => {
                    let r: u32 = n
                        .parse()
                        .ok()
                        .filter(|r| *r <= MAX_RETRIES)
                        .ok_or_else(|| invalid(format!("RETRIES takes 0 to {MAX_RETRIES}")))?;
                    s.retries = Some(r);
                }
                ("TIMEOUT", PropertyValue::Duration(d)) => {
                    let t = super::maintenance::seconds(d, "TIMEOUT")?;
                    if i64::try_from(t.as_secs()).is_err() {
                        return Err(invalid("TIMEOUT is too long"));
                    }
                    if t.is_zero() {
                        return Err(invalid("TIMEOUT takes a positive duration"));
                    }
                    s.timeout = Some(Some(t));
                }
                ("COMMENT", PropertyValue::String(c)) => s.comment = Some(Some(c.clone())),
                ("COMMENT", PropertyValue::Null) => s.comment = Some(None),
                ("LANGUAGE", PropertyValue::Name(n))
                    if n.to_string().eq_ignore_ascii_case("SQL") => {}
                ("LANGUAGE", _) => {
                    return Err(unsupported("a Python task (LANGUAGE = PYTHON)")
                        .with_hint("write the task body in SQL"));
                }
                ("FINALIZER_OF", PropertyValue::Name(name)) => {
                    s.finalizer_of = Some(Some(self.graph_parent(task, name).await?))
                }
                ("RUN_AS_USER", _) => {
                    return Err(invalid(
                        "RUN_AS_USER is set alone, with ALTER TASK ... SET RUN_AS_USER",
                    ));
                }
                (key, _) => {
                    return Err(invalid(format!(
                        "the task property {key} is not valid here"
                    )));
                }
            }
        }
        Ok(s)
    }
}

/// Returns the relations this executable statement reads and writes.
fn relations(
    stmt: &mut crate::ast::Statement,
) -> Result<(Option<&mut ObjectName>, &mut sqlparser::ast::Query)> {
    use crate::ast::Statement;
    match stmt {
        Statement::Query(query) => Ok((None, query)),
        Statement::InsertByName { table, source, .. } => Ok((Some(table), source)),
        Statement::Dml(dml) => {
            if let sqlparser::ast::Statement::Insert(insert) = dml.as_mut()
                && let sqlparser::ast::TableObject::TableName(table) = &mut insert.table
                && let Some(query) = &mut insert.source
            {
                return Ok((Some(table), query));
            }
            Err(unsupported("this DML in a task"))
        }
        _ => Err(unsupported("this statement in a SQL task body")),
    }
}

/// Resolves the stored names through their object IDs before execution.
pub fn render_statement(sql: &str, current: &HashMap<String, TableReference>) -> Result<String> {
    let mut stmt = crate::LakeSpaceParser::default().parse_one(sql)?.statement;
    let mapped = current
        .iter()
        .map(|(name, table)| (name.clone(), super::views::object_name(table)))
        .collect::<HashMap<_, _>>();
    // A pipe's load: its table and its stage.
    if let crate::ast::Statement::Copy(copy) = &mut stmt
        && let crate::ast::Copy::Load {
            table,
            from: crate::ast::CopySource::Stage(stage),
            ..
        } = copy.as_mut()
    {
        for name in [table, &mut stage.stage] {
            *name = mapped
                .get(&name.to_string())
                .ok_or_else(not_found_binding)?
                .clone();
        }
        return Ok(stmt.to_string());
    }
    let (target, query) = relations(&mut stmt)?;
    for name in super::views::table_names(query) {
        if !mapped.contains_key(&name.to_string()) {
            return Err(not_found_binding());
        }
    }
    super::views::rename(query, &mapped);
    if let Some(target) = target {
        *target = mapped
            .get(&target.to_string())
            .ok_or_else(not_found_binding)?
            .clone();
    }
    Ok(stmt.to_string())
}

fn not_found_binding() -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::ObjectNotFound,
        "an object bound in the task body was dropped",
    )
}

impl LakeSpaceSession {
    /// Revalidate the recorded role's ownership before admitting a background run.
    pub async fn authorize_task_run(&self, task: TableReference, kind: TaskKind) -> Result<()> {
        self.authorize(policy::Privilege::Ownership, &kind.securable(task))
            .await
    }

    /// Revalidate a manual run's requester before it runs: the active role
    /// must still hold `OPERATE` (or ownership) of the graph root `root`.
    pub async fn authorize_manual_run(&self, root: TableReference) -> Result<()> {
        self.authorize(policy::Privilege::Operate, &policy::Securable::Task(root))
            .await
    }

    async fn graph_parent(&self, task: &TableReference, name: &ObjectName) -> Result<String> {
        let parent = self.full_name(name)?;
        if task.catalog() != parent.catalog() {
            return Err(invalid("a task graph belongs to one database"));
        }
        self.authorize(
            policy::Privilege::Ownership,
            &policy::Securable::Task(parent.clone()),
        )
        .await?;
        self.task_id(&parent, TaskKind::Task)
            .await?
            .ok_or_else(|| not_found(TaskKind::Task, &parent))
    }

    async fn graph_parents(
        &self,
        task: &TableReference,
        names: &[ObjectName],
    ) -> Result<Vec<String>> {
        let mut ids = Vec::with_capacity(names.len());
        for name in names {
            let id = self.graph_parent(task, name).await?;
            if ids.contains(&id) {
                return Err(invalid("AFTER names a predecessor twice"));
            }
            ids.push(id);
        }
        Ok(ids)
    }

    pub(super) async fn task_id(
        &self,
        name: &TableReference,
        kind: TaskKind,
    ) -> Result<Option<String>> {
        let Some(hook) = &self.table_ddl else {
            return Ok(None);
        };
        Ok(hook
            .task_status(name.catalog().unwrap_or_default(), Some(name), kind)
            .await?
            .pop()
            .map(|s| s.id))
    }

    /// The signed-in user and active role a new task runs as.
    pub(super) fn task_identity(&self) -> Result<(String, String)> {
        match (&self.user, &self.role) {
            (Some(u), Some(r)) => Ok((u.clone(), r.clone())),
            _ => Err(LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                "a task needs a signed-in user and an active role",
            )
            .with_hint("sign in and USE ROLE <role> first")),
        }
    }

    /// `CREATE [OR REPLACE] TASK [IF NOT EXISTS] t ... AS body`. The task is
    /// created suspended.
    pub(crate) async fn create_task(&self, c: &Create) -> Result<()> {
        let CreateBody::Task(t) = &c.body else {
            return Err(LakeSpaceError::new(ErrorCode::Internal, "not a task"));
        };
        if c.or_replace && c.if_not_exists {
            return Err(LakeSpaceError::new(
                ErrorCode::PropertyConflict,
                "OR REPLACE and IF NOT EXISTS cannot be combined",
            ));
        }
        let reference = self.full_name(&c.name)?;
        self.authorize(
            policy::Privilege::CreateTask,
            &policy::Securable::Schema {
                database: reference.catalog().unwrap_or_default().to_owned(),
                schema: reference.schema().unwrap_or_default().to_owned(),
            },
        )
        .await?;
        let after = self.graph_parents(&reference, &t.after).await?;
        let s = self.settings(&reference, &t.properties).await?;
        let body = match &t.body {
            TaskBody::Statement(stmt) => vec![stmt.to_string()],
            TaskBody::Block(stmts) => stmts.iter().map(|s| s.to_string()).collect(),
            TaskBody::Code(_) => {
                return Err(unsupported("a Python task (LANGUAGE = PYTHON)"));
            }
        };
        let (owner_principal, run_role) = self.task_identity()?;
        let hook = self
            .table_ddl
            .clone()
            .ok_or_else(|| no_ddl(TaskKind::Task, &reference))?;
        let mut when_streams = vec![];
        let mut when_connectives = vec![];
        if let Some((first, rest)) = &t.when {
            let names = std::iter::once(first).chain(rest.iter().map(|(_, n)| n));
            for name in names {
                let stream = self.full_name(name)?;
                if stream.catalog() != reference.catalog() {
                    return Err(unsupported(
                        "a task condition on a stream of another database",
                    ));
                }
                self.check_stream_grant(&stream).await?;
                let def = hook.stream(&stream).await?.ok_or_else(|| {
                    LakeSpaceError::new(
                        ErrorCode::ObjectNotFound,
                        format!("stream {stream} does not exist"),
                    )
                })?;
                when_streams.push(def.id);
            }
            when_connectives = rest.iter().map(|(c, _)| *c).collect();
        }
        let mut bindings = BTreeMap::new();
        for sql in &body {
            let mut stmt = crate::LakeSpaceParser::default().parse_one(sql)?.statement;
            let (target, query) = relations(&mut stmt)?;
            let mut names = super::views::table_names(query);
            names.extend(target.map(|name| name.clone()));
            for name in names {
                if bindings.contains_key(&name.to_string()) {
                    continue;
                }
                let full = self.full_name(&name)?;
                if full.catalog() != reference.catalog() {
                    return Err(unsupported("a task body bound to another database"));
                }
                let id = match hook.stream(&full).await? {
                    Some(s) => s.id,
                    None => hook
                        .object_ids(&[full])
                        .await?
                        .pop()
                        .ok_or_else(not_found_binding)?,
                };
                bindings.insert(name.to_string(), id);
            }
        }
        let new = NewTask {
            kind: TaskKind::Task,
            service_purpose: self.service_purpose.clone(),
            after,
            finalizer_of: s.finalizer_of.flatten(),
            owner_principal,
            run_role,
            body,
            bindings,
            schedule: s.schedule.flatten(),
            when_streams,
            when_connectives,
            overlap: s.overlap.unwrap_or_default(),
            retries: s.retries.unwrap_or(0),
            timeout: s.timeout.flatten(),
            comment: s.comment.flatten(),
        };
        let replace = if c.or_replace {
            self.task_id(&reference, TaskKind::Task).await?
        } else {
            None
        };
        if replace.is_some() {
            self.authorize(
                policy::Privilege::Ownership,
                &policy::Securable::Task(reference.clone()),
            )
            .await?;
        }
        match hook.create_task(&reference, &new, replace.as_deref()).await {
            Err(e) if e.code == ErrorCode::ObjectExists && c.if_not_exists => {
                self.leave_notice(format!(
                    "task {reference} already exists; nothing was created"
                ));
                Ok(())
            }
            other => other,
        }
    }

    /// `DROP TASK | PIPE [IF EXISTS] t`. A running run finishes; no new
    /// one starts.
    pub(crate) async fn drop_task(&self, d: &Drop) -> Result<()> {
        let kind = TaskKind::of(d.kind).unwrap_or_default();
        let reference = self.full_name(&d.name)?;
        let id = self.task_id(&reference, kind).await?;
        if !self
            .authorize_drop(
                policy::Privilege::Drop,
                &kind.securable(reference.clone()),
                d.if_exists,
                std::future::ready(Ok(id.is_some())),
            )
            .await?
        {
            self.leave_notice(format!(
                "{} {reference} does not exist; nothing was dropped",
                kind.noun()
            ));
            return Ok(());
        }
        let hook = self
            .table_ddl
            .clone()
            .ok_or_else(|| no_ddl(kind, &reference))?;
        match hook
            .drop_task(&reference, id.as_deref().unwrap_or_default())
            .await
        {
            Err(e) if e.code == ErrorCode::ObjectNotFound && d.if_exists => {
                self.leave_notice(format!(
                    "{} {reference} does not exist; nothing was dropped",
                    kind.noun()
                ));
                Ok(())
            }
            other => other,
        }
    }

    /// `ALTER TASK [IF EXISTS] t RESUME | SUSPEND | SET ... | UNSET ...`,
    /// and `ALTER PIPE [IF EXISTS] p RESUME | SUSPEND | REFRESH`.
    pub(crate) async fn alter_task(&self, a: &Alter) -> Result<()> {
        let kind = TaskKind::of(a.kind).unwrap_or_default();
        let reference = self.full_name(&a.name)?;
        let id = self.task_id(&reference, kind).await?;
        let (privilege, change) = match (&a.action, kind) {
            (AlterAction::Resume, _) => (policy::Privilege::Operate, TaskChange::Resume),
            (AlterAction::ResumeAfter(instant), TaskKind::Task) => (
                policy::Privilege::Operate,
                TaskChange::ResumeAfter(resume_instant(instant)?),
            ),
            (AlterAction::Set(props), TaskKind::Task)
                if props.iter().any(|p| p.key == "RUN_AS_USER") =>
            {
                return self.set_run_as(TaskKind::Task, &reference, id, props).await;
            }
            (AlterAction::Suspend, _) => (policy::Privilege::Operate, TaskChange::Suspend),
            (AlterAction::Refresh(None), TaskKind::Pipe) => {
                return self.refresh_pipe(&reference, id, a.if_exists).await;
            }
            (AlterAction::Set(props), TaskKind::Task) => (
                policy::Privilege::Alter,
                TaskChange::Set(self.settings(&reference, props).await?),
            ),
            (AlterAction::Unset(keys), TaskKind::Task) => {
                let mut s = TaskSettings::default();
                for k in keys {
                    match k.as_str() {
                        "SCHEDULE" => s.schedule = Some(None),
                        "OVERLAP" => s.overlap = Some(Overlap::default()),
                        "RETRIES" => s.retries = Some(0),
                        "TIMEOUT" => s.timeout = Some(None),
                        "COMMENT" => s.comment = Some(None),
                        "FINALIZER_OF" => s.finalizer_of = Some(None),
                        other => {
                            return Err(invalid(format!(
                                "the task property {other} cannot be unset"
                            )));
                        }
                    }
                }
                (policy::Privilege::Alter, TaskChange::Set(s))
            }
            (AlterAction::AddAfter(names), TaskKind::Task) => (
                policy::Privilege::Alter,
                TaskChange::AddAfter(self.graph_parents(&reference, names).await?),
            ),
            (AlterAction::RemoveAfter(names), TaskKind::Task) => (
                policy::Privilege::Alter,
                TaskChange::RemoveAfter(self.graph_parents(&reference, names).await?),
            ),
            (AlterAction::Set(props), TaskKind::Pipe) => {
                return self.set_run_as(TaskKind::Pipe, &reference, id, props).await;
            }
            (_, TaskKind::Task) => return Err(unsupported("this ALTER TASK action")),
            (_, TaskKind::Pipe) => return Err(unsupported("this ALTER PIPE action")),
        };
        self.authorize(privilege, &kind.securable(reference.clone()))
            .await?;
        let hook = self
            .table_ddl
            .clone()
            .ok_or_else(|| no_ddl(kind, &reference))?;
        match hook
            .alter_task(&reference, id.as_deref().unwrap_or_default(), &change)
            .await
        {
            Err(e) if e.code == ErrorCode::ObjectNotFound && a.if_exists => {
                self.leave_notice(format!(
                    "{} {reference} does not exist; nothing was altered",
                    kind.noun()
                ));
                Ok(())
            }
            other => other,
        }
    }

    /// `ALTER PIPE p REFRESH`: one load now, even while the pipe is
    /// suspended. The notice names the run.
    async fn refresh_pipe(
        &self,
        reference: &TableReference,
        id: Option<String>,
        if_exists: bool,
    ) -> Result<()> {
        match self.queue_run(TaskKind::Pipe, reference, id).await {
            Ok(run_id) => {
                self.leave_notice(format!("pipe {reference} queued load {run_id}"));
                Ok(())
            }
            Err(e) if e.code == ErrorCode::ObjectNotFound && if_exists => {
                self.leave_notice(format!(
                    "pipe {reference} does not exist; nothing was refreshed"
                ));
                Ok(())
            }
            Err(e) => Err(e),
        }
    }

    /// Records one run of the task or pipe `reference` due now, after the
    /// `OPERATE` check (the owner holds it); returns the run's ID. A task's
    /// run is the requester's, under the requester's active role; a pipe's
    /// load stays its run-as user's.
    async fn queue_run(
        &self,
        kind: TaskKind,
        reference: &TableReference,
        id: Option<String>,
    ) -> Result<String> {
        self.authorize(
            policy::Privilege::Operate,
            &kind.securable(reference.clone()),
        )
        .await?;
        let hook = self
            .table_ddl
            .clone()
            .ok_or_else(|| not_found(kind, reference))?;
        let (user, role) = self.task_identity()?;
        let request = ManualRun {
            user,
            role,
            as_requester: kind == TaskKind::Task,
        };
        hook.execute_task(reference, id.as_deref().unwrap_or_default(), &request)
            .await
    }

    /// `EXECUTE TASK t`: one run now, even while the task is suspended.
    /// Returns the run's ID.
    pub(crate) async fn execute_task(&self, name: &ObjectName) -> Result<RecordBatch> {
        let reference = self.full_name(name)?;
        let id = self.task_id(&reference, TaskKind::Task).await?;
        let run_id = self.queue_run(TaskKind::Task, &reference, id).await?;
        let schema = Arc::new(Schema::new(vec![
            Field::new("task", DataType::Utf8, false),
            Field::new("run_id", DataType::Utf8, false),
        ]));
        RecordBatch::try_new(
            schema,
            vec![
                Arc::new(StringArray::from(vec![reference.to_string()])),
                Arc::new(StringArray::from(vec![run_id])),
            ],
        )
        .map_err(|e| engine_error(e.into()))
    }

    /// Whether the active role may see the task or pipe `task`: it may
    /// monitor or operate it.
    async fn may_operate(&self, kind: TaskKind, task: &TableReference) -> Result<bool> {
        let object = kind.securable(task.clone());
        for privilege in [policy::Privilege::Monitor, policy::Privilege::Operate] {
            match self.authorize(privilege, &object).await {
                Ok(()) => return Ok(true),
                Err(e) if e.code == ErrorCode::PermissionDenied => (),
                Err(e) => return Err(e),
            }
        }
        Ok(false)
    }

    /// `SHOW TASKS | PIPES [LIKE '...'] [IN ACCOUNT | DATABASE d | SCHEMA s]`.
    pub(crate) async fn show_tasks(&self, show: &Show, kind: TaskKind) -> Result<RecordBatch> {
        let listed = self.list_tasks(show, kind).await?;
        super::discovery::limited(listed, show.limit, self.show_limit)
    }

    /// The rows of `SHOW TASKS` (or `SHOW PIPES`), before `LIMIT` and the
    /// server limit; also `information_schema.tasks`.
    pub(crate) async fn list_tasks(&self, show: &Show, kind: TaskKind) -> Result<RecordBatch> {
        status_batch(&self.list_task_status(show, kind).await?)
    }

    /// The tasks (or pipes) `SHOW` lists: in its scope, matching its
    /// `LIKE`, that the active role may monitor or operate.
    pub(crate) async fn list_task_status(
        &self,
        show: &Show,
        kind: TaskKind,
    ) -> Result<Vec<TaskStatus>> {
        let (database, schema) = self.current();
        let within = super::discovery::object_scope(show, (&database, &schema))?;
        let Some(hook) = self.table_ddl.clone() else {
            return Ok(vec![]);
        };
        let databases: Vec<String> = match &within {
            Within::Account => {
                let mut d = self.ctx.catalog_names();
                d.retain(|d| !d.starts_with("lakespace$"));
                d.sort();
                d
            }
            Within::Database(d) | Within::Schema(d, _) | Within::Table(d, _, _) => vec![d.clone()],
        };
        let mut rows = vec![];
        for database in databases {
            for t in hook.task_status(&database, None, kind).await? {
                if let Within::Schema(_, schema) = &within
                    && t.name.schema() != Some(schema.as_str())
                {
                    continue;
                }
                if self.may_operate(kind, &t.name).await? {
                    rows.push(t);
                }
            }
        }
        if let Some(pattern) = &show.like {
            let names = StringArray::from(
                rows.iter()
                    .map(|r| r.name.table().to_owned())
                    .collect::<Vec<_>>(),
            );
            let matched = arrow::compute::kernels::comparison::ilike(
                &names,
                &StringArray::new_scalar(pattern.as_str()),
            )
            .map_err(|e| engine_error(e.into()))?;
            let mut i = 0;
            rows.retain(|_| {
                let keep = matched.is_valid(i) && matched.value(i);
                i += 1;
                keep
            });
        }
        Ok(rows)
    }

    /// `DESCRIBE TASK | PIPE t`: the properties of its `SHOW` row.
    pub(crate) async fn describe_task(
        &self,
        name: &ObjectName,
        kind: TaskKind,
    ) -> Result<RecordBatch> {
        let reference = self.full_name(name)?;
        let hook = self
            .table_ddl
            .clone()
            .ok_or_else(|| not_found(kind, &reference))?;
        // A role that may not operate it learns nothing about whether it
        // exists.
        if !self.may_operate(kind, &reference).await? {
            return Err(not_found(kind, &reference));
        }
        let rows = hook
            .task_status(
                reference.catalog().unwrap_or_default(),
                Some(&reference),
                kind,
            )
            .await?;
        if rows.is_empty() {
            return Err(not_found(kind, &reference));
        }
        super::discovery::properties(&status_batch(&rows)?, GIVEN)
    }
}

/// The properties `CREATE TASK` gives and their defaults.
const GIVEN: &[super::discovery::Given] = &[
    ("schedule", None),
    ("condition", None),
    ("overlap", Some("SKIP")),
    ("retries", Some("0")),
    ("timeout_seconds", None),
    ("definition", None),
    ("comment", None),
    ("after", None),
    ("finalizer_of", None),
];

/// `SHOW TASKS` columns.
fn status_schema() -> Arc<Schema> {
    let text = |n: &str, nullable: bool| Field::new(n, DataType::Utf8, nullable);
    let time = |n: &str| {
        Field::new(
            n,
            DataType::Timestamp(TimeUnit::Microsecond, Some("UTC".into())),
            true,
        )
    };
    Arc::new(Schema::new(vec![
        text("name", false),
        text("database_name", false),
        text("schema_name", false),
        text("state", false),
        text("schedule", true),
        text("condition", true),
        text("overlap", false),
        Field::new("retries", DataType::Int64, false),
        Field::new("timeout_seconds", DataType::Int64, true),
        text("owner_role", true),
        text("run_as_user", false),
        text("run_as_role", false),
        text("definition", false),
        text("comment", true),
        time("created_at"),
        time("next_run_at"),
        text("last_run_state", true),
        time("last_run_at"),
        text("after", true),
        text("finalizer_of", true),
        time("last_scheduled_at"),
    ]))
}

fn status_batch(rows: &[TaskStatus]) -> Result<RecordBatch> {
    let text = |f: &dyn Fn(&TaskStatus) -> Option<String>| -> ArrayRef {
        Arc::new(StringArray::from(rows.iter().map(f).collect::<Vec<_>>()))
    };
    let int = |f: &dyn Fn(&TaskStatus) -> Option<i64>| -> ArrayRef {
        Arc::new(Int64Array::from(rows.iter().map(f).collect::<Vec<_>>()))
    };
    let time = |f: &dyn Fn(&TaskStatus) -> Option<SystemTime>| -> ArrayRef {
        Arc::new(
            TimestampMicrosecondArray::from(
                rows.iter()
                    .map(|r| {
                        f(r).and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
                            .map(|d| d.as_micros() as i64)
                    })
                    .collect::<Vec<_>>(),
            )
            .with_timezone("UTC"),
        )
    };
    let columns: Vec<ArrayRef> = vec![
        text(&|r| Some(r.name.table().to_owned())),
        text(&|r| r.name.catalog().map(str::to_owned)),
        text(&|r| r.name.schema().map(str::to_owned)),
        text(&|r| Some(r.state.as_str().to_owned())),
        text(&|r| r.schedule.clone()),
        text(&|r| r.condition.clone()),
        text(&|r| Some(r.overlap.as_str().to_owned())),
        int(&|r| Some(i64::from(r.retries))),
        int(&|r| r.timeout_seconds.map(|t| t as i64)),
        text(&|r| r.owner_role.clone()),
        text(&|r| Some(r.owner_principal.clone())),
        text(&|r| Some(r.run_role.clone())),
        text(&|r| Some(r.definition.clone())),
        text(&|r| r.comment.clone()),
        time(&|r| r.created_at),
        time(&|r| r.next_run_at),
        text(&|r| r.last_run_state.clone()),
        time(&|r| r.last_run_at),
        text(&|r| r.after.clone()),
        text(&|r| r.finalizer_of.clone()),
        time(&|r| r.last_scheduled_at),
    ];
    RecordBatch::try_new(status_schema(), columns).map_err(|e| engine_error(e.into()))
}

/// One recorded run of a task, or one load of a pipe, for `SHOW TASK RUNS`
/// and `information_schema.task_runs`. Never a value the run read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TaskRun {
    pub run_id: String,
    /// The task's (or pipe's) current name.
    pub name: TableReference,
    pub kind: TaskKind,
    /// `schedule` or `execute`.
    pub trigger: String,
    /// `pending`, `running`, `succeeded`, `failed`, `skipped`, `cancelled`,
    /// `timed_out` or `interrupted`.
    pub state: String,
    /// The user and role the run runs as.
    pub run_as_user: String,
    pub run_as_role: String,
    /// The user who asked, for `EXECUTE TASK` and `ALTER PIPE ... REFRESH`.
    pub requested_by: Option<String>,
    pub scheduled_at: SystemTime,
    pub started_at: Option<SystemTime>,
    pub finished_at: Option<SystemTime>,
    pub attempt: u32,
    /// The position of the failed statement in a `BEGIN ... END` body.
    pub failed_statement: Option<u32>,
    pub error_code: Option<String>,
    pub reason: Option<String>,
}

impl LakeSpaceSession {
    /// `SHOW TASK RUNS [LIKE '...'] [IN ACCOUNT | DATABASE d | SCHEMA s] [LIMIT n]`.
    pub(crate) async fn show_task_runs(&self, show: &Show) -> Result<RecordBatch> {
        let cap = self.show_limit.saturating_add(1);
        let listed = self.list_task_runs(show, cap).await?;
        super::discovery::limited(listed, show.limit, self.show_limit)
    }

    /// The runs of the tasks and pipes the active role may monitor or
    /// operate, newest first, at most `cap` of them; also
    /// `information_schema.task_runs`. The tasks are decided first, so a
    /// run the role may not see never takes a visible run's place.
    pub(crate) async fn list_task_runs(&self, show: &Show, cap: usize) -> Result<RecordBatch> {
        let Some(hook) = self.table_ddl.clone() else {
            return run_batch(&[]);
        };
        let mut runs = vec![];
        for kind in [TaskKind::Task, TaskKind::Pipe] {
            let mut by_database: BTreeMap<String, Vec<String>> = BTreeMap::new();
            for task in self.list_task_status(show, kind).await? {
                if let Some(database) = task.name.catalog() {
                    by_database
                        .entry(database.to_owned())
                        .or_default()
                        .push(task.id);
                }
            }
            for (database, ids) in by_database {
                runs.extend(hook.task_runs(&database, &ids, kind, cap).await?);
            }
        }
        runs.sort_by(|a, b| {
            b.scheduled_at
                .cmp(&a.scheduled_at)
                .then_with(|| b.run_id.cmp(&a.run_id))
        });
        runs.truncate(cap);
        run_batch(&runs)
    }
}

/// `SHOW TASK RUNS` columns.
fn run_schema() -> Arc<Schema> {
    let text = |n: &str, nullable: bool| Field::new(n, DataType::Utf8, nullable);
    let time = |n: &str, nullable: bool| {
        Field::new(
            n,
            DataType::Timestamp(TimeUnit::Microsecond, Some("UTC".into())),
            nullable,
        )
    };
    Arc::new(Schema::new(vec![
        text("run_id", false),
        text("name", false),
        text("database_name", false),
        text("schema_name", false),
        text("kind", false),
        text("trigger", false),
        text("state", false),
        text("run_as_user", false),
        text("run_as_role", false),
        text("requested_by", true),
        time("scheduled_at", false),
        time("started_at", true),
        time("finished_at", true),
        Field::new("attempt", DataType::Int64, false),
        Field::new("failed_statement", DataType::Int64, true),
        text("error_code", true),
        text("reason", true),
    ]))
}

fn run_batch(rows: &[TaskRun]) -> Result<RecordBatch> {
    let text = |f: &dyn Fn(&TaskRun) -> Option<String>| -> ArrayRef {
        Arc::new(StringArray::from(rows.iter().map(f).collect::<Vec<_>>()))
    };
    let int = |f: &dyn Fn(&TaskRun) -> Option<i64>| -> ArrayRef {
        Arc::new(Int64Array::from(rows.iter().map(f).collect::<Vec<_>>()))
    };
    let time = |f: &dyn Fn(&TaskRun) -> Option<SystemTime>| -> ArrayRef {
        Arc::new(
            TimestampMicrosecondArray::from(
                rows.iter()
                    .map(|r| {
                        f(r).and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
                            .map(|d| d.as_micros() as i64)
                    })
                    .collect::<Vec<_>>(),
            )
            .with_timezone("UTC"),
        )
    };
    let columns: Vec<ArrayRef> = vec![
        text(&|r| Some(r.run_id.clone())),
        text(&|r| Some(r.name.table().to_owned())),
        text(&|r| r.name.catalog().map(str::to_owned)),
        text(&|r| r.name.schema().map(str::to_owned)),
        text(&|r| Some(r.kind.noun().to_owned())),
        text(&|r| Some(r.trigger.clone())),
        text(&|r| Some(r.state.clone())),
        text(&|r| Some(r.run_as_user.clone())),
        text(&|r| Some(r.run_as_role.clone())),
        text(&|r| r.requested_by.clone()),
        time(&|r| Some(r.scheduled_at)),
        time(&|r| r.started_at),
        time(&|r| r.finished_at),
        int(&|r| Some(i64::from(r.attempt))),
        int(&|r| r.failed_statement.map(i64::from)),
        text(&|r| r.error_code.clone()),
        text(&|r| r.reason.clone()),
    ];
    RecordBatch::try_new(run_schema(), columns).map_err(|e| engine_error(e.into()))
}
