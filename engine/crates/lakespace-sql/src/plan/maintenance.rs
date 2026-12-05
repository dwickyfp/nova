//! Table maintenance (grammar/maintenance.md): `ALTER TABLE t OPTIMIZE |
//! EXPIRE SNAPSHOTS | REMOVE ORPHAN FILES | REWRITE MANIFESTS [DRY RUN]` and
//! `SHOW TABLE HEALTH`, carried out by the session's [`TableMaintenance`]
//! hook.
//!
//! - **Privilege first.** Destructive maintenance (`EXPIRE SNAPSHOTS` and
//!   `REMOVE ORPHAN FILES` without `DRY RUN`) needs `OPERATE` on the table;
//!   every other action, dry runs included, is an `ALTER TABLE` action and
//!   needs `ALTER`. `OWNERSHIP` covers both
//!   ([`PolicyProvider::may`](super::policy::PolicyProvider::may), which
//!   denies by default). The check reads the statement only, so a refused
//!   role learns nothing from option checks.
//! - **Checked before the hook.** Options are read into
//!   [`MaintenanceAction`]; a value the hook could not honor is refused, not
//!   dropped. `OPTIMIZE WHERE` with a column that is not a partition source
//!   column of the table (or none) is `LAKESPACE_INVALID_PROPERTY`
//!   (NSQL-MNT-003); one on partition columns only is
//!   `LAKESPACE_FEATURE_UNSUPPORTED` until partition filters reach the rewrite.
//! - **A job, or a dry run.** Without `DRY RUN` the hook queues a
//!   maintenance job and the statement returns its ID; with it, the hook
//!   reports what the action would do and changes nothing. Each returns one
//!   row: `status`, `job_id`, `detail`.
//! - **Health.** `SHOW TABLE HEALTH [IN scope]` lists the tables the role
//!   can read in scope that the hook maintains, with the documented columns.
//!
//! The destructive-action confirmation for `EXPIRE SNAPSHOTS` and `REMOVE
//! ORPHAN FILES` without `DRY RUN` is the client's, as for `DELETE`.

use std::fmt::Debug;
use std::sync::Arc;

use arrow::array::TimestampMillisecondArray;
use arrow::array::{ArrayRef, Float64Array, Int64Array, RecordBatch, StringArray};
use arrow::datatypes::{DataType, Field, Schema, TimeUnit};
use async_trait::async_trait;
use datafusion::common::TableReference;

use crate::ast::{Duration, DurationUnit, ExpireKeep, Maintenance, Property, PropertyValue};
use crate::error::{ErrorCode, LakeSpaceError, Result};
use crate::plan::policy::Privilege;

/// Carries out maintenance after the session's checks.
#[async_trait]
pub trait TableMaintenance: Debug + Send + Sync {
    /// Queues `action` on `table` as a maintenance job, or, for a dry run,
    /// reports what it would do and changes nothing.
    /// `LAKESPACE_OBJECT_NOT_FOUND` if the table does not exist.
    async fn maintain(
        &self,
        table: &TableReference,
        action: &MaintenanceAction,
        dry_run: bool,
    ) -> Result<MaintenanceOutcome>;

    /// The health of those of `tables` it maintains, in any order; the
    /// others are left out.
    async fn table_health(&self, tables: &[TableReference]) -> Result<Vec<HealthRow>>;

    /// The names of the columns `table`'s current partition spec is built
    /// on. `LAKESPACE_OBJECT_NOT_FOUND` if the table does not exist.
    async fn partition_columns(&self, table: &TableReference) -> Result<Vec<String>>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OptimizeStrategy {
    BinPack,
    Sort,
}

/// A checked maintenance action.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MaintenanceAction {
    Optimize {
        strategy: Option<OptimizeStrategy>,
        /// Bytes.
        target_file_size: Option<u64>,
    },
    ExpireSnapshots {
        older_than: Option<std::time::Duration>,
        retain_last: Option<u64>,
    },
    RemoveOrphanFiles {
        older_than: Option<std::time::Duration>,
    },
    RewriteManifests,
}

/// What the hook did with an action.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MaintenanceOutcome {
    /// `QUEUED`, `ALREADY_QUEUED`, `DRY_RUN` or `SKIPPED`.
    pub status: String,
    pub job_id: Option<String>,
    /// The dry-run report or the reason for a skip (JSON or text).
    pub detail: Option<String>,
}

/// One `SHOW TABLE HEALTH` row.
#[derive(Debug, Clone, PartialEq)]
pub struct HealthRow {
    /// The full name.
    pub table: TableReference,
    pub snapshot_count: i64,
    pub data_file_count: i64,
    pub small_file_ratio: f64,
    pub delete_vector_ratio: f64,
    pub oldest_snapshot_at_ms: Option<i64>,
    pub last_optimize_at_ms: Option<i64>,
    pub recommended_action: String,
}

/// The privilege `m` needs on its table (grammar/maintenance.md §1).
pub(crate) fn privilege(m: &Maintenance) -> Privilege {
    match m {
        Maintenance::ExpireSnapshots { dry_run: false, .. }
        | Maintenance::RemoveOrphanFiles { dry_run: false, .. } => Privilege::Operate,
        _ => Privilege::Alter,
    }
}

fn invalid(msg: impl Into<String>) -> LakeSpaceError {
    LakeSpaceError::new(ErrorCode::InvalidProperty, msg)
}

pub(crate) fn seconds(d: &Duration, what: &str) -> Result<std::time::Duration> {
    if d.negative {
        return Err(invalid(format!("{what} takes a positive duration")));
    }
    let unit = match d.unit {
        DurationUnit::Second => 1,
        DurationUnit::Minute => 60,
        DurationUnit::Hour => 3_600,
        DurationUnit::Day => 86_400,
    };
    d.amount
        .checked_mul(unit)
        .map(std::time::Duration::from_secs)
        .ok_or_else(|| invalid(format!("{what} {d} is too long")))
}

fn optimize_options(options: &[Property]) -> Result<(Option<OptimizeStrategy>, Option<u64>)> {
    let (mut strategy, mut target) = (None, None);
    for p in options {
        match (p.key.as_str(), &p.value) {
            ("STRATEGY", PropertyValue::Name(n)) => {
                let word = n.to_string().to_ascii_uppercase();
                strategy = Some(match word.as_str() {
                    "BINPACK" => OptimizeStrategy::BinPack,
                    "SORT" => OptimizeStrategy::Sort,
                    _ => return Err(invalid(format!("STRATEGY is BINPACK or SORT, not {word}"))),
                });
            }
            ("TARGET_FILE_SIZE", PropertyValue::Number(n)) => {
                target = Some(n.parse::<u64>().ok().filter(|v| *v > 0).ok_or_else(|| {
                    invalid(format!(
                        "TARGET_FILE_SIZE is a positive number of bytes, not {n}"
                    ))
                })?);
            }
            (key, _) => {
                return Err(invalid(format!(
                    "OPTIMIZE takes STRATEGY = BINPACK | SORT and TARGET_FILE_SIZE = <bytes>, not {key}"
                )));
            }
        }
    }
    Ok((strategy, target))
}

/// The columns an `OPTIMIZE WHERE` predicate reads, lowercased unless
/// quoted; `None` without `WHERE`.
pub(crate) fn filter_columns(m: &Maintenance) -> Option<Vec<String>> {
    use sqlparser::ast::{Expr, Ident};
    let Maintenance::Optimize {
        filter: Some(filter),
        ..
    } = m
    else {
        return None;
    };
    let name = |i: &Ident| match i.quote_style {
        Some(_) => i.value.clone(),
        None => i.value.to_lowercase(),
    };
    let mut columns = vec![];
    let _ = sqlparser::ast::visit_expressions(filter.as_ref(), |e| {
        match e {
            Expr::Identifier(i) => columns.push(name(i)),
            Expr::CompoundIdentifier(parts) => {
                if let Some(last) = parts.last() {
                    columns.push(name(last));
                }
            }
            _ => {}
        }
        std::ops::ControlFlow::<()>::Continue(())
    });
    columns.sort();
    columns.dedup();
    Some(columns)
}

/// Checks the columns of an `OPTIMIZE WHERE` predicate against the table's
/// partition columns. Always an error: the rewrite does not take a filter.
pub(crate) fn refuse_filter(
    table: &TableReference,
    read: &[String],
    partitions: &[String],
) -> LakeSpaceError {
    let outside: Vec<&str> = read
        .iter()
        .filter(|c| !partitions.contains(c))
        .map(String::as_str)
        .collect();
    if read.is_empty() || !outside.is_empty() {
        let columns = if partitions.is_empty() {
            "the table is not partitioned".to_owned()
        } else {
            format!("its partition columns are {}", partitions.join(", "))
        };
        return invalid(if outside.is_empty() {
            format!("OPTIMIZE WHERE on table {table} needs a predicate on partition columns")
        } else {
            format!(
                "OPTIMIZE WHERE on table {table} reads {}, which is not a partition column",
                outside.join(", ")
            )
        })
        .with_hint(format!(
            "OPTIMIZE WHERE limits the rewrite to partitions; {columns}"
        ));
    }
    LakeSpaceError::new(
        ErrorCode::FeatureUnsupported,
        "OPTIMIZE WHERE is not supported yet",
    )
    .with_hint("OPTIMIZE the whole table; it rewrites only the files that need it")
}

/// Reads a parsed action; returns it and whether it is a dry run. The
/// caller has refused `OPTIMIZE WHERE` ([`refuse_filter`]).
pub(crate) fn plan(m: &Maintenance) -> Result<(MaintenanceAction, bool)> {
    Ok(match m {
        Maintenance::Optimize { filter, options } => {
            if filter.is_some() {
                return Err(LakeSpaceError::new(
                    ErrorCode::Internal,
                    "OPTIMIZE WHERE reached planning",
                ));
            }
            let (strategy, target_file_size) = optimize_options(options)?;
            (
                MaintenanceAction::Optimize {
                    strategy,
                    target_file_size,
                },
                false,
            )
        }
        Maintenance::ExpireSnapshots { keep, dry_run } => {
            let action = match keep {
                ExpireKeep::OlderThan(d) => MaintenanceAction::ExpireSnapshots {
                    older_than: Some(seconds(d, "OLDER THAN")?),
                    retain_last: None,
                },
                ExpireKeep::RetainLast(0) => {
                    return Err(invalid("RETAIN LAST keeps at least 1 snapshot"));
                }
                ExpireKeep::RetainLast(n) => MaintenanceAction::ExpireSnapshots {
                    older_than: None,
                    retain_last: Some(*n),
                },
            };
            (action, *dry_run)
        }
        Maintenance::RemoveOrphanFiles {
            older_than,
            dry_run,
        } => (
            MaintenanceAction::RemoveOrphanFiles {
                older_than: older_than
                    .as_ref()
                    .map(|d| seconds(d, "OLDER THAN"))
                    .transpose()?,
            },
            *dry_run,
        ),
        Maintenance::RewriteManifests => (MaintenanceAction::RewriteManifests, false),
    })
}

/// The one row a maintenance statement returns.
pub(crate) fn outcome_batch(o: &MaintenanceOutcome) -> Result<RecordBatch> {
    let schema = Arc::new(Schema::new(vec![
        Field::new("status", DataType::Utf8, false),
        Field::new("job_id", DataType::Utf8, true),
        Field::new("detail", DataType::Utf8, true),
    ]));
    let cols: Vec<ArrayRef> = vec![
        Arc::new(StringArray::from(vec![o.status.as_str()])),
        Arc::new(StringArray::from(vec![o.job_id.as_deref()])),
        Arc::new(StringArray::from(vec![o.detail.as_deref()])),
    ];
    RecordBatch::try_new(schema, cols).map_err(|e| super::engine_error(e.into()))
}

/// The columns of `SHOW TABLE HEALTH` (grammar/maintenance.md §2).
pub const HEALTH_COLUMNS: [&str; 10] = [
    "name",
    "database_name",
    "schema_name",
    "snapshot_count",
    "data_file_count",
    "small_file_ratio",
    "delete_vector_ratio",
    "oldest_snapshot_at",
    "last_optimize_at",
    "recommended_action",
];

/// `SHOW TABLE HEALTH` rows, ordered by database, schema and name.
pub(crate) fn health_batch(mut rows: Vec<HealthRow>) -> Result<RecordBatch> {
    rows.sort_by_key(|r| r.table.to_string());
    let ts = || DataType::Timestamp(TimeUnit::Millisecond, Some("UTC".into()));
    let [
        name,
        db,
        schema,
        snaps,
        files,
        small,
        dv,
        oldest,
        optimized,
        action,
    ] = HEALTH_COLUMNS;
    let fields = Schema::new(vec![
        Field::new(name, DataType::Utf8, false),
        Field::new(db, DataType::Utf8, false),
        Field::new(schema, DataType::Utf8, false),
        Field::new(snaps, DataType::Int64, false),
        Field::new(files, DataType::Int64, false),
        Field::new(small, DataType::Float64, false),
        Field::new(dv, DataType::Float64, false),
        Field::new(oldest, ts(), true),
        Field::new(optimized, ts(), true),
        Field::new(action, DataType::Utf8, false),
    ]);
    let text = |f: &dyn Fn(&HealthRow) -> String| -> ArrayRef {
        Arc::new(StringArray::from_iter_values(rows.iter().map(f)))
    };
    let cols: Vec<ArrayRef> = vec![
        text(&|r| r.table.table().to_owned()),
        text(&|r| r.table.catalog().unwrap_or_default().to_owned()),
        text(&|r| r.table.schema().unwrap_or_default().to_owned()),
        Arc::new(Int64Array::from_iter_values(
            rows.iter().map(|r| r.snapshot_count),
        )),
        Arc::new(Int64Array::from_iter_values(
            rows.iter().map(|r| r.data_file_count),
        )),
        Arc::new(Float64Array::from_iter_values(
            rows.iter().map(|r| r.small_file_ratio),
        )),
        Arc::new(Float64Array::from_iter_values(
            rows.iter().map(|r| r.delete_vector_ratio),
        )),
        Arc::new(
            TimestampMillisecondArray::from(
                rows.iter()
                    .map(|r| r.oldest_snapshot_at_ms)
                    .collect::<Vec<_>>(),
            )
            .with_timezone("UTC"),
        ),
        Arc::new(
            TimestampMillisecondArray::from(
                rows.iter()
                    .map(|r| r.last_optimize_at_ms)
                    .collect::<Vec<_>>(),
            )
            .with_timezone("UTC"),
        ),
        text(&|r| r.recommended_action.clone()),
    ];
    RecordBatch::try_new(Arc::new(fields), cols).map_err(|e| super::engine_error(e.into()))
}
