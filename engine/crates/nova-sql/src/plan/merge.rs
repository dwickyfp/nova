//! Bind the equality-key form supported by the native Iceberg MERGE writer.
//!
//! Inside `BEGIN` the same bound statement changes the transaction's view
//! instead: its matched rows become one [`BaseChange`] keyed by the
//! materialized source, and its not-matched source rows are staged as
//! inserts ([`super::txn_changes`]).

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

use arrow::array::{Array, ArrayRef, BooleanArray, UInt32Array};
use arrow::compute::{cast, concat_batches, filter_record_batch, take_record_batch};
use arrow::datatypes::{DataType, Field, Schema};
use arrow::record_batch::RecordBatch;
use arrow::row::{OwnedRow, RowConverter, Rows, SortField};
use datafusion::common::{DFSchema, TableReference};
use datafusion::logical_expr::{Expr as DfExpr, LogicalPlanBuilder};
use datafusion::physical_plan::stream::RecordBatchStreamAdapter;
use futures::StreamExt;
use sqlparser::ast::{
    AssignmentTarget, BinaryOperator, Expr, Merge, MergeAction, MergeClauseKind, MergeInsertKind,
    MergeUpdateKind, ObjectName, ObjectNamePart, SetExpr, TableAlias, TableFactor,
};

use super::ddl::column_name;
use super::dml::{InsertColumn, rows_result};
use super::policy::{Privilege, Securable};
use super::row_change::{RowAssign, RowMatch};
use super::txn_changes::BaseChange;
use super::{NovaParser, NovaSession, Parameters, engine_error};
use crate::ast::{ParsedStatement, Statement};
use crate::error::{ErrorCode, NovaError, Result};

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

#[derive(Debug, PartialEq, Eq)]
pub enum MatchedAction {
    Update(Vec<String>),
    Delete,
}

/// Source columns have been projected and named for their target columns.
#[derive(Debug)]
pub struct BoundMerge {
    pub base: MergeBase,
    pub keys: Vec<String>,
    pub matched: Option<MatchedAction>,
    pub insert: bool,
    pub source: Vec<RecordBatch>,
}

fn unsupported(form: &str) -> NovaError {
    NovaError::new(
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
                NovaError::new(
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
            NovaError::new(
                ErrorCode::ColumnNotFound,
                format!("the source has no column {source}"),
            )
        })?;
        if fields.next().is_some() {
            return Err(NovaError::new(
                ErrorCode::AmbiguousName,
                format!("the source has more than one column {source}"),
            ));
        }
        let dest = &self.target[t].data_type;
        if field.data_type() != dest && !(field.data_type().is_string() && dest.is_string()) {
            return Err(NovaError::new(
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
            return Err(NovaError::new(
                ErrorCode::TypeMismatch,
                "the INSERT column and value counts differ",
            ));
        }
        let mut seen = std::collections::BTreeSet::new();
        for (name, value) in names.iter().zip(row.iter()) {
            if !seen.insert(name) {
                return Err(NovaError::new(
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

// Keep the original relation AST (and its time travel, quoting and type references).
fn source_query(stmt: &ParsedStatement, source: &TableFactor) -> Result<ParsedStatement> {
    let Statement::Query(mut query) = NovaParser::new()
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

impl NovaSession {
    async fn authorize_merge(&self, table: &TableReference, merge: &Merge) -> Result<()> {
        let object = Securable::Table(table.clone());
        if merge.clauses.is_empty() {
            return Err(NovaError::new(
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
            return Err(NovaError::new(
                ErrorCode::PermissionDenied,
                "MERGE requires an active role and access policy",
            ));
        };
        if !policy.table_policy(table, role)?.is_empty() {
            return Err(NovaError::new(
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
            return Err(NovaError::new(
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
            NovaError::new(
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
        let mut matched = None;
        let mut insert = false;
        for clause in &merge.clauses {
            if clause.predicate.is_some() {
                return Err(unsupported("a conditional WHEN clause"));
            }
            match &clause.action {
                MergeAction::Delete { .. } if matched.is_none() => {
                    matched = Some(MatchedAction::Delete)
                }
                MergeAction::Update(action) if matched.is_none() => {
                    let MergeUpdateKind::Set(assignments) = &action.kind else {
                        return Err(unsupported("this UPDATE action"));
                    };
                    let mut columns = vec![];
                    for assignment in assignments {
                        let AssignmentTarget::ColumnName(name) = &assignment.target else {
                            return Err(unsupported("a tuple assignment"));
                        };
                        let name = plain_column(name)?;
                        if columns.contains(&name) {
                            return Err(NovaError::new(
                                ErrorCode::AmbiguousName,
                                format!("UPDATE names column {name} twice"),
                            ));
                        }
                        binding.value(&name, &assignment.value)?;
                        columns.push(name);
                    }
                    matched = Some(MatchedAction::Update(columns));
                }
                MergeAction::Insert(action) if !insert => {
                    binding.insert(&action.columns, &action.kind)?;
                    insert = true;
                }
                _ => return Err(unsupported("multiple WHEN clauses of the same kind")),
            }
        }
        let columns = plan.schema().columns();
        let exprs = binding
            .slots
            .into_iter()
            .map(|(t, s)| {
                let column = &target.columns[t];
                let expr = DfExpr::Column(columns[s].clone());
                datafusion::logical_expr::cast(expr, column.data_type.clone())
                    .alias(column.name.clone())
            })
            .collect::<Vec<_>>();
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
                    return Err(NovaError::new(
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
        self.authorize_merge(&reference, merge).await?;
        if self.policy.as_ref().map(|p| p.revision()).transpose()? != revision {
            return Err(NovaError::new(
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
        let index = Arc::new(SourceIndex::new(source, merge.keys, types)?);
        let assign = match &merge.matched {
            Some(MatchedAction::Update(names)) => Some(set_from_source(
                index.clone(),
                names
                    .iter()
                    .map(|n| {
                        let nullable = columns.iter().any(|c| &c.name == n && c.nullable);
                        (n.clone(), nullable)
                    })
                    .collect(),
            )),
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
            let keep: Vec<u32> = (0..index.source.num_rows() as u32)
                .filter(|i| !used.contains(i))
                .collect();
            let rows = take_record_batch(&index.source, &UInt32Array::from(keep))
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
            let matches: RowMatch = {
                let index = index.clone();
                Arc::new(move |batch: &RecordBatch| {
                    Ok(BooleanArray::from_iter(
                        index.matches(batch)?.iter().map(|m| Some(m.is_some())),
                    ))
                })
            };
            transaction.stage_change(
                reference.clone(),
                merge.base.clone(),
                context.clone(),
                BaseChange { matches, assign },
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

/// The materialized MERGE source, indexed by its non-null keys.
struct SourceIndex {
    names: Vec<String>,
    types: Vec<DataType>,
    converter: RowConverter,
    source: RecordBatch,
    index: HashMap<OwnedRow, Vec<u32>>,
}

impl SourceIndex {
    fn new(source: RecordBatch, names: Vec<String>, types: Vec<DataType>) -> Result<Self> {
        let converter = RowConverter::new(types.iter().cloned().map(SortField::new).collect())
            .map_err(|e| engine_error(e.into()))?;
        let mut built = SourceIndex {
            names,
            types,
            converter,
            source,
            index: HashMap::new(),
        };
        let (rows, valid) = built.keys(&built.source)?;
        for (i, ok) in valid.iter().enumerate() {
            if *ok {
                built
                    .index
                    .entry(rows.row(i).owned())
                    .or_default()
                    .push(i as u32);
            }
        }
        Ok(built)
    }

    /// The key rows of `batch`, cast to the target's key types, and whether
    /// each key has no NULL part (a NULL part matches nothing).
    fn keys(&self, batch: &RecordBatch) -> Result<(Rows, Vec<bool>)> {
        let columns = self
            .names
            .iter()
            .zip(&self.types)
            .map(|(name, t)| {
                let column = batch.column_by_name(name).ok_or_else(|| {
                    fail(
                        ErrorCode::SerializationConflict,
                        format!("the target no longer has key column {name}"),
                    )
                })?;
                cast(column, t).map_err(|e| engine_error(e.into()))
            })
            .collect::<Result<Vec<ArrayRef>>>()?;
        let valid = (0..batch.num_rows())
            .map(|i| columns.iter().all(|c| c.is_valid(i)))
            .collect();
        let rows = self
            .converter
            .convert_columns(&columns)
            .map_err(|e| engine_error(e.into()))?;
        Ok((rows, valid))
    }

    /// The source row each target row of `batch` matches. A target row that
    /// matches several is the nondeterministic MERGE the writer refuses.
    fn matches(&self, batch: &RecordBatch) -> Result<Vec<Option<u32>>> {
        let (rows, valid) = self.keys(batch)?;
        (0..batch.num_rows())
            .map(|i| {
                if !valid[i] {
                    return Ok(None);
                }
                match self.index.get(&rows.row(i).owned()).map(Vec::as_slice) {
                    None => Ok(None),
                    Some([one]) => Ok(Some(*one)),
                    Some(_) => Err(fail(
                        ErrorCode::DmlNondeterministic,
                        "a target row matched multiple source rows",
                    )),
                }
            })
            .collect()
    }
}

/// `UPDATE SET c = source.c` for `columns`, as a row function over the
/// target's rows; `nullable` gives each column's `NOT NULL` rule.
fn set_from_source(index: Arc<SourceIndex>, columns: Vec<(String, bool)>) -> RowAssign {
    Arc::new(move |batch: &RecordBatch| {
        let idx = index
            .matches(batch)?
            .into_iter()
            .map(|m| {
                m.ok_or_else(|| fail(ErrorCode::Internal, "a matched row lost its source row"))
            })
            .collect::<Result<Vec<u32>>>()?;
        let aligned = take_record_batch(&index.source, &UInt32Array::from(idx))
            .map_err(|e| engine_error(e.into()))?;
        let schema = batch.schema();
        let mut out = batch.columns().to_vec();
        for (name, nullable) in &columns {
            let value = aligned.column_by_name(name).ok_or_else(|| {
                fail(
                    ErrorCode::Internal,
                    format!("the source has no column {name}"),
                )
            })?;
            if !nullable && value.null_count() > 0 {
                return Err(fail(
                    ErrorCode::ConstraintViolation,
                    format!("column {name} is NOT NULL and the MERGE gives it NULL"),
                ));
            }
            let (i, field) = schema.column_with_name(name).ok_or_else(|| {
                fail(
                    ErrorCode::SerializationConflict,
                    format!("the target no longer has column {name}"),
                )
            })?;
            // Keep the reading batch's field types exactly.
            out[i] = cast(value, field.data_type()).map_err(|e| engine_error(e.into()))?;
        }
        RecordBatch::try_new(schema, out).map_err(|e| engine_error(e.into()))
    })
}

/// Not-matched source rows shaped as the target's rows. `INSERT` names every
/// target column, so the source has each one under its target name.
fn insert_rows(rows: RecordBatch, columns: &[InsertColumn]) -> Result<RecordBatch> {
    let schema = Arc::new(Schema::new(
        columns
            .iter()
            .map(|c| Field::new(&c.name, c.data_type.clone(), c.nullable))
            .collect::<Vec<_>>(),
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

/// A refusal or internal error of the transactional MERGE.
fn fail(code: ErrorCode, message: impl Into<String>) -> NovaError {
    NovaError::new(code, message)
}
