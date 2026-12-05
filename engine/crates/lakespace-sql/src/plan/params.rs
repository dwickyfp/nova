//! Statement parameters (NSQL-LEX-008, NSQL-NAME-005).
//!
//! A statement names its values with `?` (numbered in order) or `$n` (by
//! position, from 1), and its names with `IDENTIFIER(:name)`. Values are
//! bound into the plan as typed literals after planning, so they never
//! appear in the statement text, are never parsed as SQL, and an error never
//! quotes them. A bound name replaces `IDENTIFIER(:name)` before planning and
//! resolves like a name written in the text.

use std::collections::BTreeMap;
use std::ops::ControlFlow;

use datafusion::common::{ParamValues, ScalarValue};
use datafusion::logical_expr::LogicalPlan;
use sqlparser::ast::{
    Expr, FunctionArg, FunctionArgExpr, Ident, ObjectName, ObjectNamePart, Query, Value,
    ValueWithSpan, VisitMut, VisitorMut,
};

use crate::error::{ErrorCode, LakeSpaceError, Result};

/// Values for a statement's parameters.
#[derive(Debug, Clone, Default)]
pub struct Parameters {
    /// `?` and `$n` values, in order.
    pub values: Vec<ScalarValue>,
    /// `IDENTIFIER(:name)` names, by parameter name without the colon.
    pub names: BTreeMap<String, String>,
}

impl Parameters {
    /// Positional values for `?` and `$n`.
    pub fn values(values: impl IntoIterator<Item = ScalarValue>) -> Self {
        Parameters {
            values: values.into_iter().collect(),
            names: BTreeMap::new(),
        }
    }

    /// Adds a name for `IDENTIFIER(:name)`.
    pub fn with_name(mut self, parameter: impl Into<String>, name: impl Into<String>) -> Self {
        self.names.insert(parameter.into(), name.into());
        self
    }
}

fn syntax(message: impl Into<String>) -> LakeSpaceError {
    LakeSpaceError::new(ErrorCode::SyntaxError, message)
}

/// Numbers `?` placeholders `$1`, `$2`, ... in order of appearance, and
/// binds `IDENTIFIER(:name)` from `params`. A statement uses `?` or `$n`, not
/// both.
pub(crate) fn bind_text(query: &mut Query, params: &Parameters) -> Result<()> {
    let mut binder = Binder {
        params,
        next: 0,
        numbered: false,
        error: None,
    };
    let _ = query.visit(&mut binder);
    if let Some(e) = binder.error {
        return Err(e);
    }
    if binder.next > 0 && binder.numbered {
        return Err(syntax("a statement uses ? or $n parameters, not both")
            .with_hint("number every parameter $1, $2, ... or write each as ?"));
    }
    Ok(())
}

struct Binder<'p> {
    params: &'p Parameters,
    /// `?` placeholders seen.
    next: usize,
    /// Whether a `$n` placeholder was seen.
    numbered: bool,
    error: Option<LakeSpaceError>,
}

impl Binder<'_> {
    /// The name `IDENTIFIER(:p)` stands for, as name parts.
    fn bound_name(&mut self, parameter: &str) -> Option<Vec<ObjectNamePart>> {
        let Some(name) = parameter
            .strip_prefix(':')
            .and_then(|p| self.params.names.get(p))
        else {
            self.error = Some(
                syntax(format!("no name is bound to {parameter}"))
                    .with_hint("bind a name to every IDENTIFIER parameter"),
            );
            return None;
        };
        match name_parts(name) {
            Some(parts) => Some(parts),
            None => {
                self.error = Some(
                    syntax(format!("the name bound to {parameter} is not a valid name")).with_hint(
                        "bind a name like t, s.t or db.s.t; quote a part with double quotes",
                    ),
                );
                None
            }
        }
    }
}

/// `t`, `s.t`, `db.s.t`, with `"quoted"` parts kept as written.
fn name_parts(name: &str) -> Option<Vec<ObjectNamePart>> {
    let mut parts = vec![];
    let mut rest = name;
    loop {
        let (ident, after) = if let Some(quoted) = rest.strip_prefix('"') {
            let end = quoted.find('"')?;
            let value = &quoted[..end];
            if value.is_empty() {
                return None;
            }
            (Ident::with_quote('"', value), &quoted[end + 1..])
        } else {
            let end = rest.find('.').unwrap_or(rest.len());
            let value = &rest[..end];
            let mut chars = value.chars();
            let first = chars.next()?;
            if !(first.is_ascii_alphabetic() || first == '_')
                || !chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$')
            {
                return None;
            }
            (Ident::new(value), &rest[end..])
        };
        parts.push(ObjectNamePart::Identifier(ident));
        if after.is_empty() {
            break;
        }
        rest = after.strip_prefix('.')?;
    }
    (parts.len() <= 3).then_some(parts)
}

/// The parameter of `IDENTIFIER(:p)`, if `part` is one.
fn identifier_parameter(part: &ObjectNamePart) -> Option<String> {
    let ObjectNamePart::Function(f) = part else {
        return None;
    };
    if !f.name.value.eq_ignore_ascii_case("IDENTIFIER") {
        return None;
    }
    match f.args.as_slice() {
        [
            FunctionArg::Unnamed(FunctionArgExpr::Expr(Expr::Value(ValueWithSpan {
                value: Value::Placeholder(p),
                ..
            }))),
        ] => Some(p.clone()),
        _ => None,
    }
}

impl VisitorMut for Binder<'_> {
    type Break = ();

    fn pre_visit_relation(&mut self, relation: &mut ObjectName) -> ControlFlow<()> {
        let mut parts = vec![];
        for part in &relation.0 {
            match identifier_parameter(part) {
                Some(p) => match self.bound_name(&p) {
                    Some(bound) => parts.extend(bound),
                    None => return ControlFlow::Break(()),
                },
                None => parts.push(part.clone()),
            }
        }
        if parts.len() > 3 {
            self.error = Some(syntax(
                "a name has at most three parts: database.schema.name",
            ));
            return ControlFlow::Break(());
        }
        relation.0 = parts;
        ControlFlow::Continue(())
    }

    fn pre_visit_expr(&mut self, expr: &mut Expr) -> ControlFlow<()> {
        if let Expr::Value(ValueWithSpan {
            value: Value::Placeholder(p),
            ..
        }) = expr
        {
            if p == "?" {
                self.next += 1;
                *p = format!("${}", self.next);
            } else if p.starts_with('$') {
                self.numbered = true;
            } else {
                self.error = Some(
                    syntax(format!("{p} is a name parameter"))
                        .with_hint("bind values with ? or $n; :name binds IDENTIFIER(:name)"),
                );
                return ControlFlow::Break(());
            }
        }
        ControlFlow::Continue(())
    }
}

/// Binds `params.values` into a plan's `$n` placeholders. Every placeholder
/// needs a value and every value a placeholder; a value of the wrong type is
/// `LAKESPACE_TYPE_MISMATCH`. Messages name the parameter, never its value.
pub(crate) fn bind_values(plan: LogicalPlan, params: &Parameters) -> Result<LogicalPlan> {
    let wanted = plan.get_parameter_fields().map_err(|_| {
        LakeSpaceError::new(
            ErrorCode::TypeMismatch,
            "a parameter is used where two different types are expected",
        )
        .with_hint("cast the parameter where it is used, for example $1::INT")
    })?;
    if wanted.len() != params.values.len() {
        return Err(syntax(format!(
            "the statement has {} parameters; {} values were bound",
            wanted.len(),
            params.values.len()
        ))
        .with_hint("bind one value for each ? or $n"));
    }
    if wanted.is_empty() {
        return Ok(plan);
    }
    for i in 1..=wanted.len() {
        if !wanted.contains_key(&format!("${i}")) {
            return Err(syntax(format!("the statement has no ${i} parameter"))
                .with_hint("number parameters $1, $2, ... without gaps"));
        }
    }
    for (i, value) in params.values.iter().enumerate() {
        let name = format!("${}", i + 1);
        if let Some(Some(field)) = wanted.get(&name)
            && !value.is_null()
            && value.data_type() != *field.data_type()
            && value.cast_to(field.data_type()).is_err()
        {
            return Err(LakeSpaceError::new(
                ErrorCode::TypeMismatch,
                format!("parameter {name} takes a {} value", field.data_type()),
            )
            .with_hint("bind a value of the parameter's type"));
        }
    }
    // Values of another type that convert are converted to the parameter's
    // type, so the plan keeps its types.
    let values = params
        .values
        .iter()
        .enumerate()
        .map(|(i, v)| match wanted.get(&format!("${}", i + 1)) {
            Some(Some(field)) if v.data_type() != *field.data_type() => {
                v.cast_to(field.data_type()).unwrap_or_else(|_| v.clone())
            }
            _ => v.clone(),
        })
        .map(Into::into)
        .collect();
    plan.with_param_values(ParamValues::List(values))
        .map_err(|_| {
            LakeSpaceError::new(
                ErrorCode::TypeMismatch,
                "a bound value does not fit its parameter",
            )
            .with_hint("bind a value of the parameter's type")
        })
}

#[cfg(test)]
mod tests {
    use super::name_parts;

    #[test]
    fn bound_names_parse_like_written_names() {
        assert_eq!(name_parts("t").unwrap().len(), 1);
        assert_eq!(name_parts("db.s.t").unwrap().len(), 3);
        assert_eq!(name_parts("\"My T\"").unwrap().len(), 1);
        assert_eq!(name_parts("s.\"a.b\"").unwrap().len(), 2);
        for bad in ["", "1t", "t;drop", "a.b.c.d", "t.", "\"\"", "t x"] {
            assert!(name_parts(bad).is_none(), "{bad}");
        }
    }
}
