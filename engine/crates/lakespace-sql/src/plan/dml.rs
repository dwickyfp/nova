//! `INSERT [OVERWRITE] INTO t [(columns) | BY NAME] VALUES ... | query`
//! (grammar/dml.md §1).
//!
//! - **The session plans, the hook writes.** The source (`VALUES` or a
//!   query) is planned under the role's read policy like any query, then
//!   projected onto the target's columns: by position to the listed columns
//!   (all columns without a list), or by name with `BY NAME`. A column the
//!   statement does not name gets `NULL`. Values are cast to the column type,
//!   so a value that does not fit fails the statement. The session's
//!   [`TableWrite`] hook writes the rows and commits one snapshot.
//! - **Privileges.** `INSERT` needs the `INSERT` privilege on the target (or
//!   its ownership). `INSERT OVERWRITE` removes every row, so it also needs
//!   `DELETE`, and the role must read the target without a row filter: it
//!   never removes rows it cannot see. Reading the target is not needed to
//!   add rows to it.
//! - **Before any data is written.** A `NOT NULL` column the statement does
//!   not name, and a column default (not served yet), fail at planning. A
//!   `NULL` in a `NOT NULL` column fails while the rows stream, before the
//!   commit; nothing is committed.
//! - Explicit transactions stage bounded VALUES appends until COMMIT.
//! - **Consuming a stream.** An `INSERT` whose query reads a stream
//!   consumes the range it read: the hook moves each stream's offset to the
//!   end of that range once the write commits (or writes nothing), never
//!   when it fails or its outcome is unknown. The whole range is consumed,
//!   also the events a filter in the query left out. `INSERT OVERWRITE`
//!   that reads a stream is not served yet.

use std::collections::HashMap;
use std::fmt::Debug;
use std::sync::Arc;

use arrow::array::{Array, Int64Array, RecordBatch};
use arrow::datatypes::{DataType, Field, Schema, SchemaRef};
use async_trait::async_trait;
use datafusion::common::{ScalarValue, TableReference};

use super::streams::ConsumedStream;
use datafusion::execution::SendableRecordBatchStream;
use datafusion::logical_expr::{Cast, Expr, LogicalPlanBuilder, lit};
use datafusion::physical_plan::stream::RecordBatchStreamAdapter;
use futures::StreamExt;
use sqlparser::ast::{Ident, ObjectName, Query, SetExpr, Value, ValueWithSpan};

use crate::ast::{ParsedStatement, Statement};
use crate::error::{ErrorCode, LakeSpaceError, Result};

use super::params::Parameters;
use super::{LakeSpaceSession, engine_error, policy};

/// The column of an `INSERT`'s result: how many rows it added.
pub const ROWS_INSERTED: &str = "rows_inserted";

/// Schema metadata key of a DML result: its value names the column that
/// holds the affected-row count (for Flight SQL update counts).
pub const ROWS_AFFECTED: &str = "lakespace.rows_affected";

/// One column of an `INSERT` target, in table order.
#[derive(Debug, Clone)]
pub struct InsertColumn {
    pub name: String,
    pub data_type: DataType,
    pub nullable: bool,
    /// The column has a write default (not served by `INSERT` yet).
    pub has_default: bool,
    /// The write default's value, when the store can give it as a value of
    /// the column's type. `MERGE ... INSERT ALL BY NAME` writes it into the
    /// columns the source does not name; a default without a value is
    /// refused there.
    pub write_default: Option<ScalarValue>,
    /// The column's Arrow extension type, as field metadata
    /// (`ARROW:extension:name`): a `VARIANT` or `UUID` column's. Empty for
    /// other columns.
    pub extension: HashMap<String, String>,
}

impl InsertColumn {
    /// The column as an Arrow field, with its extension type.
    pub fn field(&self) -> Field {
        Field::new(&self.name, self.data_type.clone(), self.nullable)
            .with_metadata(self.extension.clone())
    }

    /// `value` cast to the column. The cast keeps the extension type, so a
    /// value written to a `VARIANT` column becomes a variant
    /// ([`super::variant`]) rather than being read as one.
    pub(crate) fn cast(&self, value: Expr) -> Expr {
        let to = Field::new("", self.data_type.clone(), true).with_metadata(self.extension.clone());
        Expr::Cast(Cast::new_from_field(Box::new(value), Arc::new(to)))
    }
}

#[derive(Debug)]
pub enum MergeOutcome {
    Aborted,
    Committed {
        table_uuid: String,
        snapshot_id: i64,
        txn_id: String,
    },
}

/// Reconciliation preserves the statement kind in query history.
pub enum VerifiedWrite {
    Merge(MergeOutcome),
    Append(MergeOutcome),
    /// A pinned `UPDATE` or `DELETE`.
    RowChange(MergeOutcome),
}

/// Writes rows into the tables of a store. The session has authorized the
/// statement and shaped the rows to the target's columns.
#[async_trait]
pub trait TableWrite: Debug + Send + Sync {
    /// Records a finished load of a table of `database` in its load history
    /// ([`super::loads`]). Called once the load committed or failed; an
    /// error leaves the load's outcome as it is.
    async fn record_load(&self, database: &str, load: &super::loads::LoadRecord) -> Result<()> {
        let _ = (database, load);
        Ok(())
    }

    fn transactional_append(&self) -> Option<&dyn super::transactions::TransactionalAppend> {
        None
    }

    /// Observes a MERGE intent without submitting or replaying its change.
    /// A missing proof leaves the original outcome unresolved.
    async fn observed_merge(
        &self,
        _catalog: &str,
        _table_uuid: &str,
        _txn_id: &str,
    ) -> Result<Option<MergeOutcome>> {
        Ok(None)
    }

    async fn observed_write(
        &self,
        catalog: &str,
        table_uuid: &str,
        txn_id: &str,
    ) -> Result<Option<VerifiedWrite>> {
        Ok(self
            .observed_merge(catalog, table_uuid, txn_id)
            .await?
            .map(VerifiedWrite::Merge))
    }

    /// Reads target columns and the writer fence from the same table version.
    async fn merge_target(
        &self,
        _table: &TableReference,
    ) -> Result<Option<super::merge::MergeTarget>> {
        Err(unsupported("MERGE for this database"))
    }

    /// Matches against the bound base and commits all actions atomically.
    async fn merge(
        &self,
        _table: &TableReference,
        _merge: super::merge::BoundMerge,
    ) -> Result<u64> {
        Err(unsupported("MERGE for this database"))
    }

    /// Applies a bound `UPDATE` or `DELETE` to the version it was bound
    /// against, in one commit, and returns how many rows it changed. A table
    /// that changed since is `LAKESPACE_SERIALIZATION_CONFLICT`.
    async fn change_rows(
        &self,
        _table: &TableReference,
        _change: super::row_change::BoundRowChange,
    ) -> Result<u64> {
        Err(unsupported("UPDATE and DELETE for this database"))
    }

    /// The target of a `COPY INTO`: its columns, the version it is read
    /// at, and the files that version's history records as loaded. `None`
    /// when there is no table of that name; a view, stream or dynamic table
    /// is `LAKESPACE_FEATURE_UNSUPPORTED`.
    async fn copy_target(
        &self,
        _table: &TableReference,
    ) -> Result<Option<super::copy::CopyTarget>> {
        Err(unsupported("COPY INTO for this database"))
    }

    /// Adds `rows` to `table` in one commit on `base`, the version
    /// [`TableWrite::copy_target`] returned, recording `files` as loaded in
    /// the same commit (their keys are complete once `rows` ends); returns
    /// how many rows were written. A
    /// table that changed since is `LAKESPACE_SERIALIZATION_CONFLICT`; an error
    /// in `rows` commits nothing.
    async fn copy(
        &self,
        _table: &TableReference,
        _base: &super::merge::MergeBase,
        _rows: SendableRecordBatchStream,
        _files: &super::copy::LoadedFiles,
    ) -> Result<u64> {
        Err(unsupported("COPY INTO for this database"))
    }

    /// The columns of `table`, or `None` when there is no table of that
    /// name. A view or stream of the name is `LAKESPACE_FEATURE_UNSUPPORTED`.
    async fn insert_target(&self, table: &TableReference) -> Result<Option<Vec<InsertColumn>>>;

    /// Adds `rows` to `table` (replaces its rows with `overwrite`) in one
    /// commit, and returns how many rows were written. An error in `rows`
    /// fails the statement and commits nothing. `consumes` are the stream
    /// ranges the rows were read from: each stream's offset moves to the
    /// end of its range once the write is verified committed, or when it
    /// writes no rows; never when it fails or its outcome is unknown.
    async fn insert(
        &self,
        table: &TableReference,
        overwrite: bool,
        rows: SendableRecordBatchStream,
        consumes: &[ConsumedStream],
    ) -> Result<u64>;
}

fn unsupported(what: &str) -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::FeatureUnsupported,
        format!("{what} is not served yet"),
    )
}

/// An `INSERT` as the session runs it.
struct Insert {
    table: ObjectName,
    overwrite: bool,
    columns: Vec<Ident>,
    by_name: bool,
    source: Query,
}

/// The `INSERT` of `stmt`; any other form of DML is refused.
fn insert_of(stmt: &ParsedStatement) -> Result<Insert> {
    match &stmt.statement {
        Statement::InsertByName {
            overwrite,
            table,
            source,
        } => Ok(Insert {
            table: table.clone(),
            overwrite: *overwrite,
            columns: vec![],
            by_name: true,
            source: source.as_ref().clone(),
        }),
        Statement::Dml(s) => {
            let sqlparser::ast::Statement::Insert(i) = s.as_ref() else {
                return Err(unsupported(&format!(
                    "{} through the session",
                    stmt.statement.kind_name().to_uppercase()
                )));
            };
            let sqlparser::ast::TableObject::TableName(table) = &i.table else {
                return Err(unsupported("INSERT into a table function"));
            };
            let extra = i.or.is_some()
                || i.ignore
                || i.table_alias.is_some()
                || !i.assignments.is_empty()
                || i.partitioned.is_some()
                || !i.after_columns.is_empty()
                || i.on.is_some()
                || i.returning.is_some()
                || i.output.is_some()
                || i.replace_into
                || i.priority.is_some()
                || i.insert_alias.is_some()
                || i.settings.is_some()
                || i.format_clause.is_some()
                || i.multi_table_insert_type.is_some()
                || !i.multi_table_into_clauses.is_empty();
            if extra {
                return Err(unsupported("this INSERT form"));
            }
            let Some(source) = &i.source else {
                return Err(unsupported("INSERT without VALUES or a query"));
            };
            let columns = i
                .columns
                .iter()
                .map(|c| match c.0.as_slice() {
                    [sqlparser::ast::ObjectNamePart::Identifier(id)] => Ok(id.clone()),
                    _ => Err(LakeSpaceError::new(
                        ErrorCode::SyntaxError,
                        format!("{c} is not a column name"),
                    )),
                })
                .collect::<Result<_>>()?;
            Ok(Insert {
                table: table.clone(),
                overwrite: i.overwrite,
                columns,
                by_name: false,
                source: source.as_ref().clone(),
            })
        }
        _ => Err(LakeSpaceError::new(ErrorCode::Internal, "not DML")),
    }
}

/// The target column `ident` names: exactly when quoted, else ignoring case.
fn find(target: &[InsertColumn], ident: &Ident) -> Option<usize> {
    target.iter().position(|c| {
        if ident.quote_style.is_some() {
            c.name == ident.value
        } else {
            c.name.eq_ignore_ascii_case(&ident.value)
        }
    })
}

fn not_null(column: &str) -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::ConstraintViolation,
        format!("column {column} is NOT NULL and the statement gives it no value"),
    )
}

/// Replaces `DEFAULT` in a `VALUES` source with `NULL` for columns without
/// a default; a column with one is refused. `slots` maps each value
/// position to its target column.
fn values_defaults(source: &mut Query, target: &[InsertColumn], slots: &[usize]) -> Result<()> {
    let SetExpr::Values(values) = source.body.as_mut() else {
        return Ok(());
    };
    for row in &mut values.rows {
        for (i, e) in row.iter_mut().enumerate() {
            let is_default = matches!(
                e,
                sqlparser::ast::Expr::Identifier(id)
                    if id.quote_style.is_none() && id.value.eq_ignore_ascii_case("default")
            );
            if !is_default {
                continue;
            }
            let Some(column) = slots.get(i).map(|s| &target[*s]) else {
                continue;
            };
            if column.has_default {
                return Err(unsupported("a column default"));
            }
            if !column.nullable {
                return Err(not_null(&column.name));
            }
            *e = sqlparser::ast::Expr::Value(ValueWithSpan::from(Value::Null));
        }
    }
    Ok(())
}

impl LakeSpaceSession {
    /// Runs a supported DML statement and returns its affected-row count.
    pub(crate) async fn run_dml(
        &mut self,
        stmt: &ParsedStatement,
        params: &Parameters,
    ) -> Result<RecordBatch> {
        if let Statement::Dml(dml) = &stmt.statement
            && let sqlparser::ast::Statement::Merge(merge) = dml.as_ref()
        {
            return self.run_merge(stmt, merge, params).await;
        }
        if let Statement::Dml(dml) = &stmt.statement
            && matches!(
                dml.as_ref(),
                sqlparser::ast::Statement::Update(_) | sqlparser::ast::Statement::Delete(_)
            )
        {
            return self.run_row_change(stmt, dml, params).await;
        }
        let insert = insert_of(stmt)?;
        let reference = self.full_name(&insert.table)?;
        let securable = policy::Securable::Table(reference.clone());
        self.authorize(policy::Privilege::Insert, &securable)
            .await?;
        if insert.overwrite {
            self.authorize(policy::Privilege::Delete, &securable)
                .await?;
            // OVERWRITE removes every row: the role must see them all.
            if let Some(provider) = &self.policy {
                let role = self.role.as_deref().unwrap_or_default();
                let p = policy::read_policy(provider.as_ref(), &reference, role).await?;
                if p.row_filter.is_some() {
                    return Err(LakeSpaceError::new(
                        ErrorCode::PermissionDenied,
                        format!(
                            "INSERT OVERWRITE would remove rows of {reference} that role {role} cannot see"
                        ),
                    )
                    .with_hint("use a role that reads the table without a row filter"));
                }
            }
        }
        let hook = self.table_write.clone().ok_or_else(|| {
            LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                format!("the database of {reference} does not take writes"),
            )
        })?;
        let mut stream_source = None;
        let binding = if let Some(txn) = &self.transaction {
            if insert.overwrite {
                return Err(unsupported(
                    "INSERT OVERWRITE inside an explicit transaction",
                ));
            }
            // A stream is consumed only when it is the direct source.
            if !matches!(insert.source.body.as_ref(), SetExpr::Values(_))
                && let Some(name) = super::streams::direct_source(&insert.source)
            {
                stream_source = Some(self.full_name(name)?);
            }
            let store = hook
                .transactional_append()
                .ok_or_else(|| unsupported("transactional append for this database"))?;
            let target = store.append_target(&reference).await?;
            txn.check_target(&reference, &target.base)?;
            Some((target, self.refresh_context()?))
        } else {
            None
        };
        let target = if let Some((b, _)) = &binding {
            Some(b.columns.clone())
        } else {
            hook.insert_target(&reference).await?
        }
        .ok_or_else(|| {
            LakeSpaceError::new(
                ErrorCode::ObjectNotFound,
                format!("table {reference} does not exist"),
            )
        })?;

        // The target column of each source column, by position.
        let mut source = insert.source;
        let mut slots: Vec<usize> = vec![];
        if !insert.by_name {
            if insert.columns.is_empty() {
                slots = (0..target.len()).collect();
            } else {
                for c in &insert.columns {
                    let i = find(&target, c).ok_or_else(|| {
                        LakeSpaceError::new(
                            ErrorCode::ColumnNotFound,
                            format!("table {reference} has no column {}", c.value),
                        )
                    })?;
                    if slots.contains(&i) {
                        return Err(LakeSpaceError::new(
                            ErrorCode::AmbiguousName,
                            format!("column {} is named twice", target[i].name),
                        ));
                    }
                    slots.push(i);
                }
            }
            values_defaults(&mut source, &target, &slots)?;
        }
        let parsed = ParsedStatement {
            statement: Statement::Query(Box::new(source)),
            ..stmt.clone()
        };
        let (plan, consumes, access) = self.plan_consuming(&parsed, params).await?;
        if binding.is_some() && !consumes.is_empty() {
            let direct = stream_source.as_ref().is_some_and(|stream| {
                matches!(consumes.as_slice(), [range] if range.stream.name == *stream && stream.catalog() == reference.catalog())
            });
            if !direct {
                return Err(unsupported(
                    "transactional INSERT that reads a stream other than as its one direct source in the target database",
                ));
            }
        }
        if insert.overwrite && !consumes.is_empty() {
            return Err(unsupported("INSERT OVERWRITE that reads a stream"));
        }
        let fields: Vec<String> = plan
            .schema()
            .fields()
            .iter()
            .map(|f| f.name().clone())
            .collect();
        if insert.by_name {
            for name in &fields {
                let i = find(&target, &Ident::new(name.clone())).ok_or_else(|| {
                    LakeSpaceError::new(
                        ErrorCode::ColumnNotFound,
                        format!("table {reference} has no column {name}"),
                    )
                })?;
                if slots.contains(&i) {
                    return Err(LakeSpaceError::new(
                        ErrorCode::AmbiguousName,
                        format!("the query returns column {} twice", target[i].name),
                    ));
                }
                slots.push(i);
            }
        } else if fields.len() != slots.len() {
            return Err(LakeSpaceError::new(
                ErrorCode::TypeMismatch,
                format!(
                    "the INSERT names {} columns but its source returns {}",
                    slots.len(),
                    fields.len()
                ),
            ));
        }

        // Boxed: its future would make every statement's larger.
        let rows = Box::pin(self.shaped_rows(plan, access, &target, &slots, false)).await?;
        if let Some((target, context)) = binding {
            let transaction = self.transaction.as_mut().ok_or_else(|| {
                LakeSpaceError::new(
                    ErrorCode::Internal,
                    "the transactional INSERT has no open transaction",
                )
            })?;
            let count = transaction
                .stage(
                    reference,
                    target.base,
                    context.clone(),
                    rows,
                    consumes.into_iter().next(),
                )
                .await?;
            transaction.remember_sources(self.query_history.as_deref());
            if self.refresh_context()? != context {
                return Err(LakeSpaceError::new(
                    ErrorCode::PermissionDenied,
                    "the transaction's security context changed",
                ));
            }
            return rows_result(ROWS_INSERTED, count);
        }
        let rows = hook
            .insert(&reference, insert.overwrite, rows, &consumes)
            .await?;
        rows_result(ROWS_INSERTED, rows)
    }

    /// The rows of `plan` shaped to the `target` columns, in table order:
    /// source column `k` goes to target column `slots[k]`, cast to its type,
    /// and a column no source column names takes `NULL`. A `NULL` in a
    /// `NOT NULL` column fails the stream before any commit, and so does a
    /// change of the role's access to the inputs (`access`).
    pub(super) async fn shaped_rows(
        &self,
        plan: datafusion::logical_expr::LogicalPlan,
        access: Option<super::result_cache::Access>,
        target: &[InsertColumn],
        slots: &[usize],
        ordered: bool,
    ) -> Result<SendableRecordBatchStream> {
        // One expression per target column, in table order.
        let qualified: Vec<Expr> = plan
            .schema()
            .columns()
            .into_iter()
            .map(Expr::Column)
            .collect();
        let mut exprs = Vec::with_capacity(target.len());
        for (t, column) in target.iter().enumerate() {
            let value = match slots.iter().position(|s| *s == t) {
                Some(k) => column.cast(qualified[k].clone()),
                None => {
                    if column.has_default {
                        return Err(unsupported("a column default"));
                    }
                    if !column.nullable {
                        return Err(not_null(&column.name));
                    }
                    lit(ScalarValue::try_from(&column.data_type).map_err(engine_error)?)
                }
            };
            exprs.push(value.alias(column.name.clone()));
        }
        let plan = LogicalPlanBuilder::from(plan)
            .project(exprs)
            .and_then(|b| b.build())
            .map_err(engine_error)?;

        let df = self
            .ctx
            .execute_logical_plan(self.pin_read_inputs(plan)?)
            .await
            .map_err(engine_error)?;
        // In file order: one partition, so rows run in the order read.
        let df = if ordered {
            let (mut state, plan) = df.into_parts();
            state.config_mut().options_mut().execution.target_partitions = 1;
            datafusion::prelude::DataFrame::new(state, plan)
        } else {
            df
        };
        let stream = df.execute_stream().await.map_err(engine_error)?;
        let schema: SchemaRef = Arc::new(Schema::new(
            target.iter().map(InsertColumn::field).collect::<Vec<_>>(),
        ));
        let names: Vec<String> = target.iter().map(|c| c.name.clone()).collect();
        let shaped = {
            let schema = schema.clone();
            stream.map(move |b| {
                if let Some(access) = &access {
                    access.check().map_err(super::semantics::lakespace)?;
                }
                let b = b?;
                for (i, c) in b.columns().iter().enumerate() {
                    if !schema.field(i).is_nullable() && c.null_count() > 0 {
                        return Err(datafusion::error::DataFusionError::External(Box::new(
                            LakeSpaceError::new(
                                ErrorCode::ConstraintViolation,
                                format!("column {} is NOT NULL and a row gives it NULL", names[i]),
                            ),
                        )));
                    }
                }
                // LakeSpace's variant storage can differ from the column's:
                // Arrow converts it.
                let columns = b
                    .columns()
                    .iter()
                    .zip(schema.fields())
                    .map(|(c, f)| match c.data_type() == f.data_type() {
                        true => Ok(c.clone()),
                        false => arrow::compute::cast(c, f.data_type()),
                    })
                    .collect::<std::result::Result<Vec<_>, _>>()?;
                RecordBatch::try_new(schema.clone(), columns).map_err(Into::into)
            })
        };
        Ok(Box::pin(RecordBatchStreamAdapter::new(schema, shaped)))
    }
}

/// A Flight SQL affected-row count.
pub(super) fn rows_result(column: &str, rows: u64) -> Result<RecordBatch> {
    let metadata: std::collections::HashMap<String, String> =
        [(ROWS_AFFECTED.to_owned(), column.to_owned())].into();
    let schema =
        Schema::new(vec![Field::new(column, DataType::Int64, false)]).with_metadata(metadata);
    RecordBatch::try_new(
        Arc::new(schema),
        vec![Arc::new(Int64Array::from(vec![rows as i64]))],
    )
    .map_err(|e| engine_error(e.into()))
}
