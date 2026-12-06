//! Canonical functions (ADR-002 §4) on DataFusion.
//!
//! Every function call in a validated query is checked against the LakeSpace
//! registry before planning, so only LakeSpace names reach DataFusion:
//!
//! - a canonical function implemented by DataFusion under the same name is
//!   left as written;
//! - one DataFusion implements under another name is renamed;
//! - one with a different shape is lowered to the expression it means (for
//!   example `IFF` to `CASE`, `COUNT_IF` to a filtered `COUNT`);
//! - one LakeSpace implements itself is a LakeSpace UDF of the same name;
//! - a user function the session registered (a SQL UDF or an AI function,
//!   [`super::function_calls`]) is left as written when no canonical
//!   function has its name;
//! - a canonical function not yet available fails with
//!   `LAKESPACE_FEATURE_UNSUPPORTED`, and a name outside the registry fails with
//!   `LAKESPACE_OBJECT_NOT_FOUND` and a `did you mean` hint.

use sqlparser::ast::helpers::attached_token::AttachedToken;
use sqlparser::ast::{
    BinaryOperator, CaseWhen, Expr, Function, FunctionArg, FunctionArgExpr, FunctionArgOperator,
    FunctionArgumentClause, FunctionArguments, Ident, ObjectName, ObjectNamePart, OrderByExpr,
    OrderByOptions, OrderBySort, Value,
};

use crate::error::{ErrorCode, LakeSpaceError};
use crate::functions::{self as registry, DATE_UNITS};
use crate::parser::INTERNAL_PREFIX;

use super::datetime;
use super::variant::VARIANT_GET;

/// How the planner provides a canonical function.
enum Provision {
    /// DataFusion's function of the same name.
    Same,
    /// DataFusion's function of another name.
    Renamed(&'static str),
    /// Rewritten to another expression by [`lower_call`].
    Lowered,
    /// A LakeSpace UDF registered under the canonical name.
    LakeSpace,
    /// Parsed as an expression form (`CAST`, `CASE`, `SUBSTRING`, ...); never
    /// a function call.
    Syntax,
    /// A table function, planned in `FROM` by the `flatten` module; a call in
    /// an expression is a syntax error.
    Table,
    /// Not available yet.
    Pending,
}

fn provision(canonical: &str) -> Provision {
    use Provision::*;
    match canonical {
        "COALESCE" | "NULLIF" | "GREATEST" | "LEAST" | "LENGTH" | "UPPER" | "LOWER" | "INITCAP"
        | "CONCAT" | "LTRIM" | "RTRIM" | "REPLACE" | "REVERSE" | "REPEAT" | "LPAD" | "RPAD"
        | "LEFT" | "RIGHT" | "SPLIT_PART" | "STARTS_WITH" | "ENDS_WITH" | "CONTAINS"
        | "REGEXP_LIKE" | "REGEXP_REPLACE" | "REGEXP_COUNT" | "ABS" | "ROUND" | "TRUNC"
        | "CEIL" | "FLOOR" | "POWER" | "SQRT" | "EXP" | "LN" | "LOG" | "RANDOM"
        | "CURRENT_DATE" | "CURRENT_TIMESTAMP" | "ARRAY_APPEND" | "ARRAY_CONCAT"
        | "ARRAY_SLICE" | "ARRAY_DISTINCT" | "ARRAY_SORT" | "ARRAY_TO_STRING" | "COUNT" | "SUM"
        | "AVG" | "MIN" | "MAX" | "ARRAY_AGG" | "STDDEV_SAMP" | "STDDEV_POP" | "VAR_SAMP"
        | "VAR_POP" | "MEDIAN" | "PERCENTILE_CONT" | "ANY_VALUE" | "BOOL_AND" | "BOOL_OR"
        | "ROW_NUMBER" | "RANK" | "DENSE_RANK" | "PERCENT_RANK" | "CUME_DIST" | "NTILE" | "LAG"
        | "LEAD" | "FIRST_VALUE" | "LAST_VALUE" | "NTH_VALUE" | "MD5" | "GROUPING" => Same,
        "SPLIT" => Renamed("string_to_array"),
        "ARRAY_CONSTRUCT" => Renamed("make_array"),
        "ARRAY_SIZE" => Renamed("cardinality"),
        "ARRAY_CONTAINS" => Renamed("array_has"),
        "DATE_FROM_PARTS" => Renamed("make_date"),
        "APPROX_COUNT_DISTINCT" => Renamed("approx_distinct"),
        "APPROX_PERCENTILE" => Renamed("approx_percentile_cont"),
        "VECTOR_L2_DISTANCE" => Renamed("array_distance"),
        "IFF"
        | "EQUAL_NULL"
        | "MOD"
        | "SIGN"
        | "COUNT_IF"
        | "SHA2"
        | "REGEXP_SUBSTR"
        | "STRUCT_CONSTRUCT"
        | "LISTAGG"
        | "MIN_BY"
        | "MAX_BY"
        | "DATE_TRUNC"
        | "DATE_PART"
        | "GET_PATH"
        | "TO_VARCHAR"
        | "DATE_ADD"
        | "DATE_DIFF"
        | "LAST_DAY"
        | "TIMESTAMP_FROM_PARTS"
        | "CONVERT_TIMEZONE"
        | "TO_DATE"
        | "TO_TIMESTAMP"
        | "TO_TIMESTAMPTZ"
        | "TRY_TO_DATE"
        | "TRY_TO_TIMESTAMP"
        | "TRY_TO_TIMESTAMPTZ"
        | "MASK_SHAPE"
        | "MASK_HASH"
        | "MASK_YEAR"
        | "PERCENTILE_DISC"
        | "OBJECT_AGG"
        | "VECTOR_COSINE_SIMILARITY" => Lowered,
        "PARSE_JSON" | "TRY_PARSE_JSON" | "TO_JSON" | "VARIANT_TYPE" | "IS_ARRAY" | "IS_OBJECT"
        | "IS_VARIANT_NULL" | "CURRENT_ROLE" | "CURRENT_USER" | "CURRENT_DATABASE"
        | "CURRENT_SCHEMA" | "UUID_RANDOM" | "OBJECT_CONSTRUCT" | "OBJECT_KEYS"
        | "OBJECT_INSERT" | "OBJECT_DELETE" | "CURRENT_QUERY_ID" => LakeSpace,
        "CAST" | "TRY_CAST" | "SUBSTRING" | "TRIM" | "POSITION" => Syntax,
        "FLATTEN" => Table,
        _ => Pending,
    }
}

fn err(code: ErrorCode, message: impl Into<String>) -> LakeSpaceError {
    LakeSpaceError::new(code, message)
}

/// The written name of a one-part, unquoted function name.
fn simple_name(f: &Function) -> Option<&str> {
    match f.name.0.as_slice() {
        [ObjectNamePart::Identifier(id)] if id.quote_style.is_none() => Some(&id.value),
        _ => None,
    }
}

fn name(s: &str) -> ObjectName {
    ObjectName(vec![ObjectNamePart::Identifier(Ident::new(s))])
}

fn unnamed(e: Expr) -> FunctionArg {
    FunctionArg::Unnamed(FunctionArgExpr::Expr(e))
}

fn string(s: &str) -> Expr {
    Expr::value(Value::SingleQuotedString(s.to_owned()))
}

/// The plain positional arguments of a call, or an error naming it.
fn positional(f: &Function, canonical: &str) -> Result<Vec<Expr>, LakeSpaceError> {
    let FunctionArguments::List(list) = &f.args else {
        return Ok(vec![]);
    };
    list.args
        .iter()
        .map(|a| match a {
            FunctionArg::Unnamed(FunctionArgExpr::Expr(e)) => Ok(e.clone()),
            _ => Err(err(
                ErrorCode::SyntaxError,
                format!("{} takes positional arguments", canonical.to_lowercase()),
            )),
        })
        .collect()
}

fn arity(args: &[Expr], canonical: &str, allowed: &[usize]) -> Result<(), LakeSpaceError> {
    if allowed.contains(&args.len()) {
        return Ok(());
    }
    let counts: Vec<String> = allowed.iter().map(|n| n.to_string()).collect();
    Err(err(
        ErrorCode::SyntaxError,
        format!(
            "{} takes {} arguments",
            canonical.to_lowercase(),
            counts.join(" or ")
        ),
    ))
}

fn set_args(f: &mut Function, args: Vec<Expr>) {
    match &mut f.args {
        FunctionArguments::List(list) => {
            list.args = args.into_iter().map(unnamed).collect();
        }
        other => {
            *other = FunctionArguments::List(sqlparser::ast::FunctionArgumentList {
                duplicate_treatment: None,
                args: args.into_iter().map(unnamed).collect(),
                clauses: vec![],
            });
        }
    }
}

/// A plain call to a DataFusion or LakeSpace function.
fn call(fname: &str, args: Vec<Expr>) -> Expr {
    let mut f = Function {
        name: name(fname),
        uses_odbc_syntax: false,
        parameters: FunctionArguments::None,
        args: FunctionArguments::None,
        filter: None,
        null_treatment: None,
        over: None,
        within_group: vec![],
    };
    set_args(&mut f, args);
    Expr::Function(f)
}

fn nested(e: Expr) -> Expr {
    Expr::Nested(Box::new(e))
}

fn case_when(condition: Expr, result: Expr, otherwise: Option<Expr>) -> Expr {
    Expr::Case {
        case_token: AttachedToken::empty(),
        end_token: AttachedToken::empty(),
        operand: None,
        conditions: vec![CaseWhen { condition, result }],
        else_result: otherwise.map(Box::new),
    }
}

/// A date unit argument as DataFusion's unit string.
fn unit_string(e: &Expr, canonical: &str) -> Result<Expr, LakeSpaceError> {
    let unit = match e {
        Expr::Identifier(id) if id.quote_style.is_none() => id.value.to_ascii_uppercase(),
        _ => {
            return Err(err(
                ErrorCode::SyntaxError,
                format!("{} takes a unit keyword first", canonical.to_lowercase()),
            ));
        }
    };
    if !DATE_UNITS.contains(&unit.as_str()) {
        return Err(err(
            ErrorCode::SyntaxError,
            format!("{} is not a date unit", unit.to_lowercase()),
        ));
    }
    if canonical == "DATE_TRUNC" && unit == "NANOSECOND" {
        return Err(err(
            ErrorCode::FeatureUnsupported,
            "date_trunc to nanosecond is not supported yet",
        ));
    }
    Ok(string(&unit.to_lowercase()))
}

/// Parses a `GET_PATH` path literal (`a.b[0]."c d"`) into variant path keys.
fn path_keys(path: &str) -> Result<Vec<Expr>, LakeSpaceError> {
    let bad = || {
        err(
            ErrorCode::SyntaxError,
            "a variant path is keys separated by '.', with [n] for an index",
        )
    };
    let chars: Vec<char> = path.chars().collect();
    let mut keys = Vec::new();
    let mut i = 0;
    let mut expect_key = true;
    while i < chars.len() {
        match chars[i] {
            '.' if !expect_key => {
                expect_key = true;
                i += 1;
            }
            '[' => {
                let end = chars[i..].iter().position(|c| *c == ']').ok_or_else(bad)? + i;
                let inner: String = chars[i + 1..end].iter().collect();
                let inner = inner.trim();
                if let Some(q) = inner.strip_prefix('\'').and_then(|s| s.strip_suffix('\'')) {
                    keys.push(string(q));
                } else {
                    let n: u64 = inner.parse().map_err(|_| bad())?;
                    keys.push(Expr::value(Value::Number(n.to_string(), false)));
                }
                i = end + 1;
                expect_key = false;
            }
            '"' if expect_key => {
                let end = chars[i + 1..]
                    .iter()
                    .position(|c| *c == '"')
                    .ok_or_else(bad)?
                    + i
                    + 1;
                keys.push(string(&chars[i + 1..end].iter().collect::<String>()));
                i = end + 1;
                expect_key = false;
            }
            _ if expect_key => {
                let start = i;
                while i < chars.len() && !matches!(chars[i], '.' | '[') {
                    i += 1;
                }
                let key: String = chars[start..i].iter().collect();
                if key.is_empty() {
                    return Err(bad());
                }
                keys.push(string(&key));
                expect_key = false;
            }
            _ => return Err(bad()),
        }
    }
    if keys.is_empty() || expect_key {
        return Err(bad());
    }
    Ok(keys)
}

/// Checks a call against the registry and rewrites it for DataFusion. A
/// name outside the registry passes as written when it is one of the
/// session's `user_functions` (folded names), or the quoted qualified name
/// of a SQL function the statement resolved.
pub(crate) fn lower_call(
    e: &mut Expr,
    user_functions: &std::collections::BTreeSet<String>,
) -> Result<(), LakeSpaceError> {
    let Expr::Function(f) = e else {
        return Ok(());
    };
    // A SQL function the statement resolved, by its qualified name
    // (sql_functions.rs).
    if let [ObjectNamePart::Identifier(id)] = f.name.0.as_slice()
        && id.quote_style.is_some()
        && id.value.contains('.')
        && user_functions.contains(&id.value)
    {
        return Ok(());
    }
    let Some(written) = simple_name(f).map(str::to_owned) else {
        return Err(err(
            ErrorCode::ObjectNotFound,
            format!("function {} does not exist", f.name),
        ));
    };
    if written.to_lowercase().starts_with(INTERNAL_PREFIX) {
        return Ok(());
    }
    let Some(def) = registry::lookup(&written) else {
        if user_functions.contains(&written.to_lowercase()) {
            return Ok(());
        }
        let mut e = err(
            ErrorCode::ObjectNotFound,
            format!("function {} does not exist", written.to_lowercase()),
        );
        if let Some(c) = super::closest(
            &written,
            registry::FUNCTIONS
                .iter()
                .filter(|f| !matches!(provision(f.name), Provision::Syntax))
                .map(|f| f.name),
        ) {
            e = e.with_hint(format!("did you mean {}?", c.to_lowercase()));
        }
        return Err(e);
    };
    let canonical = def.name;
    match provision(canonical) {
        Provision::Same | Provision::LakeSpace => Ok(()),
        Provision::Renamed(df) => {
            f.name = name(df);
            Ok(())
        }
        Provision::Syntax => Err(err(
            ErrorCode::SyntaxError,
            format!("{} is written as an expression", canonical.to_lowercase()),
        )),
        Provision::Table => Err(err(
            ErrorCode::SyntaxError,
            format!("{} is a table function", canonical.to_lowercase()),
        )
        .with_hint("use , LATERAL FLATTEN(INPUT => ...) or TABLE(FLATTEN(INPUT => ...)) in FROM")),
        Provision::Pending => Err(err(
            ErrorCode::FeatureUnsupported,
            format!("function {} is not available yet", canonical.to_lowercase()),
        )),
        Provision::Lowered => {
            let lowered = lower(f, canonical)?;
            *e = lowered;
            Ok(())
        }
    }
}

/// `condition`, and the call's own `FILTER` if it has one.
fn and_filter(f: &mut Function, condition: Expr) -> Expr {
    match f.filter.take() {
        Some(existing) => Expr::BinaryOp {
            left: Box::new(nested(*existing)),
            op: BinaryOperator::And,
            right: Box::new(nested(condition)),
        },
        None => condition,
    }
}

/// An aggregate call with a filter and an optional ordering.
fn aggregate(fname: &str, args: Vec<Expr>, filter: Expr, order: Vec<OrderByExpr>) -> Expr {
    let mut call = match call(fname, args) {
        Expr::Function(f) => f,
        _ => unreachable!(),
    };
    if !order.is_empty()
        && let FunctionArguments::List(list) = &mut call.args
    {
        list.clauses.push(FunctionArgumentClause::OrderBy(order));
    }
    call.filter = Some(Box::new(filter));
    Expr::Function(call)
}

fn no_window(f: &Function, canonical: &str) -> Result<(), LakeSpaceError> {
    if f.over.is_some() {
        return Err(err(
            ErrorCode::FeatureUnsupported,
            format!(
                "{} is not available as a window function yet",
                canonical.to_lowercase()
            ),
        ));
    }
    Ok(())
}

fn lower(f: &mut Function, canonical: &str) -> Result<Expr, LakeSpaceError> {
    Ok(match canonical {
        "IFF" => {
            let mut a = positional(f, canonical)?;
            arity(&a, canonical, &[3])?;
            let (c, t, o) = (a.remove(0), a.remove(0), a.remove(0));
            case_when(c, t, Some(o))
        }
        "EQUAL_NULL" => {
            let mut a = positional(f, canonical)?;
            arity(&a, canonical, &[2])?;
            let (l, r) = (a.remove(0), a.remove(0));
            Expr::IsNotDistinctFrom(Box::new(l), Box::new(r))
        }
        "MOD" => {
            let mut a = positional(f, canonical)?;
            arity(&a, canonical, &[2])?;
            let (l, r) = (a.remove(0), a.remove(0));
            nested(Expr::BinaryOp {
                left: Box::new(nested(l)),
                op: BinaryOperator::Modulo,
                right: Box::new(nested(r)),
            })
        }
        "COUNT_IF" => {
            let mut a = positional(f, canonical)?;
            arity(&a, canonical, &[1])?;
            let one = Expr::value(Value::Number("1".into(), false));
            f.name = name("count");
            set_args(f, vec![case_when(a.remove(0), one, None)]);
            Expr::Function(f.clone())
        }
        "SHA2" => {
            let mut a = positional(f, canonical)?;
            arity(&a, canonical, &[1, 2])?;
            let bits = match a.get(1) {
                None => "256".to_owned(),
                Some(Expr::Value(v)) => match &v.value {
                    Value::Number(n, _) => n.clone(),
                    _ => String::new(),
                },
                Some(_) => String::new(),
            };
            if !matches!(bits.as_str(), "224" | "256" | "384" | "512") {
                return Err(err(
                    ErrorCode::InvalidProperty,
                    "sha2 takes 224, 256, 384 or 512 bits",
                ));
            }
            let digest = call(&format!("sha{bits}"), vec![a.remove(0)]);
            call("encode", vec![digest, string("hex")])
        }
        "REGEXP_SUBSTR" => {
            let mut a = positional(f, canonical)?;
            arity(&a, canonical, &[2])?;
            let (s, p) = (a.remove(0), a.remove(0));
            // The whole match: the pattern wrapped in one capture group.
            let grouped = call("concat", vec![string("("), p, string(")")]);
            call(
                "array_element",
                vec![
                    call("regexp_match", vec![s, grouped]),
                    Expr::value(Value::Number("1".into(), false)),
                ],
            )
        }
        "STRUCT_CONSTRUCT" => {
            let FunctionArguments::List(list) = &f.args else {
                return Err(err(
                    ErrorCode::SyntaxError,
                    "struct_construct takes name => value arguments",
                ));
            };
            let mut args = Vec::new();
            for a in &list.args {
                match a {
                    FunctionArg::Named {
                        name,
                        arg: FunctionArgExpr::Expr(v),
                        operator: FunctionArgOperator::RightArrow,
                    } => {
                        let field = if name.quote_style.is_some() {
                            name.value.clone()
                        } else {
                            name.value.to_lowercase()
                        };
                        args.push(string(&field));
                        args.push(v.clone());
                    }
                    _ => {
                        return Err(err(
                            ErrorCode::SyntaxError,
                            "struct_construct takes name => value arguments",
                        ));
                    }
                }
            }
            if args.is_empty() {
                return Err(err(
                    ErrorCode::SyntaxError,
                    "struct_construct needs at least one field",
                ));
            }
            call("named_struct", args)
        }
        "LISTAGG" => {
            no_window(f, canonical)?;
            let mut a = positional(f, canonical)?;
            arity(&a, canonical, &[1, 2])?;
            if a.len() == 1 {
                a.push(string(""));
            }
            let order = std::mem::take(&mut f.within_group);
            f.name = name("string_agg");
            set_args(f, a);
            if !order.is_empty()
                && let FunctionArguments::List(list) = &mut f.args
            {
                list.clauses.push(FunctionArgumentClause::OrderBy(order));
            }
            Expr::Function(f.clone())
        }
        "MIN_BY" | "MAX_BY" => {
            no_window(f, canonical)?;
            let mut a = positional(f, canonical)?;
            arity(&a, canonical, &[2])?;
            let (value, key) = (a.remove(0), a.remove(0));
            let order = OrderByExpr {
                expr: key.clone(),
                options: OrderByOptions {
                    sort: Some(if canonical == "MIN_BY" {
                        OrderBySort::Asc
                    } else {
                        OrderBySort::Desc
                    }),
                    nulls_first: Some(false),
                },
                with_fill: None,
            };
            // Rows whose key is NULL never win.
            let keyed = Expr::IsNotNull(Box::new(key));
            let filter = match f.filter.take() {
                Some(existing) => Expr::BinaryOp {
                    left: Box::new(nested(*existing)),
                    op: BinaryOperator::And,
                    right: Box::new(keyed),
                },
                None => keyed,
            };
            f.name = name("first_value");
            set_args(f, vec![value]);
            if let FunctionArguments::List(list) = &mut f.args {
                list.clauses
                    .push(FunctionArgumentClause::OrderBy(vec![order]));
            }
            f.filter = Some(Box::new(filter));
            Expr::Function(f.clone())
        }
        // The ceil(p * n)-th value (at least the first) of the non-NULL
        // values in the group's order.
        "PERCENTILE_DISC" => {
            no_window(f, canonical)?;
            let a = positional(f, canonical)?;
            arity(&a, canonical, &[1])?;
            let fraction = match &a[0] {
                Expr::Value(v) => match &v.value {
                    Value::Number(n, _) => n.parse::<f64>().ok(),
                    _ => None,
                },
                _ => None,
            };
            if !fraction.is_some_and(|p| (0.0..=1.0).contains(&p)) {
                return Err(err(
                    ErrorCode::InvalidProperty,
                    "percentile_disc takes a literal fraction from 0 to 1",
                ));
            }
            let order = std::mem::take(&mut f.within_group);
            let [key] = order.as_slice() else {
                return Err(err(
                    ErrorCode::SyntaxError,
                    "percentile_disc needs WITHIN GROUP (ORDER BY one expression)",
                ));
            };
            let present = Expr::IsNotNull(Box::new(key.expr.clone()));
            let filter = and_filter(f, present);
            let values = aggregate("array_agg", vec![key.expr.clone()], filter, order.clone());
            let rank = call(
                "ceil",
                vec![Expr::BinaryOp {
                    left: Box::new(Expr::Cast {
                        kind: sqlparser::ast::CastKind::Cast,
                        expr: Box::new(a[0].clone()),
                        data_type: sqlparser::ast::DataType::Double(
                            sqlparser::ast::ExactNumberInfo::None,
                        ),
                        format: None,
                    }),
                    op: BinaryOperator::Multiply,
                    right: Box::new(call("cardinality", vec![values.clone()])),
                }],
            );
            let index = Expr::Cast {
                kind: sqlparser::ast::CastKind::Cast,
                expr: Box::new(call(
                    "greatest",
                    vec![rank, Expr::value(Value::Number("1".into(), false))],
                )),
                data_type: sqlparser::ast::DataType::BigInt(None),
                format: None,
            };
            call("array_element", vec![values, index])
        }
        "OBJECT_AGG" => {
            no_window(f, canonical)?;
            let mut a = positional(f, canonical)?;
            arity(&a, canonical, &[2])?;
            let (k, v) = (a.remove(0), a.remove(0));
            let both = Expr::BinaryOp {
                left: Box::new(Expr::IsNotNull(Box::new(k.clone()))),
                op: BinaryOperator::And,
                right: Box::new(Expr::IsNotNull(Box::new(v.clone()))),
            };
            let filter = and_filter(f, both);
            // As a VARIANT, so the pair UDF reads every value the same way;
            // the extension type does not survive the struct and the list.
            let v = Expr::Cast {
                kind: sqlparser::ast::CastKind::Cast,
                expr: Box::new(v),
                data_type: sqlparser::ast::DataType::Custom(
                    name(super::RESOLVED_TYPE),
                    vec!["VARIANT".to_owned()],
                ),
                format: None,
            };
            let pair = call("named_struct", vec![string("k"), k, string("v"), v]);
            let pairs = aggregate("array_agg", vec![pair], filter, vec![]);
            call(super::object::OBJECT_FROM_PAIRS, vec![pairs])
        }
        "DATE_TRUNC" | "DATE_PART" => {
            let mut a = positional(f, canonical)?;
            arity(&a, canonical, &[2])?;
            a[0] = unit_string(&a[0], canonical)?;
            f.name = name(&canonical.to_lowercase());
            set_args(f, a);
            Expr::Function(f.clone())
        }
        "GET_PATH" => {
            let mut a = positional(f, canonical)?;
            arity(&a, canonical, &[2])?;
            let path = match &a[1] {
                Expr::Value(v) => match &v.value {
                    Value::SingleQuotedString(s) => s.clone(),
                    _ => String::new(),
                },
                _ => {
                    return Err(err(
                        ErrorCode::SyntaxError,
                        "get_path takes a string literal path",
                    ));
                }
            };
            let mut args = vec![a.remove(0)];
            args.extend(path_keys(&path)?);
            call(VARIANT_GET, args)
        }
        "DATE_ADD" | "DATE_DIFF" => {
            let mut a = positional(f, canonical)?;
            arity(&a, canonical, &[3])?;
            a[0] = unit_string(&a[0], canonical)?;
            let internal = if canonical == "DATE_ADD" {
                datetime::DATE_ADD
            } else {
                datetime::DATE_DIFF
            };
            call(internal, a)
        }
        "LAST_DAY" => {
            let mut a = positional(f, canonical)?;
            arity(&a, canonical, &[1, 2])?;
            let unit = if a.len() == 2 {
                let u = unit_string(&a.remove(1), canonical)?;
                let ok = matches!(&u, Expr::Value(v) if matches!(&v.value,
                    Value::SingleQuotedString(s) if datetime::LAST_DAY_UNITS
                        .iter()
                        .any(|l| l.eq_ignore_ascii_case(s))));
                if !ok {
                    return Err(err(
                        ErrorCode::SyntaxError,
                        "last_day takes YEAR, QUARTER, MONTH or WEEK",
                    ));
                }
                u
            } else {
                string("month")
            };
            call(datetime::LAST_DAY, vec![unit, a.remove(0)])
        }
        "TIMESTAMP_FROM_PARTS" => {
            let a = positional(f, canonical)?;
            arity(&a, canonical, &[6, 7])?;
            call(datetime::TIMESTAMP_FROM_PARTS, a)
        }
        "CONVERT_TIMEZONE" => {
            let a = positional(f, canonical)?;
            arity(&a, canonical, &[2])?;
            call(datetime::CONVERT_TIMEZONE, a)
        }
        "TO_DATE" | "TO_TIMESTAMP" | "TO_TIMESTAMPTZ" | "TRY_TO_DATE" | "TRY_TO_TIMESTAMP"
        | "TRY_TO_TIMESTAMPTZ" => {
            let a = positional(f, canonical)?;
            arity(&a, canonical, &[1, 2])?;
            call(datetime::parse_function(canonical).unwrap_or_default(), a)
        }
        "MASK_SHAPE" => {
            let a = positional(f, canonical)?;
            arity(&a, canonical, &[1])?;
            call(datetime::MASK_SHAPE, a)
        }
        "MASK_HASH" => {
            let a = positional(f, canonical)?;
            arity(&a, canonical, &[1])?;
            let text = Expr::Cast {
                kind: sqlparser::ast::CastKind::Cast,
                expr: Box::new(a.into_iter().next().unwrap_or(Expr::value(Value::Null))),
                data_type: sqlparser::ast::DataType::Varchar(None),
                format: None,
            };
            call("encode", vec![call("sha256", vec![text]), string("hex")])
        }
        "MASK_YEAR" => {
            let a = positional(f, canonical)?;
            arity(&a, canonical, &[1])?;
            call(datetime::MASK_YEAR, a)
        }
        // DataFusion has the cosine distance; the similarity is one minus it.
        "VECTOR_COSINE_SIMILARITY" => {
            let a = positional(f, canonical)?;
            arity(&a, canonical, &[2])?;
            nested(Expr::BinaryOp {
                left: Box::new(Expr::value(Value::Number("1".into(), false))),
                op: BinaryOperator::Minus,
                right: Box::new(call("cosine_distance", a)),
            })
        }
        // DataFusion's signum is a float; SIGN is -1, 0 or 1 as an INT.
        "SIGN" => {
            let a = positional(f, canonical)?;
            arity(&a, canonical, &[1])?;
            Expr::Cast {
                kind: sqlparser::ast::CastKind::Cast,
                expr: Box::new(call("signum", a)),
                data_type: sqlparser::ast::DataType::Int(None),
                format: None,
            }
        }
        "TO_VARCHAR" => {
            let mut a = positional(f, canonical)?;
            arity(&a, canonical, &[1, 2])?;
            if a.len() == 2 {
                f.name = name("to_char");
                set_args(f, a);
                Expr::Function(f.clone())
            } else {
                Expr::Cast {
                    kind: sqlparser::ast::CastKind::Cast,
                    expr: Box::new(a.remove(0)),
                    data_type: sqlparser::ast::DataType::Varchar(None),
                    format: None,
                }
            }
        }
        other => {
            return Err(err(
                ErrorCode::FeatureUnsupported,
                format!("function {} is not available yet", other.to_lowercase()),
            ));
        }
    })
}

#[cfg(test)]
mod tests {
    use super::{Provision, path_keys, provision};

    /// Every §4 function is planned: none is pending (NSQL-FN-001 checks
    /// that each resolves in a session).
    #[test]
    fn pending_canonical_functions() {
        let pending: Vec<_> = crate::functions::FUNCTIONS
            .iter()
            .map(|f| f.name)
            .filter(|n| matches!(provision(n), Provision::Pending))
            .collect();
        assert!(pending.is_empty(), "{pending:?}");
    }

    #[test]
    fn get_path_literals_parse_to_keys() {
        let k = |p: &str| {
            path_keys(p)
                .map(|v| {
                    v.iter()
                        .map(|e| e.to_string())
                        .collect::<Vec<_>>()
                        .join(",")
                })
                .map_err(|e| e.message)
        };
        assert_eq!(k("a.b[0]").unwrap(), "'a','b',0");
        assert_eq!(k("\"first name\".x").unwrap(), "'first name','x'");
        assert_eq!(k("a['k']").unwrap(), "'a','k'");
        assert!(k("").is_err());
        assert!(k("a.").is_err());
        assert!(k("a[x]").is_err());
    }
}
