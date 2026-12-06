//! The query inspector: `SHOW QUERIES`, `DESCRIBE QUERY '<id>'` and
//! `CANCEL QUERY '<id>'` (M6-004).
//!
//! The session decides who may see and stop what: a statement's own user
//! always, every statement only under the active role `accountadmin`. The
//! hook ([`QueryInspector`]) reads the statements' records and stops
//! running ones; it is given only what the session already allowed.

use std::collections::BTreeMap;
use std::fmt::Debug;
use std::sync::Arc;

use arrow::array::{ArrayRef, Int64Array, RecordBatch, StringArray, TimestampMillisecondArray};
use arrow::datatypes::{DataType, Field, Schema, TimeUnit};
use async_trait::async_trait;

use crate::error::{ErrorCode, LakeSpaceError, Result};

/// The role that sees and stops every statement (folded name).
pub const ACCOUNTADMIN: &str = "accountadmin";
pub const OPS_ADMIN: &str = "ops_admin";

/// The column `DESCRIBE QUERY` adds after [`COLUMNS`]: a JSON object of
/// [`QueryRow::function_calls`], or `NULL`.
pub const FUNCTION_CALLS: &str = "function_calls";

/// The columns of `SHOW QUERIES` and `DESCRIBE QUERY`.
pub const COLUMNS: [&str; 16] = [
    "query_id",
    "user_name",
    "role_name",
    "pool",
    "kind",
    "state",
    "error_code",
    "reason",
    "started_at",
    "finished_at",
    "rows_scanned",
    "bytes_read",
    "estimated_rows",
    "peak_memory_bytes",
    "cpu_time_ms",
    "rows_produced",
];

/// One statement's record. Never its text or a value it read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QueryRow {
    pub query_id: String,
    pub user: String,
    pub role: String,
    pub pool: String,
    /// `read` or `write`.
    pub kind: String,
    /// `running`, `succeeded`, `failed`, `cancelled` or `interrupted`.
    pub state: String,
    pub error_code: Option<String>,
    pub reason: Option<String>,
    /// Milliseconds since the Unix epoch.
    pub started_at_ms: i64,
    pub finished_at_ms: Option<i64>,
    /// The statement's counts ([`super::progress::Progress`]): so far while
    /// it runs, final once it ended; `None` for a statement without rows or
    /// whose counts are not known (another instance's running statement).
    pub statistics: Option<Statistics>,
    /// Rows each user function (SQL UDF or registered AI function) was
    /// evaluated for, by qualified name (`database.function`); empty when
    /// none ran, `None` for a statement without a query plan or whose
    /// counts are not known. Counted like `statistics`: final once the
    /// statement ended (a cancelled or failed one keeps what it reached).
    pub function_calls: Option<BTreeMap<String, u64>>,
}

/// A statement's counts as `SHOW QUERIES` shows them.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Statistics {
    pub rows_scanned: i64,
    pub bytes_read: i64,
    /// Rows its scans are expected to produce in all, when known.
    pub estimated_rows: Option<i64>,
    pub peak_memory_bytes: i64,
    /// Milliseconds its operators spent computing
    /// ([`super::progress::Progress::cpu_time_ns`]); `None` for a record
    /// written before CPU time was counted.
    pub cpu_time_ms: Option<i64>,
    /// Rows the statement produced
    /// ([`super::progress::Progress::rows_produced`]); `None` for a record
    /// written before they were counted or a plan that does not count them.
    pub rows_produced: Option<i64>,
}

impl From<super::progress::Progress> for Statistics {
    fn from(p: super::progress::Progress) -> Self {
        let count = |n: u64| i64::try_from(n).unwrap_or(i64::MAX);
        Statistics {
            rows_scanned: count(p.rows_scanned),
            bytes_read: count(p.bytes_read),
            estimated_rows: p.estimated_rows.map(count),
            peak_memory_bytes: count(p.peak_memory_bytes),
            cpu_time_ms: Some(count(p.cpu_time_ns / 1_000_000)),
            rows_produced: p.rows_produced.map(count),
        }
    }
}

/// Whose statements a call is about.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Whose<'a> {
    Everyone,
    User(&'a str),
}

/// Reads statement records and stops running statements.
#[async_trait]
pub trait QueryInspector: Debug + Send + Sync {
    /// The newest `limit` records of `whose`, newest first.
    async fn queries(&self, whose: Whose<'_>, limit: usize) -> Result<Vec<QueryRow>>;

    /// The record of `query_id`, if there is one.
    async fn query(&self, query_id: &str) -> Result<Option<QueryRow>>;

    /// Refines an interrupted write using its receipt, after the session
    /// has established the caller may inspect this query record.
    async fn resolve_interrupted(
        &self,
        row: QueryRow,
        _tables: &dyn super::dml::TableWrite,
    ) -> Result<QueryRow> {
        Ok(row)
    }

    /// Stops the running statement `query_id` of `whose`, for `actor`;
    /// false if no such statement is running here.
    async fn cancel(
        &self,
        query_id: &str,
        whose: Whose<'_>,
        actor: &str,
        active_role: Option<&str>,
    ) -> Result<bool>;
}

/// A query ID as the gateway writes it (a UUID, lowercase with hyphens),
/// or `LAKESPACE_OBJECT_NOT_FOUND`.
pub(crate) fn query_id(text: &str) -> Result<String> {
    uuid::Uuid::parse_str(text)
        .map(|u| u.hyphenated().to_string())
        .map_err(|_| not_found())
}

/// The same answer for a statement that does not exist, is not the
/// caller's or is no longer running: it reveals nothing.
pub(crate) fn not_found() -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::ObjectNotFound,
        "no such query is visible to the active role",
    )
}

pub(crate) fn unsupported(statement: &str) -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::FeatureUnsupported,
        format!("{statement} needs the gateway's query records"),
    )
}

pub(crate) fn batch(rows: Vec<QueryRow>) -> Result<RecordBatch> {
    let ts = || DataType::Timestamp(TimeUnit::Millisecond, Some("UTC".into()));
    let [
        id,
        user,
        role,
        pool,
        kind,
        state,
        code,
        reason,
        started,
        finished,
        scanned,
        read,
        estimated,
        memory,
        cpu,
        produced,
    ] = COLUMNS;
    let schema = Schema::new(vec![
        Field::new(id, DataType::Utf8, false),
        Field::new(user, DataType::Utf8, false),
        Field::new(role, DataType::Utf8, false),
        Field::new(pool, DataType::Utf8, false),
        Field::new(kind, DataType::Utf8, false),
        Field::new(state, DataType::Utf8, false),
        Field::new(code, DataType::Utf8, true),
        Field::new(reason, DataType::Utf8, true),
        Field::new(started, ts(), false),
        Field::new(finished, ts(), true),
        Field::new(scanned, DataType::Int64, true),
        Field::new(read, DataType::Int64, true),
        Field::new(estimated, DataType::Int64, true),
        Field::new(memory, DataType::Int64, true),
        Field::new(cpu, DataType::Int64, true),
        Field::new(produced, DataType::Int64, true),
    ]);
    let count = |f: &dyn Fn(&Statistics) -> Option<i64>| -> ArrayRef {
        Arc::new(Int64Array::from_iter(
            rows.iter().map(|r| r.statistics.as_ref().and_then(f)),
        ))
    };
    let text = |f: &dyn Fn(&QueryRow) -> &str| -> ArrayRef {
        Arc::new(StringArray::from_iter_values(rows.iter().map(f)))
    };
    let maybe = |f: &dyn Fn(&QueryRow) -> Option<&str>| -> ArrayRef {
        Arc::new(StringArray::from_iter(rows.iter().map(f)))
    };
    let columns: Vec<ArrayRef> = vec![
        text(&|r| &r.query_id),
        text(&|r| &r.user),
        text(&|r| &r.role),
        text(&|r| &r.pool),
        text(&|r| &r.kind),
        text(&|r| &r.state),
        maybe(&|r| r.error_code.as_deref()),
        maybe(&|r| r.reason.as_deref()),
        Arc::new(
            TimestampMillisecondArray::from_iter_values(rows.iter().map(|r| r.started_at_ms))
                .with_timezone("UTC"),
        ),
        Arc::new(
            TimestampMillisecondArray::from_iter(rows.iter().map(|r| r.finished_at_ms))
                .with_timezone("UTC"),
        ),
        count(&|s| Some(s.rows_scanned)),
        count(&|s| Some(s.bytes_read)),
        count(&|s| s.estimated_rows),
        count(&|s| Some(s.peak_memory_bytes)),
        count(&|s| s.cpu_time_ms),
        count(&|s| s.rows_produced),
    ];
    RecordBatch::try_new(Arc::new(schema), columns).map_err(|e| super::engine_error(e.into()))
}

/// `DESCRIBE QUERY`'s row: [`batch`] and [`FUNCTION_CALLS`].
pub(crate) fn described(row: QueryRow) -> Result<RecordBatch> {
    let calls = row.function_calls.as_ref().map(json_object);
    let base = batch(vec![row])?;
    let mut fields: Vec<Field> = base
        .schema()
        .fields()
        .iter()
        .map(|f| f.as_ref().clone())
        .collect();
    fields.push(Field::new(FUNCTION_CALLS, DataType::Utf8, true));
    let mut columns = base.columns().to_vec();
    columns.push(Arc::new(StringArray::from(vec![calls])));
    RecordBatch::try_new(Arc::new(Schema::new(fields)), columns)
        .map_err(|e| super::engine_error(e.into()))
}

/// `calls` as a JSON object, keys in order.
fn json_object(calls: &BTreeMap<String, u64>) -> String {
    let mut out = String::from("{");
    for (i, (name, n)) in calls.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push('"');
        for c in name.chars() {
            match c {
                '"' => out.push_str("\\\""),
                '\\' => out.push_str("\\\\"),
                c if u32::from(c) < 0x20 => out.push_str(&format!("\\u{:04x}", u32::from(c))),
                c => out.push(c),
            }
        }
        out.push_str(&format!("\":{n}"));
    }
    out.push('}');
    out
}
