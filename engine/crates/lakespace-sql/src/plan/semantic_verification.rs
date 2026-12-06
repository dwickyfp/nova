//! Compare single-block verified examples under the session's catalog and policies.
use std::collections::{BTreeMap, BTreeSet};
use std::ops::ControlFlow;

use datafusion::logical_expr::LogicalPlan;
use sqlparser::ast::{
    Expr, Ident, Query, SelectItem, SetExpr, TableAlias, TableFactor, Visit, Visitor,
    visit_expressions_mut,
};

use super::{LakeSpaceSession, Parameters};
use crate::ast::{ParsedStatement, Statement};
use crate::error::{ErrorCode, LakeSpaceError, Result};
use crate::features::Phase;
use crate::validate::{ValidationContext, validate};

fn unsupported() -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::FeatureUnsupported,
        "semantic verification requires one SELECT with explicit projections and ordinary named relations",
    )
}

fn identifier(id: &Ident) -> String {
    if id.quote_style.is_some() {
        id.value.clone()
    } else {
        id.value.to_lowercase()
    }
}

#[derive(Default)]
struct Names {
    blocks: usize,
    unqualified: BTreeSet<String>,
}

impl Visitor for Names {
    type Break = ();
    fn pre_visit_query(&mut self, _: &Query) -> ControlFlow<()> {
        self.blocks += 1;
        if self.blocks == 1 {
            ControlFlow::Continue(())
        } else {
            ControlFlow::Break(())
        }
    }
    fn pre_visit_expr(&mut self, e: &Expr) -> ControlFlow<()> {
        if let Expr::Identifier(id) = e {
            self.unqualified.insert(identifier(id));
        }
        ControlFlow::Continue(())
    }
}

fn canonicalize(query: &mut Query) -> Result<()> {
    let mut names = Names::default();
    if query.visit(&mut names).is_break()
        || query.with.is_some()
        || !query.pipe_operators.is_empty()
    {
        return Err(unsupported());
    }
    let SetExpr::Select(select) = query.body.as_mut() else {
        return Err(unsupported());
    };
    if select.qualify.is_some()
        || select.into.is_some()
        || !select.optimizer_hints.is_empty()
        || !select.lateral_views.is_empty()
    {
        return Err(unsupported());
    }
    let mut aliases = BTreeMap::new();
    for group in &mut select.from {
        for relation in std::iter::once(&mut group.relation)
            .chain(group.joins.iter_mut().map(|j| &mut j.relation))
        {
            let TableFactor::Table {
                name,
                alias,
                args: None,
                sample: None,
                version: None,
                partitions,
                with_hints,
                index_hints,
                with_ordinality: false,
                json_path: None,
                ..
            } = relation
            else {
                return Err(unsupported());
            };
            if !partitions.is_empty()
                || !with_hints.is_empty()
                || !index_hints.is_empty()
                || alias
                    .as_ref()
                    .is_some_and(|a| !a.columns.is_empty() || a.at.is_some())
            {
                return Err(unsupported());
            }
            let original = alias
                .as_ref()
                .map(|a| &a.name)
                .or_else(|| name.0.last()?.as_ident())
                .ok_or_else(unsupported)?;
            let replacement = Ident::with_quote('"', format!("$semantic_source_{}", aliases.len()));
            if aliases
                .insert(identifier(original), replacement.clone())
                .is_some()
            {
                return Err(unsupported());
            }
            *alias = Some(TableAlias {
                name: replacement,
                explicit: true,
                columns: vec![],
                at: None,
            });
        }
    }
    for item in &mut select.projection {
        match item {
            SelectItem::UnnamedExpr(_) => {}
            SelectItem::ExprWithAlias { expr, alias } => {
                // An output alias referenced by another clause participates in binding.
                if !names.unqualified.contains(&identifier(alias)) {
                    *item = SelectItem::UnnamedExpr(expr.clone());
                }
            }
            _ => return Err(unsupported()),
        }
    }
    let _ = visit_expressions_mut(query, |e| {
        if let Expr::CompoundIdentifier(parts) = e
            && parts.len() == 2
            && let Some(replacement) = aliases.get(&identifier(&parts[0]))
        {
            parts[0] = replacement.clone();
        }
        ControlFlow::<()>::Continue(())
    });
    Ok(())
}

impl LakeSpaceSession {
    async fn verified_query_plan(&self, sql: &str) -> Result<LogicalPlan> {
        if sql.len() > 64000 {
            return Err(unsupported());
        }
        let mut parsed = crate::parse(sql)?;
        if parsed.len() != 1 {
            return Err(unsupported());
        }
        let mut stmt: ParsedStatement = parsed.pop().ok_or_else(unsupported)?;
        validate(
            &stmt,
            &ValidationContext {
                release: Phase::V1,
                in_transaction: self.in_transaction(),
            },
        )?;
        let (database, schema) = self.current();
        let analysis = crate::analyze::analyze_parsed(&stmt, &database, &schema);
        if !analysis.read_only()
            || analysis.carries_secret
            || analysis.parameters.positional != 0
            || !analysis.parameters.named.is_empty()
        {
            return Err(unsupported());
        }
        if !stmt.stage_reads.is_empty() || !matches!(stmt.statement, Statement::Query(_)) {
            return Err(unsupported());
        }
        let params = Parameters::default();
        // Bind the caller's original names before replacing cosmetic aliases.
        self.plan_unbound(&stmt, &params).await?;
        let Statement::Query(query) = &mut stmt.statement else {
            return Err(unsupported());
        };
        canonicalize(query)?;
        self.plan_unbound(&stmt, &params).await
    }

    pub async fn verify_semantic_query(&self, expected: &str, supplied: &str) -> Result<bool> {
        let expected = self.verified_query_plan(expected).await?;
        let supplied = self.verified_query_plan(supplied).await?;
        Ok(expected == supplied)
    }
}
