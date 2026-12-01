//! The policy-injection hook: row filters and column masks keyed by the
//! active role, applied to every table scan before optimization.
//!
//! The Nova policy engine implements [`PolicyProvider`] against the Nova
//! policy store (row access and masking policies of ADR-002, compiled from
//! their `CASE` on `CURRENT_ROLE()`). The planner applies what it returns:
//!
//! - a row filter becomes a `Filter` directly over the scan;
//! - a column mask replaces the column in a `Projection` over the scan, cast
//!   to the column's type so the plan above keeps its schema.
//!
//! The hook fails closed: a provider error, a missing active role or a
//! policy that cannot be applied fails the query.

use std::fmt::Debug;
use std::sync::Arc;

use datafusion::common::tree_node::Transformed;
use datafusion::common::{Column, Result as DfResult, TableReference, exec_err};
use datafusion::logical_expr::{Cast, Expr, Filter, LogicalPlan, Projection};

use crate::error::{ErrorCode, NovaError, Result};

use super::semantics::nova;

/// What a role may see of one table.
#[derive(Debug, Clone, Default)]
pub struct TablePolicy {
    /// Rows the role may read; rows where it is not `TRUE` are removed.
    pub row_filter: Option<Expr>,
    /// `(column, expression)`: the value the role reads in place of the
    /// column. The expression may read any column of the table.
    pub column_masks: Vec<(String, Expr)>,
}

impl TablePolicy {
    pub fn is_empty(&self) -> bool {
        self.row_filter.is_none() && self.column_masks.is_empty()
    }
}

/// The Nova privilege and policy store as the planner sees it.
/// Implemented by the Nova policy engine; errors fail the statement.
pub trait PolicyProvider: Send + Sync + Debug {
    /// The policies for a table under the active role.
    fn table_policy(&self, table: &TableReference, role: &str) -> Result<TablePolicy>;

    /// Whether `user` may activate `role`: granted directly or through the
    /// role hierarchy. `false` for a role that does not exist.
    fn may_activate(&self, user: &str, role: &str) -> Result<bool>;

    /// The revision of the store the answers come from; it changes with
    /// every grant, revoke and policy change.
    fn revision(&self) -> Result<String>;

    /// Whether `role` holds `privilege` on `object`, for DDL
    /// (grammar/governance.md). `CREATE` is asked on a schema; `ALTER`,
    /// `DROP` and `OWNERSHIP` on the object itself, and `OWNERSHIP` also
    /// allows `ALTER` and `DROP`. Unlike reads, it has no answer for every
    /// table: a provider that does not implement it denies all DDL.
    fn may(&self, role: &str, privilege: Privilege, object: &Securable) -> Result<bool> {
        let _ = (role, privilege, object);
        Ok(false)
    }
}

/// A privilege DDL needs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Privilege {
    Create,
    Alter,
    Drop,
    /// Run maintenance on a table (grammar/maintenance.md).
    Operate,
    Ownership,
}

impl Privilege {
    pub fn as_str(self) -> &'static str {
        match self {
            Privilege::Create => "CREATE",
            Privilege::Alter => "ALTER",
            Privilege::Drop => "DROP",
            Privilege::Operate => "OPERATE",
            Privilege::Ownership => "OWNERSHIP",
        }
    }
}

/// What a privilege is held on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Securable {
    /// `database.schema`.
    Schema { database: String, schema: String },
    /// A table by its full name.
    Table(TableReference),
}

impl std::fmt::Display for Securable {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Securable::Schema { database, schema } => write!(f, "schema {database}.{schema}"),
            Securable::Table(t) => write!(f, "table {t}"),
        }
    }
}

fn refused(table: &TableReference) -> NovaError {
    NovaError::new(
        ErrorCode::PermissionDenied,
        format!("the access policy for table {table} cannot be applied"),
    )
}

/// Wraps each table scan in the plan with its policy. The provider is asked
/// with the table's full `database.schema.table` name, resolved against the
/// session's current database and schema, so a name written `t` or `s.t`
/// cannot stand for another table.
pub(crate) fn apply(
    plan: LogicalPlan,
    provider: &dyn PolicyProvider,
    role: &str,
    current: (&str, &str),
) -> Result<LogicalPlan> {
    apply_noting(plan, provider, role, current, &mut vec![])
}

/// [`apply`], also noting each table whose policy is not empty, by its
/// full name, once.
pub(crate) fn apply_noting(
    plan: LogicalPlan,
    provider: &dyn PolicyProvider,
    role: &str,
    current: (&str, &str),
    governed: &mut Vec<String>,
) -> Result<LogicalPlan> {
    let mut error: Option<NovaError> = None;
    let out = plan.transform_up_with_subqueries(|node| {
        let LogicalPlan::TableScan(scan) = &node else {
            // A parent sees the masked columns' nullability.
            return Ok(Transformed::yes(node.recompute_schema()?));
        };
        // An information_schema view holds only the role's own rows.
        if let Ok(p) = datafusion::datasource::source_as_provider(&scan.source)
            && super::discovery::Information::is(p.as_ref())
        {
            return Ok(Transformed::no(node));
        }
        let resolved = scan.table_name.clone().resolve(current.0, current.1);
        let table = TableReference::full(resolved.catalog, resolved.schema, resolved.table);
        let policy = match provider.table_policy(&table, role) {
            Ok(p) => p,
            Err(e) => {
                error = Some(e.clone());
                return Err(nova(e));
            }
        };
        if policy.is_empty() {
            return Ok(Transformed::no(node));
        }
        let name = table.to_string();
        if !governed.contains(&name) {
            governed.push(name);
        }
        match wrap(node, policy) {
            Ok(p) => Ok(Transformed::yes(p)),
            Err(_) => {
                let e = refused(&table);
                error = Some(e.clone());
                Err(nova(e))
            }
        }
    });
    match (out, error) {
        (Ok(t), _) => Ok(t.data),
        (Err(_), Some(e)) => Err(e),
        (Err(e), None) => Err(super::engine_error(e)),
    }
}

fn wrap(scan: LogicalPlan, policy: TablePolicy) -> DfResult<LogicalPlan> {
    let schema = scan.schema().clone();
    for (name, _) in &policy.column_masks {
        if schema.fields().iter().all(|f| f.name() != name) {
            return exec_err!("mask for a missing column");
        }
    }
    let mut plan = scan;
    if let Some(filter) = policy.row_filter {
        plan = LogicalPlan::Filter(Filter::try_new(filter, Arc::new(plan))?);
    }
    if !policy.column_masks.is_empty() {
        let exprs = schema
            .iter()
            .map(|(qualifier, field)| {
                let name = field.name();
                match policy.column_masks.iter().find(|(c, _)| c == name) {
                    Some((_, mask)) => {
                        Expr::Cast(Cast::new(Box::new(mask.clone()), field.data_type().clone()))
                            .alias_qualified(qualifier.cloned(), name)
                    }
                    None => Expr::Column(Column::new(qualifier.cloned(), name)),
                }
            })
            .collect();
        plan = LogicalPlan::Projection(Projection::try_new(exprs, Arc::new(plan))?);
    }
    Ok(plan)
}
