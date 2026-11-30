//! Plans validated Nova queries with DataFusion (ADR-002 §6.3).
//!
//! The frontend extends DataFusion through its hooks instead of a fork:
//!
//! - an AST lowering pass ([`lower`]) for forms DataFusion does not plan the
//!   Nova way: complex types, variant colon paths, `* ILIKE` and `* RENAME`;
//! - a `TypePlanner` that maps every SQL type to its Nova Arrow field
//!   ([`types`]);
//! - an `ExprPlanner` for dot and bracket paths on `VARIANT` values, an
//!   analyzer rule for casts from and to `VARIANT`, and the variant functions
//!   ([`variant`]).
//!
//! DataFusion plans `QUALIFY`, `GROUP BY ALL`, `* EXCLUDE`, `* REPLACE`,
//! `UNION [ALL] BY NAME`, `ROLLUP`, `CUBE`, `GROUPING SETS` and `TRY_CAST`
//! natively; its default null order (`ASC NULLS LAST`, `DESC NULLS FIRST`) is
//! Nova's. The conformance tests in `tests/planner.rs` check the results.

mod lower;
pub mod types;
mod variant;

use std::sync::Arc;

use arrow::error::ArrowError;
use arrow::record_batch::RecordBatch;
use datafusion::common::{DataFusionError, SchemaError};
use datafusion::execution::{SessionStateBuilder, SessionStateDefaults};
use datafusion::logical_expr::LogicalPlan;
use datafusion::logical_expr::planner::ExprPlanner;
use datafusion::optimizer::Analyzer;
use datafusion::prelude::{DataFrame, SessionConfig, SessionContext};
use datafusion::sql::parser::Statement as DfStatement;
use sqlparser::ast::Query;

use crate::ast::{ParsedStatement, Statement};
use crate::error::{ErrorCode, NovaError, Result};
use crate::features::Phase;
use crate::parser::NovaParser;
use crate::validate::{ValidationContext, validate};

/// The type name the lowering pass writes for a resolved complex type; its
/// one modifier is the canonical Nova type text.
pub(crate) const RESOLVED_TYPE: &str = "nova$resolved_type";

/// An engine fault with no catalog code. The engine's text goes to the
/// trace, not to the message (ADR-002 §5).
pub(crate) fn internal(trace: impl Into<String>) -> DataFusionError {
    DataFusionError::Internal(trace.into())
}

/// A DataFusion session with the Nova planner hooks.
pub struct NovaSession {
    ctx: SessionContext,
}

impl Default for NovaSession {
    fn default() -> Self {
        Self::new()
    }
}

impl NovaSession {
    /// A session whose unqualified names resolve in `nova.public`.
    pub fn new() -> Self {
        let config = SessionConfig::new().with_default_catalog_and_schema("nova", "public");
        let mut expr_planners: Vec<Arc<dyn ExprPlanner>> = vec![Arc::new(variant::NovaExprPlanner)];
        expr_planners.extend(SessionStateDefaults::default_expr_planners());
        let mut analyzer_rules = Analyzer::new().rules;
        analyzer_rules.insert(0, Arc::new(variant::NovaVariantCasts));
        let state = SessionStateBuilder::new()
            .with_config(config)
            .with_default_features()
            .with_expr_planners(expr_planners)
            .with_type_planner(Arc::new(types::NovaTypePlanner))
            .with_analyzer_rules(analyzer_rules)
            .build();
        let ctx = SessionContext::new_with_state(state);
        for f in variant::udfs() {
            ctx.register_udf(f);
        }
        NovaSession { ctx }
    }

    /// The underlying context, to register tables and catalogs.
    pub fn context(&self) -> &SessionContext {
        &self.ctx
    }

    /// Plans a validated query.
    pub async fn plan(&self, stmt: &ParsedStatement) -> Result<LogicalPlan> {
        let Statement::Query(query) = &stmt.statement else {
            return Err(NovaError::new(
                ErrorCode::FeatureUnsupported,
                format!(
                    "the planner does not run {} statements yet",
                    stmt.statement.kind_name()
                ),
            )
            .at(stmt.position));
        };
        let mut query = query.as_ref().clone();
        lower::lower_expressions(&mut query, &stmt.type_refs)
            .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
        while let Some(probe) = lower::find_expansion(&query) {
            let columns = self.plan_query(probe).await?;
            lower::apply_expansion(&mut query, columns.schema())
                .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
        }
        self.plan_query(query).await
    }

    async fn plan_query(&self, query: Query) -> Result<LogicalPlan> {
        let statement =
            DfStatement::Statement(Box::new(sqlparser::ast::Statement::Query(Box::new(query))));
        self.ctx
            .state()
            .statement_to_plan(statement)
            .await
            .map_err(engine_error)
    }

    /// Parses, validates for the v1 release outside a transaction, and plans
    /// one query.
    pub async fn sql(&self, sql: &str) -> Result<DataFrame> {
        let stmt = NovaParser::new().parse_one(sql)?;
        validate(
            &stmt,
            &ValidationContext {
                release: Phase::V1,
                in_transaction: false,
            },
        )?;
        let plan = self.plan(&stmt).await?;
        self.ctx
            .execute_logical_plan(plan)
            .await
            .map_err(engine_error)
    }

    /// Runs one query and collects its batches.
    pub async fn collect(&self, sql: &str) -> Result<Vec<RecordBatch>> {
        self.sql(sql).await?.collect().await.map_err(engine_error)
    }
}

/// Maps an engine error to the Nova catalog. Messages name the failing
/// operation, never data values or engine components.
pub fn engine_error(e: DataFusionError) -> NovaError {
    let root = e.find_root();
    match root {
        DataFusionError::SchemaError(s, _) => match s.as_ref() {
            SchemaError::FieldNotFound { field, .. } => NovaError::new(
                ErrorCode::ColumnNotFound,
                format!("column {} does not exist", field.name),
            ),
            SchemaError::AmbiguousReference { field } => NovaError::new(
                ErrorCode::AmbiguousName,
                format!("column {} is ambiguous", field.name),
            )
            .with_hint("qualify it with a table name or alias"),
            SchemaError::DuplicateQualifiedField { name, .. }
            | SchemaError::DuplicateUnqualifiedField { name } => NovaError::new(
                ErrorCode::AmbiguousName,
                format!("column {name} appears more than once"),
            )
            .with_hint("give each column a distinct alias"),
        },
        DataFusionError::ArrowError(a, _) => arrow_error(a),
        DataFusionError::External(x) => match x.downcast_ref::<ArrowError>() {
            Some(a) => arrow_error(a),
            None => NovaError::new(ErrorCode::Internal, "internal error"),
        },
        DataFusionError::NotImplemented(_) => NovaError::new(
            ErrorCode::FeatureUnsupported,
            "this form is not supported yet",
        ),
        DataFusionError::Plan(m) if m.starts_with("table '") && m.ends_with("' not found") => {
            NovaError::new(
                ErrorCode::ObjectNotFound,
                format!("table {} does not exist", &m[7..m.len() - 11]),
            )
        }
        DataFusionError::Plan(m)
            if m.contains("Cannot infer common argument type")
                || m.contains("No function matches")
                || m.contains("cannot be cast")
                || m.contains("Cannot coerce") =>
        {
            NovaError::new(ErrorCode::TypeMismatch, "operand types do not fit")
        }
        DataFusionError::ResourcesExhausted(_) => {
            NovaError::new(ErrorCode::ResourceExhausted, "the query ran out of memory")
        }
        _ => NovaError::new(ErrorCode::Internal, "internal error"),
    }
}

fn arrow_error(a: &ArrowError) -> NovaError {
    match a {
        ArrowError::CastError(_) | ArrowError::ParseError(_) => NovaError::new(
            ErrorCode::InvalidCast,
            "a value cannot be converted to the target type",
        )
        .with_hint("use TRY_CAST to return NULL instead"),
        ArrowError::DivideByZero => NovaError::new(ErrorCode::DivisionByZero, "division by zero"),
        ArrowError::ArithmeticOverflow(_) => NovaError::new(
            ErrorCode::NumericOutOfRange,
            "a value is out of range for its type",
        ),
        ArrowError::InvalidArgumentError(m) if m.contains("JSON") || m.contains("json") => {
            NovaError::new(ErrorCode::InvalidCast, "a value is not valid JSON")
        }
        _ => NovaError::new(ErrorCode::Internal, "internal error"),
    }
}
