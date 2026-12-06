//! Local ASOF execution. DataFusion binds and coerces the two inputs and
//! supplies the sorted merge kernel. LakeSpace keeps the build and its memory
//! reservation in the executing stream, even if the physical plan is reused.

use std::any::Any;
use std::fmt;
use std::sync::Arc;

use async_trait::async_trait;
use datafusion::catalog::Session;
use datafusion::common::tree_node::{Transformed, TreeNode, TreeNodeRecursion};
use datafusion::common::{DFSchemaRef, Result, internal_err};
use datafusion::execution::context::QueryPlanner;
use datafusion::execution::{SessionState, TaskContext};
use datafusion::logical_expr::physical_planning_context::PhysicalPlanningContext;
use datafusion::logical_expr::{
    Expr, Extension, LogicalPlan, UserDefinedLogicalNode, UserDefinedLogicalNodeCore,
};
use datafusion::physical_expr_common::sort_expr::OrderingRequirements;
use datafusion::physical_plan::coop::make_cooperative;
use datafusion::physical_plan::joins::AsOfJoinExec;
use datafusion::physical_plan::{ChildrenPropertiesMode, ReplaceChildrenOptions};
use datafusion::physical_plan::{
    DisplayAs, DisplayFormatType, Distribution, ExecutionPlan, ExecutionPlanProperties,
    InputDistributionRequirements, PhysicalExpr, PlanProperties, SendableRecordBatchStream,
};
use datafusion::physical_planner::{DefaultPhysicalPlanner, ExtensionPlanner, PhysicalPlanner};

use super::semantics::lakespace;
use crate::{ErrorCode, LakeSpaceError};

/// Keep the native join visible to type coercion and scan policy injection.
/// The enclosing LakeSpace extension also prevents a local plan from being shipped
/// by a caller that bypasses the normal session admission path.
#[derive(Debug, PartialEq, Eq, PartialOrd, Hash)]
struct LocalAsOf(LogicalPlan);

impl UserDefinedLogicalNodeCore for LocalAsOf {
    fn name(&self) -> &str {
        "LakeSpaceAsOfJoin"
    }
    fn inputs(&self) -> Vec<&LogicalPlan> {
        vec![&self.0]
    }
    fn schema(&self) -> &DFSchemaRef {
        self.0.schema()
    }
    fn expressions(&self) -> Vec<Expr> {
        vec![]
    }
    fn fmt_for_explain(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("LakeSpaceAsOfJoin")
    }
    fn with_exprs_and_inputs(&self, exprs: Vec<Expr>, inputs: Vec<LogicalPlan>) -> Result<Self> {
        let Ok([input]) = <[LogicalPlan; 1]>::try_from(inputs) else {
            return internal_err!("ASOF requires one merge plan");
        };
        if !exprs.is_empty() {
            return internal_err!("unexpected ASOF boundary expressions");
        }
        Ok(Self(input))
    }
}

pub(super) fn bind(plan: LogicalPlan, state: &SessionState) -> Result<LogicalPlan> {
    let local = (state.query_planner().as_ref() as &dyn Any).is::<LocalPlanner>();
    plan.transform_up_with_subqueries(|node| {
        if !matches!(node, LogicalPlan::AsOfJoin(_)) {
            return Ok(Transformed::no(node));
        }
        if !local {
            return Err(lakespace(
                LakeSpaceError::new(
                    ErrorCode::FeatureUnsupported,
                    "ASOF JOIN requires single-node execution",
                )
                .with_feature("query.asof_join"),
            ));
        }
        Ok(Transformed::yes(LogicalPlan::Extension(Extension {
            node: Arc::new(LocalAsOf(node)),
        })))
    })
    .map(|t| t.data)
}

#[derive(Debug)]
pub(super) struct LocalPlanner;

#[async_trait]
impl QueryPlanner for LocalPlanner {
    async fn create_physical_plan(
        &self,
        plan: &LogicalPlan,
        session: &dyn Session,
    ) -> Result<Arc<dyn ExecutionPlan>> {
        DefaultPhysicalPlanner::with_extension_planners(vec![Arc::new(Self)])
            .create_physical_plan(plan, session)
            .await
    }
}

#[async_trait]
impl ExtensionPlanner for LocalPlanner {
    async fn plan_extension(
        &self,
        _: &dyn PhysicalPlanner,
        node: &dyn UserDefinedLogicalNode,
        _: &[&LogicalPlan],
        inputs: &[Arc<dyn ExecutionPlan>],
        _: &dyn Session,
        _: &PhysicalPlanningContext,
    ) -> Result<Option<Arc<dyn ExecutionPlan>>> {
        if !node.as_any().is::<LocalAsOf>() {
            return Ok(None);
        }
        let [input] = inputs else {
            return internal_err!("ASOF requires one merge plan");
        };
        // Projection pushdown or an empty input may have changed the child.
        let plan = input.clone().transform_up(|kernel| {
            if kernel.downcast_ref::<AsOfJoinExec>().is_some() {
                Ok(Transformed::yes(
                    Arc::new(LakeSpaceAsOfExec { kernel }) as Arc<dyn ExecutionPlan>
                ))
            } else {
                Ok(Transformed::no(kernel))
            }
        })?;
        Ok(Some(plan.data))
    }
}

#[derive(Debug)]
struct LakeSpaceAsOfExec {
    kernel: Arc<dyn ExecutionPlan>,
}

impl DisplayAs for LakeSpaceAsOfExec {
    fn fmt_as(&self, ty: DisplayFormatType, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "LakeSpaceAsOfExec: ")?;
        self.kernel.fmt_as(ty, f)
    }
}

impl ExecutionPlan for LakeSpaceAsOfExec {
    fn name(&self) -> &str {
        "LakeSpaceAsOfExec"
    }

    fn properties(&self) -> &Arc<PlanProperties> {
        self.kernel.properties()
    }
    fn children(&self) -> Vec<&Arc<dyn ExecutionPlan>> {
        self.kernel.children()
    }
    fn required_input_distribution(&self) -> Vec<Distribution> {
        self.input_distribution_requirements().into_per_child()
    }
    fn input_distribution_requirements(&self) -> InputDistributionRequirements {
        InputDistributionRequirements::new(vec![
            Distribution::SinglePartition,
            Distribution::SinglePartition,
        ])
    }
    fn required_input_ordering(&self) -> Vec<Option<OrderingRequirements>> {
        self.kernel.required_input_ordering()
    }
    fn maintains_input_order(&self) -> Vec<bool> {
        self.kernel.maintains_input_order()
    }
    fn apply_expressions(
        &self,
        f: &mut dyn FnMut(&Arc<dyn PhysicalExpr>) -> Result<TreeNodeRecursion>,
    ) -> Result<TreeNodeRecursion> {
        self.kernel.apply_expressions(f)
    }
    fn with_new_children(
        self: Arc<Self>,
        children: Vec<Arc<dyn ExecutionPlan>>,
    ) -> Result<Arc<dyn ExecutionPlan>> {
        self.replace_children(
            children,
            ReplaceChildrenOptions::new(ChildrenPropertiesMode::Recompute),
        )
    }
    fn replace_children(
        self: Arc<Self>,
        children: Vec<Arc<dyn ExecutionPlan>>,
        options: ReplaceChildrenOptions,
    ) -> Result<Arc<dyn ExecutionPlan>> {
        let kernel = self.kernel.clone().replace_children(children, options)?;
        Ok(Arc::new(Self { kernel }))
    }
    fn execute(
        &self,
        partition: usize,
        context: Arc<TaskContext>,
    ) -> Result<SendableRecordBatchStream> {
        if partition != 0
            || self
                .children()
                .iter()
                .any(|p| p.output_partitioning().partition_count() != 1)
        {
            return internal_err!("LakeSpaceAsOfExec needs one partition per input");
        }
        // The kernel normally memoizes its broadcast build for later probe
        // partitions. There is one probe here: give this stream a fresh build
        // so cancellation releases its charge while the plan stays alive.
        let kernel = self.kernel.clone().reset_state()?;
        Ok(make_cooperative(kernel.execute(0, context)?))
    }
}
