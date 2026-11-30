//! The policy engine as the planner's [`PolicyProvider`].
//!
//! [`NovaPolicy::compile`] turns each row access and masking policy into
//! DataFusion expressions once, at load, through the Nova planner, so a
//! policy uses exactly the functions and types a query does (`MASK_HASH`,
//! `MASK_SHAPE`, `MASK_YEAR`, Nova's strict comparisons). Each `CASE` branch
//! is compiled separately: Nova sessions have exactly one active role, so the
//! branch a role reads is known before the query runs. The first branch
//! naming the role applies; a role no branch names reads the `ELSE` branch.
//!
//! A policy that does not compile refuses the whole load. At query time the
//! planner asks for a table's policy under the active role; a role without
//! `USAGE` on the database and schema and `SELECT` on the table is refused.

use std::collections::BTreeMap;
use std::fmt;

use datafusion::common::tree_node::{Transformed, TreeNode};
use datafusion::common::{Column, TableReference};
use datafusion::logical_expr::{Expr, LogicalPlan};
use nova_sql::ast::CreatePolicy;
use nova_sql::error::{ErrorCode, NovaError, Result};
use nova_sql::plan::NovaSession;
use nova_sql::plan::policy::{PolicyProvider, TablePolicy};
use nova_sql::{ValidationContext, validate};

use crate::store::{Binding, Governance, Policy, TableName};

/// The subquery alias the compiled policy reads its parameters from.
const PARAMS: &str = "nova$policy";

/// One policy as bound to one table: the expression each role reads.
/// `None` is the identity: no filter for a row policy, the column itself
/// for a mask.
#[derive(Clone, Default)]
struct Compiled {
    by_role: BTreeMap<String, Option<Expr>>,
    otherwise: Option<Expr>,
}

impl Compiled {
    fn for_role(&self, role: &str) -> Option<&Expr> {
        match self.by_role.get(role) {
            Some(branch) => branch.as_ref(),
            None => self.otherwise.as_ref(),
        }
    }
}

/// The loaded governance state with every policy compiled.
pub struct NovaPolicy {
    governance: Governance,
    rows: BTreeMap<TableName, Compiled>,
    masks: BTreeMap<TableName, Vec<(String, Compiled)>>,
}

impl fmt::Debug for NovaPolicy {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("NovaPolicy")
            .field("revision", &self.governance.revision())
            .finish_non_exhaustive()
    }
}

fn invalid(message: impl Into<String>) -> NovaError {
    NovaError::new(ErrorCode::TypeMismatch, message)
}

fn quoted(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

/// Whether a branch is the identity: `TRUE` for a row policy, the
/// parameter itself for a mask.
fn identity(result: &sqlparser::ast::Expr, mask_param: Option<&str>) -> bool {
    use sqlparser::ast::{Expr as Sql, Value};
    match (result, mask_param) {
        (Sql::Value(v), None) => matches!(v.value, Value::Boolean(true)),
        (Sql::Identifier(id), Some(param)) => {
            let name = match id.quote_style {
                None => id.value.to_lowercase(),
                Some(_) => id.value.clone(),
            };
            name == param
        }
        (Sql::Nested(inner), _) => identity(inner, mask_param),
        _ => false,
    }
}

impl NovaPolicy {
    /// Compiles every policy against the tables `session` can read. The
    /// session plans only; it needs the tables, not a policy provider.
    pub async fn compile(governance: Governance, session: &NovaSession) -> Result<NovaPolicy> {
        let mut rows = BTreeMap::new();
        for (table, binding) in &governance.row_access {
            let policy = &governance.row_policies[&binding.policy];
            rows.insert(
                table.clone(),
                compile_policy(session, table, binding, policy, false).await?,
            );
        }
        let mut masks: BTreeMap<TableName, Vec<(String, Compiled)>> = BTreeMap::new();
        for (table, columns) in &governance.masks {
            for (column, binding) in columns {
                let policy = &governance.masking_policies[&binding.policy];
                let compiled = compile_policy(session, table, binding, policy, true).await?;
                masks
                    .entry(table.clone())
                    .or_default()
                    .push((column.clone(), compiled));
            }
        }
        Ok(NovaPolicy {
            governance,
            rows,
            masks,
        })
    }

    pub fn governance(&self) -> &Governance {
        &self.governance
    }
}

async fn compile_policy(
    session: &NovaSession,
    table: &TableName,
    binding: &Binding,
    policy: &Policy,
    mask: bool,
) -> Result<Compiled> {
    let body: &CreatePolicy = &policy.body;
    let params: Vec<String> = body
        .params
        .iter()
        .map(|(id, _)| match id.quote_style {
            None => id.value.to_lowercase(),
            Some(_) => id.value.clone(),
        })
        .collect();
    let mask_param = mask.then(|| params[0].as_str());
    let source = body
        .params
        .iter()
        .zip(&params)
        .zip(&binding.columns)
        .map(|(((_, kind), param), column)| {
            format!("CAST({} AS {kind}) AS {}", quoted(column), quoted(param))
        })
        .collect::<Vec<_>>()
        .join(", ");
    let from = format!(
        "{}.{}.{}",
        quoted(&table.0),
        quoted(&table.1),
        quoted(&table.2)
    );
    let compile = |result: sqlparser::ast::Expr| {
        let sql = format!(
            "SELECT {result} FROM (SELECT {source} FROM {from}) AS {}",
            quoted(PARAMS)
        );
        let name = policy.name.clone();
        async move {
            if identity(&result, mask_param) {
                return Ok(None);
            }
            let refused = |e: NovaError| {
                invalid(format!(
                    "policy {name} does not compile on table {}.{}.{}: {}",
                    table.0, table.1, table.2, e.message
                ))
            };
            let mut parsed = nova_sql::parse(&sql).map_err(refused)?;
            let statement = parsed.pop().ok_or_else(|| refused(invalid("empty")))?;
            validate(&statement, &ValidationContext::default()).map_err(refused)?;
            let plan = session.plan(&statement).await.map_err(refused)?;
            lift(&plan, !mask)
                .map(Some)
                .map_err(|m| refused(invalid(m)))
        }
    };
    let mut compiled = Compiled {
        otherwise: compile(body.otherwise.clone()).await?,
        ..Compiled::default()
    };
    for branch in &body.branches {
        let expr = compile(branch.result.clone()).await?;
        for role in &branch.roles {
            let role = match role.quote_style {
                None => role.value.to_lowercase(),
                Some(_) => role.value.clone(),
            };
            // The first branch that names a role is the one it reads.
            compiled.by_role.entry(role).or_insert_with(|| expr.clone());
        }
    }
    Ok(compiled)
}

/// The policy's expression over the table's own columns, from the plan of
/// `SELECT <expr> FROM (SELECT CAST(col AS type) AS param ...) AS nova$policy`.
/// Column references are left unqualified, so the expression applies over
/// the scan whatever name the query wrote the table with.
fn lift(plan: &LogicalPlan, boolean: bool) -> std::result::Result<Expr, String> {
    let unexpected = || "the policy plan has an unexpected shape".to_owned();
    let LogicalPlan::Projection(outer) = plan else {
        return Err(unexpected());
    };
    let [expr] = outer.expr.as_slice() else {
        return Err(unexpected());
    };
    if boolean
        && outer.schema.field(0).data_type() != &datafusion::arrow::datatypes::DataType::Boolean
    {
        return Err("a row access policy must return a BOOLEAN".to_owned());
    }
    let LogicalPlan::SubqueryAlias(alias) = outer.input.as_ref() else {
        return Err(unexpected());
    };
    let LogicalPlan::Projection(inner) = alias.input.as_ref() else {
        return Err(unexpected());
    };
    let mut params: BTreeMap<String, Expr> = BTreeMap::new();
    for item in &inner.expr {
        let Expr::Alias(a) = item else {
            return Err(unexpected());
        };
        params.insert(a.name.clone(), unqualified(a.expr.as_ref().clone())?);
    }
    let lifted = expr
        .clone()
        .unalias()
        .transform_up(|e| match e {
            Expr::Column(c) => match params.get(&c.name) {
                Some(value) if c.relation.as_ref().is_none_or(|r| r.table() == PARAMS) => {
                    Ok(Transformed::yes(value.clone()))
                }
                _ => datafusion::common::plan_err!("the policy reads a column it does not bind"),
            },
            other => Ok(Transformed::no(other)),
        })
        .map_err(|_| "the policy reads a column it does not bind".to_owned())?;
    Ok(lifted.data)
}

fn unqualified(expr: Expr) -> std::result::Result<Expr, String> {
    expr.transform_up(|e| match e {
        Expr::Column(c) => Ok(Transformed::yes(Expr::Column(Column::new_unqualified(
            c.name,
        )))),
        other => Ok(Transformed::no(other)),
    })
    .map(|t| t.data)
    .map_err(|_| "the policy plan has an unexpected shape".to_owned())
}

fn full_name(table: &TableReference) -> Option<TableName> {
    match table {
        TableReference::Full {
            catalog,
            schema,
            table,
        } => Some((catalog.to_string(), schema.to_string(), table.to_string())),
        _ => None,
    }
}

impl PolicyProvider for NovaPolicy {
    fn table_policy(&self, table: &TableReference, role: &str) -> Result<TablePolicy> {
        let denied = || {
            NovaError::new(
                ErrorCode::PermissionDenied,
                format!("role {role} cannot read table {table}"),
            )
            .with_hint("use a role that is granted the table")
        };
        let name = full_name(table).ok_or_else(denied)?;
        if !self.governance.may_read(role, &name) {
            return Err(denied());
        }
        let row_filter = self.rows.get(&name).and_then(|c| c.for_role(role)).cloned();
        let column_masks = self
            .masks
            .get(&name)
            .into_iter()
            .flatten()
            .filter_map(|(column, c)| c.for_role(role).map(|e| (column.clone(), e.clone())))
            .collect();
        Ok(TablePolicy {
            row_filter,
            column_masks,
        })
    }

    fn may_activate(&self, user: &str, role: &str) -> Result<bool> {
        Ok(self.governance.may_activate(user, role))
    }

    fn revision(&self) -> Result<String> {
        Ok(self.governance.revision().to_owned())
    }
}
