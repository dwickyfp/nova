//! Spark Connect plans as LakeSpace statements.
//!
//! A relation becomes a typed LakeSpace query tree; no SQL text is written or
//! parsed, so nothing a client sends is interpolated anywhere. Every
//! operator wraps its input as a derived table, which keeps each step's
//! Spark meaning (a filter after a limit filters the limited rows). The
//! statement then runs like any other: admission validator, name
//! resolution, the role's row filters and masks, query record and audit.
//!
//! Literals are bound as typed values (`CAST($n AS <type>)`), never written
//! into the tree, and keep their Spark type: a literal never takes its type
//! from the column it is compared with, which could truncate it.
//!
//! What is served (M7-S0): `Read` of a named table without options,
//! `Project`, `Filter` and `Limit`; column references by one name, `*`,
//! aliases, literals, comparisons (`==`, `!=`, `<`, `<=`, `>`, `>=`,
//! `<=>`), `and`, `or`, `not`, `isnull`, `isnotnull` and `in`. Anything
//! else is `LAKESPACE_FEATURE_UNSUPPORTED`, naming what was refused, before any
//! object is resolved. Plans larger than [`Limits`] are refused as invalid.
//!
//! A column reference that names its DataFrame (`df.v`, a Spark plan ID) is
//! taken only when that DataFrame's columns are the operator's input
//! unchanged (the input itself, or through filters and limits); otherwise
//! it would bind by name to a different column than Spark binds, so it is
//! refused.

use std::fmt::Write as _;

use datafusion::common::ScalarValue;
use lakespace_sql::ast::{ParsedStatement, Statement};
use lakespace_sql::error::{ErrorCode, LakeSpaceError, Position};
use lakespace_sql::plan::Parameters;
use sqlparser::ast::{
    BinaryOperator, CastKind, DataType, ExactNumberInfo, Expr, GroupByExpr, Ident, LimitClause,
    ObjectName, ObjectNamePart, Query, Select, SelectFlavor, SelectItem, SetExpr, TableAlias,
    TableFactor, TableWithJoins, TimezoneInfo, UnaryOperator, Value, WildcardAdditionalOptions,
};

use crate::identifier;
use crate::proto::expression::{self, ExprType, literal::LiteralType};
use crate::proto::{self, Expression, Relation, plan, relation::RelType};

/// Bounds a plan must stay within before it is translated (SP-002).
#[derive(Debug, Clone, Copy)]
pub struct Limits {
    /// Relations nested in one another.
    pub max_depth: usize,
    /// Relations and expressions in the whole plan.
    pub max_nodes: usize,
    /// Literal values bound into the statement.
    pub max_literals: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Limits {
            max_depth: 32,
            max_nodes: 4096,
            max_literals: 1024,
        }
    }
}

/// A plan as a LakeSpace statement and the values bound into it.
#[derive(Debug, Clone)]
pub struct Translated {
    pub statement: ParsedStatement,
    pub parameters: Parameters,
}

fn unsupported(what: impl std::fmt::Display) -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::FeatureUnsupported,
        format!("{what} is not supported by Spark Connect on LakeSpace yet"),
    )
}

fn invalid(message: impl Into<String>) -> LakeSpaceError {
    LakeSpaceError::new(ErrorCode::SyntaxError, message)
}

/// The name of a protocol variant (`Join`, `ShowString`), for messages:
/// its `Debug` text up to the first parenthesis, without formatting the
/// rest of the message.
fn variant_name(v: &impl std::fmt::Debug) -> String {
    struct UpToParen(String);
    impl std::fmt::Write for UpToParen {
        fn write_str(&mut self, s: &str) -> std::fmt::Result {
            match s.find(['(', ' ', '{']) {
                Some(at) => {
                    self.0.push_str(&s[..at]);
                    Err(std::fmt::Error)
                }
                None if self.0.len() + s.len() > 64 => Err(std::fmt::Error),
                None => {
                    self.0.push_str(s);
                    Ok(())
                }
            }
        }
    }
    let mut out = UpToParen(String::new());
    let _ = write!(out, "{v:?}");
    out.0
}

/// The relation a plan reads. A command (writes, SQL, catalog changes)
/// and a compressed plan are not served.
pub fn root(plan: &proto::Plan) -> Result<&Relation, LakeSpaceError> {
    match &plan.op_type {
        Some(plan::OpType::Root(r)) => Ok(r),
        Some(plan::OpType::Command(c)) => Err(match &c.command_type {
            Some(t) => unsupported(format_args!("the {} command", variant_name(t))),
            None => invalid("the plan's command is empty"),
        }),
        Some(plan::OpType::CompressedOperation(_)) => Err(unsupported("a compressed plan")),
        None => Err(invalid("the plan is empty")),
    }
}

/// Translates the relation a plan reads.
pub fn plan(plan: &proto::Plan, limits: Limits) -> Result<Translated, LakeSpaceError> {
    relation(root(plan)?, limits)
}

/// Translates a relation into one LakeSpace query.
pub fn relation(rel: &Relation, limits: Limits) -> Result<Translated, LakeSpaceError> {
    let mut t = Translator {
        limits,
        nodes: 0,
        values: Vec::new(),
        derived: 0,
    };
    let layer = t.relation(rel, 1)?;
    Ok(Translated {
        statement: ParsedStatement {
            statement: Statement::Query(Box::new(layer.query)),
            index: 0,
            position: Position::new(1, 1),
            features: Vec::new(),
            type_refs: Vec::new(),
            stage_reads: Vec::new(),
        },
        parameters: Parameters::values(t.values),
    })
}

/// One translated relation: its query and the plan IDs whose columns are
/// its output unchanged.
struct Layer {
    query: Query,
    same_columns: Vec<i64>,
}

struct Translator {
    limits: Limits,
    nodes: usize,
    values: Vec<ScalarValue>,
    derived: usize,
}

impl Translator {
    fn count(&mut self) -> Result<(), LakeSpaceError> {
        self.nodes += 1;
        if self.nodes > self.limits.max_nodes {
            return Err(invalid(format!(
                "the plan has more than {} relations and expressions",
                self.limits.max_nodes
            )));
        }
        Ok(())
    }

    fn relation(&mut self, rel: &Relation, depth: usize) -> Result<Layer, LakeSpaceError> {
        if depth > self.limits.max_depth {
            return Err(invalid(format!(
                "the plan nests more than {} relations",
                self.limits.max_depth
            )));
        }
        self.count()?;
        let id = rel.common.as_ref().and_then(|c| c.plan_id);
        let mut layer = match &rel.rel_type {
            Some(RelType::Read(read)) => Layer {
                query: self.read(read)?,
                same_columns: vec![],
            },
            Some(RelType::Project(p)) => {
                let below = self.relation(input(&p.input)?, depth + 1)?;
                if p.expressions.is_empty() {
                    return Err(unsupported("a select of no columns"));
                }
                let items = p
                    .expressions
                    .iter()
                    .map(|e| self.select_item(e, &below.same_columns))
                    .collect::<Result<Vec<_>, _>>()?;
                Layer {
                    query: self.select(items, below.query, None),
                    same_columns: vec![],
                }
            }
            Some(RelType::Filter(f)) => {
                let below = self.relation(input(&f.input)?, depth + 1)?;
                let condition = f
                    .condition
                    .as_ref()
                    .ok_or_else(|| invalid("a filter has no condition"))?;
                let condition = self.expr(condition, &below.same_columns)?;
                Layer {
                    query: self.select(star(), below.query, Some(condition)),
                    same_columns: below.same_columns,
                }
            }
            Some(RelType::Limit(l)) => {
                let below = self.relation(input(&l.input)?, depth + 1)?;
                let n =
                    u64::try_from(l.limit).map_err(|_| invalid("a limit must not be negative"))?;
                let mut query = self.select(star(), below.query, None);
                query.limit_clause = Some(LimitClause::LimitOffset {
                    limit: Some(Expr::value(Value::Number(n.to_string(), false))),
                    offset: None,
                    limit_by: vec![],
                });
                Layer {
                    query,
                    same_columns: below.same_columns,
                }
            }
            Some(other) => {
                return Err(unsupported(format_args!(
                    "the {} relation",
                    variant_name(other)
                )));
            }
            None => return Err(invalid("a relation has no type")),
        };
        layer.same_columns.extend(id);
        Ok(layer)
    }

    fn read(&mut self, read: &proto::Read) -> Result<Query, LakeSpaceError> {
        if read.is_streaming {
            return Err(unsupported("a streaming read"));
        }
        match &read.read_type {
            Some(proto::read::ReadType::NamedTable(t)) => {
                if !t.options.is_empty() {
                    return Err(unsupported("a table read with options"));
                }
                let name = identifier::object_name(&t.unparsed_identifier)?;
                Ok(query(Select {
                    from: vec![TableWithJoins {
                        relation: TableFactor::Table {
                            name: ObjectName(
                                name.into_iter().map(ObjectNamePart::Identifier).collect(),
                            ),
                            alias: None,
                            args: None,
                            with_hints: vec![],
                            version: None,
                            with_ordinality: false,
                            partitions: vec![],
                            json_path: None,
                            sample: None,
                            index_hints: vec![],
                        },
                        joins: vec![],
                    }],
                    ..select(star())
                }))
            }
            Some(proto::read::ReadType::DataSource(_)) => {
                Err(unsupported("a read of files or a data source"))
            }
            None => Err(invalid("a read names no table")),
        }
    }

    /// `SELECT items FROM (input) AS spark_<n> [WHERE condition]`.
    fn select(&mut self, items: Vec<SelectItem>, input: Query, condition: Option<Expr>) -> Query {
        self.derived += 1;
        query(Select {
            from: vec![TableWithJoins {
                relation: TableFactor::Derived {
                    lateral: false,
                    subquery: Box::new(input),
                    alias: Some(TableAlias {
                        explicit: true,
                        name: Ident::new(format!("spark_{}", self.derived)),
                        columns: vec![],
                        at: None,
                    }),
                    sample: None,
                },
                joins: vec![],
            }],
            selection: condition,
            ..select(items)
        })
    }

    fn select_item(&mut self, e: &Expression, input: &[i64]) -> Result<SelectItem, LakeSpaceError> {
        match &e.expr_type {
            Some(ExprType::UnresolvedStar(s)) => {
                self.count()?;
                if s.unparsed_target.is_some() {
                    return Err(unsupported("a qualified * (t.*)"));
                }
                same_dataframe(s.plan_id, input)?;
                Ok(SelectItem::Wildcard(WildcardAdditionalOptions::default()))
            }
            Some(ExprType::Alias(a)) => {
                self.count()?;
                if a.metadata.is_some() {
                    return Err(unsupported("an alias with metadata"));
                }
                let [name] = a.name.as_slice() else {
                    return Err(unsupported("an alias of several names"));
                };
                let expr = a
                    .expr
                    .as_deref()
                    .ok_or_else(|| invalid("an alias has no expression"))?;
                Ok(SelectItem::ExprWithAlias {
                    expr: self.expr(expr, input)?,
                    alias: alias_ident(name)?,
                })
            }
            _ => Ok(SelectItem::UnnamedExpr(self.expr(e, input)?)),
        }
    }

    fn expr(&mut self, e: &Expression, input: &[i64]) -> Result<Expr, LakeSpaceError> {
        self.count()?;
        match &e.expr_type {
            Some(ExprType::UnresolvedAttribute(a)) => {
                if a.is_metadata_column == Some(true) {
                    return Err(unsupported("a metadata column"));
                }
                same_dataframe(a.plan_id, input)?;
                Ok(Expr::Identifier(identifier::column_name(
                    &a.unparsed_identifier,
                )?))
            }
            Some(ExprType::Literal(l)) => self.literal(l),
            Some(ExprType::UnresolvedFunction(f)) => self.function(f, input),
            Some(ExprType::Alias(a)) => {
                // An alias inside an expression names nothing (Spark drops it).
                self.expr(arg(&a.expr)?, input)
            }
            Some(ExprType::UnresolvedStar(_)) => Err(unsupported("* inside an expression")),
            Some(ExprType::ExpressionString(_)) => Err(unsupported(
                "an expression written as text (selectExpr, filter(\"...\"))",
            )
            .with_hint("build the expression with pyspark.sql.functions")),
            Some(other) => Err(unsupported(format_args!(
                "the {} expression",
                variant_name(other)
            ))),
            None => Err(invalid("an expression has no type")),
        }
    }

    fn function(
        &mut self,
        f: &expression::UnresolvedFunction,
        input: &[i64],
    ) -> Result<Expr, LakeSpaceError> {
        if f.is_distinct || f.is_user_defined_function {
            return Err(unsupported(format_args!(
                "function {}",
                identifier::shown(&f.function_name)
            )));
        }
        let mut args = f
            .arguments
            .iter()
            .map(|a| self.expr(a, input))
            .collect::<Result<Vec<_>, _>>()?;
        let arity = |n: usize| {
            if args.len() == n {
                Ok(())
            } else {
                Err(invalid(format!(
                    "{} takes {n} argument(s), not {}",
                    identifier::shown(&f.function_name),
                    args.len()
                )))
            }
        };
        let binary = |op: BinaryOperator, args: Vec<Expr>| {
            let mut it = args.into_iter();
            match (it.next(), it.next()) {
                (Some(left), Some(right)) => Ok(Expr::BinaryOp {
                    left: Box::new(Expr::Nested(Box::new(left))),
                    op,
                    right: Box::new(Expr::Nested(Box::new(right))),
                }),
                _ => Err(invalid("an operator is missing an operand")),
            }
        };
        // Spark resolves function names without case: the Python client
        // sends `isNull` for `Column.isNull()`.
        let name = f.function_name.to_ascii_lowercase();
        let op = match name.as_str() {
            "==" => Some(BinaryOperator::Eq),
            "!=" => Some(BinaryOperator::NotEq),
            "<" => Some(BinaryOperator::Lt),
            "<=" => Some(BinaryOperator::LtEq),
            ">" => Some(BinaryOperator::Gt),
            ">=" => Some(BinaryOperator::GtEq),
            "and" => Some(BinaryOperator::And),
            "or" => Some(BinaryOperator::Or),
            _ => None,
        };
        if let Some(op) = op {
            arity(2)?;
            return binary(op, args);
        }
        match name.as_str() {
            "<=>" => {
                arity(2)?;
                let right = args.pop();
                let left = args.pop();
                match (left, right) {
                    (Some(l), Some(r)) => Ok(Expr::IsNotDistinctFrom(
                        Box::new(Expr::Nested(Box::new(l))),
                        Box::new(Expr::Nested(Box::new(r))),
                    )),
                    _ => Err(invalid("an operator is missing an operand")),
                }
            }
            "not" | "isnull" | "isnotnull" => {
                arity(1)?;
                let e = Box::new(Expr::Nested(Box::new(args.remove(0))));
                Ok(match name.as_str() {
                    "not" => Expr::UnaryOp {
                        op: UnaryOperator::Not,
                        expr: e,
                    },
                    "isnull" => Expr::IsNull(e),
                    _ => Expr::IsNotNull(e),
                })
            }
            "in" => {
                if args.len() < 2 {
                    return Err(invalid("in takes a value and at least one candidate"));
                }
                let expr = Box::new(Expr::Nested(Box::new(args.remove(0))));
                Ok(Expr::InList {
                    expr,
                    list: args,
                    negated: false,
                })
            }
            _ => Err(unsupported(format_args!(
                "function {}",
                identifier::shown(&f.function_name)
            ))),
        }
    }

    /// A literal as a bound value of its own Spark type.
    fn literal(&mut self, l: &expression::Literal) -> Result<Expr, LakeSpaceError> {
        let (value, sql_type) = match &l.literal_type {
            Some(LiteralType::Null(t)) => {
                return match &t.kind {
                    None | Some(proto::data_type::Kind::Null(_)) => Ok(Expr::value(Value::Null)),
                    Some(_) => Err(unsupported("a typed NULL literal")),
                };
            }
            Some(LiteralType::Boolean(b)) => (ScalarValue::Boolean(Some(*b)), DataType::Boolean),
            Some(LiteralType::Short(v)) => (
                ScalarValue::Int16(Some(
                    i16::try_from(*v).map_err(|_| invalid("a short literal is out of range"))?,
                )),
                DataType::SmallInt(None),
            ),
            Some(LiteralType::Integer(v)) => (ScalarValue::Int32(Some(*v)), DataType::Int(None)),
            Some(LiteralType::Long(v)) => (ScalarValue::Int64(Some(*v)), DataType::BigInt(None)),
            Some(LiteralType::Float(v)) => (ScalarValue::Float32(Some(*v)), DataType::Real),
            Some(LiteralType::Double(v)) => (
                ScalarValue::Float64(Some(*v)),
                DataType::Double(ExactNumberInfo::None),
            ),
            Some(LiteralType::Decimal(d)) => decimal(d)?,
            Some(LiteralType::String(s)) => {
                (ScalarValue::Utf8(Some(s.clone())), DataType::Varchar(None))
            }
            Some(LiteralType::Binary(b)) => {
                (ScalarValue::Binary(Some(b.clone())), DataType::Binary(None))
            }
            Some(LiteralType::Date(d)) => (ScalarValue::Date32(Some(*d)), DataType::Date),
            Some(LiteralType::Timestamp(us)) => (
                ScalarValue::TimestampMicrosecond(Some(*us), Some("UTC".into())),
                DataType::Timestamp(None, TimezoneInfo::Tz),
            ),
            Some(LiteralType::TimestampNtz(us)) => (
                ScalarValue::TimestampMicrosecond(Some(*us), None),
                DataType::Timestamp(None, TimezoneInfo::None),
            ),
            Some(other) => {
                return Err(unsupported(format_args!(
                    "a {} literal",
                    variant_name(other)
                )));
            }
            None => return Err(invalid("a literal has no value")),
        };
        if self.values.len() >= self.limits.max_literals {
            return Err(invalid(format!(
                "the plan has more than {} literal values",
                self.limits.max_literals
            )));
        }
        self.values.push(value);
        Ok(Expr::Cast {
            kind: CastKind::Cast,
            expr: Box::new(Expr::value(Value::Placeholder(format!(
                "${}",
                self.values.len()
            )))),
            data_type: sql_type,
            format: None,
        })
    }
}

/// A Spark decimal literal: its digits as written, at its precision and
/// scale. A value that does not fit is refused, never rounded.
fn decimal(d: &expression::literal::Decimal) -> Result<(ScalarValue, DataType), LakeSpaceError> {
    let bad = || {
        invalid(format!(
            "{} is not a valid decimal literal",
            identifier::shown(&d.value)
        ))
    };
    let text = d.value.trim();
    let (negative, digits) = match text.strip_prefix('-') {
        Some(rest) => (true, rest),
        None => (false, text.strip_prefix('+').unwrap_or(text)),
    };
    let (whole, fraction) = digits.split_once('.').unwrap_or((digits, ""));
    if whole.is_empty() && fraction.is_empty()
        || !whole
            .chars()
            .chain(fraction.chars())
            .all(|c| c.is_ascii_digit())
    {
        return Err(bad());
    }
    let written_scale = fraction.len();
    let scale = match d.scale {
        Some(s) => usize::try_from(s).map_err(|_| bad())?,
        None => written_scale,
    };
    if scale < written_scale && fraction[scale..].chars().any(|c| c != '0') {
        return Err(bad());
    }
    let mut unscaled: String = whole.to_owned();
    unscaled.push_str(&fraction[..written_scale.min(scale)]);
    unscaled.extend(std::iter::repeat_n(
        '0',
        scale.saturating_sub(written_scale),
    ));
    let significant = unscaled.trim_start_matches('0');
    let precision = match d.precision {
        Some(p) => usize::try_from(p).map_err(|_| bad())?,
        None => significant.len().max(scale).max(1),
    };
    if !(1..=38).contains(&precision) || scale > precision || significant.len() > precision {
        return Err(bad());
    }
    let mut value: i128 = if significant.is_empty() {
        0
    } else {
        significant.parse().map_err(|_| bad())?
    };
    if negative {
        value = -value;
    }
    let (p, s) = (precision as u8, scale as i8);
    Ok((
        ScalarValue::Decimal128(Some(value), p, s),
        DataType::Decimal(ExactNumberInfo::PrecisionAndScale(
            u64::from(p),
            i64::from(s),
        )),
    ))
}

fn input(r: &Option<Box<Relation>>) -> Result<&Relation, LakeSpaceError> {
    r.as_deref()
        .ok_or_else(|| invalid("a relation has no input"))
}

fn arg(e: &Option<Box<Expression>>) -> Result<&Expression, LakeSpaceError> {
    e.as_deref()
        .ok_or_else(|| invalid("an expression is missing an operand"))
}

/// Refuses a column reference whose DataFrame's columns are not the
/// operator's input unchanged.
fn same_dataframe(plan_id: Option<i64>, input: &[i64]) -> Result<(), LakeSpaceError> {
    match plan_id {
        Some(id) if !input.contains(&id) => Err(unsupported(
            "a column of another DataFrame, or of a DataFrame before a select",
        )
        .with_hint("refer to the column by name, for example F.col(\"name\")")),
        _ => Ok(()),
    }
}

/// An alias as the output column name: a LakeSpace lower-case identifier stays
/// unquoted; any other name keeps its exact spelling, quoted.
fn alias_ident(name: &str) -> Result<Ident, LakeSpaceError> {
    if name.is_empty() || name.len() > identifier::MAX_LEN {
        return Err(invalid("an alias must be 1 to 1024 bytes"));
    }
    let plain = name.starts_with(|c: char| c.is_ascii_lowercase() || c == '_')
        && name
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_');
    Ok(if plain {
        Ident::new(name)
    } else {
        let nfc = icu_normalizer::ComposingNormalizerBorrowed::new_nfc();
        Ident::with_quote('"', nfc.normalize(name).into_owned())
    })
}

fn star() -> Vec<SelectItem> {
    vec![SelectItem::Wildcard(WildcardAdditionalOptions::default())]
}

fn select(projection: Vec<SelectItem>) -> Select {
    Select {
        select_token: sqlparser::ast::helpers::attached_token::AttachedToken::empty(),
        optimizer_hints: vec![],
        distinct: None,
        select_modifiers: None,
        top: None,
        top_before_distinct: false,
        projection,
        exclude: None,
        into: None,
        from: vec![],
        lateral_views: vec![],
        prewhere: None,
        selection: None,
        connect_by: vec![],
        group_by: GroupByExpr::Expressions(vec![], vec![]),
        cluster_by: vec![],
        distribute_by: vec![],
        sort_by: vec![],
        having: None,
        named_window: vec![],
        qualify: None,
        window_before_qualify: false,
        value_table_mode: None,
        flavor: SelectFlavor::Standard,
    }
}

fn query(select: Select) -> Query {
    Query {
        with: None,
        body: Box::new(SetExpr::Select(Box::new(select))),
        order_by: None,
        limit_clause: None,
        fetch: None,
        locks: vec![],
        for_clause: None,
        settings: None,
        format_clause: None,
        pipe_operators: vec![],
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use arrow::array::{Int32Array, RecordBatch, StringArray};
    use arrow::datatypes::{DataType as ArrowType, Field, Schema};
    use arrow::util::display::{ArrayFormatter, FormatOptions};
    use datafusion::datasource::MemTable;
    use futures::TryStreamExt;
    use lakespace_sql::plan::{LakeSpaceSession, Output};
    use lakespace_sql::validate::{ValidationContext, validate};

    use super::*;
    use crate::proto::expression::literal::LiteralType as L;
    use crate::proto::expression::{Literal, UnresolvedAttribute, UnresolvedFunction};
    use crate::proto::{RelationCommon, read};

    fn common(id: i64) -> Option<RelationCommon> {
        Some(RelationCommon {
            plan_id: Some(id),
            ..Default::default()
        })
    }

    fn table(name: &str, id: i64) -> Relation {
        Relation {
            common: common(id),
            rel_type: Some(RelType::Read(proto::Read {
                read_type: Some(read::ReadType::NamedTable(read::NamedTable {
                    unparsed_identifier: name.into(),
                    options: Default::default(),
                })),
                is_streaming: false,
            })),
        }
    }

    fn filter(input: Relation, condition: Expression, id: i64) -> Relation {
        Relation {
            common: common(id),
            rel_type: Some(RelType::Filter(Box::new(proto::Filter {
                input: Some(Box::new(input)),
                condition: Some(condition),
            }))),
        }
    }

    fn project(input: Relation, expressions: Vec<Expression>, id: i64) -> Relation {
        Relation {
            common: common(id),
            rel_type: Some(RelType::Project(Box::new(proto::Project {
                input: Some(Box::new(input)),
                expressions,
            }))),
        }
    }

    fn limit(input: Relation, n: i32, id: i64) -> Relation {
        Relation {
            common: common(id),
            rel_type: Some(RelType::Limit(Box::new(proto::Limit {
                input: Some(Box::new(input)),
                limit: n,
            }))),
        }
    }

    fn e(t: ExprType) -> Expression {
        Expression {
            common: None,
            expr_type: Some(t),
        }
    }

    fn col(name: &str, plan_id: Option<i64>) -> Expression {
        e(ExprType::UnresolvedAttribute(UnresolvedAttribute {
            unparsed_identifier: name.into(),
            plan_id,
            is_metadata_column: None,
        }))
    }

    fn lit(v: L) -> Expression {
        e(ExprType::Literal(Literal {
            literal_type: Some(v),
            data_type: None,
        }))
    }

    fn call(name: &str, arguments: Vec<Expression>) -> Expression {
        e(ExprType::UnresolvedFunction(UnresolvedFunction {
            function_name: name.into(),
            arguments,
            ..Default::default()
        }))
    }

    fn alias(expr: Expression, name: &str) -> Expression {
        e(ExprType::Alias(Box::new(expression::Alias {
            expr: Some(Box::new(expr)),
            name: vec![name.into()],
            metadata: None,
        })))
    }

    /// `emp(id INT, dept VARCHAR, salary INT)`: 1/eng/300, 2/eng/200,
    /// 3/ops/NULL.
    fn session() -> LakeSpaceSession {
        let s = LakeSpaceSession::new();
        let schema = Arc::new(Schema::new(vec![
            Field::new("id", ArrowType::Int32, false),
            Field::new("dept", ArrowType::Utf8, true),
            Field::new("salary", ArrowType::Int32, true),
        ]));
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(Int32Array::from(vec![1, 2, 3])),
                Arc::new(StringArray::from(vec!["eng", "eng", "ops"])),
                Arc::new(Int32Array::from(vec![Some(300), Some(200), None])),
            ],
        )
        .unwrap();
        s.context()
            .register_table(
                "emp",
                Arc::new(MemTable::try_new(schema, vec![vec![batch]]).unwrap()),
            )
            .unwrap();
        s
    }

    fn rows(batches: &[RecordBatch]) -> Vec<String> {
        let options = FormatOptions::default().with_null("NULL");
        let mut out = vec![];
        for b in batches {
            let f: Vec<_> = b
                .columns()
                .iter()
                .map(|c| ArrayFormatter::try_new(c.as_ref(), &options).unwrap())
                .collect();
            for r in 0..b.num_rows() {
                out.push(
                    f.iter()
                        .map(|f| f.value(r).to_string())
                        .collect::<Vec<_>>()
                        .join("|"),
                );
            }
        }
        out.sort();
        out
    }

    /// Runs a relation the way the gateway does: translated, validated,
    /// then executed as a typed statement.
    async fn run(rel: &Relation) -> Result<(Vec<String>, Vec<String>), LakeSpaceError> {
        let t = relation(rel, Limits::default())?;
        validate(
            &t.statement,
            &ValidationContext {
                release: lakespace_sql::features::Phase::V1,
                in_transaction: false,
            },
        )?;
        let mut s = session();
        match s
            .execute_statement_stream(t.statement, &t.parameters)
            .await?
        {
            Output::Rows { schema, stream } => {
                let batches: Vec<RecordBatch> = stream.try_collect().await?;
                let names = schema.fields().iter().map(|f| f.name().clone()).collect();
                Ok((names, rows(&batches)))
            }
            Output::Done => panic!("a query returns rows"),
        }
    }

    /// [`run`] on a thread with the gateway's runtime stack: planning
    /// recurses deeper than a test thread's 2 MiB in debug builds.
    fn block(rel: &Relation) -> Result<(Vec<String>, Vec<String>), LakeSpaceError> {
        let rel = rel.clone();
        std::thread::Builder::new()
            .stack_size(16 << 20)
            .spawn(move || {
                tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .unwrap()
                    .block_on(run(&rel))
            })
            .unwrap()
            .join()
            .unwrap()
    }

    /// SP-001 (plan half): `spark.table(...).filter(...).select(...)` reads
    /// the rows Spark reads, through the LakeSpace session.
    #[test]
    fn read_filter_select_runs_through_the_session() {
        let rel = project(
            filter(
                table("EMP", 0),
                call(
                    "and",
                    vec![
                        call(
                            "==",
                            vec![col("dept", Some(0)), lit(L::String("eng".into()))],
                        ),
                        call(">=", vec![col("salary", None), lit(L::Integer(200))]),
                    ],
                ),
                1,
            ),
            vec![col("id", Some(1)), alias(col("salary", None), "Pay")],
            2,
        );
        let (names, got) = block(&rel).unwrap();
        assert_eq!(names, ["id", "Pay"]);
        assert_eq!(got, ["1|300", "2|200"]);
    }

    /// Spark's `int > 1.5` compares as decimal/double; a literal never takes
    /// the column's type, which would make it `> 1`.
    #[test]
    fn a_literal_keeps_its_own_type() {
        let rel = filter(
            table("emp", 0),
            call(">", vec![col("id", None), lit(L::Double(1.5))]),
            1,
        );
        match block(&rel) {
            Ok((_, got)) => assert_eq!(got, ["2|eng|200", "3|ops|NULL"]),
            // LakeSpace may refuse the comparison; it must not truncate.
            Err(e) => assert_eq!(e.code, ErrorCode::TypeMismatch, "{e:?}"),
        }
    }

    /// A filter after a limit filters the limited rows.
    #[test]
    fn operators_apply_in_spark_order() {
        let rel = filter(
            limit(table("emp", 0), 0, 1),
            // As the Python client spells it.
            call("isNotNull", vec![col("id", None)]),
            2,
        );
        assert!(block(&rel).unwrap().1.is_empty());
        let rel = limit(
            filter(
                table("emp", 0),
                call("isNull", vec![col("salary", None)]),
                1,
            ),
            5,
            2,
        );
        assert_eq!(block(&rel).unwrap().1, ["3|ops|NULL"]);
    }

    #[test]
    fn null_safe_equality_in_and_not() {
        let rel = filter(
            table("emp", 0),
            call(
                "<=>",
                vec![
                    col("salary", None),
                    lit(L::Null(proto::DataType::default())),
                ],
            ),
            1,
        );
        assert_eq!(block(&rel).unwrap().1, ["3|ops|NULL"]);
        let rel = filter(
            table("emp", 0),
            call(
                "not",
                vec![call(
                    "in",
                    vec![col("id", None), lit(L::Integer(1)), lit(L::Integer(3))],
                )],
            ),
            1,
        );
        assert_eq!(block(&rel).unwrap().1, ["2|eng|200"]);
    }

    /// `df2.filter(df.v ...)` where `df` is not `df2`'s input unchanged:
    /// binding by name could pick another column than Spark, so it is
    /// refused (and so is any column of an unrelated DataFrame).
    #[test]
    fn a_column_of_another_dataframe_is_refused() {
        let rel = filter(
            project(table("emp", 0), vec![alias(col("salary", None), "id")], 1),
            call(">", vec![col("id", Some(0)), lit(L::Integer(1))]),
            2,
        );
        let e = relation(&rel, Limits::default()).unwrap_err();
        assert_eq!(e.code, ErrorCode::FeatureUnsupported);
        assert!(e.message.contains("another DataFrame"), "{}", e.message);
        // Through a filter the columns are the same ones.
        let rel = project(
            filter(
                table("emp", 0),
                call("isnotnull", vec![col("id", Some(0))]),
                1,
            ),
            vec![col("id", Some(0))],
            2,
        );
        assert_eq!(block(&rel).unwrap().1, ["1", "2", "3"]);
    }

    /// SP-024: what is not served says what it is, before anything runs.
    #[test]
    fn unsupported_plans_name_what_was_refused() {
        let join = Relation {
            common: common(5),
            rel_type: Some(RelType::Join(Box::default())),
        };
        let cases: Vec<(Relation, &str)> = vec![
            (join, "the Join relation"),
            (
                project(
                    table("emp", 0),
                    vec![call("+", vec![col("id", None), lit(L::Integer(1))])],
                    1,
                ),
                "function `+`",
            ),
            (
                filter(
                    table("emp", 0),
                    e(ExprType::ExpressionString(expression::ExpressionString {
                        expression: "id > 1".into(),
                    })),
                    1,
                ),
                "written as text",
            ),
            (
                Relation {
                    common: common(0),
                    rel_type: Some(RelType::Read(proto::Read {
                        read_type: Some(read::ReadType::DataSource(Default::default())),
                        is_streaming: false,
                    })),
                },
                "data source",
            ),
        ];
        for (rel, says) in cases {
            let e = relation(&rel, Limits::default()).unwrap_err();
            assert_eq!(e.code, ErrorCode::FeatureUnsupported, "{says}");
            assert!(e.message.contains(says), "{says}: {}", e.message);
        }
        let command = proto::Plan {
            op_type: Some(plan::OpType::Command(proto::Command {
                command_type: Some(proto::command::CommandType::SqlCommand(Default::default())),
            })),
        };
        let e = super::plan(&command, Limits::default()).unwrap_err();
        assert_eq!(e.code, ErrorCode::FeatureUnsupported);
        assert!(e.message.contains("SqlCommand"), "{}", e.message);
    }

    /// SP-002: malformed and oversize plans are refused, bounded, before
    /// anything is resolved.
    #[test]
    fn malformed_and_oversize_plans_are_refused() {
        let mut deep = table("emp", 0);
        for i in 1..=40 {
            deep = limit(deep, 1, i);
        }
        let e = relation(&deep, Limits::default()).unwrap_err();
        assert_eq!(e.code, ErrorCode::SyntaxError);
        assert!(e.message.contains("nests more than"), "{}", e.message);

        let wide = project(
            table("emp", 0),
            (0..5000).map(|_| col("id", None)).collect(),
            1,
        );
        let e = relation(&wide, Limits::default()).unwrap_err();
        assert!(e.message.contains("more than 4096"), "{}", e.message);

        let many = filter(
            table("emp", 0),
            call(
                "in",
                std::iter::once(col("id", None))
                    .chain((0..1100).map(|i| lit(L::Integer(i))))
                    .collect(),
            ),
            1,
        );
        let e = relation(&many, Limits::default()).unwrap_err();
        assert!(e.message.contains("literal values"), "{}", e.message);

        for broken in [
            Relation::default(),
            Relation {
                common: None,
                rel_type: Some(RelType::Filter(Box::default())),
            },
            filter(table("emp", 0), Expression::default(), 1),
            limit(table("emp", 0), -1, 1),
            table("a.b.c.d", 0),
        ] {
            let e = relation(&broken, Limits::default()).unwrap_err();
            assert_eq!(e.code, ErrorCode::SyntaxError, "{broken:?}: {e:?}");
        }
        let e = super::plan(&proto::Plan::default(), Limits::default()).unwrap_err();
        assert_eq!(e.code, ErrorCode::SyntaxError);
    }

    /// Literal values are bound, never written: a string that looks like
    /// SQL stays a value.
    #[test]
    fn literals_are_values_not_text() {
        let rel = filter(
            table("emp", 0),
            call(
                "==",
                vec![col("dept", None), lit(L::String("eng' OR '1'='1".into()))],
            ),
            1,
        );
        let t = relation(&rel, Limits::default()).unwrap();
        assert!(
            !t.statement.to_sql().contains("OR"),
            "{}",
            t.statement.to_sql()
        );
        assert_eq!(t.parameters.values.len(), 1);
        assert!(block(&rel).unwrap().1.is_empty());
    }

    #[test]
    fn decimal_literals_are_exact_or_refused() {
        let d = |value: &str, precision: Option<i32>, scale: Option<i32>| {
            decimal(&expression::literal::Decimal {
                value: value.into(),
                precision,
                scale,
            })
            .map(|(v, _)| v)
        };
        assert_eq!(
            d("12.50", None, None).unwrap(),
            ScalarValue::Decimal128(Some(1250), 4, 2)
        );
        assert_eq!(
            d("-0.5", Some(10), Some(3)).unwrap(),
            ScalarValue::Decimal128(Some(-500), 10, 3)
        );
        assert_eq!(
            d("0", None, None).unwrap(),
            ScalarValue::Decimal128(Some(0), 1, 0)
        );
        for bad in ["", "1.2.3", "abc", "1e5", "--1"] {
            assert!(d(bad, None, None).is_err(), "{bad}");
        }
        // Rounding would change the value.
        assert!(d("1.25", Some(10), Some(1)).is_err());
        assert!(d("123", Some(2), Some(0)).is_err());
        assert!(d(&"9".repeat(39), None, None).is_err());
    }
}
