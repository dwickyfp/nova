//! Source snapshot binding for native dynamic-table refresh.
use std::collections::BTreeMap;
use std::sync::Arc;

use datafusion::catalog::TableProvider;
use datafusion::common::tree_node::{Transformed, TreeNode};
use datafusion::common::{DataFusionError, TableReference};
use datafusion::datasource::{provider_as_source, source_as_provider};
use datafusion::logical_expr::{Expr, LogicalPlan, Volatility};
use lakespace_sql::error::{ErrorCode, LakeSpaceError, Result};
use lakespace_sql::plan::LakeSpaceSession;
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

pub(crate) fn unverifiable() -> LakeSpaceError {
    LakeSpaceError::new(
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
    session: &LakeSpaceSession,
    sql: &str,
    expected: &BTreeMap<TableReference, BoundSource>,
) -> Result<PreparedRefresh> {
    let context = session.refresh_context()?;
    let parsed = lakespace_sql::LakeSpaceParser::new().parse_one(sql)?;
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
                                || lakespace_sql::functions::lookup(f.func.name()).is_some_and(
                                    |d| {
                                        d.volatility
                                            != lakespace_sql::functions::Volatility::Immutable
                                    },
                                )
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
            DataFusionError::Plan(reason) => {
                LakeSpaceError::new(ErrorCode::InvalidProperty, reason)
            }
            _ => LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                "the refresh query could not bind its source snapshots",
            ),
        })?
        .data;
    if expected
        .values()
        .any(|s| !sources.contains_key(&s.object_id))
    {
        return Err(LakeSpaceError::new(
            ErrorCode::PermissionDenied,
            "the refresh query has incomplete source provenance",
        ));
    }
    if session.refresh_context()? != context {
        return Err(LakeSpaceError::new(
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

/// A row-local projection or filter commutes with appending a disjoint set of
/// input rows. Other nodes, subqueries and functions need their own proof.
pub(crate) fn append_local(plan: &LogicalPlan) -> bool {
    let mut node = plan;
    loop {
        let scalar = node.expressions().into_iter().all(|expr| {
            expr.exists(|e| {
                Ok(!matches!(
                    e,
                    Expr::Column(_)
                        | Expr::Literal(_, _)
                        | Expr::Alias(_)
                        | Expr::BinaryExpr(_)
                        | Expr::Cast(_)
                        | Expr::TryCast(_)
                        | Expr::IsNull(_)
                        | Expr::IsNotNull(_)
                        | Expr::Not(_)
                        | Expr::Negative(_)
                        | Expr::Between(_)
                        | Expr::Case(_)
                        | Expr::InList(_)
                ))
            })
            .is_ok_and(|unsupported| !unsupported)
        });
        if !scalar {
            return false;
        }
        node = match node {
            LogicalPlan::TableScan(scan) => {
                return scan.fetch.is_none() && scan.skip.is_none() && scan.filters.is_empty();
            }
            LogicalPlan::Projection(projection) => &projection.input,
            LogicalPlan::Filter(filter) => &filter.input,
            LogicalPlan::SubqueryAlias(alias) => &alias.input,
            _ => return false,
        };
    }
}

pub(crate) fn restrict_to_appends(plan: LogicalPlan, files: Vec<String>) -> Result<LogicalPlan> {
    if files.is_empty() {
        return datafusion::logical_expr::LogicalPlanBuilder::from(plan)
            .limit(0, Some(0))
            .and_then(|plan| plan.build())
            .map_err(lakespace_sql::plan::engine_error);
    }
    let mut files = Some(files);
    plan.transform_up(|node| {
        let LogicalPlan::TableScan(mut scan) = node else {
            return Ok(Transformed::no(node));
        };
        let provider = source_as_provider(&scan.source)?;
        let pinned = provider
            .downcast_ref::<lakespace_iceberg::LakeSpaceIcebergTableProvider>()
            .ok_or_else(|| {
                DataFusionError::Plan("missing pinned source for incremental refresh".into())
            })?;
        let mut binding = pinned.binding().clone();
        binding.data_files = files.take().ok_or_else(|| {
            DataFusionError::Plan("incremental refresh needs one base source".into())
        })?;
        scan.source = provider_as_source(Arc::new(
            lakespace_iceberg::LakeSpaceIcebergTableProvider::from_binding(
                binding,
                pinned.schema(),
            ),
        ));
        Ok(Transformed::yes(LogicalPlan::TableScan(scan)))
    })
    .map(|changed| changed.data)
    .map_err(lakespace_sql::plan::engine_error)
}
