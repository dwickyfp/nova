//! The columns of each table a query uses (W5 R11): what an agent's bound
//! table query is checked against, with every column reference in any clause
//! resolved to its table by the planner instead of matched by name.
//!
//! [`LakeSpaceSession::column_references`] plans the query as the active
//! role, authorizes it as a run would, and reports, per table it reads, the
//! columns the plan needs from that table: in the select list, a filter, a
//! join, a grouping, an ordering or a subquery, `*` expanded. It is read
//! from the plan before the role's row access and masking policies apply, so
//! a policy's own columns are never reported.
//!
//! It fails closed. A query the role may not run is refused as a run would
//! be. A query over a view is refused, since its expansion would name the
//! objects the view reads; so is a query over a stage. A table read where
//! the planner could not narrow the columns (a scan the projection pass did
//! not reach) is reported with every column, never fewer than it uses.
//!
//! [`LakeSpaceSession::query_uses`] also reports the functions the query
//! calls: every scalar, aggregate and window function in the plan, in any
//! clause or subquery, by its canonical name (an alias names the function it
//! stands for), and `unnest`. Like the columns they come from the plan before
//! policies apply, so a mask's own functions are never reported; unlike the
//! columns they are read before narrowing, so a call whose result is unused
//! still counts. They fail closed on their own: a table function in `FROM`,
//! or a plan node the engine adds (such as an `ASOF JOIN`'s), whose calls
//! the walk cannot be sure to see, gives an error instead of a list.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use std::ops::ControlFlow;

use datafusion::common::tree_node::{TreeNode, TreeNodeRecursion};
use datafusion::logical_expr::{Expr, LogicalPlan, WindowFunctionDefinition};
use datafusion::optimizer::optimize_projections::OptimizeProjections;
use datafusion::optimizer::{Optimizer, OptimizerContext, OptimizerRule};
use sqlparser::ast::{TableFactor, Visit, Visitor};

use super::LakeSpaceSession;
use super::Parameters;
use super::views::{source_id, table_names};
use crate::ast::{ParsedStatement, Statement};
use crate::error::{ErrorCode, LakeSpaceError, Result};

/// One table a query reads and the columns of it the query uses.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TableColumns {
    /// The table's full name: database, schema and table.
    pub table: String,
    /// Its columns the query uses, sorted.
    pub columns: Vec<String>,
}

/// What a query uses: the columns of each table it reads, and the functions
/// it calls, or why they cannot be told.
#[derive(Debug)]
pub struct QueryUses {
    pub tables: Vec<TableColumns>,
    /// Canonical names, sorted and once each.
    pub functions: Result<Vec<String>>,
}

fn unsupported(what: &str) -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::FeatureUnsupported,
        format!("column references are not reported for a query over {what}"),
    )
}

impl LakeSpaceSession {
    /// The columns of each table `stmt` uses, as the active role; see the
    /// module documentation.
    pub async fn column_references(
        &self,
        stmt: &ParsedStatement,
        params: &Parameters,
    ) -> Result<Vec<TableColumns>> {
        Ok(self.query_uses(stmt, params).await?.tables)
    }

    /// The columns of each table `stmt` uses and the functions it calls, as
    /// the active role; see the module documentation.
    pub async fn query_uses(
        &self,
        stmt: &ParsedStatement,
        params: &Parameters,
    ) -> Result<QueryUses> {
        let Statement::Query(query) = &stmt.statement else {
            return Err(unsupported("anything but one query"));
        };
        if !stmt.stage_reads.is_empty() {
            return Err(unsupported("a stage").at(stmt.position));
        }
        if let Some(hook) = self.table_ddl.clone() {
            for written in table_names(query) {
                if source_id(&written).is_some() {
                    continue;
                }
                let Ok(reference) = self.full_name(&written) else {
                    continue;
                };
                if hook.view(&reference).await?.is_some() {
                    return Err(unsupported("a view").at(stmt.position));
                }
            }
        }
        let plan = self.plan_ungoverned(stmt, params).await?;
        // Authorized as a run: a refusal reads the same.
        self.guard_materialized_plan(plan.clone()).await?;
        let functions = if reads_table_function(query) {
            Err(unsupported_functions("a table function").at(stmt.position))
        } else {
            functions_called(&plan).map_err(|e| e.at(stmt.position))
        };
        let narrowed = narrow(plan);
        // Full names, in the session's current database and schema as the
        // planner resolved them.
        let (database, schema) = self.current();
        let mut tables: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
        narrowed
            .apply_with_subqueries(|node| {
                if let LogicalPlan::TableScan(scan) = node {
                    tables
                        .entry(
                            scan.table_name
                                .clone()
                                .resolve(&database, &schema)
                                .to_string(),
                        )
                        .or_default()
                        .extend(
                            scan.projected_schema
                                .fields()
                                .iter()
                                .map(|f| f.name().clone()),
                        );
                }
                Ok(TreeNodeRecursion::Continue)
            })
            .map_err(|e| {
                LakeSpaceError::new(ErrorCode::Internal, format!("cannot read the plan: {e}"))
            })?;
        Ok(QueryUses {
            tables: tables
                .into_iter()
                .map(|(table, columns)| TableColumns {
                    table,
                    columns: columns.into_iter().collect(),
                })
                .collect(),
            functions,
        })
    }
}

fn unsupported_functions(what: &str) -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::FeatureUnsupported,
        format!("the functions are not reported for a query with {what}"),
    )
}

/// Whether `query` reads anything in `FROM` but a named table without
/// arguments, a subquery or a nested join.
fn reads_table_function(query: &sqlparser::ast::Query) -> bool {
    struct Factors;
    impl Visitor for Factors {
        type Break = ();
        fn pre_visit_table_factor(&mut self, t: &TableFactor) -> ControlFlow<()> {
            match t {
                TableFactor::Table { args: None, .. }
                | TableFactor::Derived { .. }
                | TableFactor::NestedJoin { .. } => ControlFlow::Continue(()),
                _ => ControlFlow::Break(()),
            }
        }
    }
    query.visit(&mut Factors).is_break()
}

/// Every function `plan` calls, in any node or subquery.
fn functions_called(plan: &LogicalPlan) -> Result<Vec<String>> {
    let mut names = BTreeSet::new();
    let mut added = None;
    plan.apply_with_subqueries(|node| {
        match node {
            LogicalPlan::Extension(e) => {
                added = Some(e.node.name().to_owned());
                return Ok(TreeNodeRecursion::Stop);
            }
            LogicalPlan::Unnest(_) => {
                names.insert("unnest".to_owned());
            }
            _ => {}
        }
        node.apply_expressions(|expr| {
            expr.apply(|e| {
                match e {
                    Expr::ScalarFunction(f) => {
                        names.insert(f.func.name().to_owned());
                    }
                    Expr::AggregateFunction(f) => {
                        names.insert(f.func.name().to_owned());
                    }
                    Expr::WindowFunction(w) => {
                        names.insert(match &w.fun {
                            WindowFunctionDefinition::AggregateUDF(f) => f.name().to_owned(),
                            WindowFunctionDefinition::WindowUDF(f) => f.name().to_owned(),
                        });
                    }
                    _ => {}
                }
                Ok(TreeNodeRecursion::Continue)
            })
        })
    })
    .map_err(|e| LakeSpaceError::new(ErrorCode::Internal, format!("cannot read the plan: {e}")))?;
    match added {
        Some(node) => Err(unsupported_functions(&format!("the engine's {node} step"))),
        None => Ok(names.into_iter().collect()),
    }
}

/// `plan` with each scan narrowed to the columns used above it. A pass that
/// fails leaves the plan, and so every column, as it was.
fn narrow(plan: LogicalPlan) -> LogicalPlan {
    let rules: Vec<Arc<dyn OptimizerRule + Send + Sync>> =
        vec![Arc::new(OptimizeProjections::new())];
    let context = OptimizerContext::new();
    Optimizer::with_rules(rules)
        .optimize(plan.clone(), &context, |_, _| {})
        .unwrap_or(plan)
}
