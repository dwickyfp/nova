//! Semantic expressions (R11): one metric or field expression of a semantic
//! model, parsed by the engine's grammar so the app reads its structure
//! without a parser of its own.
//!
//! The analysis lists every column reference with its byte span in the text
//! (the app qualifies names by replacing those spans), and the outermost
//! aggregate calls with the columns they read and, for a call with one
//! argument, that argument's top-level `+`/`-` operands. Aggregates are the
//! registry's ([`crate::functions`]), under a canonical name or a synonym.
//! Subqueries, variables and placeholders, window calls and comments are
//! refused: a semantic expression is a value over one row group.

use std::collections::BTreeSet;
use std::ops::ControlFlow;

use sqlparser::ast::{
    AccessExpr, BinaryOperator, DuplicateTreatment, Expr, Function, FunctionArg, FunctionArgExpr,
    FunctionArguments, ObjectNamePart, Query, Value, Visit, Visitor,
};
use sqlparser::tokenizer::Span;

use crate::error::Result;
use crate::functions::{self, Kind};
use crate::parser::util::position;
use crate::parser::{LakeSpaceParser, byte_offset};

/// The version of what [`analyze_expression`] answers. Bump it with any change
/// to the grammar or rules that can change an answer: the app caches answers
/// by this version and the expression text.
pub const DIALECT: &str = "lakespace-sql/1";

/// Why an expression that parses is not a semantic expression.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    Comment,
    Subquery,
    Variable,
    Window,
}

impl Refusal {
    pub fn as_str(self) -> &'static str {
        match self {
            Refusal::Comment => "comment",
            Refusal::Subquery => "subquery",
            Refusal::Variable => "variable",
            Refusal::Window => "window",
        }
    }
}

/// A column reference: its name parts as written (without quotes) and its
/// byte range in the text, end exclusive.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ColumnReference {
    pub parts: Vec<String>,
    pub quoted: Vec<bool>,
    pub bytes: std::ops::Range<usize>,
}

/// An outermost aggregate call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Aggregate {
    /// The registry's name (`SUM`, `STDDEV_SAMP` for `STDDEV`).
    pub function: String,
    pub distinct: bool,
    /// The call as the engine prints it.
    pub text: String,
    /// Indexes into [`ExpressionAnalysis::columns`] of the columns it reads.
    pub columns: Vec<usize>,
    /// With one argument whose top level adds or subtracts: the operands as
    /// printed, left to right (`SUM(a - b + c)`: `a`, `b`, `c`).
    pub terms: Vec<String>,
}

/// The structure of one semantic expression.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExpressionAnalysis {
    pub columns: Vec<ColumnReference>,
    pub aggregates: Vec<Aggregate>,
    /// The expression is one aggregate call, inside any parentheses.
    pub whole: bool,
}

/// Parses and analyses one expression: a syntax error is `Err`, a parsed
/// expression that is not a semantic expression is `Ok(Err(refusal))`.
pub fn analyze_expression(sql: &str) -> Result<std::result::Result<ExpressionAnalysis, Refusal>> {
    let parsed = LakeSpaceParser::new().parse_expression(sql)?;
    if parsed.comment {
        return Ok(Err(Refusal::Comment));
    }
    let mut walk = Walk {
        sql,
        columns: Vec::new(),
        aggregates: Vec::new(),
        depth: 0,
        not_columns: BTreeSet::new(),
    };
    if let ControlFlow::Break(refusal) = parsed.expr.visit(&mut walk) {
        return Ok(Err(refusal));
    }
    let mut top = &parsed.expr;
    while let Expr::Nested(inner) = top {
        top = inner;
    }
    let whole = walk.aggregates.len() == 1
        && matches!(top, Expr::Function(f) if aggregate_name(f).is_some());
    Ok(Ok(ExpressionAnalysis {
        columns: walk.columns,
        aggregates: walk.aggregates,
        whole,
    }))
}

struct Walk<'a> {
    sql: &'a str,
    columns: Vec<ColumnReference>,
    aggregates: Vec<Aggregate>,
    /// How many aggregate calls enclose the current expression.
    depth: usize,
    /// Identifiers that are not columns, by where they start: a field after
    /// `.` in a path, and a date unit written as a function's first argument.
    not_columns: BTreeSet<(u64, u64)>,
}

impl Walk<'_> {
    fn bytes(&self, span: Span) -> std::ops::Range<usize> {
        byte_offset(self.sql, position(span.start))..byte_offset(self.sql, position(span.end))
    }

    fn column(&mut self, idents: &[sqlparser::ast::Ident]) {
        let (Some(first), Some(last)) = (idents.first(), idents.last()) else {
            return;
        };
        if self
            .not_columns
            .contains(&(first.span.start.line, first.span.start.column))
        {
            return;
        }
        let bytes = self.bytes(Span::new(first.span.start, last.span.end));
        let index = self.columns.len();
        self.columns.push(ColumnReference {
            parts: idents.iter().map(|i| i.value.clone()).collect(),
            quoted: idents.iter().map(|i| i.quote_style.is_some()).collect(),
            bytes,
        });
        if self.depth > 0
            && let Some(outer) = self.aggregates.last_mut()
        {
            outer.columns.push(index);
        }
    }

    fn skip(&mut self, e: &Expr) {
        let start = match e {
            Expr::Identifier(i) => i.span.start,
            Expr::CompoundIdentifier(parts) => match parts.first() {
                Some(i) => i.span.start,
                None => return,
            },
            _ => return,
        };
        self.not_columns.insert((start.line, start.column));
    }
}

impl Visitor for Walk<'_> {
    type Break = Refusal;

    fn pre_visit_query(&mut self, _query: &Query) -> ControlFlow<Refusal> {
        ControlFlow::Break(Refusal::Subquery)
    }

    fn pre_visit_expr(&mut self, e: &Expr) -> ControlFlow<Refusal> {
        match e {
            Expr::Subquery(_) | Expr::Exists { .. } | Expr::InSubquery { .. } => {
                return ControlFlow::Break(Refusal::Subquery);
            }
            Expr::Value(v) if matches!(v.value, Value::Placeholder(_)) => {
                return ControlFlow::Break(Refusal::Variable);
            }
            Expr::Identifier(i) => self.column(std::slice::from_ref(i)),
            Expr::CompoundIdentifier(parts) => self.column(parts),
            Expr::CompoundFieldAccess { access_chain, .. } => {
                for access in access_chain {
                    if let AccessExpr::Dot(field) = access {
                        self.skip(field);
                    }
                }
            }
            Expr::Function(f) => {
                if f.over.is_some() {
                    return ControlFlow::Break(Refusal::Window);
                }
                if matches!(f.args, FunctionArguments::Subquery(_)) {
                    return ControlFlow::Break(Refusal::Subquery);
                }
                if function_name(f)
                    .and_then(registry)
                    .is_some_and(|known| known.unit_first)
                    && let Some(FunctionArg::Unnamed(FunctionArgExpr::Expr(unit))) =
                        arguments(f).first()
                {
                    self.skip(unit);
                }
                if let Some(name) = aggregate_name(f) {
                    if self.depth == 0 {
                        self.aggregates.push(Aggregate {
                            function: name.to_string(),
                            distinct: matches!(
                                &f.args,
                                FunctionArguments::List(list)
                                    if list.duplicate_treatment == Some(DuplicateTreatment::Distinct)
                            ),
                            text: e.to_string(),
                            columns: Vec::new(),
                            terms: terms(f),
                        });
                    }
                    self.depth += 1;
                }
            }
            _ => {}
        }
        ControlFlow::Continue(())
    }

    fn post_visit_expr(&mut self, e: &Expr) -> ControlFlow<Refusal> {
        if let Expr::Function(f) = e
            && aggregate_name(f).is_some()
        {
            self.depth -= 1;
        }
        ControlFlow::Continue(())
    }
}

/// A one-part function name as written.
fn function_name(f: &Function) -> Option<&str> {
    match f.name.0.as_slice() {
        [ObjectNamePart::Identifier(i)] => Some(i.value.as_str()),
        _ => None,
    }
}

/// The registry's function for a name, through a synonym if needed.
fn registry(name: &str) -> Option<&'static functions::Function> {
    functions::lookup(name).or_else(|| functions::lookup(functions::synonym(name)?))
}

/// The registry's name of an aggregate call.
fn aggregate_name(f: &Function) -> Option<&'static str> {
    let known = registry(function_name(f)?)?;
    (known.kind == Kind::Aggregate).then_some(known.name)
}

fn arguments(f: &Function) -> &[FunctionArg] {
    match &f.args {
        FunctionArguments::List(list) => &list.args,
        _ => &[],
    }
}

/// The top-level `+`/`-` operands of a one-argument call, when there are two
/// or more.
fn terms(f: &Function) -> Vec<String> {
    let [FunctionArg::Unnamed(FunctionArgExpr::Expr(argument))] = arguments(f) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    additive(argument, &mut out);
    if out.len() < 2 {
        return Vec::new();
    }
    out.iter().map(ToString::to_string).collect()
}

fn additive<'e>(e: &'e Expr, out: &mut Vec<&'e Expr>) {
    match e {
        Expr::BinaryOp {
            left,
            op: BinaryOperator::Plus | BinaryOperator::Minus,
            right,
        } => {
            additive(left, out);
            out.push(right);
        }
        _ => out.push(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn analysed(sql: &str) -> ExpressionAnalysis {
        analyze_expression(sql).unwrap().unwrap()
    }

    fn spans(sql: &str) -> Vec<&str> {
        analysed(sql)
            .columns
            .iter()
            .map(|c| &sql[c.bytes.clone()])
            .collect()
    }

    #[test]
    fn columns_carry_their_parts_and_exact_spans() {
        let sql = "SUM(`orders`.`amount`) / NULLIF(COUNT(DISTINCT customer_id), 0) + é_x";
        let sql = sql.replace("é_x", "\"é x\"");
        let a = analysed(&sql);
        assert_eq!(spans(&sql), ["`orders`.`amount`", "customer_id", "\"é x\""]);
        assert_eq!(a.columns[0].parts, ["orders", "amount"]);
        assert_eq!(a.columns[0].quoted, [true, true]);
        assert_eq!(a.columns[1].quoted, [false]);
        assert_eq!(a.columns[2].parts, ["é x"]);
    }

    #[test]
    fn outermost_aggregates_list_their_columns_and_terms() {
        let a = analysed("sum(price * qty - discount + `fee`) / sum(qty)");
        assert!(!a.whole);
        assert_eq!(a.aggregates.len(), 2);
        assert_eq!(a.aggregates[0].function, "SUM");
        assert_eq!(a.aggregates[0].columns, [0, 1, 2, 3]);
        assert_eq!(a.aggregates[0].terms, ["price * qty", "discount", "`fee`"]);
        assert_eq!(a.aggregates[1].columns, [4]);
        assert!(a.aggregates[1].terms.is_empty());
    }

    #[test]
    fn a_single_aggregate_is_whole_and_nested_aggregates_are_inside_it() {
        let a = analysed("(SUM(DISTINCT a))");
        assert!(a.whole);
        assert!(a.aggregates[0].distinct);
        assert_eq!(a.aggregates[0].text, "SUM(DISTINCT a)");
        let a = analysed("MAX(a) + 1");
        assert!(!a.whole);
        let a = analysed("stddev(x)");
        assert_eq!(a.aggregates[0].function, "STDDEV_SAMP");
        let a = analysed("upper(x)");
        assert!(a.aggregates.is_empty() && !a.whole);
    }

    #[test]
    fn units_and_path_fields_are_not_columns() {
        assert_eq!(spans("DATE_ADD(DAY, 1, order_date)"), ["order_date"]);
        assert_eq!(spans("dateadd(day, 1, order_date)"), ["order_date"]);
        assert_eq!(spans("payload:customer.name"), ["payload"]);
    }

    #[test]
    fn what_is_not_a_semantic_expression_is_refused() {
        for (sql, why) in [
            ("a -- note", Refusal::Comment),
            ("/*+ hint */ a", Refusal::Comment),
            ("(SELECT max(a) FROM t)", Refusal::Subquery),
            ("a IN (SELECT b FROM t)", Refusal::Subquery),
            ("EXISTS (SELECT 1)", Refusal::Subquery),
            ("a + ?", Refusal::Variable),
            ("a + $1", Refusal::Variable),
            ("SUM(a) OVER (PARTITION BY b)", Refusal::Window),
        ] {
            assert_eq!(analyze_expression(sql).unwrap(), Err(why), "{sql}");
        }
    }

    #[test]
    fn syntax_errors_and_trailing_text_are_errors() {
        for sql in [
            "",
            "   ",
            "a +",
            "a b c",
            "a; DROP TABLE t",
            "SUM(a) AS total",
            "a != b",
        ] {
            assert!(analyze_expression(sql).is_err(), "{sql}");
        }
    }
}
