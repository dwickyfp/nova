//! `PIVOT` and `UNPIVOT` (grammar/query.md §2.4), lowered to a query
//! DataFusion plans.
//!
//! Each needs its input's columns, so the session plans a probe
//! `SELECT * FROM input` first ([`find`]), then [`apply`] replaces the
//! innermost pivot or unpivot with a derived table, and repeats:
//!
//! - `input PIVOT (agg(x) FOR k IN (v1 [AS a1], ...))` becomes
//!   `SELECT g..., agg(x) FILTER (WHERE k = v1) AS a1, ... FROM input
//!   GROUP BY g...`, where `g` are the input's columns other than `k` and
//!   the columns the aggregate reads. A value without an alias names its
//!   column with its SQL text (`'JAN'`, `1`).
//! - `ANY [ORDER BY ...]` and a subquery give the values when the query is
//!   bound: the session runs a probe under the role's policies, so a row
//!   filter or a mask applies to the values as to the result. NULLs are
//!   left out and duplicates kept once; without an `ORDER BY` the values
//!   are in ascending order.
//! - `input UNPIVOT [INCLUDE NULLS] (val FOR name IN (c1 [AS a1], ...))`
//!   becomes `SELECT g..., name, val FROM (SELECT g...,
//!   UNNEST(MAKE_ARRAY('c1', ...)) AS name, UNNEST(MAKE_ARRAY(c1, ...)) AS
//!   val FROM input) [WHERE val IS NOT NULL]`: one scan of the input, the
//!   columns' values in one common type.
//!
//! The rewritten query reads the same source columns, so the role's
//! policies apply to it as to any other query.

use std::collections::HashSet;
use std::ops::ControlFlow;

use datafusion::common::{DFSchemaRef, ScalarValue};
use sqlparser::ast::helpers::attached_token::AttachedToken;
use sqlparser::ast::{
    BinaryOperator, Expr, ExprWithAlias, Function, Ident, NullInclusion, ObjectNamePart,
    OrderByExpr, PivotValueSource, Query, SelectItem, SetExpr, TableAlias, TableFactor, Visit,
    VisitMut, Visitor, VisitorMut, With,
};
use sqlparser::parser::Parser;

use super::lower::{relation_names, scoped_with};
use crate::ast::folded;
use crate::dialect::LakeSpaceDialect;
use crate::error::{ErrorCode, LakeSpaceError, Result};

/// The relation name the rewritten query reads its input under, replaced by
/// the input itself.
const INPUT: &str = "lakespace$pivot$input";

/// The most values `ANY` or a subquery may give one pivot.
pub(crate) const MAX_VALUES: usize = 1000;

/// What the session runs before [`apply`].
#[derive(Debug)]
pub(crate) struct Job {
    /// `SELECT * FROM input`, planned for the input's columns.
    pub probe: Query,
    /// For `ANY` or a subquery: the query whose first column gives the
    /// values, run under the role's policies.
    pub values: Option<Query>,
    /// Whether the values query orders its rows itself.
    pub ordered: bool,
}

fn quoted(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

fn string(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

fn parse_query(sql: &str) -> Result<Query> {
    let dialect = LakeSpaceDialect::new();
    let mut parser = Parser::new(&dialect)
        .try_with_sql(sql)
        .map_err(|e| LakeSpaceError::new(ErrorCode::Internal, e.to_string()))?;
    let q = parser
        .parse_query()
        .map_err(|e| LakeSpaceError::new(ErrorCode::Internal, e.to_string()))?;
    Ok(*q)
}

fn parse_expr(sql: &str) -> Result<Expr> {
    let dialect = LakeSpaceDialect::new();
    Parser::new(&dialect)
        .try_with_sql(sql)
        .and_then(|mut p| p.parse_expr())
        .map_err(|e| LakeSpaceError::new(ErrorCode::Internal, e.to_string()))
}

/// The input of a pivot or unpivot.
fn input(factor: &TableFactor) -> Option<&TableFactor> {
    match factor {
        TableFactor::Pivot { table, .. } | TableFactor::Unpivot { table, .. } => Some(table),
        _ => None,
    }
}

/// A query reading `relation` with the CTEs it needs from `scopes`.
fn scoped(scopes: &[Option<With>], mut query: Query, reads: HashSet<String>) -> Query {
    let outer = scoped_with(scopes, reads, AttachedToken::empty());
    query.with = match (outer, query.with.take()) {
        (None, own) => own,
        (Some(outer), None) => Some(outer),
        (Some(mut outer), Some(own)) => {
            // The query's own definitions shadow the outer ones.
            outer
                .cte_tables
                .retain(|c| !own.cte_tables.iter().any(|o| o.alias.name == c.alias.name));
            outer.recursive |= own.recursive;
            outer.cte_tables.extend(own.cte_tables);
            Some(outer)
        }
    };
    query
}

/// `SELECT <items> FROM input`, with the input in place.
fn reading(items: &str, input: &TableFactor) -> Result<Query> {
    let mut q = parse_query(&format!("SELECT {items} FROM {}", quoted(INPUT)))?;
    replace_input(&mut q, input);
    Ok(q)
}

fn replace_input(query: &mut Query, with: &TableFactor) {
    struct Replace<'a>(&'a TableFactor);
    impl VisitorMut for Replace<'_> {
        type Break = ();
        fn post_visit_table_factor(&mut self, f: &mut TableFactor) -> ControlFlow<()> {
            if let TableFactor::Table { name, .. } = f
                && let [ObjectNamePart::Identifier(id)] = name.0.as_slice()
                && id.value == INPUT
            {
                *f = self.0.clone();
            }
            ControlFlow::Continue(())
        }
    }
    let _ = query.visit(&mut Replace(with));
}

/// Breaks with `()` and keeps the job: sqlparser returns the break value
/// through every frame of its recursive walk, so it must stay small.
struct Finder {
    scopes: Vec<Option<With>>,
    found: Option<Result<Job>>,
}

impl Visitor for Finder {
    type Break = ();

    fn pre_visit_query(&mut self, query: &Query) -> ControlFlow<()> {
        self.scopes.push(query.with.clone());
        ControlFlow::Continue(())
    }

    fn post_visit_query(&mut self, _: &Query) -> ControlFlow<()> {
        self.scopes.pop();
        ControlFlow::Continue(())
    }

    fn post_visit_table_factor(&mut self, factor: &TableFactor) -> ControlFlow<()> {
        let Some(table) = input(factor) else {
            return ControlFlow::Continue(());
        };
        self.found = Some(self.job(factor, table));
        ControlFlow::Break(())
    }
}

impl Finder {
    fn job(&self, factor: &TableFactor, table: &TableFactor) -> Result<Job> {
        let reads = relation_names(table);
        let probe = scoped(&self.scopes, reading("*", table)?, reads.clone());
        let (values, ordered) = match factor {
            TableFactor::Pivot {
                value_column,
                value_source: PivotValueSource::Any(order_by),
                ..
            } => {
                let key = &value_column[0];
                let mut q = reading(&format!("DISTINCT {key}"), table)?;
                let order: Vec<String> = if order_by.is_empty() {
                    vec![format!("{key}")]
                } else {
                    order_by.iter().map(OrderByExpr::to_string).collect()
                };
                let mut ordered = parse_query(&format!(
                    "SELECT 1 FROM {} ORDER BY {}",
                    quoted(INPUT),
                    order.join(", ")
                ))?;
                q.order_by = ordered.order_by.take();
                (Some(scoped(&self.scopes, q, reads)), true)
            }
            TableFactor::Pivot {
                value_source: PivotValueSource::Subquery(sub),
                ..
            } => {
                let sub = sub.as_ref().clone();
                let ordered = sub.order_by.is_some();
                let reads = relation_names(&sub);
                (Some(scoped(&self.scopes, sub, reads)), ordered)
            }
            _ => (None, false),
        };
        Ok(Job {
            probe,
            values,
            ordered,
        })
    }
}

/// The next pivot or unpivot to lower, innermost first.
pub(crate) fn find(query: &Query) -> Option<Result<Job>> {
    let mut finder = Finder {
        scopes: vec![],
        found: None,
    };
    let _ = query.visit(&mut finder);
    finder.found
}

/// The SQL literal for a value `ANY` or a subquery gave.
pub(crate) fn literal(v: &ScalarValue) -> Result<String> {
    let text = match v {
        ScalarValue::Utf8(Some(s))
        | ScalarValue::LargeUtf8(Some(s))
        | ScalarValue::Utf8View(Some(s)) => string(s),
        ScalarValue::Boolean(Some(b)) => if *b { "TRUE" } else { "FALSE" }.to_owned(),
        ScalarValue::Int8(Some(_))
        | ScalarValue::Int16(Some(_))
        | ScalarValue::Int32(Some(_))
        | ScalarValue::Int64(Some(_))
        | ScalarValue::UInt8(Some(_))
        | ScalarValue::UInt16(Some(_))
        | ScalarValue::UInt32(Some(_))
        | ScalarValue::UInt64(Some(_))
        | ScalarValue::Decimal128(Some(_), _, _) => v.to_string(),
        ScalarValue::Float32(Some(_)) | ScalarValue::Float64(Some(_)) => {
            format!("CAST({} AS DOUBLE)", string(&v.to_string()))
        }
        ScalarValue::Date32(Some(_)) => format!("DATE {}", string(&v.to_string())),
        ScalarValue::TimestampMicrosecond(Some(_), None)
        | ScalarValue::TimestampMillisecond(Some(_), None)
        | ScalarValue::TimestampSecond(Some(_), None)
        | ScalarValue::TimestampNanosecond(Some(_), None) => {
            format!("TIMESTAMP {}", string(&v.to_string()))
        }
        other => {
            return Err(LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                format!(
                    "PIVOT on values of type {} is not served yet",
                    other.data_type()
                ),
            )
            .with_hint("list the values: PIVOT (... IN (v1, v2, ...))"));
        }
    };
    Ok(text)
}

/// The input's column a reference names, as the input spells it.
fn column(columns: &DFSchemaRef, e: &Expr, what: &str) -> Result<String> {
    let id = match e {
        Expr::Identifier(id) => id,
        Expr::CompoundIdentifier(ids) if !ids.is_empty() => &ids[ids.len() - 1],
        other => {
            return Err(LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                format!("{what} must be a column of the input, not {other}"),
            ));
        }
    };
    let name = folded(id);
    columns
        .fields()
        .iter()
        .find(|f| f.name() == &name)
        .map(|f| f.name().clone())
        .ok_or_else(|| {
            LakeSpaceError::new(
                ErrorCode::ColumnNotFound,
                format!("the input of {what} has no column {}", id),
            )
        })
}

/// The input's columns an expression reads, by unqualified name.
fn reads(e: &Expr, columns: &DFSchemaRef) -> HashSet<String> {
    let names: HashSet<String> = columns.fields().iter().map(|f| f.name().clone()).collect();
    let mut out = HashSet::new();
    let _ = sqlparser::ast::visit_expressions(e, |x| {
        let id = match x {
            Expr::Identifier(id) => Some(id),
            Expr::CompoundIdentifier(ids) => ids.last(),
            _ => None,
        };
        if let Some(id) = id
            && names.contains(&folded(id))
        {
            out.insert(folded(id));
        }
        ControlFlow::<()>::Continue(())
    });
    out
}

/// The alias the lowered derived table takes: the clause's own, else the
/// input's alias or table name, so `t.c` keeps naming the input's columns.
fn derived_alias(alias: &Option<TableAlias>, table: &TableFactor) -> TableAlias {
    if let Some(a) = alias {
        return a.clone();
    }
    let name = match table {
        TableFactor::Table { alias: Some(a), .. } | TableFactor::Derived { alias: Some(a), .. } => {
            a.name.clone()
        }
        TableFactor::Table { name, .. } => match name.0.last() {
            Some(ObjectNamePart::Identifier(id)) => id.clone(),
            _ => Ident::new("lakespace$pivot"),
        },
        _ => Ident::new("lakespace$pivot"),
    };
    TableAlias {
        explicit: true,
        name,
        columns: vec![],
        at: None,
    }
}

fn duplicate(names: &[String]) -> Result<()> {
    let mut seen = HashSet::new();
    for n in names {
        if !seen.insert(n) {
            return Err(LakeSpaceError::new(
                ErrorCode::AmbiguousName,
                format!("PIVOT or UNPIVOT gives two columns named {n}"),
            )
            .with_hint("give the values distinct aliases"));
        }
    }
    Ok(())
}

fn derived(subquery: Query, alias: TableAlias) -> TableFactor {
    TableFactor::Derived {
        lateral: false,
        subquery: Box::new(subquery),
        alias: Some(alias),
        sample: None,
    }
}

#[allow(clippy::too_many_arguments)]
fn pivot(
    table: &TableFactor,
    aggregate_functions: &[ExprWithAlias],
    value_column: &[Expr],
    value_source: &PivotValueSource,
    alias: &Option<TableAlias>,
    columns: &DFSchemaRef,
    found: Option<Vec<ScalarValue>>,
) -> Result<TableFactor> {
    let [aggregate] = aggregate_functions else {
        return Err(LakeSpaceError::new(
            ErrorCode::FeatureUnsupported,
            "PIVOT takes one aggregate",
        ));
    };
    let Expr::Function(call) = &aggregate.expr else {
        return Err(LakeSpaceError::new(
            ErrorCode::FeatureUnsupported,
            "PIVOT takes an aggregate call",
        ));
    };
    let key_name = column(columns, &value_column[0], "the PIVOT column")?;
    let key = value_column[0].clone();
    let values: Vec<(Expr, String)> = match value_source {
        PivotValueSource::List(list) => list
            .iter()
            .map(|v| {
                let name = match &v.alias {
                    Some(a) => folded(a),
                    None => v.expr.to_string(),
                };
                (v.expr.clone(), name)
            })
            .collect(),
        PivotValueSource::Any(_) | PivotValueSource::Subquery(_) => found
            .unwrap_or_default()
            .iter()
            .map(|v| {
                let text = literal(v)?;
                Ok((parse_expr(&text)?, text))
            })
            .collect::<Result<_>>()?,
    };
    let mut used = reads(&aggregate.expr, columns);
    used.insert(key_name);
    let group: Vec<String> = columns
        .fields()
        .iter()
        .map(|f| f.name().clone())
        .filter(|n| !used.contains(n))
        .collect();
    let names: Vec<String> = group
        .iter()
        .cloned()
        .chain(values.iter().map(|(_, n)| n.clone()))
        .collect();
    duplicate(&names)?;
    let items = if group.is_empty() {
        "1".to_owned()
    } else {
        group
            .iter()
            .map(|g| quoted(g))
            .collect::<Vec<_>>()
            .join(", ")
    };
    let mut q = reading(&items, table)?;
    let SetExpr::Select(select) = q.body.as_mut() else {
        return Err(LakeSpaceError::new(ErrorCode::Internal, "PIVOT lowering"));
    };
    if group.is_empty() {
        select.projection.clear();
    } else {
        let grouped = parse_query(&format!("SELECT 1 FROM {} GROUP BY {items}", quoted(INPUT)))?;
        if let SetExpr::Select(g) = *grouped.body {
            select.group_by = g.group_by;
        }
    }
    for (value, name) in values {
        let condition = Expr::BinaryOp {
            left: Box::new(Expr::Nested(Box::new(key.clone()))),
            op: BinaryOperator::Eq,
            right: Box::new(Expr::Nested(Box::new(value))),
        };
        let mut f: Function = call.clone();
        f.filter = Some(Box::new(match f.filter.take() {
            Some(own) => Expr::BinaryOp {
                left: Box::new(Expr::Nested(own)),
                op: BinaryOperator::And,
                right: Box::new(condition),
            },
            None => condition,
        }));
        select.projection.push(SelectItem::ExprWithAlias {
            expr: Expr::Function(f),
            alias: Ident::with_quote('"', name),
        });
    }
    Ok(derived(q, derived_alias(alias, table)))
}

#[allow(clippy::too_many_arguments)]
fn unpivot(
    table: &TableFactor,
    value: &Expr,
    name: &Ident,
    unpivoted: &[ExprWithAlias],
    null_inclusion: &Option<NullInclusion>,
    alias: &Option<TableAlias>,
    columns: &DFSchemaRef,
) -> Result<TableFactor> {
    let value_name = match value {
        Expr::Identifier(id) => folded(id),
        other => {
            return Err(LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                format!("the UNPIVOT value column must be a name, not {other}"),
            ));
        }
    };
    let name_name = folded(name);
    let mut sources = vec![];
    let mut labels = vec![];
    for c in unpivoted {
        let source = column(columns, &c.expr, "UNPIVOT")?;
        labels.push(match &c.alias {
            Some(a) => folded(a),
            None => source.clone(),
        });
        sources.push(source);
    }
    let taken: HashSet<&String> = sources.iter().collect();
    let group: Vec<String> = columns
        .fields()
        .iter()
        .map(|f| f.name().clone())
        .filter(|n| !taken.contains(n))
        .collect();
    let names: Vec<String> = group
        .iter()
        .cloned()
        .chain([name_name.clone(), value_name.clone()])
        .collect();
    duplicate(&names)?;
    let kept: Vec<String> = group.iter().map(|g| quoted(g)).collect();
    let inner_items: Vec<String> = kept
        .iter()
        .cloned()
        .chain([
            format!(
                "UNNEST(MAKE_ARRAY({})) AS {}",
                labels
                    .iter()
                    .map(|l| string(l))
                    .collect::<Vec<_>>()
                    .join(", "),
                quoted(&name_name)
            ),
            format!(
                "UNNEST(MAKE_ARRAY({})) AS {}",
                sources
                    .iter()
                    .map(|s| quoted(s))
                    .collect::<Vec<_>>()
                    .join(", "),
                quoted(&value_name)
            ),
        ])
        .collect();
    let outer_items: Vec<String> = kept
        .iter()
        .cloned()
        .chain([quoted(&name_name), quoted(&value_name)])
        .collect();
    let filter = match null_inclusion {
        Some(NullInclusion::IncludeNulls) => String::new(),
        _ => format!(" WHERE {} IS NOT NULL", quoted(&value_name)),
    };
    let mut q = parse_query(&format!(
        "SELECT {} FROM (SELECT {} FROM {}) AS \"lakespace$unpivot\"{filter}",
        outer_items.join(", "),
        inner_items.join(", "),
        quoted(INPUT),
    ))?;
    replace_input(&mut q, table);
    Ok(derived(q, derived_alias(alias, table)))
}

/// Replaces the pivot or unpivot [`find`] found with its lowered query,
/// given the probe's columns and, for `ANY` or a subquery, the values.
pub(crate) fn apply(
    query: &mut Query,
    columns: &DFSchemaRef,
    values: Option<Vec<ScalarValue>>,
) -> Result<()> {
    struct Apply<'a> {
        columns: &'a DFSchemaRef,
        values: Option<Vec<ScalarValue>>,
    }
    impl VisitorMut for Apply<'_> {
        type Break = Result<()>;
        fn post_visit_table_factor(&mut self, f: &mut TableFactor) -> ControlFlow<Result<()>> {
            let lowered = match f {
                TableFactor::Pivot {
                    table,
                    aggregate_functions,
                    value_column,
                    value_source,
                    alias,
                    ..
                } => pivot(
                    table,
                    aggregate_functions,
                    value_column,
                    value_source,
                    alias,
                    self.columns,
                    self.values.take(),
                ),
                TableFactor::Unpivot {
                    table,
                    value,
                    name,
                    columns,
                    null_inclusion,
                    alias,
                } => unpivot(
                    table,
                    value,
                    name,
                    columns,
                    null_inclusion,
                    alias,
                    self.columns,
                ),
                _ => return ControlFlow::Continue(()),
            };
            ControlFlow::Break(lowered.map(|l| *f = l))
        }
    }
    match query.visit(&mut Apply { columns, values }) {
        ControlFlow::Break(r) => r,
        ControlFlow::Continue(()) => Err(LakeSpaceError::new(
            ErrorCode::Internal,
            "no PIVOT or UNPIVOT to lower",
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn literals_round_trip_as_sql() {
        assert_eq!(literal(&ScalarValue::from("it's")).unwrap(), "'it''s'");
        assert_eq!(literal(&ScalarValue::Int64(Some(-3))).unwrap(), "-3");
        assert_eq!(
            literal(&ScalarValue::Date32(Some(20455))).unwrap(),
            "DATE '2026-01-02'"
        );
        assert!(literal(&ScalarValue::Binary(Some(vec![1]))).is_err());
    }
}
