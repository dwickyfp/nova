//! Running a session's reads on a distributed cluster (opt-in).
//!
//! When the gateway configures a cluster, a query statement outside a
//! transaction runs there if, after authorization and policy rewrites and
//! after optimization, its plan holds only:
//! - relational operators every cluster member runs the same way (no
//!   extension nodes, writes, DDL, recursive queries or remaining subquery
//!   expressions);
//! - DataFusion's own functions and the LakeSpace functions the distributed
//!   codecs carry ([`super::distributed`]); a function that is neither (an AI
//!   or ML function, a session function not folded to a literal) keeps the
//!   statement local;
//! - table inputs the cluster can pin to the exact snapshot authorized for
//!   this statement (managed Iceberg tables).
//!
//! Anything else runs locally, as without a cluster. A cluster that cannot
//! take the statement before it starts streaming leaves it to run locally
//! too: a pinned read has no side effect, so running it here instead returns
//! the same rows. An error after rows start is the statement's error.

use std::any::Any;
use std::collections::HashSet;
use std::fmt::Debug;
use std::sync::{Arc, LazyLock};

use async_trait::async_trait;
use datafusion::catalog::TableProvider;
use datafusion::common::Result as DfResult;
use datafusion::common::tree_node::{Transformed, TreeNode, TreeNodeRecursion};
use datafusion::datasource::{provider_as_source, source_as_provider};
use datafusion::execution::SessionStateDefaults;
use datafusion::logical_expr::{Expr, LogicalPlan, ScalarUDF};
use datafusion::physical_plan::SendableRecordBatchStream;

use super::LakeSpaceSession;

/// A distributed cluster a session can run reads on.
#[async_trait]
pub trait Cluster: Send + Sync + Debug {
    /// The input pinned to the snapshot this statement authorized and
    /// planned against, in a form the cluster can ship; `None` when it
    /// cannot run there.
    fn pin(
        &self,
        provider: Arc<dyn TableProvider>,
        partitions: usize,
    ) -> Option<Arc<dyn TableProvider>>;

    /// Runs `plan` (its inputs pinned) on the cluster. An error means the
    /// cluster did not take it; the cluster logs why.
    async fn execute(&self, plan: LogicalPlan) -> DfResult<SendableRecordBatchStream>;
}

fn type_of(f: &ScalarUDF) -> std::any::TypeId {
    let inner: &dyn Any = f.inner().as_ref();
    inner.type_id()
}

/// DataFusion's own scalar functions by name, with their implementation
/// type: a LakeSpace function registered under the same name is not one.
static DEFAULT_SCALARS: LazyLock<Vec<(String, std::any::TypeId)>> = LazyLock::new(|| {
    SessionStateDefaults::default_scalar_functions()
        .iter()
        .map(|f| (f.name().to_owned(), type_of(f)))
        .collect()
});
static DEFAULT_AGGREGATES: LazyLock<HashSet<String>> = LazyLock::new(|| {
    SessionStateDefaults::default_aggregate_functions()
        .iter()
        .map(|f| f.name().to_owned())
        .collect()
});
static DEFAULT_WINDOWS: LazyLock<HashSet<String>> = LazyLock::new(|| {
    SessionStateDefaults::default_window_functions()
        .iter()
        .map(|f| f.name().to_owned())
        .collect()
});

fn shippable_scalar(f: &ScalarUDF) -> bool {
    if super::distributed::carries(f) {
        return true;
    }
    let t = type_of(f);
    DEFAULT_SCALARS
        .iter()
        .any(|(name, ty)| name == f.name() && *ty == t)
}

/// True when every part of `expr` runs the same on every cluster member.
fn shippable_expr(expr: &Expr) -> bool {
    let mut ok = true;
    let _ = expr.apply(|e| {
        ok = match e {
            Expr::ScalarFunction(f) => shippable_scalar(&f.func),
            Expr::AggregateFunction(f) => DEFAULT_AGGREGATES.contains(f.func.name()),
            Expr::WindowFunction(w) => match &w.fun {
                datafusion::logical_expr::WindowFunctionDefinition::AggregateUDF(a) => {
                    DEFAULT_AGGREGATES.contains(a.name())
                }
                datafusion::logical_expr::WindowFunctionDefinition::WindowUDF(u) => {
                    DEFAULT_WINDOWS.contains(u.name())
                }
            },
            Expr::ScalarSubquery(_)
            | Expr::Exists(_)
            | Expr::InSubquery(_)
            | Expr::OuterReferenceColumn(..)
            | Expr::Placeholder(_)
            | Expr::Unnest(_) => false,
            _ => true,
        };
        Ok(if ok {
            TreeNodeRecursion::Continue
        } else {
            TreeNodeRecursion::Stop
        })
    });
    ok
}

fn shippable_node(node: &LogicalPlan) -> bool {
    matches!(
        node,
        LogicalPlan::Projection(_)
            | LogicalPlan::Filter(_)
            | LogicalPlan::Window(_)
            | LogicalPlan::Aggregate(_)
            | LogicalPlan::Sort(_)
            | LogicalPlan::Join(_)
            | LogicalPlan::Repartition(_)
            | LogicalPlan::Union(_)
            | LogicalPlan::TableScan(_)
            | LogicalPlan::EmptyRelation(_)
            | LogicalPlan::SubqueryAlias(_)
            | LogicalPlan::Limit(_)
            | LogicalPlan::Distinct(_)
            | LogicalPlan::Values(_)
    ) && node.expressions().iter().all(shippable_expr)
}

impl LakeSpaceSession {
    /// Lets this session run eligible reads on `cluster`.
    pub fn set_cluster(&mut self, cluster: Arc<dyn Cluster>) {
        self.cluster = Some(cluster);
    }

    /// The optimized plan with every input pinned, when the whole statement
    /// can run on the cluster.
    pub(super) fn for_cluster(
        &self,
        cluster: &dyn Cluster,
        plan: &LogicalPlan,
    ) -> Option<LogicalPlan> {
        let state = self.ctx.state();
        let optimized = state.optimize(plan).ok()?;
        let partitions = state.config().target_partitions();
        let mut scans = 0usize;
        let pinned = optimized
            .transform_up(|node| {
                if !shippable_node(&node) {
                    return Err(datafusion::common::DataFusionError::Plan(
                        "not for the cluster".into(),
                    ));
                }
                if let LogicalPlan::TableScan(mut scan) = node {
                    let provider = source_as_provider(&scan.source)?;
                    let pinned = cluster.pin(provider, partitions).ok_or_else(|| {
                        datafusion::common::DataFusionError::Plan("not for the cluster".into())
                    })?;
                    scan.source = provider_as_source(pinned);
                    scans += 1;
                    return Ok(Transformed::yes(LogicalPlan::TableScan(scan)));
                }
                Ok(Transformed::no(node))
            })
            .ok()?
            .data;
        // A statement that reads no table gains nothing from the cluster.
        (scans > 0).then_some(pinned)
    }

    /// Runs `plan` on the session's cluster when it can; `None` runs it locally.
    pub(super) async fn on_cluster(&self, plan: &LogicalPlan) -> Option<SendableRecordBatchStream> {
        if self.in_transaction() {
            return None;
        }
        let cluster = self.cluster.as_ref()?;
        let pinned = self.for_cluster(cluster.as_ref(), plan)?;
        // The cluster reports why it did not take the statement.
        cluster.execute(pinned).await.ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use datafusion::arrow::datatypes::{DataType, Field, Schema};
    use datafusion::datasource::MemTable;
    use std::sync::Mutex;

    /// Pins only `MemTable`s and records the plans it is given.
    #[derive(Debug, Default)]
    struct Recording {
        plans: Mutex<Vec<String>>,
    }

    #[async_trait]
    impl Cluster for Recording {
        fn pin(
            &self,
            provider: Arc<dyn TableProvider>,
            _partitions: usize,
        ) -> Option<Arc<dyn TableProvider>> {
            provider.downcast_ref::<MemTable>()?;
            Some(provider)
        }
        async fn execute(&self, plan: LogicalPlan) -> DfResult<SendableRecordBatchStream> {
            self.plans
                .lock()
                .unwrap()
                .push(plan.display_indent().to_string());
            Err(datafusion::common::DataFusionError::Plan(
                "this test cluster takes nothing".into(),
            ))
        }
    }

    async fn session() -> (LakeSpaceSession, Arc<Recording>) {
        let mut s = LakeSpaceSession::new();
        s.set_user("alice");
        s.set_role("analyst");
        let schema = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new("region", DataType::Utf8, true),
        ]));
        let t = MemTable::try_new(schema, vec![vec![]]).unwrap();
        s.context().register_table("t", Arc::new(t)).unwrap();
        let cluster = Arc::new(Recording::default());
        s.set_cluster(cluster.clone());
        (s, cluster)
    }

    async fn eligible(sql: &str) -> bool {
        let (s, cluster) = session().await;
        let plan = s.context().state().create_logical_plan(sql).await.unwrap();
        s.for_cluster(cluster.as_ref(), &plan).is_some()
    }

    #[tokio::test]
    async fn reads_with_standard_operators_go_to_the_cluster() {
        assert!(eligible("SELECT region, count(*), sum(id) FROM t GROUP BY region").await);
        assert!(eligible("SELECT a.id FROM t a JOIN t b ON a.id = b.id WHERE a.id > 3").await);
        assert!(
            eligible("SELECT id, row_number() OVER (PARTITION BY region ORDER BY id) FROM t").await
        );
        assert!(
            eligible("SELECT greatest(id, 3) FROM t").await,
            "LakeSpace's own GREATEST"
        );
    }

    #[tokio::test]
    async fn statements_the_cluster_cannot_run_stay_local() {
        // No table: nothing to distribute.
        assert!(!eligible("SELECT 1").await);
    }

    #[tokio::test]
    async fn a_function_the_codecs_do_not_carry_stays_local() {
        use datafusion::logical_expr::{ColumnarValue, Volatility, create_udf};
        let (s, cluster) = session().await;
        s.context().register_udf(create_udf(
            "gateway_only",
            vec![DataType::Int64],
            DataType::Int64,
            Volatility::Immutable,
            Arc::new(|args: &[ColumnarValue]| Ok(args[0].clone())),
        ));
        let plan = s
            .context()
            .state()
            .create_logical_plan("SELECT gateway_only(id) FROM t")
            .await
            .unwrap();
        assert!(s.for_cluster(cluster.as_ref(), &plan).is_none());
    }

    #[tokio::test]
    async fn an_input_the_cluster_cannot_pin_stays_local() {
        let (s, cluster) = session().await;
        s.context()
            .register_table(
                "v",
                Arc::new(datafusion::datasource::empty::EmptyTable::new(Arc::new(
                    Schema::new(vec![Field::new("id", DataType::Int64, false)]),
                ))),
            )
            .unwrap();
        let plan = s
            .context()
            .state()
            .create_logical_plan("SELECT t.id FROM t JOIN v ON t.id = v.id")
            .await
            .unwrap();
        assert!(s.for_cluster(cluster.as_ref(), &plan).is_none());
    }

    #[tokio::test]
    async fn a_cluster_that_refuses_leaves_the_query_local() {
        let (s, cluster) = session().await;
        let plan = s
            .context()
            .state()
            .create_logical_plan("SELECT count(*) FROM t")
            .await
            .unwrap();
        assert!(s.on_cluster(&plan).await.is_none());
        assert_eq!(
            cluster.plans.lock().unwrap().len(),
            1,
            "it was offered once"
        );
    }

    #[tokio::test]
    async fn a_transaction_keeps_reads_local() {
        let (mut s, cluster) = session().await;
        s.transaction = Some(super::super::transactions::Transaction::new());
        let plan = s
            .context()
            .state()
            .create_logical_plan("SELECT count(*) FROM t")
            .await
            .unwrap();
        assert!(s.on_cluster(&plan).await.is_none());
        assert!(cluster.plans.lock().unwrap().is_empty());
    }
}
