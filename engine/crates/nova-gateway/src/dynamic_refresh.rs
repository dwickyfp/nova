//! Source snapshot binding for native dynamic-table refresh.
use std::collections::BTreeMap;
use std::sync::Arc;

use datafusion::catalog::TableProvider;
use datafusion::common::tree_node::{Transformed, TreeNode};
use datafusion::common::{DataFusionError, TableReference};
use datafusion::datasource::{provider_as_source, source_as_provider};
use datafusion::logical_expr::{Expr, LogicalPlan, Volatility};
use nova_sql::error::{ErrorCode, NovaError, Result};
use nova_sql::plan::NovaSession;
use serde::{Deserialize, Serialize};

use crate::iceberg_source::pin_iceberg_provider;

/// Only stable identities go in the refresh receipt. Storage locations and
/// executor bindings remain inside the authorized plan.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SourceSnapshot {
    pub object_id: String,
    pub policy_digest: String,
    pub table_uuid: String,
    pub snapshot_id: Option<i64>,
    pub schema_id: i32,
}

pub(crate) fn unverifiable() -> NovaError {
    NovaError::new(
        ErrorCode::PermissionDenied,
        "the dynamic table's snapshot provenance could not be verified",
    )
}

pub struct BoundSource {
    pub object_id: String,
    pub table_uuid: String,
    pub dynamic: bool,
}

pub struct PreparedRefresh {
    pub plan: LogicalPlan,
    pub context: (String, String, String),
    pub sources: BTreeMap<String, SourceSnapshot>,
}

/// Plans the defining query under the execution role and freezes each scan.
/// A self-join must read the same snapshot on every occurrence of its source.
pub async fn prepare(
    session: &NovaSession,
    sql: &str,
    expected: &BTreeMap<TableReference, BoundSource>,
) -> Result<PreparedRefresh> {
    let context = session.refresh_context()?;
    let parsed = nova_sql::NovaParser::new().parse_one(sql)?;
    let plan = session.plan(&parsed).await?;
    let partitions = session.context().state().config().target_partitions();
    let mut sources = BTreeMap::new();
    let plan = plan
        .transform_up_with_subqueries(|node| {
            for expr in node.expressions() {
                if expr.exists(|expr| {
                    Ok(match expr {
                        Expr::ScalarFunction(f) => {
                            f.func.signature().volatility != Volatility::Immutable
                                || nova_sql::functions::lookup(f.func.name()).is_some_and(|d| {
                                    d.volatility != nova_sql::functions::Volatility::Immutable
                                })
                        }
                        Expr::WindowFunction(f) => {
                            f.fun.signature().volatility != Volatility::Immutable
                        }
                        Expr::AggregateFunction(f) => {
                            f.func.signature().volatility != Volatility::Immutable
                        }
                        _ => false,
                    })
                })? {
                    return Err(DataFusionError::Plan(
                        "a dynamic table expression must be deterministic".into(),
                    ));
                }
            }
            let LogicalPlan::TableScan(mut scan) = node else {
                return Ok(Transformed::no(node));
            };
            let provider = source_as_provider(&scan.source)?;
            let pinned = pin_iceberg_provider(provider, partitions).ok_or_else(|| {
                DataFusionError::Plan(
                    "a dynamic table source must have an immutable snapshot".into(),
                )
            })?;
            let binding = pinned.binding();
            let (db, namespace) = session.current();
            let resolved = scan.table_name.clone().resolve(&db, &namespace);
            let name = TableReference::full(resolved.catalog, resolved.schema, resolved.table);
            let source = expected
                .get(&name)
                .filter(|s| s.table_uuid == binding.table_uuid)
                .ok_or_else(|| {
                    DataFusionError::Plan("a bound source was dropped or replaced".into())
                })?;
            let digest = session
                .source_policy_digest(&name, &pinned.schema(), source.dynamic)
                .map_err(|e| DataFusionError::External(Box::new(e)))?;
            let stamp = SourceSnapshot {
                object_id: source.object_id.clone(),
                policy_digest: digest,
                table_uuid: binding.table_uuid.clone(),
                snapshot_id: (binding.snapshot_id != 0).then_some(binding.snapshot_id),
                schema_id: binding.schema_id,
            };
            if sources
                .insert(source.object_id.clone(), stamp.clone())
                .is_some_and(|previous| previous != stamp)
            {
                return Err(DataFusionError::Plan(
                    "a source changed while the snapshot vector was being captured".into(),
                ));
            }
            scan.source = provider_as_source(Arc::new(pinned));
            Ok(Transformed::yes(LogicalPlan::TableScan(scan)))
        })
        .map_err(|error| match error {
            DataFusionError::Plan(reason) => NovaError::new(ErrorCode::InvalidProperty, reason),
            _ => NovaError::new(
                ErrorCode::FeatureUnsupported,
                "the refresh query could not bind its source snapshots",
            ),
        })?
        .data;
    if expected
        .values()
        .any(|s| !sources.contains_key(&s.object_id))
    {
        return Err(NovaError::new(
            ErrorCode::PermissionDenied,
            "the refresh query has incomplete source provenance",
        ));
    }
    if session.refresh_context()? != context {
        return Err(NovaError::new(
            ErrorCode::PermissionDenied,
            "the refresh security context changed during planning",
        ));
    }
    Ok(PreparedRefresh {
        plan,
        sources,
        context,
    })
}
