//! Load history (grammar/pipelines.md §2, NSQL-STG-009): each `COPY INTO`
//! a table that read at least one file, a pipe's loads included, keeps one
//! record: its table, stage, user and role, the pipe run it belongs to, its
//! outcome, the rows it loaded and rejected, its load log (one entry per
//! file) and where its first rejected row is.
//!
//! - **Never a value.** The first rejected row is its file, its row number
//!   among the file's data rows, its column and the reason it was left out;
//!   a file's note is a fixed reason or an error code, never an engine
//!   message, which may quote a value. Copying stage data into the record
//!   would show it to roles that may not read the stage.
//! - **Who sees a load.** The user who loaded it, every load under the
//!   active role `accountadmin`, and a pipe's loads to the roles that may
//!   monitor or operate the pipe (as `SHOW PIPES` lists it). Reading the
//!   target table does not show its loads.
//! - **Recorded after the outcome.** The session passes the record to its
//!   [`TableWrite`](super::dml::TableWrite) hook once the load committed or
//!   failed. A load whose record cannot be written keeps its outcome; its
//!   result carries a warning instead.
//! - `SHOW LOADS [LIKE '<table>'] [IN ACCOUNT | DATABASE d | SCHEMA s]
//!   [LIMIT n]` and `information_schema.loads` list the visible loads,
//!   newest first.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::SystemTime;

use arrow::array::{ArrayRef, Int64Array, StringArray, TimestampMicrosecondArray};
use arrow::datatypes::{DataType, Field, Schema, TimeUnit};
use arrow::record_batch::RecordBatch;
use datafusion::common::TableReference;
use serde::{Deserialize, Serialize};

use crate::ast::Show;
use crate::error::{ErrorCode, LakeSpaceError, Result};

use super::discovery::Within;
use super::tasks::TaskKind;
use super::{LakeSpaceSession, engine_error, queries};

/// The warning a load's result carries when its record was not written.
pub const UNRECORDED: &str =
    "the load's outcome stands, but its load history could not be recorded";

/// What became of one file of a load: an entry of its load log.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LoadFile {
    /// The file's path below the stage.
    pub file: String,
    /// `LOADED`, `PARTIALLY_LOADED`, `LOAD_FAILED` or `SKIPPED`.
    pub status: String,
    pub rows_loaded: u64,
    pub rows_rejected: u64,
    /// A fixed reason, or for a failed file its error code; never a value.
    pub note: Option<String>,
}

/// Where a load's first rejected row is, and why it was left out.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FirstRejected {
    pub file: String,
    /// 1-based, among the file's data rows (a CSV header is not counted).
    pub row: u64,
    pub column: String,
    /// For example "does not cast to INT" or "is empty for a NOT NULL column".
    pub reason: String,
}

/// The pipe (or task) run a load ran in.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LoadRun {
    pub task_id: String,
    pub run_id: String,
}

/// One load's record.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LoadRecord {
    /// The statement's query ID when it has one, else a new ID.
    pub load_id: String,
    /// The target table, as named when it loaded.
    pub table: TableReference,
    pub stage: TableReference,
    pub user: String,
    pub role: String,
    pub run: Option<LoadRun>,
    /// For a listed record, the pipe's current schema and name; `None` when
    /// the load was not a pipe's or the pipe is gone.
    pub pipe: Option<TableReference>,
    /// `loaded`, `partially_loaded` or `load_failed`.
    pub state: String,
    /// The statement's error code when the load failed.
    pub error_code: Option<String>,
    pub rows_loaded: u64,
    pub rows_rejected: u64,
    pub first_rejected: Option<FirstRejected>,
    pub files: Vec<LoadFile>,
    pub started_at: SystemTime,
    pub finished_at: SystemTime,
}

/// Whose loads a listing reads.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LoadScope<'a> {
    /// Every load (the active role `accountadmin`).
    Everyone,
    /// The user's own loads and those of the pipes (by object ID) the
    /// active role may monitor or operate.
    Visible { user: &'a str, pipes: &'a [String] },
}

impl LoadRecord {
    /// The record's state from its files: `load_failed` when the statement
    /// failed or no file loaded a row, `partially_loaded` when a file failed
    /// or rejected rows, else `loaded`.
    pub fn state_of(files: &[LoadFile], failed: bool) -> &'static str {
        let read: Vec<&LoadFile> = files.iter().filter(|f| f.status != "SKIPPED").collect();
        if failed || read.iter().all(|f| f.status == "LOAD_FAILED") {
            "load_failed"
        } else if read.iter().all(|f| f.status == "LOADED") {
            "loaded"
        } else {
            "partially_loaded"
        }
    }
}

impl LakeSpaceSession {
    /// The pipe or task run this session's statements run in, for the
    /// loads they record; the gateway's task runner sets it.
    pub fn set_task_run(&self, run: Option<LoadRun>) {
        if let Ok(mut r) = self.task_run.lock() {
            *r = run;
        }
    }

    pub(crate) fn task_run(&self) -> Option<LoadRun> {
        self.task_run.lock().ok().and_then(|r| r.clone())
    }

    /// `SHOW LOADS [LIKE '...'] [IN ACCOUNT | DATABASE d | SCHEMA s] [LIMIT n]`.
    pub(crate) async fn show_loads(&self, show: &Show) -> Result<RecordBatch> {
        let cap = self.show_limit.saturating_add(1);
        let listed = self.list_loads(show, cap).await?;
        super::discovery::limited(listed, show.limit, self.show_limit)
    }

    /// The loads the session's user and active role may see, newest first,
    /// at most `cap` of them; also `information_schema.loads`. `LIKE`
    /// matches the target table's name.
    pub(crate) async fn list_loads(&self, show: &Show, cap: usize) -> Result<RecordBatch> {
        let Some(hook) = self.table_ddl.clone() else {
            return load_batch(&[]);
        };
        let (database, schema) = self.current();
        let within = super::discovery::object_scope(show, (&database, &schema))?;
        let user = self.user.clone().unwrap_or_default();
        let everyone = self.role.as_deref() == Some(queries::ACCOUNTADMIN);
        // The pipes the role may monitor, by database: their loads show.
        let mut pipes: BTreeMap<String, Vec<String>> = BTreeMap::new();
        if !everyone {
            let all = Show {
                like: None,
                limit: None,
                ..show.clone()
            };
            for pipe in self.list_task_status(&all, TaskKind::Pipe).await? {
                if let Some(d) = pipe.name.catalog() {
                    pipes.entry(d.to_owned()).or_default().push(pipe.id);
                }
            }
        }
        let databases: Vec<String> = match &within {
            Within::Account => {
                let mut d = self.ctx.catalog_names();
                d.retain(|d| !d.starts_with("lakespace$"));
                d.sort();
                d
            }
            Within::Database(d) | Within::Schema(d, _) | Within::Table(d, _, _) => vec![d.clone()],
        };
        let none = vec![];
        let mut loads = vec![];
        for database in databases {
            // Without a signed-in user, the user part matches no load.
            let scope = if everyone {
                LoadScope::Everyone
            } else {
                LoadScope::Visible {
                    user: &user,
                    pipes: pipes.get(&database).unwrap_or(&none),
                }
            };
            for load in hook.loads(&database, scope, cap).await? {
                if let Within::Schema(_, s) = &within
                    && load.table.schema() != Some(s.as_str())
                {
                    continue;
                }
                loads.push(load);
            }
        }
        if let Some(pattern) = &show.like {
            let names = StringArray::from(
                loads
                    .iter()
                    .map(|l| l.table.table().to_owned())
                    .collect::<Vec<_>>(),
            );
            let matched = arrow::compute::kernels::comparison::ilike(
                &names,
                &StringArray::new_scalar(pattern.as_str()),
            )
            .map_err(|e| engine_error(e.into()))?;
            let mut keep = (0..matched.len()).map(|i| matched.value(i));
            loads.retain(|_| keep.next().unwrap_or(false));
        }
        loads.sort_by(|a, b| {
            b.finished_at
                .cmp(&a.finished_at)
                .then_with(|| b.load_id.cmp(&a.load_id))
        });
        loads.truncate(cap);
        load_batch(&loads)
    }
}

/// `SHOW LOADS` columns.
fn load_schema() -> Arc<Schema> {
    let text = |n: &str, nullable: bool| Field::new(n, DataType::Utf8, nullable);
    let int = |n: &str, nullable: bool| Field::new(n, DataType::Int64, nullable);
    let time = |n: &str| {
        Field::new(
            n,
            DataType::Timestamp(TimeUnit::Microsecond, Some("UTC".into())),
            false,
        )
    };
    Arc::new(Schema::new(vec![
        text("load_id", false),
        text("table_name", false),
        text("database_name", false),
        text("schema_name", false),
        text("stage_name", false),
        text("user_name", false),
        text("role_name", false),
        text("pipe_schema", true),
        text("pipe_name", true),
        text("task_run_id", true),
        text("state", false),
        text("error_code", true),
        int("files_loaded", false),
        int("files_failed", false),
        int("rows_loaded", false),
        int("rows_rejected", false),
        text("first_rejected_file", true),
        int("first_rejected_row", true),
        text("first_rejected_column", true),
        text("first_rejected_reason", true),
        time("started_at"),
        time("finished_at"),
        text("load_log", false),
    ]))
}

fn load_batch(rows: &[LoadRecord]) -> Result<RecordBatch> {
    let text = |f: &dyn Fn(&LoadRecord) -> Option<String>| -> ArrayRef {
        Arc::new(StringArray::from(rows.iter().map(f).collect::<Vec<_>>()))
    };
    let int = |f: &dyn Fn(&LoadRecord) -> Option<i64>| -> ArrayRef {
        Arc::new(Int64Array::from(rows.iter().map(f).collect::<Vec<_>>()))
    };
    let time = |f: &dyn Fn(&LoadRecord) -> SystemTime| -> ArrayRef {
        Arc::new(
            TimestampMicrosecondArray::from(
                rows.iter()
                    .map(|r| {
                        f(r).duration_since(SystemTime::UNIX_EPOCH)
                            .map_or(0, |d| d.as_micros() as i64)
                    })
                    .collect::<Vec<_>>(),
            )
            .with_timezone("UTC"),
        )
    };
    let count = |n: u64| i64::try_from(n).unwrap_or(i64::MAX);
    let files = |r: &LoadRecord, failed: bool| {
        r.files
            .iter()
            .filter(|f| (f.status == "LOAD_FAILED") == failed && f.status != "SKIPPED")
            .count() as i64
    };
    fn rejected(r: &LoadRecord) -> Option<&FirstRejected> {
        r.first_rejected.as_ref()
    }
    let mut log = Vec::with_capacity(rows.len());
    for r in rows {
        log.push(serde_json::to_string(&r.files).map_err(json_error)?);
    }
    let columns: Vec<ArrayRef> = vec![
        text(&|r| Some(r.load_id.clone())),
        text(&|r| Some(r.table.table().to_owned())),
        text(&|r| r.table.catalog().map(str::to_owned)),
        text(&|r| r.table.schema().map(str::to_owned)),
        text(&|r| Some(r.stage.to_string())),
        text(&|r| Some(r.user.clone())),
        text(&|r| Some(r.role.clone())),
        text(&|r| r.pipe.as_ref().and_then(|p| p.schema()).map(str::to_owned)),
        text(&|r| r.pipe.as_ref().map(|p| p.table().to_owned())),
        text(&|r| r.run.as_ref().map(|run| run.run_id.clone())),
        text(&|r| Some(r.state.clone())),
        text(&|r| r.error_code.clone()),
        int(&|r| Some(files(r, false))),
        int(&|r| Some(files(r, true))),
        int(&|r| Some(count(r.rows_loaded))),
        int(&|r| Some(count(r.rows_rejected))),
        text(&|r| rejected(r).map(|f| f.file.clone())),
        int(&|r| rejected(r).map(|f| count(f.row))),
        text(&|r| rejected(r).map(|f| f.column.clone())),
        text(&|r| rejected(r).map(|f| f.reason.clone())),
        time(&|r| r.started_at),
        time(&|r| r.finished_at),
        Arc::new(StringArray::from(log)),
    ];
    RecordBatch::try_new(load_schema(), columns).map_err(|e| engine_error(e.into()))
}

/// The record's load log from what the files' JSON holds; for the hook.
pub fn files_from_json(json: &str) -> Result<Vec<LoadFile>> {
    serde_json::from_str(json).map_err(json_error)
}

/// The record's first rejected row from its JSON; for the hook.
pub fn first_rejected_from_json(json: Option<&str>) -> Result<Option<FirstRejected>> {
    json.map(serde_json::from_str)
        .transpose()
        .map_err(json_error)
}

fn json_error(_: serde_json::Error) -> LakeSpaceError {
    LakeSpaceError::new(ErrorCode::Internal, "a load record is not well formed")
}
