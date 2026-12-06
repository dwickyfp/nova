//! The policy engine as the planner's [`PolicyProvider`].
//!
//! [`LakeSpacePolicy::compile`] turns each row access and masking policy into
//! DataFusion expressions once, at load, through the LakeSpace planner, so a
//! policy uses exactly the functions and types a query does (`MASK_HASH`,
//! `MASK_SHAPE`, `MASK_YEAR`, LakeSpace's strict comparisons). Each `CASE` branch
//! is compiled separately, and the branches a query reads are chosen when it
//! is planned, from the active role.
//!
//! A role reads the branches that name it or any role it inherits, the same
//! role set that gives it its grants: a role never reads more through
//! inheritance than the role it inherits from. When several branches apply,
//! the most restrictive result wins, deterministically:
//!
//! - a row access policy keeps a row only when every applying branch keeps
//!   it (their conjunction);
//! - a masking policy uses the applying branch that reveals least, in this
//!   order: `NULL`; an expression that does not read the value; `MASK_SHAPE`;
//!   `MASK_YEAR`; `MASK_HASH` (a digest of a low-entropy value can be
//!   reversed by trying every value); any other expression of the value; the
//!   value itself. Between two branches of the same rank, the earlier one.
//!
//! A role set that no branch names reads the `ELSE` branch.
//!
//! A policy that does not compile refuses the whole load. At query time the
//! planner asks for a table's policy under the active role; a role without
//! `USAGE` on the database and schema and `SELECT` on the table is refused.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::sync::Arc;

use datafusion::arrow::datatypes::SchemaRef;
use datafusion::common::tree_node::{Transformed, TreeNode};
use datafusion::common::{Column, TableReference};
use datafusion::logical_expr::{Expr, LogicalPlan};
use lakespace_sql::ast::CreatePolicy;
use lakespace_sql::error::{ErrorCode, LakeSpaceError, Result};
use lakespace_sql::plan::LakeSpaceSession;
use lakespace_sql::plan::policy::{BoundColumn, PolicyProvider, Privilege, Securable, TablePolicy};
use lakespace_sql::{ValidationContext, validate};

use crate::store::{Binding, Governance, Object, Policy, TableName};

/// The subquery alias the compiled policy reads its parameters from.
const PARAMS: &str = "lakespace$policy";

/// One `WHEN` branch of a compiled policy. `expr` is `None` for the
/// identity: no filter for a row policy, the column itself for a mask.
#[derive(Clone)]
struct Branch {
    roles: BTreeSet<String>,
    expr: Option<Expr>,
    /// How much a mask branch reveals; lower is more restrictive.
    rank: Rank,
}

/// Mask branches from the most to the least restrictive.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Rank {
    Null,
    Constant,
    Shape,
    Year,
    Hash,
    Expression,
    Identity,
}

/// One policy as bound to one table: its branches in order, and `ELSE`.
#[derive(Clone)]
struct Compiled {
    branches: Vec<Branch>,
    otherwise: Option<Expr>,
    /// The table columns the policy's parameters read, as compiled.
    bound: Vec<BoundColumn>,
}

impl Compiled {
    fn applying<'a>(&'a self, roles: &'a BTreeSet<String>) -> impl Iterator<Item = &'a Branch> {
        self.branches.iter().filter(|b| !b.roles.is_disjoint(roles))
    }

    /// The row filter for a role set: the conjunction of every branch that
    /// names one of the roles, else `ELSE`. `None` keeps every row.
    fn row_filter(&self, roles: &BTreeSet<String>) -> Option<Expr> {
        let mut applying = self.applying(roles).peekable();
        if applying.peek().is_none() {
            return self.otherwise.clone();
        }
        applying
            .filter_map(|b| b.expr.clone())
            .reduce(|all, next| all.and(next))
    }

    /// The mask for a role set: the most restrictive branch that names one
    /// of the roles, the earlier on a tie, else `ELSE`. `None` is the value.
    fn mask(&self, roles: &BTreeSet<String>) -> Option<Expr> {
        match self.applying(roles).min_by_key(|b| b.rank) {
            Some(branch) => branch.expr.clone(),
            None => self.otherwise.clone(),
        }
    }
}

/// The loaded governance state with every policy compiled.
pub struct LakeSpacePolicy {
    governance: Governance,
    rows: BTreeMap<TableName, Compiled>,
    masks: BTreeMap<TableName, Vec<(String, Compiled)>>,
}

impl fmt::Debug for LakeSpacePolicy {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LakeSpacePolicy")
            .field("revision", &self.governance.revision())
            .finish_non_exhaustive()
    }
}

fn invalid(message: impl Into<String>) -> LakeSpaceError {
    LakeSpaceError::new(ErrorCode::TypeMismatch, message)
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

/// The rank of a compiled mask branch; `expr` is its lifted expression.
fn rank(result: &sqlparser::ast::Expr, param: &str, expr: Option<&Expr>) -> Rank {
    use sqlparser::ast::{Expr as Sql, Value};
    let Some(expr) = expr else {
        return Rank::Identity;
    };
    match result {
        Sql::Nested(inner) => return rank(inner, param, Some(expr)),
        Sql::Value(v) if matches!(v.value, Value::Null) => return Rank::Null,
        _ => {}
    }
    if expr.column_refs().is_empty() {
        return Rank::Constant;
    }
    if let Sql::Function(f) = result
        && let sqlparser::ast::FunctionArguments::List(list) = &f.args
        && let [sqlparser::ast::FunctionArg::Unnamed(sqlparser::ast::FunctionArgExpr::Expr(arg))] =
            list.args.as_slice()
        && identity(arg, Some(param))
    {
        match f.name.to_string().to_uppercase().as_str() {
            "MASK_SHAPE" => return Rank::Shape,
            "MASK_YEAR" => return Rank::Year,
            "MASK_HASH" => return Rank::Hash,
            _ => {}
        }
    }
    Rank::Expression
}

impl LakeSpacePolicy {
    /// Compiles every policy against the tables `session` can read. The
    /// session plans only; it needs the tables, not a policy provider.
    pub async fn compile(
        governance: Governance,
        session: &LakeSpaceSession,
    ) -> Result<LakeSpacePolicy> {
        let mut schemas = BTreeMap::new();
        for table in governance.governed_tables() {
            let reference =
                TableReference::full(table.0.as_str(), table.1.as_str(), table.2.as_str());
            let provider = session
                .context()
                .table_provider(reference)
                .await
                .map_err(|_| {
                    invalid(format!(
                        "policy does not compile on table {}.{}.{}: the table cannot be read",
                        table.0, table.1, table.2
                    ))
                })?;
            schemas.insert(table, provider.schema());
        }
        Self::compile_schemas(governance, &schemas).await
    }

    /// Compiles against metadata supplied by the catalog, including a target with no published rows.
    pub async fn compile_schemas(
        governance: Governance,
        schemas: &BTreeMap<TableName, SchemaRef>,
    ) -> Result<Self> {
        let mut rows = BTreeMap::new();
        for (table, binding) in &governance.row_access {
            let policy = &governance.row_policies[&binding.policy];
            rows.insert(
                table.clone(),
                compile_policy(schemas, table, binding, policy, false).await?,
            );
        }
        let mut masks: BTreeMap<TableName, Vec<(String, Compiled)>> = BTreeMap::new();
        for (table, columns) in &governance.masks {
            for (column, binding) in columns {
                let policy = &governance.masking_policies[&binding.policy];
                let compiled = compile_policy(schemas, table, binding, policy, true).await?;
                masks
                    .entry(table.clone())
                    .or_default()
                    .push((column.clone(), compiled));
            }
        }
        Ok(LakeSpacePolicy {
            governance,
            rows,
            masks,
        })
    }

    pub fn governance(&self) -> &Governance {
        &self.governance
    }

    /// Compiles each table's policies on its own: a table whose policies do
    /// not compile, or whose schema is not in `schemas`, is left out and
    /// returned, so a caller refuses reads of it (fail closed) while the
    /// other tables keep their policies.
    pub async fn compile_each(
        governance: Governance,
        schemas: &BTreeMap<TableName, SchemaRef>,
    ) -> (Self, BTreeMap<TableName, String>) {
        let mut failed = BTreeMap::new();
        let mut rows = BTreeMap::new();
        for (table, binding) in &governance.row_access {
            let policy = &governance.row_policies[&binding.policy];
            match compile_policy(schemas, table, binding, policy, false).await {
                Ok(compiled) => {
                    rows.insert(table.clone(), compiled);
                }
                Err(e) => {
                    failed.insert(table.clone(), e.message);
                }
            }
        }
        let mut masks: BTreeMap<TableName, Vec<(String, Compiled)>> = BTreeMap::new();
        for (table, columns) in &governance.masks {
            for (column, binding) in columns {
                let policy = &governance.masking_policies[&binding.policy];
                match compile_policy(schemas, table, binding, policy, true).await {
                    Ok(compiled) => masks
                        .entry(table.clone())
                        .or_default()
                        .push((column.clone(), compiled)),
                    Err(e) => {
                        failed.entry(table.clone()).or_insert(e.message);
                    }
                }
            }
        }
        for table in failed.keys() {
            rows.remove(table);
            masks.remove(table);
        }
        (
            LakeSpacePolicy {
                governance,
                rows,
                masks,
            },
            failed,
        )
    }

    /// The row filter and masks on `table` for `role` and the roles it
    /// inherits, without asking whether `role` may read it.
    pub fn policies_on(&self, table: &TableName, role: &str) -> TablePolicy {
        self.effective_policy(table.clone(), role)
            .unwrap_or_default()
    }

    /// Whether a row access or masking policy is attached to `table`.
    pub fn has_policies(&self, table: &TableName) -> bool {
        self.rows.contains_key(table) || self.masks.contains_key(table)
    }
}

async fn compile_policy(
    schemas: &BTreeMap<TableName, SchemaRef>,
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
    let schema = schemas.get(table).ok_or_else(|| {
        invalid(format!(
            "policy {} does not compile on table {}.{}.{}: no schema",
            binding.policy, table.0, table.1, table.2
        ))
    })?;
    // Compile over field IDs and types only. Startup has no reader identity or data grant.
    let compiler = LakeSpaceSession::new();
    compiler
        .context()
        .register_table(
            "policy_source",
            Arc::new(datafusion::catalog::empty::EmptyTable::new(schema.clone())),
        )
        .map_err(lakespace_sql::plan::engine_error)?;
    let session = &compiler;
    let compile = |result: sqlparser::ast::Expr| {
        let sql = format!(
            "SELECT {result} FROM (SELECT {source} FROM policy_source) AS {}",
            quoted(PARAMS)
        );
        let name = policy.name.clone();
        async move {
            if identity(&result, mask_param) {
                return Ok(None);
            }
            let refused = |e: LakeSpaceError| {
                invalid(format!(
                    "policy {name} does not compile on table {}.{}.{}: {}",
                    table.0, table.1, table.2, e.message
                ))
            };
            let mut parsed = lakespace_sql::parse(&sql).map_err(refused)?;
            let statement = parsed.pop().ok_or_else(|| refused(invalid("empty")))?;
            validate(&statement, &ValidationContext::default()).map_err(refused)?;
            let plan = session.plan(&statement).await.map_err(refused)?;
            lift(&plan, !mask)
                .map(Some)
                .map_err(|m| refused(invalid(m)))
        }
    };
    let mut compiled = Compiled {
        branches: vec![],
        otherwise: compile(body.otherwise.clone()).await?,
        bound: bound_columns(schema, table, binding)?,
    };
    for branch in &body.branches {
        let expr = compile(branch.result.clone()).await?;
        let roles = branch
            .roles
            .iter()
            .map(|role| match role.quote_style {
                None => role.value.to_lowercase(),
                Some(_) => role.value.clone(),
            })
            .collect();
        let rank = match mask_param {
            Some(param) => rank(&branch.result, param, expr.as_ref()),
            None => Rank::Expression,
        };
        compiled.branches.push(Branch { roles, expr, rank });
    }
    Ok(compiled)
}

/// The columns `binding` reads, with the field IDs the table has now.
fn bound_columns(
    schema: &datafusion::arrow::datatypes::Schema,
    table: &TableName,
    binding: &Binding,
) -> Result<Vec<BoundColumn>> {
    binding
        .columns
        .iter()
        .map(|column| {
            schema
                .field_with_name(column)
                .map(BoundColumn::of)
                .map_err(|_| {
                    invalid(format!(
                        "policy {} does not compile on table {}.{}.{}: it has no column {column}",
                        binding.policy, table.0, table.1, table.2
                    ))
                })
        })
        .collect()
}

/// The policy's expression over the table's own columns, from the plan of
/// `SELECT <expr> FROM (SELECT CAST(col AS type) AS param ...) AS lakespace$policy`.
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

pub fn full_name(table: &TableReference) -> Option<TableName> {
    match table {
        TableReference::Full {
            catalog,
            schema,
            table,
        } => Some((catalog.to_string(), schema.to_string(), table.to_string())),
        _ => None,
    }
}

impl LakeSpacePolicy {
    fn effective_policy(&self, name: TableName, role: &str) -> Result<TablePolicy> {
        // The role and every role it inherits: the set its grants come from.
        let roles = self.governance.closure([role.to_owned()]);
        let mut bound: Vec<BoundColumn> = vec![];
        let mut bind = |columns: &[BoundColumn]| {
            for c in columns {
                if !bound.contains(c) {
                    bound.push(c.clone());
                }
            }
        };
        let row_filter = self.rows.get(&name).and_then(|c| {
            let filter = c.row_filter(&roles);
            if filter.is_some() {
                bind(&c.bound);
            }
            filter
        });
        let column_masks = self
            .masks
            .get(&name)
            .into_iter()
            .flatten()
            .filter_map(|(column, c)| {
                let mask = c.mask(&roles)?;
                bind(&c.bound);
                Some((column.clone(), mask))
            })
            .collect();
        Ok(TablePolicy {
            row_filter,
            column_masks,
            bound,
        })
    }
}

impl PolicyProvider for LakeSpacePolicy {
    fn table_policy(&self, table: &TableReference, role: &str) -> Result<TablePolicy> {
        let denied = || {
            LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                format!("role {role} cannot read table {table}"),
            )
            .with_hint("use a role that is granted the table")
        };
        let name = full_name(table).ok_or_else(denied)?;
        if !self.governance.may_read(role, &name) {
            return Err(denied());
        }
        self.effective_policy(name, role)
    }

    /// The owner reads with `USAGE` on the table's database and schema; the
    /// table's row access and masking policies apply to it.
    fn owner_table_policy(&self, table: &TableReference, role: &str) -> Result<TablePolicy> {
        let denied = || {
            LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                format!("role {role} cannot read table {table}"),
            )
            .with_hint("use a role that is granted USAGE on its database and schema")
        };
        let name = full_name(table).ok_or_else(denied)?;
        let (d, s, _) = &name;
        if !(self
            .governance
            .has_privilege(role, "USAGE", &Object::Database(d.clone()))
            && self
                .governance
                .has_privilege(role, "USAGE", &Object::Schema(d.clone(), s.clone())))
        {
            return Err(denied());
        }
        self.effective_policy(name, role)
    }

    /// A table the role reads by a grant in the policy store, which also
    /// answered for `USAGE` on its database and schema: the table's row
    /// access and masking policies apply to it, through the role and what it
    /// inherits here.
    fn granted_table_policy(&self, table: &TableReference, role: &str) -> Result<TablePolicy> {
        let name = full_name(table).ok_or_else(|| {
            LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                format!("role {role} cannot read table {table}"),
            )
        })?;
        self.effective_policy(name, role)
    }

    fn dynamic_table_policy(&self, table: &TableReference, role: &str) -> Result<TablePolicy> {
        let name = full_name(table).ok_or_else(|| {
            LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                "a dynamic table requires a full name",
            )
        })?;
        if !self
            .governance
            .may_ddl(role, "SELECT", &Object::DynamicTable(name.clone()))
        {
            return Err(LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                "the active role cannot read the dynamic table",
            ));
        }
        self.effective_policy(name, role)
    }

    fn may_activate(&self, user: &str, role: &str) -> Result<bool> {
        Ok(self.governance.may_activate(user, role))
    }

    fn sandbox_roles(&self, role: &str, database: &str) -> Result<Option<Vec<String>>> {
        Ok(self.governance.sandbox_roles(role, database))
    }

    fn revision(&self) -> Result<String> {
        Ok(self.governance.revision().to_owned())
    }

    fn bound_columns(&self, table: &TableReference) -> Result<Vec<String>> {
        let Some(name) = full_name(table) else {
            return Ok(vec![]);
        };
        let mut columns: Vec<String> = self
            .rows
            .get(&name)
            .into_iter()
            .chain(self.masks.get(&name).into_iter().flatten().map(|(_, c)| c))
            .flat_map(|c| c.bound.iter().map(|b| b.name.clone()))
            .collect();
        columns.sort();
        columns.dedup();
        Ok(columns)
    }

    fn may(&self, role: &str, privilege: Privilege, object: &Securable) -> Result<bool> {
        Ok(object_of(object)
            .is_some_and(|object| self.governance.may_ddl(role, privilege.as_str(), &object)))
    }
}

/// The governance object a planner securable names; `None` for an object
/// that is not fully named, which holds nothing.
pub fn object_of(securable: &Securable) -> Option<Object> {
    Some(match securable {
        Securable::Database(database) => Object::Database(database.clone()),
        Securable::Schema { database, schema } => Object::Schema(database.clone(), schema.clone()),
        Securable::DynamicTable(table) => Object::DynamicTable(full_name(table)?),
        Securable::Task(task) => Object::Task(full_name(task)?),
        Securable::Pipe(pipe) => Object::Pipe(full_name(pipe)?),
        Securable::Table(table) => Object::Table(full_name(table)?),
        Securable::Account => Object::Account,
        Securable::Connection(c) => Object::Connection(c.clone()),
        Securable::Stage(stage) => Object::Stage(full_name(stage)?),
        Securable::Function(function) => Object::Function(full_name(function)?),
    })
}
