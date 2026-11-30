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

use arrow::datatypes::DataType;
use datafusion::common::tree_node::Transformed;
use datafusion::common::{Column, Result as DfResult, ScalarValue, TableReference, exec_err};
use datafusion::logical_expr::{
    Cast, ColumnarValue, Expr, Filter, LogicalPlan, Projection, ScalarFunctionArgs, ScalarUDF,
    ScalarUDFImpl, Signature, Volatility,
};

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

/// Resolves the policies for a table under the active role. Implemented by
/// the Nova policy engine; errors fail the query.
pub trait PolicyProvider: Send + Sync + Debug {
    fn table_policy(&self, table: &TableReference, role: &str) -> Result<TablePolicy>;
}

fn refused(table: &TableReference) -> NovaError {
    NovaError::new(
        ErrorCode::PermissionDenied,
        format!("the access policy for table {table} cannot be applied"),
    )
}

/// Wraps each table scan in the plan with its policy.
pub(crate) fn apply(
    plan: LogicalPlan,
    provider: &dyn PolicyProvider,
    role: &str,
) -> Result<LogicalPlan> {
    let mut error: Option<NovaError> = None;
    let out = plan.transform_up_with_subqueries(|node| {
        let LogicalPlan::TableScan(scan) = &node else {
            // A parent sees the masked columns' nullability.
            return Ok(Transformed::yes(node.recompute_schema()?));
        };
        let table = scan.table_name.clone();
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

/// `CURRENT_ROLE()`: the session's active role, fixed for the statement.
#[derive(Debug, PartialEq, Eq, Hash)]
struct CurrentRole {
    role: Option<String>,
    signature: Signature,
}

pub(crate) fn current_role(role: Option<String>) -> ScalarUDF {
    ScalarUDF::new_from_impl(CurrentRole {
        role,
        signature: Signature::nullary(Volatility::Stable),
    })
}

impl ScalarUDFImpl for CurrentRole {
    fn name(&self) -> &str {
        "current_role"
    }

    fn signature(&self) -> &Signature {
        &self.signature
    }

    fn return_type(&self, _arg_types: &[DataType]) -> DfResult<DataType> {
        Ok(DataType::Utf8)
    }

    fn invoke_with_args(&self, args: ScalarFunctionArgs) -> DfResult<ColumnarValue> {
        let Some(role) = &self.role else {
            return Err(nova(NovaError::new(
                ErrorCode::PermissionDenied,
                "the session has no active role",
            )));
        };
        let _ = args;
        Ok(ColumnarValue::Scalar(ScalarValue::Utf8(Some(role.clone()))))
    }
}
