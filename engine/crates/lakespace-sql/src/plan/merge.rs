//! Bind the equality-key form supported by the native Iceberg MERGE writer.
//! `UPDATE SET` values are planned as a query over the target and source
//! rows and become one function the writer applies to matched rows with
//! their source rows ([`MergeApply`]).
//!
//! Inside `BEGIN` the same bound statement changes the transaction's view
//! instead: its matched rows become one [`BaseChange`] keyed by the
//! materialized source, and its not-matched source rows are staged as
//! inserts ([`super::txn_changes`]).

use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;

use arrow::array::{Array, BooleanArray, RecordBatchOptions, UInt32Array, new_null_array};
use arrow::compute::{cast, concat_batches, filter_record_batch, take_record_batch};
use arrow::datatypes::{DataType, Schema};
use arrow::record_batch::RecordBatch;
use datafusion::common::{DFSchema, ScalarValue, TableReference};
use datafusion::logical_expr::{Expr as DfExpr, LogicalPlan, LogicalPlanBuilder, lit};
use datafusion::physical_plan::stream::RecordBatchStreamAdapter;
use futures::StreamExt;
use sqlparser::ast::{
    AssignmentTarget, BinaryOperator, Expr, Ident, Merge, MergeAction, MergeClauseKind,
    MergeInsertKind, MergeUpdateKind, ObjectName, ObjectNamePart, SelectItem, SetExpr, TableAlias,
    TableFactor,
};

use super::ddl::column_name;
use super::dml::{InsertColumn, rows_result};
use super::keyed_rows::{KeyKind, KeyedRows, fail};
use super::policy::{Privilege, Securable};
use super::row_change::{assigned_value, cast_row_column, has_subquery, volatile};
use super::txn_changes::BaseChange;
use super::{LakeSpaceParser, LakeSpaceSession, Parameters, engine_error};
use crate::ast::{ParsedStatement, Statement};
use crate::error::{ErrorCode, LakeSpaceError, Result};

/// The target version against which the session bound the statement.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MergeBase {
    pub table_uuid: String,
    pub schema_id: i32,
    pub snapshot_id: Option<i64>,
}

#[derive(Debug)]
pub struct MergeTarget {
    pub base: MergeBase,
    pub columns: Vec<InsertColumn>,
}

/// The new version of matched target rows: `apply(target, source)` takes
/// matched target rows and their source rows, aligned row by row, and returns
/// the target rows with the assigned columns replaced.
pub type MergeApply = Arc<dyn Fn(&RecordBatch, &RecordBatch) -> Result<RecordBatch> + Send + Sync>;

/// `WHEN MATCHED THEN UPDATE SET`: the assigned target columns, in statement
/// order, and the function that computes their values.
pub struct MergeUpdate {
    pub columns: Vec<String>,
    pub apply: MergeApply,
}

impl std::fmt::Debug for MergeUpdate {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MergeUpdate")
            .field("columns", &self.columns)
            .finish_non_exhaustive()
    }
}

/// For matched target rows and their source rows, aligned: per row, the
/// index of the first `WHEN MATCHED` clause whose condition holds, or `None`
/// when none does and the row stays as it is.
pub type MergeChoose =
    Arc<dyn Fn(&RecordBatch, &RecordBatch) -> Result<Vec<Option<usize>>> + Send + Sync>;

/// Values computed from aligned target and source rows.
type PairValues =
    Arc<dyn Fn(&RecordBatch, &RecordBatch) -> Result<Vec<arrow::array::ArrayRef>> + Send + Sync>;

/// The action of one `WHEN MATCHED [AND <condition>]` clause.
#[derive(Debug)]
pub enum MatchedClause {
    Update(MergeUpdate),
    Delete,
}

pub enum MatchedAction {
    Update(MergeUpdate),
    Delete,
    /// Ordered `WHEN MATCHED` clauses with conditions: each matched row
    /// takes the first whose condition holds.
    Clauses {
        choose: MergeChoose,
        clauses: Vec<MatchedClause>,
    },
}

impl std::fmt::Debug for MatchedAction {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Update(update) => f.debug_tuple("Update").field(update).finish(),
            Self::Delete => f.write_str("Delete"),
            Self::Clauses { clauses, .. } => f
                .debug_struct("Clauses")
                .field("clauses", clauses)
                .finish_non_exhaustive(),
        }
    }
}

/// The source column that holds a `WHEN NOT MATCHED AND <condition>`
/// clause's condition: only not-matched rows where it is true are inserted.
pub const INSERT_WHEN: &str = "$merge_insert_when";

/// Source columns have been projected and named for their target columns.
/// Source columns that `UPDATE SET` values read follow them, under names
/// that start with `$merge_source_`.
#[derive(Debug)]
pub struct BoundMerge {
    pub base: MergeBase,
    pub keys: Vec<String>,
    pub matched: Option<MatchedAction>,
    pub insert: bool,
    /// Set by a conditional insert: [`INSERT_WHEN`].
    pub insert_where: Option<String>,
    pub source: Vec<RecordBatch>,
}

fn unsupported(form: &str) -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::FeatureUnsupported,
        format!("{form} is not served by MERGE yet"),
    )
}

fn plain_column(name: &ObjectName) -> Result<String> {
    match name.0.as_slice() {
        [ObjectNamePart::Identifier(id)] => Ok(column_name(id)),
        _ => Err(unsupported("a qualified assignment column or tuple")),
    }
}

fn alias_name(alias: &TableAlias) -> Result<String> {
    if alias.at.is_some() || !alias.columns.is_empty() {
        return Err(unsupported("a relation alias with column aliases"));
    }
    Ok(column_name(&alias.name))
}

fn relation(factor: &TableFactor, source: bool) -> Result<(Option<&ObjectName>, String)> {
    match factor {
        TableFactor::Table {
            name,
            alias,
            version,
            args: None,
            sample: None,
            ..
        } if source || version.is_none() => {
            let alias = match alias {
                Some(a) => alias_name(a)?,
                None => match name.0.last() {
                    Some(ObjectNamePart::Identifier(id)) => column_name(id),
                    _ => return Err(unsupported("a computed table name")),
                },
            };
            Ok((Some(name), alias))
        }
        TableFactor::Derived {
            lateral: false,
            alias: Some(a),
            sample: None,
            ..
        } if source => Ok((None, alias_name(a)?)),
        _ => Err(unsupported("this table expression")),
    }
}

fn qualified(expr: &Expr) -> Result<(String, String)> {
    if let Expr::CompoundIdentifier(parts) = expr
        && let [qualifier, ident] = parts.as_slice()
    {
        return Ok((column_name(qualifier), column_name(ident)));
    }
    Err(unsupported("an expression other than a qualified column"))
}

struct Binding<'a> {
    target: &'a [InsertColumn],
    source: &'a DFSchema,
    target_alias: &'a str,
    source_alias: &'a str,
    // One source slot per target column, the representation the writer accepts.
    slots: BTreeMap<usize, usize>,
}

impl Binding<'_> {
    fn bind(&mut self, target: &str, source: &str) -> Result<usize> {
        let t = self
            .target
            .iter()
            .position(|c| c.name == target)
            .ok_or_else(|| {
                LakeSpaceError::new(
                    ErrorCode::ColumnNotFound,
                    format!("the target has no column {target}"),
                )
            })?;
        let mut fields = self
            .source
            .fields()
            .iter()
            .enumerate()
            .filter(|(_, f)| f.name() == source);
        let (s, field) = fields.next().ok_or_else(|| {
            LakeSpaceError::new(
                ErrorCode::ColumnNotFound,
                format!("the source has no column {source}"),
            )
        })?;
        if fields.next().is_some() {
            return Err(LakeSpaceError::new(
                ErrorCode::AmbiguousName,
                format!("the source has more than one column {source}"),
            ));
        }
        let dest = &self.target[t].data_type;
        if field.data_type() != dest && !(field.data_type().is_string() && dest.is_string()) {
            return Err(LakeSpaceError::new(
                ErrorCode::TypeMismatch,
                format!("source column {source} must have the type of target column {target}"),
            )
            .with_hint("cast the column in the USING query"));
        }
        if self.slots.insert(t, s).is_some_and(|old| old != s) {
            return Err(unsupported(
                "different source expressions for one target column",
            ));
        }
        Ok(t)
    }

    fn value(&mut self, target: &str, expr: &Expr) -> Result<()> {
        let (alias, column) = qualified(expr)?;
        if alias != self.source_alias {
            return Err(unsupported("a value other than a source column"));
        }
        self.bind(target, &column).map(|_| ())
    }

    fn keys(&mut self, expr: &Expr, keys: &mut Vec<String>) -> Result<()> {
        if let Expr::Nested(inner) = expr {
            return self.keys(inner, keys);
        }
        if let Expr::BinaryOp { left, op, right } = expr {
            if *op == BinaryOperator::And {
                self.keys(left, keys)?;
                return self.keys(right, keys);
            }
            if *op == BinaryOperator::Eq {
                let (a, b) = (qualified(left)?, qualified(right)?);
                let (t, s) = if a.0 == self.target_alias {
                    (a, b)
                } else {
                    (b, a)
                };
                if t.0 == self.target_alias && s.0 == self.source_alias {
                    let slot = self.bind(&t.1, &s.1)?;
                    // Arrow row encoding distinguishes signed zero for floating-point keys.
                    let col = &self.target[slot];
                    if !matches!(
                        col.data_type,
                        DataType::Boolean
                            | DataType::Int8
                            | DataType::Int16
                            | DataType::Int32
                            | DataType::Int64
                            | DataType::Utf8
                            | DataType::LargeUtf8
                            | DataType::Binary
                            | DataType::LargeBinary
                            | DataType::Date32
                            | DataType::Timestamp(..)
                            | DataType::Decimal128(..)
                    ) {
                        return Err(unsupported("this equality key type"));
                    }
                    keys.push(t.1);
                    return Ok(());
                }
            }
        }
        Err(unsupported(
            "an ON clause other than equality between target and source keys",
        ))
    }

    fn insert(&mut self, columns: &[ObjectName], kind: &MergeInsertKind) -> Result<()> {
        let MergeInsertKind::Values(values) = kind else {
            return Err(unsupported("this INSERT action"));
        };
        let [row] = values.rows.as_slice() else {
            return Err(unsupported("multiple INSERT value rows"));
        };
        let names = if columns.is_empty() {
            self.target.iter().map(|c| c.name.clone()).collect()
        } else {
            columns
                .iter()
                .map(plain_column)
                .collect::<Result<Vec<_>>>()?
        };
        if names.len() != row.len() {
            return Err(LakeSpaceError::new(
                ErrorCode::TypeMismatch,
                "the INSERT column and value counts differ",
            ));
        }
        let mut seen = std::collections::BTreeSet::new();
        for (name, value) in names.iter().zip(row.iter()) {
            if !seen.insert(name) {
                return Err(LakeSpaceError::new(
                    ErrorCode::AmbiguousName,
                    format!("INSERT names column {name} twice"),
                ));
            }
            self.value(name, value)?;
        }
        if names.len() != self.target.len() {
            return Err(unsupported("an INSERT that omits target columns"));
        }
        Ok(())
    }
}

/// The target column a source column binds to by name (`ALL BY NAME`).
fn by_name_target<'a>(target: &'a [InsertColumn], name: &str) -> Result<&'a InsertColumn> {
    target.iter().find(|c| c.name == name).ok_or_else(|| {
        LakeSpaceError::new(
            ErrorCode::ColumnNotFound,
            format!("source column {name} has no target column of that name"),
        )
        .with_hint("leave the column out of the USING query or rename it")
    })
}

/// `UPDATE ALL BY NAME`: `c = <source>.c` for every source column `c`. A
/// source column without a target column is refused.
fn by_name_assignments<'a>(
    target: &'a [InsertColumn],
    source: &DFSchema,
    source_alias: &str,
) -> Result<Vec<(&'a InsertColumn, Expr)>> {
    let mut out: Vec<(&InsertColumn, Expr)> = vec![];
    for field in source.fields() {
        let name = field.name();
        let column = by_name_target(target, name)?;
        if out.iter().any(|(c, _)| c.name == column.name) {
            return Err(LakeSpaceError::new(
                ErrorCode::AmbiguousName,
                format!("the source has more than one column {name}"),
            ));
        }
        let value = Expr::CompoundIdentifier(vec![
            Ident::with_quote('"', source_alias),
            Ident::with_quote('"', name.as_str()),
        ]);
        out.push((column, value));
    }
    Ok(out)
}

// Keep the original relation AST (and its time travel, quoting and type references).
fn source_query(stmt: &ParsedStatement, source: &TableFactor) -> Result<ParsedStatement> {
    let Statement::Query(mut query) = LakeSpaceParser::new()
        .parse_one("SELECT * FROM source")?
        .statement
    else {
        unreachable!()
    };
    let SetExpr::Select(select) = query.body.as_mut() else {
        unreachable!()
    };
    select.from[0].relation = source.clone();
    Ok(ParsedStatement {
        statement: Statement::Query(query),
        ..stmt.clone()
    })
}

/// A `WHEN MATCHED` action before its values are planned.
enum Matched<'a> {
    Update(Vec<(&'a InsertColumn, Expr)>),
    Delete,
}

/// The materialized name of source column `index`, read by `UPDATE SET`.
fn source_value(index: usize) -> String {
    format!("$merge_source_{index}")
}

/// `SELECT <values> FROM <target>, <source>`: plans `UPDATE SET` values with
/// the dialect's query rules, over one target row and one source row.
fn set_query(stmt: &ParsedStatement, merge: &Merge, values: Vec<Expr>) -> Result<ParsedStatement> {
    let Statement::Query(mut query) = LakeSpaceParser::new()
        .parse_one("SELECT 1 FROM target, source")?
        .statement
    else {
        return Err(fail(ErrorCode::Internal, "not a query"));
    };
    let SetExpr::Select(select) = query.body.as_mut() else {
        return Err(fail(ErrorCode::Internal, "not a SELECT"));
    };
    let [target, source] = select.from.as_mut_slice() else {
        return Err(fail(ErrorCode::Internal, "not two relations"));
    };
    target.relation = merge.table.clone();
    source.relation = merge.source.clone();
    select.projection = values
        .into_iter()
        .enumerate()
        .map(|(i, expr)| SelectItem::ExprWithAlias {
            expr,
            alias: sqlparser::ast::Ident::with_quote('"', format!("$merge_set_{i}")),
        })
        .collect();
    Ok(ParsedStatement {
        statement: Statement::Query(query),
        ..stmt.clone()
    })
}

/// Where an `UPDATE SET` value's input column comes from.
enum SetInput {
    /// A target column, by name.
    Target(String),
    /// A materialized source column, by its [`source_value`] name.
    Source(String),
    /// A column no value reads.
    Unread,
}

impl LakeSpaceSession {
    /// Plans `values` over one target row and one source row with the
    /// dialect's query rules. Returns the function that computes them for
    /// aligned target and source rows, their types, the source columns
    /// (indexes into `source`) they read and whether any reads the target.
    /// `casts` names, per value, the target column it is cast to.
    #[allow(clippy::too_many_arguments)]
    async fn merge_values(
        &self,
        stmt: &ParsedStatement,
        merge: &Merge,
        params: &Parameters,
        source: &DFSchema,
        values: Vec<Expr>,
        casts: Vec<Option<&InsertColumn>>,
        what: &str,
    ) -> Result<(PairValues, Vec<DataType>, Vec<usize>, bool)> {
        let (plan, consumes, _) = self
            .plan_consuming(&set_query(stmt, merge, values)?, params)
            .await?;
        if !consumes.is_empty() {
            return Err(unsupported("a consuming stream source"));
        }
        let LogicalPlan::Projection(projection) = plan else {
            return Err(unsupported(&format!("these {what}")));
        };
        if projection.expr.iter().any(has_subquery) {
            return Err(unsupported(&format!("a subquery in {what}")));
        }
        let types: Vec<DataType> = projection
            .schema
            .fields()
            .iter()
            .zip(&casts)
            .map(|(f, cast)| cast.map_or_else(|| f.data_type().clone(), |c| c.data_type.clone()))
            .collect();
        let exprs: Vec<DfExpr> = casts
            .iter()
            .zip(projection.expr)
            .map(|(column, e)| column.map_or(e.clone(), |c| c.cast(e)))
            .collect();
        if self.in_transaction() && exprs.iter().any(volatile) {
            return Err(unsupported(&format!(
                "a volatile function in {what} inside an explicit transaction"
            )));
        }
        // The input is the target's columns, then the source's.
        let read = projection.input.schema().clone();
        let fields = read.fields();
        let first_source = fields
            .len()
            .checked_sub(source.fields().len())
            .filter(|&n| {
                fields[n..]
                    .iter()
                    .zip(source.fields())
                    .all(|(a, b)| a.name() == b.name())
            })
            .ok_or_else(|| fail(ErrorCode::Internal, "the MERGE source columns moved"))?;
        let mut used = HashSet::new();
        for e in &exprs {
            for column in e.column_refs() {
                used.insert(read.index_of_column(column).map_err(engine_error)?);
            }
        }
        let mut source_read = vec![];
        let mut reads_target = false;
        let inputs: Vec<SetInput> = fields
            .iter()
            .enumerate()
            .map(|(i, field)| {
                if !used.contains(&i) {
                    SetInput::Unread
                } else if i < first_source {
                    reads_target = true;
                    SetInput::Target(field.name().clone())
                } else {
                    source_read.push(i - first_source);
                    SetInput::Source(source_value(i - first_source))
                }
            })
            .collect();
        let evaluator = self.evaluator(exprs, &read)?;
        // Unread columns are NULL, so every input column may be.
        let schema = Arc::new(Schema::new(
            evaluator
                .input
                .fields()
                .iter()
                .map(|f| f.as_ref().clone().with_nullable(true))
                .collect::<Vec<_>>(),
        ));
        let values: PairValues = Arc::new(move |target: &RecordBatch, source: &RecordBatch| {
            let rows = source.num_rows();
            let columns = inputs
                .iter()
                .zip(schema.fields())
                .map(|(input, field)| {
                    let column = match input {
                        SetInput::Unread => return Ok(new_null_array(field.data_type(), rows)),
                        SetInput::Target(name) => target.column_by_name(name).ok_or_else(|| {
                            fail(
                                ErrorCode::SerializationConflict,
                                format!("the target no longer has column {name}"),
                            )
                        })?,
                        SetInput::Source(name) => source.column_by_name(name).ok_or_else(|| {
                            fail(ErrorCode::Internal, format!("the source has no {name}"))
                        })?,
                    };
                    cast_row_column(column, field)
                })
                .collect::<Result<Vec<_>>>()?;
            let input = RecordBatch::try_new_with_options(
                schema.clone(),
                columns,
                &RecordBatchOptions::new().with_row_count(Some(rows)),
            )
            .map_err(|e| engine_error(e.into()))?;
            evaluator.over(&input)
        });
        Ok((values, types, source_read, reads_target))
    }

    /// Binds `UPDATE SET` values over a matched target row and its source
    /// row, as a function the writer applies to matched rows. Returns it with
    /// the source columns (indexes into `source`) the values read.
    async fn merge_update(
        &self,
        stmt: &ParsedStatement,
        merge: &Merge,
        params: &Parameters,
        source: &DFSchema,
        assigned: Vec<(&InsertColumn, Expr)>,
    ) -> Result<(MergeUpdate, Vec<usize>)> {
        let values = assigned.iter().map(|(_, e)| e.clone()).collect();
        let casts = assigned.iter().map(|(c, _)| Some(*c)).collect();
        let (compute, _, source_read, _) = self
            .merge_values(stmt, merge, params, source, values, casts, "UPDATE values")
            .await?;
        let names: Vec<(String, bool)> = assigned
            .iter()
            .map(|(c, _)| (c.name.clone(), c.nullable))
            .collect();
        let columns = names.iter().map(|(name, _)| name.clone()).collect();
        let apply: MergeApply = Arc::new(move |target: &RecordBatch, source: &RecordBatch| {
            let values = compute(target, source)?;
            let out_schema = target.schema();
            let mut out = target.columns().to_vec();
            for ((name, nullable), value) in names.iter().zip(&values) {
                if !nullable && value.null_count() > 0 {
                    return Err(fail(
                        ErrorCode::ConstraintViolation,
                        format!("column {name} is NOT NULL and the MERGE gives it NULL"),
                    ));
                }
                let (i, field) = out_schema.column_with_name(name).ok_or_else(|| {
                    fail(
                        ErrorCode::SerializationConflict,
                        format!("the target no longer has column {name}"),
                    )
                })?;
                // Keep the writer's field types exactly.
                out[i] = cast_row_column(value, field)?;
            }
            RecordBatch::try_new(out_schema, out).map_err(|e| engine_error(e.into()))
        });
        Ok((MergeUpdate { columns, apply }, source_read))
    }

    /// Binds the conditions of `WHEN [NOT] MATCHED AND <condition>` clauses
    /// as boolean values over the target row and the source row.
    async fn merge_conditions(
        &self,
        stmt: &ParsedStatement,
        merge: &Merge,
        params: &Parameters,
        source: &DFSchema,
        conditions: Vec<Expr>,
    ) -> Result<(PairValues, Vec<usize>, bool)> {
        let casts = vec![None; conditions.len()];
        let (compute, types, source_read, reads_target) = self
            .merge_values(
                stmt,
                merge,
                params,
                source,
                conditions,
                casts,
                "WHEN conditions",
            )
            .await?;
        if let Some(t) = types
            .iter()
            .find(|t| **t != DataType::Boolean && **t != DataType::Null)
        {
            return Err(LakeSpaceError::new(
                ErrorCode::TypeMismatch,
                format!("a WHEN condition must be BOOLEAN, not {t}"),
            ));
        }
        Ok((compute, source_read, reads_target))
    }

    async fn authorize_merge(&self, table: &TableReference, merge: &Merge) -> Result<()> {
        let object = Securable::Table(table.clone());
        if merge.clauses.is_empty() {
            return Err(LakeSpaceError::new(
                ErrorCode::SyntaxError,
                "MERGE needs a WHEN clause",
            ));
        }
        for clause in &merge.clauses {
            let privilege = match (&clause.clause_kind, &clause.action) {
                (MergeClauseKind::Matched, MergeAction::Update(_)) => Privilege::Update,
                (MergeClauseKind::Matched, MergeAction::Delete { .. }) => Privilege::Delete,
                (MergeClauseKind::NotMatched, MergeAction::Insert(_)) => Privilege::Insert,
                _ => return Err(unsupported("this WHEN action")),
            };
            self.authorize(privilege, &object).await?;
        }
        let (Some(policy), Some(role)) = (&self.policy, &self.role) else {
            return Err(LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                "MERGE requires an active role and access policy",
            ));
        };
        if !super::policy::read_policy(policy.as_ref(), table, role)
            .await?
            .is_empty()
        {
            return Err(LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                "MERGE requires unfiltered and unmasked read access to its target",
            ));
        }
        Ok(())
    }

    pub(super) async fn run_merge(
        &mut self,
        stmt: &ParsedStatement,
        merge: &Merge,
        params: &Parameters,
    ) -> Result<RecordBatch> {
        let (name, target_alias) = relation(&merge.table, false)?;
        let reference = self.full_name(name.ok_or_else(|| unsupported("a derived target"))?)?;
        let revision = self.policy.as_ref().map(|p| p.revision()).transpose()?;
        self.authorize_merge(&reference, merge).await?;
        let (_, source_alias) = relation(&merge.source, true)?;
        if target_alias == source_alias {
            return Err(LakeSpaceError::new(
                ErrorCode::AmbiguousName,
                "source and target need distinct names or aliases",
            ));
        }
        let hook = self
            .table_write
            .as_ref()
            .ok_or_else(|| unsupported("writes to this database"))?;
        let (target, context) = if self.in_transaction() {
            let store = hook
                .transactional_append()
                .ok_or_else(|| unsupported("a MERGE inside a transaction for this database"))?;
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
        let (plan, consumes, access) = self
            .plan_consuming(&source_query(stmt, &merge.source)?, params)
            .await?;
        if !consumes.is_empty() {
            return Err(unsupported("a consuming stream source"));
        }
        let mut binding = Binding {
            target: &target.columns,
            source: plan.schema(),
            target_alias: &target_alias,
            source_alias: &source_alias,
            slots: BTreeMap::new(),
        };
        let mut keys = vec![];
        binding.keys(&merge.on, &mut keys)?;
        // Ordered WHEN MATCHED clauses with their conditions, and the insert.
        let mut matched_clauses: Vec<(Option<&Expr>, Matched<'_>)> = vec![];
        let mut insert: Option<Option<&Expr>> = None;
        let mut insert_by_name = false;
        for clause in &merge.clauses {
            let condition = clause.predicate.as_ref();
            match &clause.action {
                MergeAction::Delete { .. } | MergeAction::Update(_)
                    if matched_clauses.last().is_some_and(|(c, _)| c.is_none()) =>
                {
                    return Err(LakeSpaceError::new(
                        ErrorCode::SyntaxError,
                        "a WHEN MATCHED clause after one without a condition is never used",
                    ));
                }
                MergeAction::Insert(_) if insert.is_some() => {
                    return Err(unsupported("multiple WHEN NOT MATCHED clauses"));
                }
                _ => {}
            }
            match &clause.action {
                MergeAction::Delete { .. } => matched_clauses.push((condition, Matched::Delete)),
                MergeAction::Update(action) => {
                    let assignments = match &action.kind {
                        MergeUpdateKind::Set(assignments) => assignments,
                        MergeUpdateKind::Wildcard => {
                            let assigned =
                                by_name_assignments(&target.columns, plan.schema(), &source_alias)?;
                            matched_clauses.push((condition, Matched::Update(assigned)));
                            continue;
                        }
                    };
                    let mut assigned: Vec<(&InsertColumn, Expr)> = vec![];
                    for assignment in assignments {
                        let AssignmentTarget::ColumnName(name) = &assignment.target else {
                            return Err(unsupported("a tuple assignment"));
                        };
                        let name = plain_column(name)?;
                        if assigned.iter().any(|(c, _)| c.name == name) {
                            return Err(LakeSpaceError::new(
                                ErrorCode::AmbiguousName,
                                format!("UPDATE names column {name} twice"),
                            ));
                        }
                        let column =
                            target
                                .columns
                                .iter()
                                .find(|c| c.name == name)
                                .ok_or_else(|| {
                                    LakeSpaceError::new(
                                        ErrorCode::ColumnNotFound,
                                        format!("the target has no column {name}"),
                                    )
                                })?;
                        assigned.push((column, assigned_value(&assignment.value, column)?));
                    }
                    matched_clauses.push((condition, Matched::Update(assigned)));
                }
                MergeAction::Insert(action) => {
                    if let MergeInsertKind::Wildcard = action.kind {
                        for field in plan.schema().fields() {
                            let column = by_name_target(&target.columns, field.name())?;
                            binding.bind(&column.name, field.name())?;
                        }
                        insert_by_name = true;
                    } else {
                        binding.insert(&action.columns, &action.kind)?;
                    }
                    insert = Some(condition);
                }
                _ => return Err(unsupported("this WHEN action")),
            }
        }
        // `INSERT ALL BY NAME` writes each source column into the target
        // column of its name and gives every other column its write default,
        // or NULL.
        let mut defaults = vec![];
        if insert_by_name {
            let fields = plan.schema().fields();
            for key in &keys {
                let paired = target
                    .columns
                    .iter()
                    .position(|c| &c.name == key)
                    .and_then(|t| binding.slots.get(&t))
                    .is_some_and(|&s| fields[s].name() == key);
                if !paired {
                    return Err(unsupported(
                        "INSERT ALL BY NAME with an ON key between differently named columns",
                    ));
                }
            }
            for (t, column) in target.columns.iter().enumerate() {
                if binding.slots.contains_key(&t) {
                    continue;
                }
                let value = match &column.write_default {
                    Some(value) => value.clone(),
                    None if column.has_default => {
                        return Err(unsupported(&format!(
                            "the write default of column {}",
                            column.name
                        )));
                    }
                    None if column.nullable => {
                        ScalarValue::try_from(&column.data_type).map_err(engine_error)?
                    }
                    None => {
                        return Err(LakeSpaceError::new(
                            ErrorCode::ConstraintViolation,
                            format!(
                                "column {} is NOT NULL and INSERT ALL BY NAME gives it no value",
                                column.name
                            ),
                        ));
                    }
                };
                defaults.push(column.cast(lit(value)).alias(column.name.clone()));
            }
        }
        let conditional = matched_clauses.iter().any(|(c, _)| c.is_some())
            || matched_clauses.len() > 1
            || insert.is_some_and(|c| c.is_some());
        if conditional && context.is_some() {
            return Err(unsupported(
                "a conditional WHEN clause inside an explicit transaction",
            ));
        }
        let mut read: Vec<usize> = vec![];
        let matched = if matched_clauses.len() == 1 && matched_clauses[0].0.is_none() {
            match matched_clauses.pop().map(|(_, m)| m) {
                Some(Matched::Delete) => Some(MatchedAction::Delete),
                Some(Matched::Update(assigned)) => {
                    let (update, used) = self
                        .merge_update(stmt, merge, params, plan.schema(), assigned)
                        .await?;
                    read.extend(used);
                    Some(MatchedAction::Update(update))
                }
                None => None,
            }
        } else if matched_clauses.is_empty() {
            None
        } else {
            let mut clauses = vec![];
            let mut conditions = vec![];
            let mut conditioned = vec![];
            for (k, (condition, action)) in matched_clauses.into_iter().enumerate() {
                if let Some(condition) = condition {
                    conditions.push(condition.clone());
                    conditioned.push(k);
                }
                clauses.push(match action {
                    Matched::Delete => MatchedClause::Delete,
                    Matched::Update(assigned) => {
                        let (update, used) = self
                            .merge_update(stmt, merge, params, plan.schema(), assigned)
                            .await?;
                        read.extend(used);
                        MatchedClause::Update(update)
                    }
                });
            }
            let (compute, used, _) = self
                .merge_conditions(stmt, merge, params, plan.schema(), conditions)
                .await?;
            read.extend(used);
            let count = clauses.len();
            let choose: MergeChoose =
                Arc::new(move |target: &RecordBatch, source: &RecordBatch| {
                    let values = compute(target, source)?;
                    let values = values
                        .iter()
                        .map(|v| cast(v, &DataType::Boolean).map_err(|e| engine_error(e.into())))
                        .collect::<Result<Vec<_>>>()?;
                    let holds = |clause: usize, row: usize| match conditioned
                        .iter()
                        .position(|&k| k == clause)
                    {
                        // A NULL condition does not hold.
                        Some(at) => {
                            let v = values[at].as_any().downcast_ref::<BooleanArray>();
                            v.is_some_and(|v| v.is_valid(row) && v.value(row))
                        }
                        None => true,
                    };
                    Ok((0..source.num_rows())
                        .map(|row| (0..count).find(|&k| holds(k, row)))
                        .collect())
                });
            Some(MatchedAction::Clauses { choose, clauses })
        };
        // A conditional insert reads only the source: its condition becomes
        // a source column.
        let insert_when = match insert.flatten() {
            Some(condition) => {
                let (compute, used, reads_target) = self
                    .merge_conditions(stmt, merge, params, plan.schema(), vec![condition.clone()])
                    .await?;
                if reads_target {
                    return Err(LakeSpaceError::new(
                        ErrorCode::ColumnNotFound,
                        "a WHEN NOT MATCHED condition can read only the source",
                    ));
                }
                read.extend(used);
                Some(compute)
            }
            None => None,
        };
        let insert = insert.is_some();
        read.sort_unstable();
        read.dedup();
        let columns = plan.schema().columns();
        let mut exprs = binding
            .slots
            .into_iter()
            .map(|(t, s)| {
                let column = &target.columns[t];
                let expr = DfExpr::Column(columns[s].clone());
                column.cast(expr).alias(column.name.clone())
            })
            .collect::<Vec<_>>();
        exprs.extend(defaults);
        exprs.extend(
            read.into_iter()
                .map(|s| DfExpr::Column(columns[s].clone()).alias(source_value(s))),
        );
        let plan = LogicalPlanBuilder::from(plan)
            .project(exprs)
            .and_then(|b| b.build())
            .map_err(engine_error)?;
        let frame = self
            .ctx
            .execute_logical_plan(self.pin_read_inputs(plan)?)
            .await
            .map_err(engine_error)?;
        let mut stream = frame.execute_stream().await.map_err(engine_error)?;
        let schema = stream.schema();
        let mut bytes = 0usize;
        let mut source = vec![];
        while let Some(batch) = stream.next().await {
            if let Some(access) = &access {
                access.check()?;
            }
            let batch = batch.map_err(engine_error)?;
            if batch.num_rows() > 0 {
                bytes = bytes.saturating_add(batch.get_array_memory_size());
                if bytes > 64 << 20 {
                    return Err(LakeSpaceError::new(
                        ErrorCode::ResourceExhausted,
                        "the MERGE source exceeded its 64 MiB in-memory limit",
                    ));
                }
                source.push(batch);
            }
        }
        if source.is_empty() {
            source.push(RecordBatch::new_empty(schema));
        }
        let insert_where = match insert_when {
            Some(compute) => {
                source = source
                    .into_iter()
                    .map(|batch| with_insert_flag(&compute, batch))
                    .collect::<Result<_>>()?;
                Some(INSERT_WHEN.to_owned())
            }
            None => None,
        };
        self.authorize_merge(&reference, merge).await?;
        if self.policy.as_ref().map(|p| p.revision()).transpose()? != revision {
            return Err(LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                "the access policy changed while reading the MERGE source",
            ));
        }
        if let Some(access) = &access {
            access.check()?;
        }
        if let Some(context) = context {
            let view = self
                .plan_consuming(&source_query(stmt, &merge.table)?, params)
                .await?
                .0;
            let bound = BoundMerge {
                base: target.base,
                keys,
                matched,
                insert,
                insert_where,
                source,
            };
            return self
                .stage_merge(reference, &target.columns, context, view, bound)
                .await
                .and_then(|rows| rows_result("rows_merged", rows));
        }
        let rows = hook
            .merge(
                &reference,
                BoundMerge {
                    base: target.base,
                    keys,
                    matched,
                    insert,
                    insert_where,
                    source,
                },
            )
            .await?;
        rows_result("rows_merged", rows)
    }

    /// Stages a bound MERGE in the open transaction: the matched rows of its
    /// view of the target change through one [`BaseChange`], and the source
    /// rows that matched none are staged as inserts. Counts, the cardinality
    /// rule and `NOT NULL` are checked now, with the functions `COMMIT`
    /// applies to the pinned rows.
    async fn stage_merge(
        &mut self,
        reference: TableReference,
        columns: &[InsertColumn],
        context: (String, String, String),
        view: datafusion::logical_expr::LogicalPlan,
        merge: BoundMerge,
    ) -> Result<u64> {
        let types = merge
            .keys
            .iter()
            .map(|k| {
                columns
                    .iter()
                    .find(|c| &c.name == k)
                    .map(|c| c.data_type.clone())
                    .ok_or_else(|| {
                        fail(
                            ErrorCode::ColumnNotFound,
                            format!("the target has no column {k}"),
                        )
                    })
            })
            .collect::<Result<Vec<_>>>()?;
        let schema = merge.source[0].schema();
        let source = concat_batches(&schema, &merge.source).map_err(|e| engine_error(e.into()))?;
        let keys = merge
            .keys
            .iter()
            .map(|k| {
                source
                    .column_by_name(k)
                    .cloned()
                    .ok_or_else(|| fail(ErrorCode::Internal, format!("the source has no key {k}")))
            })
            .collect::<Result<Vec<_>>>()?;
        let index = Arc::new(KeyedRows::new(
            &keys,
            merge.keys,
            types,
            source,
            KeyKind::Merge,
            "MERGE",
        )?);
        let assign = match &merge.matched {
            Some(MatchedAction::Update(update)) => Some(index.assign_with(update.apply.clone())),
            _ => None,
        };
        let rows = self
            .ctx
            .execute_logical_plan(self.pin_read_inputs(view)?)
            .await
            .map_err(engine_error)?
            .collect()
            .await
            .map_err(engine_error)?;
        let mut used = HashSet::new();
        let mut changed = 0u64;
        for batch in &rows {
            let hits = index.matches(batch)?;
            used.extend(hits.iter().flatten().copied());
            let mask = BooleanArray::from_iter(hits.iter().map(|m| Some(m.is_some())));
            if merge.matched.is_some() {
                changed += mask.true_count() as u64;
            }
            // New values fail now, as they do outside a transaction.
            if let Some(assign) = &assign
                && mask.true_count() > 0
            {
                assign(&filter_record_batch(batch, &mask).map_err(|e| engine_error(e.into()))?)?;
            }
        }
        let inserts = if merge.insert {
            let keep: Vec<u32> = (0..index.values().num_rows() as u32)
                .filter(|i| !used.contains(i))
                .collect();
            let rows = take_record_batch(index.values(), &UInt32Array::from(keep))
                .map_err(|e| engine_error(e.into()))?;
            Some(insert_rows(rows, columns)?)
        } else {
            None
        };
        if self.refresh_context()? != context {
            return Err(fail(
                ErrorCode::PermissionDenied,
                "the transaction's security context changed",
            ));
        }
        let transaction = self
            .transaction
            .as_mut()
            .ok_or_else(|| fail(ErrorCode::Internal, "the MERGE has no open transaction"))?;
        if changed > 0 {
            transaction.stage_change(
                reference.clone(),
                merge.base.clone(),
                context.clone(),
                BaseChange {
                    matches: index.row_match(),
                    assign,
                },
            )?;
        }
        let mut inserted = 0;
        if let Some(rows) = inserts {
            let schema = rows.schema();
            let stream = futures::stream::iter([Ok(rows)]);
            inserted = transaction
                .stage(
                    reference,
                    merge.base,
                    context,
                    Box::pin(RecordBatchStreamAdapter::new(schema, stream)),
                    None,
                )
                .await?;
        }
        Ok(changed + inserted)
    }
}

/// `batch` with the conditional insert's condition as [`INSERT_WHEN`].
fn with_insert_flag(compute: &PairValues, batch: RecordBatch) -> Result<RecordBatch> {
    let rows = batch.num_rows();
    let none = RecordBatch::try_new_with_options(
        Arc::new(Schema::empty()),
        vec![],
        &RecordBatchOptions::new().with_row_count(Some(rows)),
    )
    .map_err(|e| engine_error(e.into()))?;
    let flag = compute(&none, &batch)?
        .pop()
        .ok_or_else(|| fail(ErrorCode::Internal, "the insert condition has no value"))?;
    let flag = cast(&flag, &DataType::Boolean).map_err(|e| engine_error(e.into()))?;
    let mut fields = batch.schema().fields().to_vec();
    fields.push(Arc::new(arrow::datatypes::Field::new(
        INSERT_WHEN,
        DataType::Boolean,
        true,
    )));
    let mut columns = batch.columns().to_vec();
    columns.push(flag);
    RecordBatch::try_new(Arc::new(Schema::new(fields)), columns).map_err(|e| engine_error(e.into()))
}

/// Not-matched source rows shaped as the target's rows. `INSERT` names every
/// target column, so the source has each one under its target name.
fn insert_rows(rows: RecordBatch, columns: &[InsertColumn]) -> Result<RecordBatch> {
    let schema = Arc::new(Schema::new(
        columns.iter().map(InsertColumn::field).collect::<Vec<_>>(),
    ));
    let values = columns
        .iter()
        .map(|c| {
            let value = rows.column_by_name(&c.name).ok_or_else(|| {
                fail(
                    ErrorCode::Internal,
                    format!("the MERGE source has no value for {}", c.name),
                )
            })?;
            if !c.nullable && value.null_count() > 0 {
                return Err(fail(
                    ErrorCode::ConstraintViolation,
                    format!("column {} is NOT NULL and the MERGE gives it NULL", c.name),
                ));
            }
            cast(value, &c.data_type).map_err(|e| engine_error(e.into()))
        })
        .collect::<Result<Vec<_>>>()?;
    RecordBatch::try_new(schema, values).map_err(|e| engine_error(e.into()))
}
