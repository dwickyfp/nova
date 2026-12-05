//! `EXPLAIN` of a query (NSQL-SESS-006): the optimized logical plan,
//! without the role's policy expressions.
//!
//! The query is first planned with the active role's policies, so a table
//! the role cannot read fails the `EXPLAIN` as it would fail the query.
//! The plan shown is the query's own: row filters and masks are left out,
//! and one `lakespace_policy` row names each table a policy applies to. A
//! policy's expression never reaches the output, which also holds after
//! the optimizer pushes a filter into a scan. Physical and distributed
//! plans (they name storage locations) and `EXPLAIN ANALYZE` (its metrics
//! come from the governed plan) are not served yet.

use std::sync::Arc;

use arrow::array::{RecordBatch, StringArray};
use arrow::datatypes::{DataType, Field, Schema};

use crate::ast::{Explain, ExplainMode, ParsedStatement, Statement};
use crate::error::{ErrorCode, LakeSpaceError, Result};

use super::{LakeSpaceSession, Parameters, engine_error, params};

impl LakeSpaceSession {
    pub(super) async fn explain(
        &self,
        stmt: &ParsedStatement,
        explain: &Explain,
        parameters: &Parameters,
    ) -> Result<RecordBatch> {
        if explain.analyze {
            return Err(LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                "explain analyze is not served yet",
            )
            .with_hint("use EXPLAIN for the plan"));
        }
        if matches!(
            explain.mode,
            Some(ExplainMode::Physical | ExplainMode::Distributed)
        ) {
            return Err(LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                "explain shows logical plans only",
            )
            .with_hint("use EXPLAIN or EXPLAIN LOGICAL"));
        }
        if !matches!(explain.statement, Statement::Query(_)) {
            return Err(LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                format!(
                    "explain of {} statements is not served yet",
                    explain.statement.kind_name()
                ),
            ));
        }
        let inner = ParsedStatement {
            statement: explain.statement.clone(),
            ..stmt.clone()
        };
        let plan = self.plan_ungoverned(&inner, parameters).await?;
        // Authorizes the query as running it would; the governed plan is
        // not shown.
        let (_, governed) = self.govern(plan.clone()).await?;
        let plan = self.in_session_zone(plan)?;
        let plan = params::bind_values(plan, parameters)?;
        let plan = self.ctx.state().optimize(&plan).map_err(engine_error)?;

        let mut kinds = vec!["logical_plan".to_owned()];
        let mut texts = vec![plan.display_indent().to_string()];
        for table in governed {
            kinds.push("lakespace_policy".into());
            texts.push(format!(
                "the active role's access policy applies to {table}"
            ));
        }
        let schema = Arc::new(Schema::new(vec![
            Field::new("plan_type", DataType::Utf8, false),
            Field::new("plan", DataType::Utf8, false),
        ]));
        RecordBatch::try_new(
            schema,
            vec![
                Arc::new(StringArray::from(kinds)),
                Arc::new(StringArray::from(texts)),
            ],
        )
        .map_err(|e| engine_error(e.into()))
    }
}
