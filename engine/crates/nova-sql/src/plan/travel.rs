//! Time travel: `t AT | BEFORE (SNAPSHOT => n | TIMESTAMP => tz | OFFSET =>
//! -1 HOUR)` (grammar/query.md §2.1, NSQL-TT-001..005).
//!
//! Lowering replaces each such table with a per-statement table
//! `"nova$travel"."s"."t<N>"`, which [`resolve`] fills with the provider of
//! the table at that point, from the session's [`TimeTravel`]. After
//! planning, [`restore`] gives every such scan the table's own full name
//! back, so the role's policy applies to it as to the current table.
//!
//! - A `TIMESTAMP` point must be `TIMESTAMPTZ`: a wall-clock `TIMESTAMP` is
//!   `NOVA_TYPE_MISMATCH`. `OFFSET` is relative to the statement's start.
//! - `AT` reads the snapshot current at the point, `BEFORE` the one before.
//! - The provider resolves the snapshot. A point it no longer holds is
//!   `NOVA_SNAPSHOT_EXPIRED`; it never substitutes a newer snapshot.
//! - `QUERY => id` uses the snapshot recorded for the table by that query.

use std::fmt::Debug;
use std::ops::ControlFlow;
use std::sync::Arc;

use async_trait::async_trait;
use datafusion::catalog::{CatalogProvider, MemoryCatalogProvider, MemorySchemaProvider};
use datafusion::catalog::{SchemaProvider, TableProvider};
use datafusion::common::TableReference;
use datafusion::common::tree_node::Transformed;
use datafusion::logical_expr::{LogicalPlan, TableScanBuilder};
use sqlparser::ast::{
    Expr, FunctionArg, FunctionArgExpr, FunctionArgOperator, FunctionArguments, Ident, ObjectName,
    ObjectNamePart, Query, TableAlias, TableFactor, TableVersion, Value, VisitMut, VisitorMut,
};

use crate::ast::Point;
use crate::error::{ErrorCode, NovaError, Result};
use crate::parser::folded_duration;

/// The catalog and schema per-statement time-travel tables live in.
const CATALOG: &str = "nova$travel";
const SCHEMA: &str = "s";

/// A resolved point in a table's history.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TravelPoint {
    /// A snapshot ID.
    Snapshot(i64),
    /// An instant, in milliseconds since the Unix epoch (UTC).
    Instant(i64),
}

impl super::NovaSession {
    pub(super) fn pin_read_inputs(&self, plan: LogicalPlan) -> Result<LogicalPlan> {
        let Some(history) = &self.query_history else {
            return Ok(plan);
        };
        let (db, schema) = self.current();
        history.pin_reads(
            plan,
            (&db, &schema),
            self.ctx.state().config().target_partitions(),
        )
    }
}

/// Table bindings from the gateway's statement records.
#[async_trait]
pub trait QueryHistory: Send + Sync + Debug {
    /// Pin the Iceberg inputs used by a recorded statement, before result-cache lookup or execution.
    fn pin_reads(
        &self,
        plan: LogicalPlan,
        _current: (&str, &str),
        _partitions: usize,
    ) -> Result<LogicalPlan> {
        Ok(plan)
    }

    /// Resolve an authorized statement's immutable table binding.
    async fn at_query(
        &self,
        table: &TableReference,
        provider: Arc<dyn TableProvider>,
        id: uuid::Uuid,
        whose: super::queries::Whose<'_>,
        before: bool,
    ) -> Result<Arc<dyn TableProvider>>;
}

/// Reads tables at a point in their history. Implemented by the engine that
/// owns the table format; errors fail the statement.
#[async_trait]
pub trait TimeTravel: Send + Sync + Debug {
    /// `table` (its full name, as `provider` is registered under it) as of
    /// `point`: the snapshot current at it, or with `before` the one
    /// before. A point the table no longer holds is
    /// `NOVA_SNAPSHOT_EXPIRED`.
    async fn at(
        &self,
        table: &TableReference,
        provider: Arc<dyn TableProvider>,
        point: TravelPoint,
        before: bool,
    ) -> Result<Arc<dyn TableProvider>>;
}

/// `(before, point)` of an `AT (...)` or `BEFORE (...)` clause, or the
/// error the clause is refused with.
pub(crate) fn point_of(version: &TableVersion) -> Result<(bool, Point)> {
    let refused = || {
        NovaError::new(
            ErrorCode::SyntaxError,
            "this time-travel point is not Nova SQL",
        )
        .with_hint(
            "use AT or BEFORE with SNAPSHOT => n, TIMESTAMP => TIMESTAMPTZ '...', \
             OFFSET => -1 HOUR or QUERY => 'id'",
        )
    };
    let TableVersion::Function(Expr::Function(f)) = version else {
        return Err(refused());
    };
    let before = match f.name.to_string().to_ascii_uppercase().as_str() {
        "AT" => false,
        "BEFORE" => true,
        _ => return Err(refused()),
    };
    let FunctionArguments::List(list) = &f.args else {
        return Err(refused());
    };
    let [
        FunctionArg::Named {
            name,
            arg: FunctionArgExpr::Expr(arg),
            operator: FunctionArgOperator::RightArrow,
        },
    ] = list.args.as_slice()
    else {
        return Err(refused());
    };
    if list.duplicate_treatment.is_some() || !list.clauses.is_empty() {
        return Err(refused());
    }
    let point = match (name.value.to_ascii_uppercase().as_str(), arg) {
        ("SNAPSHOT", Expr::Value(v)) => match &v.value {
            Value::Number(n, false) => Point::Snapshot(n.parse().map_err(|_| refused())?),
            _ => return Err(refused()),
        },
        ("TIMESTAMP", e) => Point::Timestamp(Box::new(e.clone())),
        ("OFFSET", Expr::Identifier(id)) if id.quote_style.is_none() => {
            Point::Offset(folded_duration(&id.value).ok_or_else(refused)?)
        }
        ("OFFSET", _) => {
            return Err(
                NovaError::new(ErrorCode::SyntaxError, "OFFSET takes a duration")
                    .with_hint("write it like OFFSET => -1 HOUR"),
            );
        }
        ("QUERY", Expr::Value(v)) => match &v.value {
            Value::SingleQuotedString(id) => Point::Query(id.clone()),
            _ => return Err(refused()),
        },
        _ => return Err(refused()),
    };
    Ok((before, point))
}

/// One time-travel table of a statement.
#[derive(Debug, Clone)]
pub(crate) struct Travel {
    /// The name as written.
    pub name: ObjectName,
    pub before: bool,
    pub point: Point,
}

struct Lower {
    travels: Vec<Travel>,
    error: Option<NovaError>,
}

impl VisitorMut for Lower {
    type Break = ();

    fn post_visit_table_factor(&mut self, t: &mut TableFactor) -> ControlFlow<()> {
        let TableFactor::Table {
            name,
            alias,
            version,
            args: None,
            ..
        } = t
        else {
            return ControlFlow::Continue(());
        };
        let Some(v) = version.take() else {
            return ControlFlow::Continue(());
        };
        let (before, point) = match point_of(&v) {
            Ok(p) => p,
            Err(e) => {
                self.error = Some(e);
                return ControlFlow::Break(());
            }
        };
        // The query keeps naming the table as it wrote it.
        if alias.is_none() {
            let last = match name.0.last() {
                Some(ObjectNamePart::Identifier(id)) => id.clone(),
                _ => Ident::new("t"),
            };
            *alias = Some(TableAlias {
                explicit: true,
                at: None,
                name: last,
                columns: vec![],
            });
        }
        let n = self.travels.len();
        let written = std::mem::replace(
            name,
            ObjectName(
                [CATALOG, SCHEMA, &format!("t{n}")]
                    .into_iter()
                    .map(|p| ObjectNamePart::Identifier(Ident::with_quote('"', p)))
                    .collect(),
            ),
        );
        self.travels.push(Travel {
            name: written,
            before,
            point,
        });
        ControlFlow::Continue(())
    }
}

/// Replaces each time-travel table of `query`; returns them in order.
pub(crate) fn lower(query: &mut Query) -> Result<Vec<Travel>> {
    let mut l = Lower {
        travels: vec![],
        error: None,
    };
    let _ = query.visit(&mut l);
    match l.error {
        Some(e) => Err(e),
        None => Ok(l.travels),
    }
}

/// The schema the statement's time-travel tables are registered in,
/// created on first use.
pub(crate) fn schema(ctx: &datafusion::prelude::SessionContext) -> Arc<dyn SchemaProvider> {
    scratch_schema(ctx, CATALOG, SCHEMA)
}

/// A per-statement schema of the session, created on first use.
pub(crate) fn scratch_schema(
    ctx: &datafusion::prelude::SessionContext,
    catalog_name: &str,
    schema_name: &str,
) -> Arc<dyn SchemaProvider> {
    if let Some(s) = ctx
        .catalog(catalog_name)
        .and_then(|c| c.schema(schema_name))
    {
        return s;
    }
    let catalog = MemoryCatalogProvider::new();
    let schema: Arc<dyn SchemaProvider> = Arc::new(MemorySchemaProvider::new());
    let _ = catalog.register_schema(schema_name, schema.clone());
    ctx.register_catalog(catalog_name, Arc::new(catalog));
    schema
}

/// Gives each time-travel scan its table's full name back.
pub(crate) fn restore(plan: LogicalPlan, names: &[TableReference]) -> Result<LogicalPlan> {
    rename_scans(plan, CATALOG, 't', names)
}

/// Gives each scan of a per-statement table `<catalog>.*.<prefix><N>` the
/// name `names[N]`.
pub(crate) fn rename_scans(
    plan: LogicalPlan,
    catalog: &str,
    prefix: char,
    names: &[TableReference],
) -> Result<LogicalPlan> {
    let out = plan.transform_up_with_subqueries(|node| {
        let LogicalPlan::TableScan(scan) = &node else {
            return Ok(Transformed::yes(node.recompute_schema()?));
        };
        if scan.table_name.catalog() != Some(catalog) {
            return Ok(Transformed::no(node));
        }
        let index: usize = scan
            .table_name
            .table()
            .strip_prefix(prefix)
            .and_then(|n| n.parse().ok())
            .filter(|i| *i < names.len())
            .ok_or_else(|| {
                datafusion::error::DataFusionError::Plan("an unknown per-statement table".into())
            })?;
        let LogicalPlan::TableScan(scan) = node else {
            unreachable!()
        };
        let restored = TableScanBuilder::new(names[index].clone(), scan.source)
            .with_projection(scan.projection)
            .with_filters(scan.filters)
            .with_fetch(scan.fetch)
            .with_skip(scan.skip)
            .build()?;
        Ok(Transformed::yes(LogicalPlan::TableScan(restored)))
    });
    out.map(|t| t.data).map_err(super::engine_error)
}
