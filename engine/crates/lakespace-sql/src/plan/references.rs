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

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use datafusion::common::tree_node::TreeNodeRecursion;
use datafusion::logical_expr::LogicalPlan;
use datafusion::optimizer::optimize_projections::OptimizeProjections;
use datafusion::optimizer::{Optimizer, OptimizerContext, OptimizerRule};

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
        Ok(tables
            .into_iter()
            .map(|(table, columns)| TableColumns {
                table,
                columns: columns.into_iter().collect(),
            })
            .collect())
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
