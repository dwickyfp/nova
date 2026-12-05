//! Lowers a validated LakeSpace query to the upstream AST DataFusion plans.
//!
//! - Complex-type references (`lakespace$type$N`) become a resolved type that
//!   carries the canonical LakeSpace type text for [`super::types::LakeSpaceTypePlanner`].
//! - Variant colon paths become `lakespace$variant_get` calls.
//! - `* ILIKE` and `* RENAME`, which DataFusion does not apply, become explicit
//!   select lists. Each needs the wildcard's columns, so the session plans a
//!   probe of the select's `FROM` first ([`find_expansion`], [`apply_expansion`]).

use std::collections::HashSet;
use std::ops::ControlFlow;

use datafusion::common::{DFSchemaRef, TableReference};
use sqlparser::ast::helpers::attached_token::AttachedToken;
use sqlparser::ast::{
    Cte, DataType, Expr, Function, FunctionArg, FunctionArgExpr, FunctionArgumentList,
    FunctionArguments, GroupByExpr, Ident, JsonPathElem, ObjectName, ObjectNamePart, Query,
    RenameSelectItem, Select, SelectItem, SetExpr, Value, Visit, VisitMut, Visitor, VisitorMut,
    WildcardAdditionalOptions, With, visit_expressions_mut, visit_relations,
};

use crate::ast::folded;
use crate::error::{ErrorCode, LakeSpaceError};
use crate::parser::TYPE_REF_PREFIX;
use crate::types::LakeSpaceType;

use super::RESOLVED_TYPE;
use super::variant::VARIANT_GET;

fn internal_name(name: &str) -> ObjectName {
    ObjectName(vec![ObjectNamePart::Identifier(Ident::new(name))])
}

fn call(name: &str, args: Vec<Expr>) -> Expr {
    Expr::Function(Function {
        name: internal_name(name),
        uses_odbc_syntax: false,
        parameters: FunctionArguments::None,
        args: FunctionArguments::List(FunctionArgumentList {
            duplicate_treatment: None,
            args: args
                .into_iter()
                .map(|e| FunctionArg::Unnamed(FunctionArgExpr::Expr(e)))
                .collect(),
            clauses: vec![],
        }),
        filter: None,
        null_treatment: None,
        over: None,
        within_group: vec![],
    })
}

/// Rewrites type references, variant paths and function calls in place.
pub(crate) fn lower_expressions(
    query: &mut Query,
    refs: &[LakeSpaceType],
    user_functions: &std::collections::BTreeSet<String>,
) -> Result<(), LakeSpaceError> {
    let flow = visit_expressions_mut(query, |e| {
        match e {
            Expr::Cast { data_type, .. } => {
                if let DataType::Custom(name, modifiers) = data_type
                    && let [ObjectNamePart::Identifier(id)] = name.0.as_slice()
                    && let Some(n) = id.value.strip_prefix(TYPE_REF_PREFIX)
                {
                    let Some(t) = n.parse::<usize>().ok().and_then(|i| refs.get(i)) else {
                        return ControlFlow::Break(LakeSpaceError::new(
                            ErrorCode::SyntaxError,
                            "unknown type",
                        ));
                    };
                    *name = internal_name(RESOLVED_TYPE);
                    *modifiers = vec![t.to_string()];
                }
            }
            // Only canonical and the session's user functions reach
            // DataFusion (functions.rs).
            Expr::Function(_) => {
                if let Err(err) = super::functions::lower_call(e, user_functions) {
                    return ControlFlow::Break(err);
                }
            }
            Expr::JsonAccess { value, path } => {
                let mut args = vec![std::mem::replace(value.as_mut(), Expr::value(Value::Null))];
                for step in std::mem::take(&mut path.path) {
                    args.push(match step {
                        JsonPathElem::Dot { key, .. } => {
                            Expr::value(Value::SingleQuotedString(key))
                        }
                        JsonPathElem::Bracket { key } | JsonPathElem::ColonBracket { key } => key,
                    });
                }
                *e = call(VARIANT_GET, args);
            }
            _ => {}
        }
        ControlFlow::Continue(())
    });
    match flow {
        ControlFlow::Break(err) => Err(err),
        ControlFlow::Continue(()) => Ok(()),
    }
}

/// Whether a select item is a wildcard with a modifier DataFusion ignores.
fn needs_expansion(item: &SelectItem) -> bool {
    match item {
        SelectItem::Wildcard(o) | SelectItem::QualifiedWildcard(_, o) => {
            o.opt_ilike.is_some() || o.opt_rename.is_some()
        }
        _ => false,
    }
}

/// The selects directly in a query body, in display order; nested queries
/// are visited on their own.
fn body_selects<'a>(body: &'a SetExpr, out: &mut Vec<&'a Select>) {
    match body {
        SetExpr::Select(s) => out.push(s.as_ref()),
        SetExpr::SetOperation { left, right, .. } => {
            body_selects(left, out);
            body_selects(right, out);
        }
        _ => {}
    }
}

fn body_selects_mut<'a>(body: &'a mut SetExpr, out: &mut Vec<&'a mut Select>) {
    match body {
        SetExpr::Select(s) => out.push(s.as_mut()),
        SetExpr::SetOperation { left, right, .. } => {
            body_selects_mut(left, out);
            body_selects_mut(right, out);
        }
        _ => {}
    }
}

/// Wildcard options DataFusion applies itself (`EXCLUDE`, `EXCEPT`).
fn probe_options(o: &WildcardAdditionalOptions) -> WildcardAdditionalOptions {
    WildcardAdditionalOptions {
        opt_ilike: None,
        opt_replace: None,
        opt_rename: None,
        ..o.clone()
    }
}

/// The single-part relation names a node reads: the names a CTE can match.
pub(super) fn relation_names<V: Visit>(node: &V) -> HashSet<String> {
    let mut out = HashSet::new();
    let _ = visit_relations(node, |name: &ObjectName| {
        if let [ObjectNamePart::Identifier(id)] = name.0.as_slice() {
            out.insert(folded(id));
        }
        ControlFlow::<()>::Continue(())
    });
    out
}

/// Finds the innermost select with a wildcard to expand and builds the probe
/// query whose output columns are that wildcard's columns.
struct Finder {
    scopes: Vec<Option<With>>,
}

/// The CTEs in `scopes` (outermost first) that a probe reading `needed`
/// relations reads, directly or through other CTEs, as one `WITH`.
pub(super) fn scoped_with(
    scopes: &[Option<With>],
    mut needed: HashSet<String>,
    with_token: AttachedToken,
) -> Option<With> {
    let mut ctes: Vec<Cte> = Vec::new();
    let mut recursive = false;
    for with in scopes.iter().flatten() {
        recursive |= with.recursive;
        for cte in &with.cte_tables {
            // An inner definition shadows an outer one with the same name.
            let name = folded(&cte.alias.name);
            ctes.retain(|c| folded(&c.alias.name) != name);
            ctes.push(cte.clone());
        }
    }
    loop {
        let reads: Vec<HashSet<String>> = ctes
            .iter()
            .filter(|c| needed.contains(&folded(&c.alias.name)))
            .map(|c| relation_names(&c.query))
            .collect();
        let before = needed.len();
        needed.extend(reads.into_iter().flatten());
        if needed.len() == before {
            break;
        }
    }
    ctes.retain(|c| needed.contains(&folded(&c.alias.name)));
    (!ctes.is_empty()).then_some(With {
        with_token,
        recursive,
        cte_tables: ctes,
    })
}

impl Finder {
    fn probe(&self, query: &Query, select: &Select, item: &SelectItem) -> Query {
        let projection = vec![match item {
            SelectItem::Wildcard(o) => SelectItem::Wildcard(probe_options(o)),
            SelectItem::QualifiedWildcard(k, o) => {
                SelectItem::QualifiedWildcard(k.clone(), probe_options(o))
            }
            other => other.clone(),
        }];
        let mut probe_select = select.clone();
        probe_select.projection = projection;
        probe_select.distinct = None;
        probe_select.selection = None;
        probe_select.group_by = GroupByExpr::Expressions(vec![], vec![]);
        probe_select.having = None;
        probe_select.qualify = None;
        probe_select.named_window = vec![];
        probe_select.sort_by = vec![];
        // Only the CTEs the probe reads: the select's own CTE and the ones
        // after it may not be lowered yet.
        let mut probe = query.clone();
        probe.with = scoped_with(
            &self.scopes,
            relation_names(&probe_select.from),
            query
                .with
                .as_ref()
                .map(|w| w.with_token.clone())
                .unwrap_or_else(AttachedToken::empty),
        );
        probe.body = Box::new(SetExpr::Select(Box::new(probe_select)));
        probe.order_by = None;
        probe.limit_clause = None;
        probe.fetch = None;
        probe
    }
}

impl Visitor for Finder {
    type Break = Query;

    fn pre_visit_query(&mut self, query: &Query) -> ControlFlow<Query> {
        self.scopes.push(query.with.clone());
        ControlFlow::Continue(())
    }

    fn post_visit_query(&mut self, query: &Query) -> ControlFlow<Query> {
        let mut selects = Vec::new();
        body_selects(&query.body, &mut selects);
        for select in selects {
            if let Some(item) = select.projection.iter().find(|i| needs_expansion(i)) {
                return ControlFlow::Break(self.probe(query, select, item));
            }
        }
        self.scopes.pop();
        ControlFlow::Continue(())
    }
}

/// The probe for the next wildcard to expand, if any.
pub(crate) fn find_expansion(query: &Query) -> Option<Query> {
    match query.visit(&mut Finder { scopes: vec![] }) {
        ControlFlow::Break(probe) => Some(probe),
        ControlFlow::Continue(()) => None,
    }
}

/// Replaces the wildcard [`find_expansion`] found with explicit columns,
/// given the probe's output schema.
pub(crate) fn apply_expansion(
    query: &mut Query,
    columns: &DFSchemaRef,
) -> Result<(), LakeSpaceError> {
    struct Apply<'a> {
        columns: &'a DFSchemaRef,
    }
    impl VisitorMut for Apply<'_> {
        type Break = Result<(), LakeSpaceError>;

        fn post_visit_query(&mut self, query: &mut Query) -> ControlFlow<Self::Break> {
            let mut selects = Vec::new();
            body_selects_mut(&mut query.body, &mut selects);
            for select in selects {
                if let Some(at) = select.projection.iter().position(needs_expansion) {
                    let item = select.projection.remove(at);
                    let r = expand(&item, self.columns).map(|items| {
                        select.projection.splice(at..at, items);
                    });
                    return ControlFlow::Break(r);
                }
            }
            ControlFlow::Continue(())
        }
    }
    match query.visit(&mut Apply { columns }) {
        ControlFlow::Break(r) => r,
        ControlFlow::Continue(()) => Ok(()),
    }
}

fn quoted(s: &str) -> Ident {
    Ident::with_quote('"', s)
}

fn column_ref(qualifier: Option<&TableReference>, name: &str) -> Expr {
    let mut parts: Vec<Ident> = match qualifier {
        None => vec![],
        Some(TableReference::Bare { table }) => vec![quoted(table)],
        Some(TableReference::Partial { schema, table }) => vec![quoted(schema), quoted(table)],
        Some(TableReference::Full {
            catalog,
            schema,
            table,
        }) => vec![quoted(catalog), quoted(schema), quoted(table)],
    };
    parts.push(quoted(name));
    if parts.len() == 1 {
        Expr::Identifier(parts.remove(0))
    } else {
        Expr::CompoundIdentifier(parts)
    }
}

/// `ILIKE` pattern match: `%` is any run, `_` one character, and the
/// comparison ignores case.
pub(crate) fn ilike(pattern: &str, name: &str) -> bool {
    let p: Vec<char> = pattern.to_lowercase().chars().collect();
    let s: Vec<char> = name.to_lowercase().chars().collect();
    // matches[j]: the pattern prefix so far matches s[..j].
    let mut matches = vec![false; s.len() + 1];
    matches[0] = true;
    for &pc in &p {
        let mut next = vec![false; s.len() + 1];
        match pc {
            '%' => {
                let mut any = false;
                for j in 0..=s.len() {
                    any |= matches[j];
                    next[j] = any;
                }
            }
            _ => {
                for j in 1..=s.len() {
                    next[j] = matches[j - 1] && (pc == '_' || pc == s[j - 1]);
                }
            }
        }
        matches = next;
    }
    matches[s.len()]
}

fn expand(item: &SelectItem, columns: &DFSchemaRef) -> Result<Vec<SelectItem>, LakeSpaceError> {
    let (SelectItem::Wildcard(o) | SelectItem::QualifiedWildcard(_, o)) = item else {
        return Ok(vec![item.clone()]);
    };
    let renames: Vec<(String, Ident)> = match &o.opt_rename {
        None => vec![],
        Some(RenameSelectItem::Single(r)) => vec![(folded(&r.ident), r.alias.clone())],
        Some(RenameSelectItem::Multiple(rs)) => rs
            .iter()
            .map(|r| (folded(&r.ident), r.alias.clone()))
            .collect(),
    };
    let replaces: Vec<(String, Expr)> = o
        .opt_replace
        .iter()
        .flat_map(|r| r.items.iter())
        .map(|r| (folded(&r.column_name), r.expr.clone()))
        .collect();
    let mut out = Vec::new();
    let mut used = vec![false; renames.len()];
    for (qualifier, field) in columns.iter() {
        let name = field.name();
        if let Some(p) = &o.opt_ilike
            && !ilike(&p.pattern, name)
        {
            continue;
        }
        let replaced = replaces
            .iter()
            .find(|(n, _)| n == name)
            .map(|(_, e)| e.clone());
        let rename = renames.iter().position(|(n, _)| n == name);
        let is_replaced = replaced.is_some();
        let expr = replaced.unwrap_or_else(|| column_ref(qualifier, name));
        out.push(match rename {
            Some(i) => {
                used[i] = true;
                SelectItem::ExprWithAlias {
                    expr,
                    alias: renames[i].1.clone(),
                }
            }
            None if is_replaced => SelectItem::ExprWithAlias {
                expr,
                alias: quoted(name),
            },
            None => SelectItem::UnnamedExpr(expr),
        });
    }
    if let Some(i) = used.iter().position(|u| !u) {
        return Err(LakeSpaceError::new(
            ErrorCode::ColumnNotFound,
            format!(
                "RENAME names column {}, which the * does not select",
                renames[i].0
            ),
        ));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::ilike;

    #[test]
    fn ilike_matches_like_patterns_ignoring_case() {
        assert!(ilike("a%", "Amount"));
        assert!(ilike("%_id", "order_id"));
        assert!(ilike("a_c", "ABC"));
        assert!(!ilike("a_c", "abbc"));
        assert!(ilike("%", ""));
        assert!(!ilike("x%", "amount"));
        assert!(ilike("%a%b%", "xxaYYbzz"));
    }
}
