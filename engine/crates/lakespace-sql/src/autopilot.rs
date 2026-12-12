//! Structural evidence for one bound Autopilot workload query.
use std::collections::BTreeMap;
use std::ops::ControlFlow;

use sha2::{Digest, Sha256};
use sqlparser::ast::{
    BinaryOperator, Expr, FunctionArguments, GroupByExpr, Ident, JoinConstraint, JoinOperator,
    ObjectName, OrderByKind, Query, SelectItem, SetExpr, TableAlias, TableFactor, Value, VisitMut,
    VisitorMut,
};

pub struct Structure {
    pub family: String,
    /// The query with every literal replaced by a typed placeholder
    /// (`?number`, `?string`, ...) and aliases made canonical: what the family
    /// hashes, never a value the caller wrote.
    pub canonical: String,
    pub tables: Vec<String>,
    pub enrolled: Vec<String>,
    pub order: Option<Vec<usize>>,
    pub grouped_aggregate: bool,
    pub replay: Option<String>,
}

fn ident(part: &Ident) -> String {
    if part.quote_style.is_some() {
        part.value.clone()
    } else {
        part.value.to_lowercase()
    }
}

fn path(text: &str) -> Result<Vec<&str>, &'static str> {
    let parts: Vec<_> = text.split('.').collect();
    if parts
        .iter()
        .any(|s| s.is_empty() || !s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'))
    {
        return Err("snapshot_mapping_identifier_unsupported");
    }
    Ok(parts)
}

struct Relations<'a> {
    database: &'a str,
    schema: &'a str,
    sandbox: Option<&'a str>,
    mapping: &'a BTreeMap<String, String>,
    tables: Vec<String>,
    enrolled: Vec<String>,
    blocks: usize,
    aggregate: bool,
}

impl VisitorMut for Relations<'_> {
    type Break = &'static str;

    fn pre_visit_query(&mut self, q: &mut Query) -> ControlFlow<Self::Break> {
        self.blocks += 1;
        if self.blocks != 1
            || q.with.is_some()
            || q.limit_clause.is_some()
            || q.fetch.is_some()
            || q.settings.is_some()
            || !q.pipe_operators.is_empty()
            || !q.locks.is_empty()
        {
            return ControlFlow::Break("unsupported_replay_query_block");
        }
        ControlFlow::Continue(())
    }

    fn pre_visit_table_factor(&mut self, t: &mut TableFactor) -> ControlFlow<Self::Break> {
        let TableFactor::Table {
            name,
            alias,
            args: None,
            version: None,
            sample: None,
            with_hints,
            partitions,
            index_hints,
            json_path: None,
            with_ordinality: false,
            ..
        } = t
        else {
            return ControlFlow::Break("unsupported_replay_relation");
        };
        if !with_hints.is_empty() || !partitions.is_empty() || !index_hints.is_empty() {
            return ControlFlow::Break("unsupported_replay_relation");
        }
        let Some(parts) = name
            .0
            .iter()
            .map(|p| p.as_ident().map(ident))
            .collect::<Option<Vec<_>>>()
        else {
            return ControlFlow::Break("unsupported_replay_relation");
        };
        let (db, schema, table) = match parts.as_slice() {
            [t] => (self.database, self.schema, t),
            [s, t] => (self.database, s.as_str(), t),
            [d, s, t] => (d.as_str(), s.as_str(), t),
            _ => return ControlFlow::Break("unsupported_replay_relation"),
        };
        let full = format!("{db}.{schema}.{table}");
        self.tables.push(full.clone());
        if let Some(sandbox) = self.sandbox {
            let short = format!("{db}.{table}");
            let mut keys = vec![full.as_str()];
            if db == self.database && schema == self.schema {
                keys.extend([short.as_str(), table.as_str()]);
            }
            let mut targets = keys
                .into_iter()
                .filter_map(|k| self.mapping.get_key_value(k));
            let Some((source, target)) = targets.next() else {
                return ControlFlow::Break("table_not_enrolled");
            };
            if targets.any(|(_, other)| other != target) {
                return ControlFlow::Break("ambiguous_snapshot_mapping");
            }
            self.enrolled.push(source.clone());
            let Ok(parts) = path(target) else {
                return ControlFlow::Break("snapshot_mapping_identifier_unsupported");
            };
            let (target_db, target_schema, target_table) = match parts.as_slice() {
                [d, t] => (*d, "public", *t),
                [d, s, t] => (*d, *s, *t),
                _ => return ControlFlow::Break("snapshot_mapping_outside_sandbox"),
            };
            if target_db != sandbox
                || db == sandbox
                || target_schema.eq_ignore_ascii_case("information_schema")
            {
                return ControlFlow::Break("snapshot_mapping_outside_sandbox");
            }
            if alias.is_none() {
                *alias = Some(TableAlias {
                    name: Ident::with_quote('"', table),
                    columns: vec![],
                    explicit: true,
                    at: None,
                });
            }
            *name = ObjectName::from(vec![
                Ident::with_quote('"', target_db),
                Ident::with_quote('"', target_schema),
                Ident::with_quote('"', target_table),
            ]);
        }
        ControlFlow::Continue(())
    }

    fn pre_visit_expr(&mut self, e: &mut Expr) -> ControlFlow<Self::Break> {
        match e {
            Expr::Value(_)
            | Expr::Identifier(_)
            | Expr::Nested(_)
            | Expr::BinaryOp { .. }
            | Expr::UnaryOp { .. }
            | Expr::IsNull(_)
            | Expr::IsNotNull(_)
            | Expr::Between { .. }
            | Expr::InList { .. }
            | Expr::Cast { .. }
            | Expr::Case { .. } => {}
            Expr::CompoundIdentifier(parts) if parts.len() == 2 => {}
            Expr::Function(f)
                if f.over.is_none() && f.filter.is_none() && f.within_group.is_empty() =>
            {
                let name = f.name.to_string().to_ascii_lowercase();
                if matches!(name.as_str(), "sum" | "avg" | "count" | "min" | "max") {
                    if !matches!(&f.args, FunctionArguments::List(args) if args.duplicate_treatment.is_none() && args.clauses.is_empty())
                    {
                        return ControlFlow::Break("unsupported_aggregate_shape");
                    }
                    self.aggregate = true;
                } else if !matches!(
                    name.as_str(),
                    "abs"
                        | "ceil"
                        | "floor"
                        | "round"
                        | "coalesce"
                        | "ifnull"
                        | "nullif"
                        | "date_trunc"
                        | "date_format"
                        | "year"
                        | "month"
                        | "day"
                        | "hour"
                        | "lower"
                        | "upper"
                        | "length"
                        | "substring"
                        | "concat"
                ) {
                    return ControlFlow::Break("unsupported_replay_function");
                }
            }
            _ => return ControlFlow::Break("unsupported_replay_expression"),
        }
        ControlFlow::Continue(())
    }
}

fn canonical_aliases(query: &mut Query) {
    let SetExpr::Select(select) = query.body.as_mut() else {
        return;
    };
    let mut inputs = BTreeMap::new();
    let mut outputs = BTreeMap::new();
    for group in &mut select.from {
        for factor in std::iter::once(&mut group.relation)
            .chain(group.joins.iter_mut().map(|j| &mut j.relation))
        {
            if let TableFactor::Table {
                alias: Some(alias), ..
            } = factor
            {
                let name = Ident::with_quote('"', format!("$input{}", inputs.len()));
                inputs.insert(ident(&alias.name), name.clone());
                alias.name = name;
                alias.explicit = true;
            }
        }
    }
    for projection in &mut select.projection {
        if let SelectItem::ExprWithAlias { alias, .. } = projection {
            let name = Ident::with_quote('"', format!("$output{}", outputs.len()));
            outputs.insert(ident(alias), name.clone());
            *alias = name;
        }
    }
    if let Some(order) = &mut query.order_by
        && let OrderByKind::Expressions(keys) = &mut order.kind
    {
        for k in keys {
            if let Expr::Identifier(name) = &mut k.expr
                && let Some(alias) = outputs.get(&ident(name))
            {
                *name = alias.clone();
            }
        }
    }
    let _ = sqlparser::ast::visit_expressions_mut(query, |e| {
        if let Expr::CompoundIdentifier(parts) = e
            && parts.len() == 2
            && let Some(alias) = inputs.get(&ident(&parts[0]))
        {
            parts[0] = alias.clone();
        }
        ControlFlow::<()>::Continue(())
    });
}

pub fn structure(
    query: &Query,
    database: &str,
    schema: &str,
    columns: &[String],
    mapping: &BTreeMap<String, String>,
    sandbox: Option<&str>,
) -> Result<Structure, &'static str> {
    let SetExpr::Select(select) = query.body.as_ref() else {
        return Err("single_select_required");
    };
    if select.into.is_some() || !select.optimizer_hints.is_empty() || select.top.is_some() {
        return Err("unsupported_replay_query_block");
    }
    let mut rewritten = query.clone();
    let mut visit = Relations {
        database,
        schema,
        sandbox,
        mapping,
        tables: vec![],
        enrolled: vec![],
        blocks: 0,
        aggregate: false,
    };
    if let ControlFlow::Break(reason) = rewritten.visit(&mut visit) {
        return Err(reason);
    }
    if visit.tables.is_empty() {
        return Err("no_enrolled_relation");
    }
    let order = match &query.order_by {
        None => Some(vec![]),
        Some(o) => match &o.kind {
            OrderByKind::Expressions(keys) => keys
                .iter()
                .map(|k| match &k.expr {
                    Expr::Value(v) => match &v.value {
                        Value::Number(n, _) => n
                            .parse::<usize>()
                            .ok()
                            .and_then(|n| n.checked_sub(1))
                            .filter(|i| *i < columns.len()),
                        _ => None,
                    },
                    Expr::Identifier(name) => {
                        let key = ident(name);
                        let mut matches = columns.iter().enumerate().filter(|(_, c)| **c == key);
                        let first = matches.next()?.0;
                        matches.next().is_none().then_some(first)
                    }
                    _ => None,
                })
                .collect(),
            _ => None,
        },
    };
    let mut canonical = query.clone();
    canonical_aliases(&mut canonical);
    // Keep positional references in ordering and grouping distinct in the family.
    let group_positions: Vec<_> = match &select.group_by {
        GroupByExpr::Expressions(keys, _) => keys
            .iter()
            .enumerate()
            .filter_map(|(i, e)| {
                if let Expr::Value(v) = e
                    && let Value::Number(n, _) = &v.value
                {
                    Some((i, n))
                } else {
                    None
                }
            })
            .collect(),
        _ => vec![],
    };
    let positions = format!("{order:?}:{group_positions:?}");
    let _ = sqlparser::ast::visit_expressions_mut(&mut canonical, |expr| {
        if let Expr::Value(v) = expr {
            v.value = Value::Placeholder(
                match v.value {
                    Value::Number(..) => "?number",
                    Value::Boolean(_) => "?boolean",
                    Value::Null => "?null",
                    Value::Placeholder(_) => "?parameter",
                    _ => "?string",
                }
                .into(),
            );
        }
        ControlFlow::<()>::Continue(())
    });
    let joins = select.from.len() == 1
        && select.from.iter().flat_map(|t| &t.joins).all(|j| {
            matches!(
                &j.join_operator,
                JoinOperator::Inner(JoinConstraint::On(Expr::BinaryOp {
                    op: BinaryOperator::Eq,
                    ..
                })) | JoinOperator::Join(JoinConstraint::On(Expr::BinaryOp {
                    op: BinaryOperator::Eq,
                    ..
                }))
            )
        });
    let canonical = canonical.to_string();
    let grouped_aggregate = visit.aggregate
        && joins
        && matches!(&select.group_by, GroupByExpr::Expressions(keys,modifiers) if !keys.is_empty() && modifiers.is_empty());
    Ok(Structure {
        family: format!(
            "{:x}",
            Sha256::digest(format!(
                "lakespace-autopilot/1:{database}:{schema}:{positions}:{canonical}"
            ))
        ),
        canonical,
        tables: visit.tables,
        enrolled: visit.enrolled,
        order,
        grouped_aggregate,
        replay: sandbox.map(|_| rewritten.to_string()),
    })
}
