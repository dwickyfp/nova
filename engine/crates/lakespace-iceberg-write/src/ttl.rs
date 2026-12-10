//! Row TTL (M4-008).
//!
//! A table opts in with two properties: `lakespace.row-ttl.column` names a
//! `date`, `timestamp`, `timestamptz`, `timestamp_ns` or `timestamptz_ns`
//! column, and `lakespace.row-ttl.seconds` the time to live. [`apply_row_ttl`]
//! deletes the rows whose column is older than `now - ttl`. Expiry is DML,
//! not object expiry: it is an ordinary DELETE in the table's
//! `write.delete.mode` (copy-on-write or merge-on-read), validated and
//! committed like any other, so streams, time travel and snapshot
//! retention see it as a delete. Rows whose column is null never expire.
//! The deleted files' bytes are freed later by snapshot expiry and the
//! orphan sweep.
//!
//! Every run is recorded in the maintenance audit (`ROW_TTL`).

use std::sync::Arc;

use datafusion::arrow::array::{
    Array, BooleanArray, Date32Array, TimestampMicrosecondArray, TimestampNanosecondArray,
};
use datafusion::arrow::datatypes::{DataType, TimeUnit};
use datafusion::arrow::record_batch::RecordBatch;
use iceberg::spec::{PrimitiveType, Type};
use iceberg::table::Table;
use iceberg::{Error, ErrorKind, Result};
use lakespace_iceberg::legacy;
use serde_json::json;

use crate::actions::{self, NO_ROWS_MATCHED, RowPredicate};
use crate::intent::MaintenanceRun;
use crate::txn::{Coordinator, parse_ident};

pub const TTL_COLUMN: &str = "lakespace.row-ttl.column";
pub const TTL_SECONDS: &str = "lakespace.row-ttl.seconds";

/// A table's row TTL.
#[derive(Debug, Clone, PartialEq)]
pub struct RowTtl {
    pub column: String,
    pub seconds: u64,
}

#[derive(Debug, Clone, Default, serde::Serialize)]
pub struct TtlReport {
    pub table: String,
    pub ttl: Option<(String, u64)>,
    /// Rows older than this (microseconds since the epoch) expire.
    pub cutoff_micros: i64,
    pub snapshot_id: Option<i64>,
}

fn invalid(msg: String) -> Error {
    Error::new(ErrorKind::DataInvalid, msg)
}

/// The TTL `t` declares, if any; a half or malformed declaration is an error.
pub fn row_ttl(t: &Table) -> Result<Option<RowTtl>> {
    let md = t.metadata();
    let props = md.properties();
    let (column, seconds) = match (
        legacy::get(props, TTL_COLUMN),
        legacy::get(props, TTL_SECONDS),
    ) {
        (None, None) => return Ok(None),
        (Some(c), Some(s)) => (c.clone(), s),
        _ => {
            return Err(invalid(format!(
                "row TTL needs both {TTL_COLUMN} and {TTL_SECONDS}"
            )));
        }
    };
    let seconds = seconds
        .parse::<u64>()
        .ok()
        .filter(|s| *s > 0)
        .ok_or_else(|| invalid(format!("{TTL_SECONDS} is not a positive number: {seconds}")))?;
    let field = md
        .current_schema()
        .field_by_name(&column)
        .ok_or_else(|| invalid(format!("row TTL column '{column}' does not exist")))?;
    match field.field_type.as_ref() {
        Type::Primitive(
            PrimitiveType::Date
            | PrimitiveType::Timestamp
            | PrimitiveType::Timestamptz
            | PrimitiveType::TimestampNs
            | PrimitiveType::TimestamptzNs,
        ) => Ok(Some(RowTtl { column, seconds })),
        other => Err(invalid(format!(
            "row TTL column '{column}' is {other}, not a date or timestamp"
        ))),
    }
}

/// Rows whose `column` is before `cutoff_micros` (null never matches).
pub fn expired(column: &str, cutoff_micros: i64) -> RowPredicate {
    let column = column.to_string();
    Arc::new(move |b: &RecordBatch| {
        let c = b
            .column_by_name(&column)
            .ok_or_else(|| invalid(format!("no column '{column}'")))?;
        let older = |v: Option<i64>| Some(v.is_some_and(|v| v < cutoff_micros));
        let out: BooleanArray = match c.data_type() {
            DataType::Timestamp(TimeUnit::Microsecond, _) => c
                .as_any()
                .downcast_ref::<TimestampMicrosecondArray>()
                .unwrap()
                .iter()
                .map(older)
                .collect(),
            DataType::Timestamp(TimeUnit::Nanosecond, _) => c
                .as_any()
                .downcast_ref::<TimestampNanosecondArray>()
                .unwrap()
                .iter()
                .map(|v| older(v.map(|n| n.div_euclid(1_000))))
                .collect(),
            // A day expires once its last microsecond is before the cutoff.
            DataType::Date32 => c
                .as_any()
                .downcast_ref::<Date32Array>()
                .unwrap()
                .iter()
                .map(|d| older(d.map(|d| (d as i64 + 1) * 86_400_000_000 - 1)))
                .collect(),
            other => {
                return Err(invalid(format!(
                    "row TTL column '{column}' is {other}, not a date or timestamp"
                )));
            }
        };
        Ok(out)
    })
}

/// Deletes `table`'s expired rows as of `now_ms`, and records the run.
pub async fn apply_row_ttl(c: &Coordinator, table: &str, now_ms: i64) -> Result<TtlReport> {
    let mut report = TtlReport {
        table: table.to_string(),
        ..Default::default()
    };
    let result = run(c, table, now_ms, &mut report).await;
    let (outcome, reason) = match &result {
        Ok(()) => ("DONE", None),
        Err(e) => ("FAILED", Some(e.to_string())),
    };
    c.store
        .record_maintenance(&MaintenanceRun {
            run_id: uuid::Uuid::now_v7().to_string(),
            table: table.to_string(),
            kind: "ROW_TTL".into(),
            dry_run: false,
            outcome: outcome.into(),
            reason,
            stats: json!({
                "column": report.ttl.as_ref().map(|t| t.0.clone()),
                "seconds": report.ttl.as_ref().map(|t| t.1),
                "cutoff_micros": report.cutoff_micros,
                "snapshot_id": report.snapshot_id,
            }),
            started_at_ms: now_ms,
        })
        .await?;
    result.map(|()| report)
}

async fn run(c: &Coordinator, table: &str, now_ms: i64, report: &mut TtlReport) -> Result<()> {
    let t = c.load(&parse_ident(table)?).await?;
    let Some(ttl) = row_ttl(&t)? else {
        return Ok(());
    };
    let cutoff = now_ms
        .saturating_mul(1_000)
        .saturating_sub((ttl.seconds as i64).saturating_mul(1_000_000));
    report.ttl = Some((ttl.column.clone(), ttl.seconds));
    report.cutoff_micros = cutoff;
    match actions::delete(c, table, expired(&ttl.column, cutoff)).await {
        Ok(r) => {
            report.snapshot_id = r.snapshot_id;
            Ok(())
        }
        Err(e) if e.to_string().contains(NO_ROWS_MATCHED) => Ok(()),
        Err(e) => Err(e),
    }
}
