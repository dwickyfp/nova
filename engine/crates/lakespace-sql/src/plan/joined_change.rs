//! `UPDATE t SET ... FROM ...` and `DELETE FROM t USING ...` (grammar/dml.md
//! §2 and §3).
//!
//! The statement is run once as a query: the target, numbered row by row,
//! joined with the other relations under the `WHERE` condition, giving each
//! matched target row and, for `UPDATE`, its new values. A target row that
//! appears twice in an `UPDATE` matched more than one source row and fails
//! with `LAKESPACE_DML_NONDETERMINISTIC`; `DELETE` removes such a row once.
//!
//! The change itself is then a function of one target row: whether its whole
//! value is among the matched rows, and the values read with it
//! ([`KeyedRows`]). The writer applies it to the table version the statement
//! was bound against, and a transaction applies it to its own view, so both
//! change the rows the query read. Identical target rows are the same
//! value, so they change together and take the values computed for the
//! first of them. The query reads the target no earlier than that version;
//! a target that moved after it is a serialization conflict at commit.

use std::collections::HashSet;
use std::sync::Arc;

use arrow::array::{Array, ArrayRef, RecordBatch, RecordBatchOptions, UInt32Array, UInt64Array};
use arrow::compute::{concat_batches, take};
use arrow::datatypes::{DataType, Field, Schema};
use datafusion::logical_expr::{Expr as DfExpr, LogicalPlan, LogicalPlanBuilder, cast};
use sqlparser::ast::{
    Expr, Ident, ObjectNamePart, SelectItem, SetExpr, TableFactor, TableWithJoins,
};

use super::dml::InsertColumn;
use super::keyed_rows::{KeyKind, KeyedRows, fail};
use super::row_change::{RowAssign, RowMatch, RowStatement};
use super::{LakeSpaceParser, LakeSpaceSession, Parameters, engine_error};
use crate::ast::{ParsedStatement, Statement};
use crate::error::{ErrorCode, Result};

/// The joined rows a statement may hold in memory.
const JOINED_LIMIT: usize = 64 << 20;

const ROW_ID: &str = "$row_id";

fn quoted(name: &str) -> Ident {
    Ident::with_quote('"', name)
}

/// `SELECT "$row_id", <target columns>, <values> FROM (<numbered target>)
/// AS <alias>, <from> WHERE <condition>`.
fn joined_query(
    stmt: &ParsedStatement,
    row: &RowStatement<'_>,
    columns: &[InsertColumn],
    values: Vec<Expr>,
) -> Result<ParsedStatement> {
    let TableFactor::Table { name, alias, .. } = &row.target.relation else {
        return Err(fail(ErrorCode::Internal, "the target is not a table"));
    };
    let alias = match alias {
        Some(a) => a.name.clone(),
        None => match name.0.last() {
            Some(ObjectNamePart::Identifier(id)) => id.clone(),
            _ => return Err(fail(ErrorCode::Internal, "the target has no name")),
        },
    };
    let Statement::Query(mut query) = LakeSpaceParser::new()
        .parse_one("SELECT 1 FROM (SELECT *, row_number() OVER () AS n FROM target) AS target")?
        .statement
    else {
        return Err(fail(ErrorCode::Internal, "not a query"));
    };
    let SetExpr::Select(select) = query.body.as_mut() else {
        return Err(fail(ErrorCode::Internal, "not a SELECT"));
    };
    let TableFactor::Derived {
        subquery,
        alias: Some(derived_alias),
        ..
    } = &mut select.from[0].relation
    else {
        return Err(fail(ErrorCode::Internal, "not a derived table"));
    };
    derived_alias.name = alias.clone();
    let SetExpr::Select(inner) = subquery.body.as_mut() else {
        return Err(fail(ErrorCode::Internal, "not a SELECT"));
    };
    let mut relation = row.target.relation.clone();
    if let TableFactor::Table { alias, .. } = &mut relation {
        *alias = None;
    }
    inner.from[0].relation = relation;
    if let Some(SelectItem::ExprWithAlias { alias, .. }) = inner.projection.get_mut(1) {
        *alias = quoted(ROW_ID);
    }
    let mut projection = vec![SelectItem::UnnamedExpr(Expr::CompoundIdentifier(vec![
        alias.clone(),
        quoted(ROW_ID),
    ]))];
    for (i, column) in columns.iter().enumerate() {
        projection.push(SelectItem::ExprWithAlias {
            expr: Expr::CompoundIdentifier(vec![alias.clone(), quoted(&column.name)]),
            alias: quoted(&format!("$row_key_{i}")),
        });
    }
    for (i, value) in values.into_iter().enumerate() {
        projection.push(SelectItem::ExprWithAlias {
            expr: value,
            alias: quoted(&format!("$row_value_{i}")),
        });
    }
    select.projection = projection;
    select.from.extend(row.from.iter().cloned());
    select.selection = row.selection.cloned();
    Ok(ParsedStatement {
        statement: Statement::Query(query),
        ..stmt.clone()
    })
}

/// `SELECT * FROM <target>`, the rows a transaction counts the change over.
fn target_query(stmt: &ParsedStatement, target: &TableWithJoins) -> Result<ParsedStatement> {
    let Statement::Query(mut query) = LakeSpaceParser::new()
        .parse_one("SELECT * FROM target")?
        .statement
    else {
        return Err(fail(ErrorCode::Internal, "not a query"));
    };
    let SetExpr::Select(select) = query.body.as_mut() else {
        return Err(fail(ErrorCode::Internal, "not a SELECT"));
    };
    select.from = vec![target.clone()];
    Ok(ParsedStatement {
        statement: Statement::Query(query),
        ..stmt.clone()
    })
}

impl LakeSpaceSession {
    /// Runs the joined query of `row` and returns the change as functions of
    /// one target row, with the target's rows for a transaction to count.
    pub(super) async fn joined_change(
        &self,
        stmt: &ParsedStatement,
        params: &Parameters,
        row: &RowStatement<'_>,
        columns: &[InsertColumn],
        assigned: &[(&InsertColumn, Expr)],
    ) -> Result<(RowMatch, Option<RowAssign>, Arc<LogicalPlan>)> {
        let query = joined_query(
            stmt,
            row,
            columns,
            assigned.iter().map(|(_, e)| e.clone()).collect(),
        )?;
        let (plan, consumes, access) = self.plan_consuming(&query, params).await?;
        if !consumes.is_empty() {
            return Err(fail(
                ErrorCode::FeatureUnsupported,
                format!("a {} that consumes a stream is not served yet", row.kind),
            ));
        }
        // Keys and values take the target's types, so a value that does not
        // fit its column fails here.
        let fields = plan.schema().columns();
        let mut exprs = vec![cast(DfExpr::Column(fields[0].clone()), DataType::UInt64)];
        for (i, column) in columns.iter().enumerate() {
            exprs.push(cast(
                DfExpr::Column(fields[1 + i].clone()),
                column.data_type.clone(),
            ));
        }
        for (i, (column, _)) in assigned.iter().enumerate() {
            exprs.push(cast(
                DfExpr::Column(fields[1 + columns.len() + i].clone()),
                column.data_type.clone(),
            ));
        }
        let plan = LogicalPlanBuilder::from(plan)
            .project(exprs)
            .and_then(|b| b.build())
            .map_err(engine_error)?;
        let mut stream = self
            .ctx
            .execute_logical_plan(self.pin_read_inputs(plan)?)
            .await
            .map_err(engine_error)?
            .execute_stream()
            .await
            .map_err(engine_error)?;
        let schema = stream.schema();
        let mut batches = vec![];
        let mut bytes = 0usize;
        while let Some(batch) = futures::StreamExt::next(&mut stream).await {
            if let Some(access) = &access {
                access.check()?;
            }
            let batch = batch.map_err(engine_error)?;
            bytes = bytes.saturating_add(batch.get_array_memory_size());
            if bytes > JOINED_LIMIT {
                return Err(fail(
                    ErrorCode::ResourceExhausted,
                    format!(
                        "the rows matched by the {} exceeded its 64 MiB in-memory limit",
                        row.kind
                    ),
                ));
            }
            batches.push(batch);
        }
        if let Some(access) = &access {
            access.check()?;
        }
        let joined = concat_batches(&schema, &batches).map_err(|e| engine_error(e.into()))?;

        // One row per target row. An UPDATE's target row may match once.
        let ids = joined
            .column(0)
            .as_any()
            .downcast_ref::<UInt64Array>()
            .ok_or_else(|| fail(ErrorCode::Internal, "the row number is not UInt64"))?;
        let mut seen = HashSet::new();
        let mut first = vec![];
        for (i, id) in ids.iter().enumerate() {
            let id = id.ok_or_else(|| fail(ErrorCode::Internal, "a target row has no number"))?;
            if seen.insert(id) {
                first.push(i as u32);
            } else if row.kind == "UPDATE" {
                return Err(fail(
                    ErrorCode::DmlNondeterministic,
                    "a target row matched multiple source rows",
                )
                .with_hint("make the FROM relations match each target row at most once"));
            }
        }
        let first = UInt32Array::from(first);
        let pick = |c: &ArrayRef| take(c, &first, None).map_err(|e| engine_error(e.into()));
        let keys = (0..columns.len())
            .map(|i| pick(joined.column(1 + i)))
            .collect::<Result<Vec<_>>>()?;
        let value_columns = (0..assigned.len())
            .map(|i| pick(joined.column(1 + columns.len() + i)))
            .collect::<Result<Vec<_>>>()?;
        let values = RecordBatch::try_new_with_options(
            Arc::new(Schema::new(
                assigned
                    .iter()
                    .map(|(c, _)| Field::new(&c.name, c.data_type.clone(), true))
                    .collect::<Vec<_>>(),
            )),
            value_columns,
            &RecordBatchOptions::new().with_row_count(Some(first.len())),
        )
        .map_err(|e| engine_error(e.into()))?;
        let keyed = Arc::new(KeyedRows::new(
            &keys,
            columns.iter().map(|c| c.name.clone()).collect(),
            columns.iter().map(|c| c.data_type.clone()).collect(),
            values,
            KeyKind::WholeRow,
            row.kind,
        )?);
        // New values fail now, as without FROM, rather than at commit.
        let assign = (row.kind == "UPDATE").then(|| {
            keyed.assign(
                assigned
                    .iter()
                    .map(|(c, _)| (c.name.clone(), c.nullable))
                    .collect(),
            )
        });
        if let Some(assign) = &assign
            && !first.is_empty()
        {
            let schema = Arc::new(Schema::new(
                columns
                    .iter()
                    .map(|c| Field::new(&c.name, c.data_type.clone(), true))
                    .collect::<Vec<_>>(),
            ));
            let rows = RecordBatch::try_new(schema, keys).map_err(|e| engine_error(e.into()))?;
            assign(&rows)?;
        }
        let scan = self
            .plan_consuming(&target_query(stmt, row.target)?, params)
            .await?
            .0;
        Ok((keyed.row_match(), assign, Arc::new(scan)))
    }
}
