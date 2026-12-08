//! `UPDATE t SET ... [WHERE ...]` and `DELETE FROM t [WHERE ...]` through the
//! session (grammar/dml.md §2 and §3).
//!
//! - **One table.** Without `FROM` or `USING`, the `WHERE` condition and
//!   every `SET` value are scalar expressions over the target row, and
//!   subqueries are not served yet. `UPDATE ... FROM` and
//!   `DELETE ... USING` run their join once ([`super::joined_change`]) and
//!   become the same kind of row functions.
//! - **The session binds, the writer evaluates.** The expressions are planned
//!   like a query over the target (so functions, parameters and types follow
//!   the dialect), then handed to the [`TableWrite`] hook as row functions
//!   that the writer applies to each live row of the table version the
//!   statement was bound against. A row whose condition is `NULL` does not
//!   match. A table that changed after binding is a serialization conflict.
//! - **Privileges.** `UPDATE` needs `UPDATE` on the target and `DELETE` needs
//!   `DELETE`, or ownership. As for `MERGE`, the role must read the target
//!   without a row filter or mask: a statement never changes rows the role
//!   cannot see whole.
//! - **Transactions.** Inside `BEGIN` the statement is staged against the
//!   transaction's pinned target ([`super::txn_changes`]): its count and the
//!   transaction's later reads see it, and `COMMIT` writes it with the
//!   transaction's other changes as one snapshot. Volatile functions are
//!   refused there, since every read evaluates the change again.
//!
//! [`TableWrite`]: super::dml::TableWrite

use std::sync::Arc;

use arrow::array::{Array, ArrayRef, BooleanArray, RecordBatch};
use arrow::compute::{CastOptions, cast_with_options, prep_null_mask_filter};
use arrow::datatypes::{DataType, Field, SchemaRef};
use datafusion::common::tree_node::TreeNode;
use datafusion::common::{DFSchema, TableReference};
use datafusion::logical_expr::{Expr as DfExpr, LogicalPlan};
use datafusion::optimizer::simplify_expressions::{ExprSimplifier, SimplifyContext};
use datafusion::physical_expr::PhysicalExpr;
use sqlparser::ast::{
    Assignment, AssignmentTarget, Delete, Expr, FromTable, Ident, SelectItem, SetExpr,
    TableWithJoins, Update, UpdateTableFromKind, Value, ValueWithSpan,
};

use super::ddl::column_name;
use super::dml::{InsertColumn, rows_result};
use super::merge::MergeBase;
use super::policy::{Privilege, Securable};
use super::txn_changes::BaseChange;
use super::{LakeSpaceParser, LakeSpaceSession, Parameters, engine_error};
use crate::ast::{ParsedStatement, Statement};
use crate::error::{ErrorCode, LakeSpaceError, Result};

/// The column of an `UPDATE`'s result: how many rows it changed.
pub const ROWS_UPDATED: &str = "rows_updated";
/// The column of a `DELETE`'s result: how many rows it removed.
pub const ROWS_DELETED: &str = "rows_deleted";

/// Which rows of a batch of target rows the statement changes. The batch
/// holds the target's columns by name, and may hold more.
pub type RowMatch = Arc<dyn Fn(&RecordBatch) -> Result<BooleanArray> + Send + Sync>;
/// The new version of matched rows: the same columns, with the assigned
/// ones replaced.
pub type RowAssign = Arc<dyn Fn(&RecordBatch) -> Result<RecordBatch> + Send + Sync>;

/// An `UPDATE` or `DELETE` bound against one version of its target.
pub struct BoundRowChange {
    pub base: MergeBase,
    pub matches: RowMatch,
    /// `None` deletes the matched rows.
    pub assign: Option<RowAssign>,
}

impl std::fmt::Debug for BoundRowChange {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BoundRowChange")
            .field("base", &self.base)
            .field("update", &self.assign.is_some())
            .finish_non_exhaustive()
    }
}

fn unsupported(form: &str) -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::FeatureUnsupported,
        format!("{form} is not served yet"),
    )
}

/// What the statement names and changes, before planning.
pub(super) struct RowStatement<'a> {
    pub(super) kind: &'static str,
    pub(super) target: &'a TableWithJoins,
    pub(super) selection: Option<&'a Expr>,
    pub(super) assignments: &'a [Assignment],
    /// `UPDATE ... FROM` or `DELETE ... USING` relations.
    pub(super) from: &'a [TableWithJoins],
}

fn of_update(u: &Update) -> Result<RowStatement<'_>> {
    let from = match &u.from {
        None => &[][..],
        Some(UpdateTableFromKind::AfterSet(from)) => from.as_slice(),
        Some(UpdateTableFromKind::BeforeSet(_)) => {
            return Err(LakeSpaceError::new(
                ErrorCode::SyntaxError,
                "UPDATE names FROM after SET",
            ));
        }
    };
    Ok(RowStatement {
        kind: "UPDATE",
        target: &u.table,
        selection: u.selection.as_ref(),
        assignments: &u.assignments,
        from,
    })
}

fn of_delete(d: &Delete) -> Result<RowStatement<'_>> {
    let FromTable::WithFromKeyword(tables) = &d.from else {
        return Err(LakeSpaceError::new(
            ErrorCode::SyntaxError,
            "DELETE names its table with FROM",
        ));
    };
    let [target] = tables.as_slice() else {
        return Err(LakeSpaceError::new(
            ErrorCode::SyntaxError,
            "DELETE names one table",
        ));
    };
    Ok(RowStatement {
        kind: "DELETE",
        target,
        selection: d.selection.as_ref(),
        assignments: &[],
        from: d.using.as_deref().unwrap_or(&[]),
    })
}

/// `SET` with `DEFAULT`: `NULL` for a nullable column without a default.
pub(super) fn assigned_value(expr: &Expr, column: &InsertColumn) -> Result<Expr> {
    let is_default = matches!(
        expr,
        Expr::Identifier(id) if id.quote_style.is_none() && id.value.eq_ignore_ascii_case("default")
    );
    if !is_default {
        return Ok(expr.clone());
    }
    if column.has_default {
        return Err(unsupported("a column default"));
    }
    if !column.nullable {
        return Err(LakeSpaceError::new(
            ErrorCode::ConstraintViolation,
            format!("column {} is NOT NULL and has no default", column.name),
        ));
    }
    Ok(Expr::Value(ValueWithSpan::from(Value::Null)))
}

/// The target columns the statement assigns, in statement order, with
/// their values.
fn assignments<'a>(
    list: &'a [Assignment],
    columns: &'a [InsertColumn],
) -> Result<Vec<(&'a InsertColumn, Expr)>> {
    let mut out: Vec<(&InsertColumn, Expr)> = vec![];
    for a in list {
        let AssignmentTarget::ColumnName(name) = &a.target else {
            return Err(unsupported("a tuple assignment"));
        };
        let [sqlparser::ast::ObjectNamePart::Identifier(id)] = name.0.as_slice() else {
            return Err(LakeSpaceError::new(
                ErrorCode::SyntaxError,
                "an assignment target is a plain column name",
            ));
        };
        let wanted = column_name(id);
        let column = columns.iter().find(|c| c.name == wanted).ok_or_else(|| {
            LakeSpaceError::new(
                ErrorCode::ColumnNotFound,
                format!("the target has no column {wanted}"),
            )
        })?;
        if out.iter().any(|(c, _)| c.name == column.name) {
            return Err(LakeSpaceError::new(
                ErrorCode::AmbiguousName,
                format!("UPDATE names column {} twice", column.name),
            ));
        }
        out.push((column, assigned_value(&a.value, column)?));
    }
    Ok(out)
}

/// `SELECT <condition>, <values> FROM <target>`: plans the expressions with
/// the dialect's query rules.
fn projection(
    stmt: &ParsedStatement,
    target: &TableWithJoins,
    exprs: Vec<Expr>,
) -> Result<ParsedStatement> {
    let Statement::Query(mut query) = LakeSpaceParser::new()
        .parse_one("SELECT 1 FROM target")?
        .statement
    else {
        return Err(LakeSpaceError::new(ErrorCode::Internal, "not a query"));
    };
    let SetExpr::Select(select) = query.body.as_mut() else {
        return Err(LakeSpaceError::new(ErrorCode::Internal, "not a SELECT"));
    };
    select.from = vec![target.clone()];
    select.projection = exprs
        .into_iter()
        .enumerate()
        .map(|(i, expr)| SelectItem::ExprWithAlias {
            expr,
            alias: Ident::with_quote('"', format!("$row_change_{i}")),
        })
        .collect();
    Ok(ParsedStatement {
        statement: Statement::Query(query),
        ..stmt.clone()
    })
}

/// The projected expressions of `plan`, the scan's schema they read and the
/// scan itself, when `plan` reads the target table alone.
fn over_target(
    plan: LogicalPlan,
    kind: &str,
) -> Result<(Vec<DfExpr>, Arc<DFSchema>, Arc<LogicalPlan>)> {
    let LogicalPlan::Projection(projection) = plan else {
        return Err(unsupported(&format!("this {kind} condition")));
    };
    let mut input = projection.input.as_ref();
    while let LogicalPlan::SubqueryAlias(alias) = input {
        input = alias.input.as_ref();
    }
    let LogicalPlan::TableScan(scan) = input else {
        return Err(unsupported(&format!("a {kind} that reads other relations")));
    };
    if !scan.filters.is_empty() || scan.fetch.is_some() {
        return Err(unsupported(&format!("this {kind} target")));
    }
    if projection.expr.iter().any(has_subquery) {
        return Err(unsupported(&format!("a subquery in {kind}")));
    }
    Ok((
        projection.expr,
        projection.input.schema().clone(),
        projection.input,
    ))
}

/// Whether `expr` reads a subquery.
pub(super) fn has_subquery(expr: &DfExpr) -> bool {
    expr.exists(|e| {
        Ok(matches!(
            e,
            DfExpr::ScalarSubquery(_) | DfExpr::Exists(_) | DfExpr::InSubquery(_)
        ))
    })
    .unwrap_or(true)
}

/// Whether `expr` calls a function whose result can change between calls.
pub(super) fn volatile(expr: &DfExpr) -> bool {
    expr.exists(|e| {
        Ok(matches!(
            e,
            DfExpr::ScalarFunction(f)
                if f.func.signature().volatility == datafusion::logical_expr::Volatility::Volatile
        ))
    })
    .unwrap_or(true)
}

/// Evaluates bound expressions over a batch of target rows.
#[derive(Debug)]
pub(super) struct Evaluator {
    /// The columns the expressions read, by name, in the order they read them.
    pub(super) input: SchemaRef,
    exprs: Vec<Arc<dyn PhysicalExpr>>,
}

/// Materialize the writer's storage column or the transaction's logical
/// column at the type the expression expects. A narrowing overflow must
/// refuse the statement, including when the destination is nullable.
pub(super) fn cast_row_column(column: &ArrayRef, field: &Field) -> Result<ArrayRef> {
    if column.data_type() == field.data_type() {
        return Ok(column.clone());
    }
    cast_with_options(
        column,
        field.data_type(),
        &CastOptions {
            safe: false,
            ..Default::default()
        },
    )
    .map_err(|_| {
        if field.data_type() == &DataType::Int16 {
            LakeSpaceError::new(
                ErrorCode::NumericOutOfRange,
                format!(
                    "column {}: a value is out of range for SMALLINT",
                    field.name()
                ),
            )
        } else {
            LakeSpaceError::new(
                ErrorCode::InvalidCast,
                format!("cannot convert column {} to its bound type", field.name()),
            )
        }
    })
}

/// The only physical widening of a declared read type is SMALLINT to int,
/// including inside containers. Nested fields keep their names and nullability.
fn matches_storage_type(read: &DataType, stored: &DataType) -> bool {
    let same_field = |a: &Field, b: &Field| {
        a.name() == b.name()
            && a.is_nullable() == b.is_nullable()
            && matches_storage_type(a.data_type(), b.data_type())
    };
    match (read, stored) {
        (DataType::Int16, DataType::Int32) => true,
        (DataType::Struct(a), DataType::Struct(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(a, b)| same_field(a, b))
        }
        (DataType::List(a), DataType::List(b))
        | (DataType::LargeList(a), DataType::LargeList(b)) => same_field(a, b),
        (DataType::Map(a, a_sorted), DataType::Map(b, b_sorted)) => {
            a_sorted == b_sorted && same_field(a, b)
        }
        _ => read == stored,
    }
}

impl Evaluator {
    /// The expressions' values over `input`, whose columns are
    /// [`Self::input`]'s by position.
    pub(super) fn over(&self, input: &RecordBatch) -> Result<Vec<ArrayRef>> {
        self.exprs
            .iter()
            .map(|e| {
                e.evaluate(input)
                    .and_then(|v| v.into_array(input.num_rows()))
                    .map_err(engine_error)
            })
            .collect()
    }

    fn evaluate(&self, batch: &RecordBatch, storage: &[InsertColumn]) -> Result<Vec<ArrayRef>> {
        let columns = self
            .input
            .fields()
            .iter()
            .map(|f| {
                let column = batch.column_by_name(f.name()).ok_or_else(|| {
                    LakeSpaceError::new(
                        ErrorCode::SerializationConflict,
                        format!("the target no longer has column {}", f.name()),
                    )
                })?;
                if column.data_type() != f.data_type()
                    && !(matches_storage_type(f.data_type(), column.data_type())
                        && storage
                            .iter()
                            .any(|c| c.name == *f.name() && c.data_type == *column.data_type()))
                {
                    return Err(LakeSpaceError::new(
                        ErrorCode::SerializationConflict,
                        "the target's columns changed since the statement was bound",
                    ));
                }
                cast_row_column(column, f)
            })
            .collect::<Result<Vec<_>>>()?;
        let input = RecordBatch::try_new(self.input.clone(), columns).map_err(|_| {
            LakeSpaceError::new(
                ErrorCode::SerializationConflict,
                "the target's columns changed since the statement was bound",
            )
        })?;
        self.over(&input)
    }
}

impl LakeSpaceSession {
    /// Runs an `UPDATE` or `DELETE` and returns its affected-row count.
    pub(super) async fn run_row_change(
        &mut self,
        stmt: &ParsedStatement,
        dml: &sqlparser::ast::Statement,
        params: &Parameters,
    ) -> Result<RecordBatch> {
        let row = match dml {
            sqlparser::ast::Statement::Update(u) => of_update(u)?,
            sqlparser::ast::Statement::Delete(d) => of_delete(d)?,
            _ => {
                return Err(LakeSpaceError::new(
                    ErrorCode::Internal,
                    "not UPDATE or DELETE",
                ));
            }
        };
        let in_transaction = self.in_transaction();
        if !row.target.joins.is_empty() {
            return Err(LakeSpaceError::new(
                ErrorCode::SyntaxError,
                format!("{} names one table", row.kind),
            ));
        }
        let sqlparser::ast::TableFactor::Table {
            name,
            args: None,
            version: None,
            sample: None,
            ..
        } = &row.target.relation
        else {
            return Err(unsupported(&format!("this {} target", row.kind)));
        };
        let reference = self.full_name(name)?;
        let (privilege, column) = if row.kind == "UPDATE" {
            (Privilege::Update, ROWS_UPDATED)
        } else {
            (Privilege::Delete, ROWS_DELETED)
        };
        let revision = self.policy.as_ref().map(|p| p.revision()).transpose()?;
        self.authorize_row_change(&reference, privilege, row.kind)
            .await?;
        let hook = self
            .table_write
            .as_ref()
            .ok_or_else(|| unsupported(&format!("{} for this database", row.kind)))?;
        let (target, context) = if in_transaction {
            let store = hook.transactional_append().ok_or_else(|| {
                unsupported(&format!(
                    "{} inside a transaction for this database",
                    row.kind
                ))
            })?;
            let target = store.append_target(&reference).await?;
            if let Some(txn) = &self.transaction {
                txn.check_target(&reference, &target.base)?;
            }
            (Some(target), Some(self.refresh_context()?))
        } else {
            (hook.merge_target(&reference).await?, None)
        };
        let target = target.ok_or_else(|| {
            LakeSpaceError::new(
                ErrorCode::ObjectNotFound,
                format!("table {reference} does not exist"),
            )
        })?;
        let assigned = assignments(row.assignments, &target.columns)?;
        let (matches, assign, scan) = if row.from.is_empty() {
            let mut exprs = vec![
                row.selection
                    .cloned()
                    .unwrap_or(Expr::Value(ValueWithSpan::from(Value::Boolean(true)))),
            ];
            exprs.extend(assigned.iter().map(|(_, e)| e.clone()));
            let (plan, consumes, _) = self
                .plan_consuming(&projection(stmt, row.target, exprs)?, params)
                .await?;
            if !consumes.is_empty() {
                return Err(unsupported(&format!("{} of a stream", row.kind)));
            }
            let (mut planned, read, scan) = over_target(plan, row.kind)?;
            let condition = planned.remove(0);
            let mut bound = vec![condition];
            for ((column, _), expr) in assigned.iter().zip(planned) {
                bound.push(column.cast(expr));
            }
            if in_transaction && bound.iter().any(volatile) {
                return Err(unsupported(&format!(
                    "a volatile function in {} inside an explicit transaction",
                    row.kind
                )));
            }
            let evaluator = self.evaluator(bound, &read)?;
            let condition_type = evaluator.exprs[0]
                .data_type(&evaluator.input)
                .map_err(engine_error)?;
            if !matches!(condition_type, DataType::Boolean | DataType::Null) {
                return Err(LakeSpaceError::new(
                    ErrorCode::TypeMismatch,
                    format!(
                        "the {} condition is {condition_type}, not BOOLEAN",
                        row.kind
                    ),
                ));
            }
            let storage = target.columns.clone();
            let evaluate = Arc::new(move |batch: &RecordBatch| evaluator.evaluate(batch, &storage));
            let matches: RowMatch = {
                let evaluate = evaluate.clone();
                Arc::new(move |batch: &RecordBatch| {
                    let values = evaluate(batch)?;
                    Ok(match values[0].as_any().downcast_ref::<BooleanArray>() {
                        // A NULL condition matches nothing.
                        Some(mask) if mask.null_count() > 0 => prep_null_mask_filter(mask),
                        Some(mask) => mask.clone(),
                        None => BooleanArray::from(vec![false; batch.num_rows()]),
                    })
                })
            };
            let assign: Option<RowAssign> = (row.kind == "UPDATE").then(|| {
                let names: Vec<String> = assigned.iter().map(|(c, _)| c.name.clone()).collect();
                let nullable: Vec<bool> = assigned.iter().map(|(c, _)| c.nullable).collect();
                Arc::new(move |batch: &RecordBatch| {
                    let values = evaluate(batch)?;
                    let mut columns = batch.columns().to_vec();
                    let schema = batch.schema();
                    for ((name, nullable), value) in names.iter().zip(&nullable).zip(&values[1..]) {
                        if !nullable && value.null_count() > 0 {
                            return Err(LakeSpaceError::new(
                                ErrorCode::ConstraintViolation,
                                format!("column {name} is NOT NULL and the UPDATE gives it NULL"),
                            ));
                        }
                        let (i, _) = schema.column_with_name(name).ok_or_else(|| {
                            LakeSpaceError::new(
                                ErrorCode::SerializationConflict,
                                format!("the target no longer has column {name}"),
                            )
                        })?;
                        // The writer's batch can spell a type differently (for
                        // example a string view); keep its field types exactly.
                        columns[i] = cast_row_column(value, schema.field(i))?;
                    }
                    RecordBatch::try_new(schema, columns).map_err(|e| engine_error(e.into()))
                }) as RowAssign
            });
            (matches, assign, scan)
        } else {
            self.joined_change(stmt, params, &row, &target.columns, &assigned)
                .await?
        };
        self.authorize_row_change(&reference, privilege, row.kind)
            .await?;
        if self.policy.as_ref().map(|p| p.revision()).transpose()? != revision {
            return Err(LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                format!("the access policy changed while binding the {}", row.kind),
            ));
        }
        if let Some(context) = context {
            return self
                .stage_row_change(reference, target.base, context, scan, matches, assign)
                .await
                .and_then(|rows| rows_result(column, rows));
        }
        let rows = hook
            .change_rows(
                &reference,
                BoundRowChange {
                    base: target.base,
                    matches,
                    assign,
                },
            )
            .await?;
        rows_result(column, rows)
    }

    /// Counts the rows of the transaction's view of the target that
    /// `matches` selects, with the same functions `COMMIT` applies, checks
    /// their new values, then stages the change.
    async fn stage_row_change(
        &mut self,
        reference: TableReference,
        base: MergeBase,
        context: (String, String, String),
        scan: Arc<LogicalPlan>,
        matches: RowMatch,
        assign: Option<RowAssign>,
    ) -> Result<u64> {
        let batches = self
            .ctx
            .execute_logical_plan(self.pin_read_inputs(scan.as_ref().clone())?)
            .await
            .map_err(engine_error)?
            .collect()
            .await
            .map_err(engine_error)?;
        let mut rows = 0u64;
        for batch in &batches {
            let mask = matches(batch)?;
            rows += mask.true_count() as u64;
            // New values fail here, as they do outside a transaction, rather
            // than at a later read or at COMMIT.
            if let Some(assign) = &assign
                && mask.true_count() > 0
            {
                let hits = arrow::compute::filter_record_batch(batch, &mask)
                    .map_err(|e| engine_error(e.into()))?;
                assign(&hits)?;
            }
        }
        if self.refresh_context()? != context {
            return Err(LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                "the transaction's security context changed",
            ));
        }
        let transaction = self.transaction.as_mut().ok_or_else(|| {
            LakeSpaceError::new(ErrorCode::Internal, "the change has no open transaction")
        })?;
        transaction.stage_change(reference, base, context, BaseChange { matches, assign })?;
        transaction.remember_sources(self.query_history.as_deref());
        Ok(rows)
    }

    pub(super) async fn authorize_row_change(
        &self,
        table: &TableReference,
        privilege: Privilege,
        kind: &str,
    ) -> Result<()> {
        self.authorize(privilege, &Securable::Table(table.clone()))
            .await?;
        let (Some(policy), Some(role)) = (&self.policy, &self.role) else {
            return Err(LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                format!("{kind} requires an active role and access policy"),
            ));
        };
        if !super::policy::read_policy(policy.as_ref(), table, role)
            .await?
            .is_empty()
        {
            return Err(LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                format!("{kind} requires unfiltered and unmasked read access to its target"),
            )
            .with_hint("use a role that reads the table without a row filter or mask"));
        }
        Ok(())
    }

    /// Type-checks, simplifies (`CURRENT_TIMESTAMP` is fixed for the
    /// statement) and compiles `exprs` over the target's columns.
    pub(super) fn evaluator(&self, exprs: Vec<DfExpr>, read: &Arc<DFSchema>) -> Result<Evaluator> {
        let state = self.ctx.state();
        let simplifier = ExprSimplifier::new(
            SimplifyContext::builder()
                .with_schema(read.clone())
                .with_config_options(state.config_options().clone())
                .with_current_time()
                .build(),
        );
        let compiled = exprs
            .into_iter()
            .map(|e| {
                let e = simplifier.coerce(e, read).map_err(engine_error)?;
                let e = simplifier.simplify(e).map_err(engine_error)?;
                state.create_physical_expr(e, read).map_err(engine_error)
            })
            .collect::<Result<Vec<_>>>()?;
        Ok(Evaluator {
            input: Arc::new(read.as_arrow().clone()),
            exprs: compiled,
        })
    }
}
