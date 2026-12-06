//! Admission for an Autopilot job bound to one database.

use std::ops::ControlFlow;

use datafusion::common::tree_node::TreeNodeRecursion;
use datafusion::logical_expr::LogicalPlan;
use sqlparser::ast::{Expr, TableFactor, Visit, Visitor};

use super::{LakeSpaceSession, engine_error};
use crate::analyze::analyze_parsed;
use crate::ast::{ObjectKind, ParsedStatement, PropertyChange, Statement};
use crate::error::{ErrorCode, LakeSpaceError, Result};

fn denied() -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::PermissionDenied,
        "Autopilot sandbox scope refused",
    )
}

fn trigger_check_denied() -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::PermissionDenied,
        "a task's stream trigger check may only run SHOW STREAMS",
    )
}

// These are the scalar and aggregate calls admitted for Autopilot replay.
// Table functions and catalog UDFs can introduce objects after name analysis.
struct ReplayCalls;

impl Visitor for ReplayCalls {
    type Break = ();

    fn pre_visit_table_factor(&mut self, table: &TableFactor) -> ControlFlow<()> {
        match table {
            TableFactor::Table {
                args: None,
                version: None,
                ..
            }
            | TableFactor::Derived { .. }
            | TableFactor::NestedJoin { .. } => ControlFlow::Continue(()),
            _ => ControlFlow::Break(()),
        }
    }

    fn pre_visit_expr(&mut self, expr: &Expr) -> ControlFlow<()> {
        if let Expr::Function(f) = expr
            && !matches!(
                f.name.to_string().to_ascii_lowercase().as_str(),
                "abs"
                    | "ceil"
                    | "floor"
                    | "round"
                    | "coalesce"
                    | "ifnull"
                    | "nullif"
                    | "date_trunc"
                    | "date_format"
                    | "year"
                    | "month"
                    | "day"
                    | "hour"
                    | "lower"
                    | "upper"
                    | "length"
                    | "substring"
                    | "concat"
                    | "sum"
                    | "count"
                    | "avg"
                    | "min"
                    | "max"
            )
        {
            return ControlFlow::Break(());
        }
        ControlFlow::Continue(())
    }
}

impl LakeSpaceSession {
    pub async fn sandbox_roles(
        &self,
        user: &str,
        role: &str,
        database: &str,
    ) -> Result<Vec<String>> {
        let policy = self.policy.as_ref().ok_or_else(denied)?;
        if !policy.may_activate(user, role)? || self.ctx.catalog(database).is_none() {
            return Err(denied());
        }
        let roles = policy.sandbox_roles(role, database)?.ok_or_else(denied)?;
        if let Some(owners) = policy.owners()
            && !owners.only_owns_in(&roles, database).await?
        {
            return Err(denied());
        }
        let held = |owner: Option<&String>| owner.is_some_and(|r| roles.contains(r));
        if let Some(connections) = &self.connections
            && connections
                .connections(None)
                .await?
                .iter()
                .any(|c| held(c.owner_role.as_ref()))
        {
            return Err(denied());
        }
        for other in self
            .ctx
            .catalog_names()
            .into_iter()
            .filter(|db| db != database)
        {
            if let Some(stages) = &self.stages
                && stages
                    .stages(&other, None)
                    .await?
                    .iter()
                    .any(|s| held(s.owner_role.as_ref()))
            {
                return Err(denied());
            }
            if let Some(functions) = &self.functions
                && functions
                    .functions(&other, None)
                    .await?
                    .iter()
                    .any(|f| held(f.owner_role.as_ref()))
            {
                return Err(denied());
            }
        }
        Ok(roles)
    }

    pub fn confine_sandbox(&mut self, database: String) -> Result<()> {
        self.use_schema(&database, "public")?;
        self.sandbox_database = Some(database);
        self.fix_role();
        Ok(())
    }

    /// Confines the session to a task's stream trigger check: the scheduler
    /// reads `SHOW STREAMS` as the task's owner and nothing else. Every other
    /// statement, and the catalog listing, is refused.
    pub fn confine_stream_trigger_check(&mut self) {
        self.stream_trigger_check = true;
        self.fix_role();
    }

    /// Whether the session only checks a task's stream trigger.
    pub fn is_stream_trigger_check(&self) -> bool {
        self.stream_trigger_check
    }

    pub(super) fn check_stream_trigger_listing(&self) -> Result<()> {
        if self.stream_trigger_check {
            return Err(trigger_check_denied());
        }
        Ok(())
    }

    /// Refuses a statement outside the session's stream trigger check,
    /// Feature View build scope or Autopilot sandbox.
    pub fn check_sandbox_statement(&self, statement: &ParsedStatement) -> Result<()> {
        if self.stream_trigger_check {
            return match &statement.statement {
                Statement::Show(show) if show.kind == ["STREAMS"] => Ok(()),
                _ => Err(trigger_check_denied()),
            };
        }
        self.check_feature_view_statement(statement)?;
        let Some(database) = &self.sandbox_database else {
            return Ok(());
        };
        let permitted = match &statement.statement {
            Statement::Query(q) => q.visit(&mut ReplayCalls).is_continue(),
            Statement::Dml(dml) => dml.visit(&mut ReplayCalls).is_continue(),
            Statement::InsertByName { source, .. } => source.visit(&mut ReplayCalls).is_continue(),
            Statement::Begin | Statement::Commit | Statement::Rollback => true,
            Statement::Explain(explain) => {
                matches!(&explain.statement, Statement::Query(q) if q.visit(&mut ReplayCalls).is_continue())
            }
            Statement::Use(crate::ast::Use::Database(_)) => true,
            Statement::AlterSession(PropertyChange::Set(properties)) => {
                properties.iter().all(|p| p.key == "TIMEZONE")
            }
            _ => false,
        };
        let (db, schema) = self.current();
        let analysis = analyze_parsed(statement, &db, &schema);
        if !permitted
            || db != *database
            || !statement.stage_reads.is_empty()
            || !analysis.parameters.named.is_empty()
            || analysis.objects.iter().any(|object| {
                object.name.first() != Some(database)
                    || !matches!(
                        object.kind,
                        None | Some(ObjectKind::Table | ObjectKind::View | ObjectKind::Database)
                    )
                    || object
                        .name
                        .get(1)
                        .is_some_and(|s| s.eq_ignore_ascii_case("information_schema"))
            })
        {
            return Err(denied());
        }
        Ok(())
    }

    pub(super) fn check_sandbox_plan(&self, plan: &LogicalPlan) -> Result<()> {
        let Some(database) = &self.sandbox_database else {
            return Ok(());
        };
        let mut allowed = true;
        let (_, schema) = self.current();
        plan.apply_with_subqueries(|node| {
            if let LogicalPlan::TableScan(scan) = node {
                let name = scan
                    .table_name
                    .clone()
                    .resolve(database.as_str(), schema.as_str());
                if name.catalog.as_ref() != database
                    || name.schema.eq_ignore_ascii_case("information_schema")
                {
                    allowed = false;
                    return Ok(TreeNodeRecursion::Stop);
                }
            }
            Ok(TreeNodeRecursion::Continue)
        })
        .map_err(engine_error)?;
        if !allowed {
            return Err(denied());
        }
        Ok(())
    }
}
