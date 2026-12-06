//! LakeSpace expression semantics DataFusion does not apply by default
//! (ADR-002 §3 rules, grammar/query.md §3):
//!
//! - no implicit conversion from strings to numbers, dates, timestamps or
//!   booleans ([`LakeSpaceStrictTypes`]);
//! - integer divided by integer returns `DECIMAL` ([`LakeSpaceStrictTypes`]);
//! - integer `+`, `-` and `*` fail on overflow instead of wrapping
//!   ([`LakeSpaceCheckedArithmetic`]);
//! - `GREATEST` and `LEAST` return `NULL` when any argument is `NULL`
//!   ([`null_strict`]).

use std::sync::Arc;

use arrow::array::{Array, ArrayRef, make_array};
use arrow::buffer::NullBuffer;
use arrow::compute::kernels::numeric;
use arrow::datatypes::{DataType, FieldRef};
use datafusion::common::config::ConfigOptions;
use datafusion::common::tree_node::{Transformed, TreeNode};
use datafusion::common::{DFSchema, DataFusionError, Result as DfResult, plan_err};
use datafusion::logical_expr::expr::{AggregateFunction, ScalarFunction};
use datafusion::logical_expr::expr_rewriter::NamePreserver;
use datafusion::logical_expr::utils::merge_schema;
use datafusion::logical_expr::{
    Between, BinaryExpr, Cast, ColumnarValue, Expr, ExprSchemable, LogicalPlan, Operator,
    ReturnFieldArgs, ScalarFunctionArgs, ScalarUDF, ScalarUDFImpl, Signature, Volatility,
};
use datafusion::optimizer::AnalyzerRule;

use crate::error::{ErrorCode, LakeSpaceError};

/// Raises a LakeSpace error from inside a DataFusion rule.
pub(crate) fn lakespace(e: LakeSpaceError) -> DataFusionError {
    DataFusionError::External(Box::new(e))
}

fn is_string(t: &DataType) -> bool {
    match t {
        DataType::Utf8 | DataType::LargeUtf8 | DataType::Utf8View => true,
        DataType::Dictionary(_, v) => is_string(v),
        _ => false,
    }
}

/// Types a string never converts to implicitly.
fn is_typed_scalar(t: &DataType) -> bool {
    t.is_numeric() || t.is_temporal() || matches!(t, DataType::Boolean)
}

fn is_integer(t: &DataType) -> bool {
    matches!(
        t,
        DataType::Int8 | DataType::Int16 | DataType::Int32 | DataType::Int64
    )
}

/// The exact decimal that holds every value of an integer type.
fn integer_as_decimal(t: &DataType) -> DataType {
    let precision = match t {
        DataType::Int8 => 3,
        DataType::Int16 => 5,
        DataType::Int32 => 10,
        _ => 19,
    };
    DataType::Decimal128(precision, 0)
}

fn mismatch(left: &DataType, right: &DataType) -> DataFusionError {
    let other = if is_string(left) { right } else { left };
    lakespace(
        LakeSpaceError::new(
            ErrorCode::TypeMismatch,
            format!(
                "a string does not convert implicitly to {}",
                type_word(other)
            ),
        )
        .with_hint("cast it explicitly or write a typed literal, for example DATE '2026-11-30'"),
    )
}

fn type_word(t: &DataType) -> &'static str {
    if t.is_temporal() {
        "a date or time"
    } else if matches!(t, DataType::Boolean) {
        "a boolean"
    } else {
        "a number"
    }
}

/// Runs `rewrite` over every expression of every plan node, with the node's
/// input schema, keeping output names stable.
pub(crate) fn rewrite_plan(
    plan: LogicalPlan,
    rewrite: &dyn Fn(Expr, &DFSchema) -> DfResult<Transformed<Expr>>,
) -> DfResult<LogicalPlan> {
    plan.transform_up_with_subqueries(|node| {
        if matches!(node, LogicalPlan::TableScan(_)) {
            return Ok(Transformed::no(node));
        }
        let schema = merge_schema(&node.inputs());
        let names = NamePreserver::new(&node);
        let out = node.map_expressions(|e| {
            let name = names.save(&e);
            let t = e.transform_up(|e| rewrite(e, &schema))?;
            Ok(t.update_data(|e| name.restore(e)))
        })?;
        // Recompute every node: a parent that only references a rewritten
        // child column still needs the child's new type.
        out.map_data(|p| p.recompute_schema())
    })
    .map(|t| t.data)
}

/// Rejects implicit string conversion and plans integer division as decimal
/// division. Runs before type coercion.
#[derive(Debug, Default)]
pub(crate) struct LakeSpaceStrictTypes;

impl LakeSpaceStrictTypes {
    fn rewrite(expr: Expr, schema: &DFSchema) -> DfResult<Transformed<Expr>> {
        hidden_cast(&expr, schema)?;
        match &expr {
            Expr::BinaryExpr(BinaryExpr { left, op, right }) => {
                let (Ok(lt), Ok(rt)) = (left.get_type(schema), right.get_type(schema)) else {
                    return Ok(Transformed::no(expr));
                };
                // Comparisons and arithmetic never convert a string.
                let compares = matches!(
                    op,
                    Operator::Eq
                        | Operator::NotEq
                        | Operator::Lt
                        | Operator::LtEq
                        | Operator::Gt
                        | Operator::GtEq
                        | Operator::IsDistinctFrom
                        | Operator::IsNotDistinctFrom
                        | Operator::Plus
                        | Operator::Minus
                        | Operator::Multiply
                        | Operator::Divide
                        | Operator::Modulo
                );
                if compares
                    && ((is_string(&lt) && is_typed_scalar(&rt))
                        || (is_string(&rt) && is_typed_scalar(&lt)))
                {
                    return Err(mismatch(&lt, &rt));
                }
                if *op == Operator::Divide && is_integer(&lt) && is_integer(&rt) {
                    let cast = |e: &Expr, t: &DataType| {
                        Expr::Cast(Cast::new(Box::new(e.clone()), integer_as_decimal(t)))
                    };
                    return Ok(Transformed::yes(Expr::BinaryExpr(BinaryExpr::new(
                        Box::new(cast(left, &lt)),
                        Operator::Divide,
                        Box::new(cast(right, &rt)),
                    ))));
                }
                Ok(Transformed::no(expr))
            }
            Expr::Between(Between {
                expr: e, low, high, ..
            }) => {
                let types: Vec<DataType> = [e, low, high]
                    .iter()
                    .filter_map(|x| x.get_type(schema).ok())
                    .collect();
                if let Some(s) = types.iter().find(|t| is_string(t))
                    && let Some(o) = types.iter().find(|t| is_typed_scalar(t))
                {
                    return Err(mismatch(s, o));
                }
                Ok(Transformed::no(expr))
            }
            // SUM over an integer widens to DECIMAL(38,0), the end of the
            // widening chain, so it cannot wrap; AVG over an integer is an
            // exact DECIMAL rather than a DOUBLE.
            Expr::AggregateFunction(AggregateFunction { func, params })
                if matches!(func.name(), "sum" | "avg")
                    && params.args.len() == 1
                    && params.args[0]
                        .get_type(schema)
                        .is_ok_and(|t| is_integer(&t)) =>
            {
                // AVG adds four digits of scale, so its input is
                // DECIMAL(34,0) to keep the result DECIMAL(38,4).
                let precision = if func.name() == "avg" { 34 } else { 38 };
                let mut params = params.clone();
                let arg = params.args.remove(0);
                params.args.push(Expr::Cast(Cast::new(
                    Box::new(arg),
                    DataType::Decimal128(precision, 0),
                )));
                Ok(Transformed::yes(Expr::AggregateFunction(
                    AggregateFunction {
                        func: func.clone(),
                        params,
                    },
                )))
            }
            _ => Ok(Transformed::no(expr)),
        }
    }
}

/// The type family of an argument, for the overload rule: a call never
/// converts an argument from one family to another. `None` for types the
/// rule does not judge (`NULL`, nested types, variants).
fn family(t: &DataType) -> Option<&'static str> {
    if is_string(t) {
        Some("VARCHAR")
    } else if t.is_numeric() {
        Some("a number")
    } else if t.is_temporal() {
        Some("a date or time")
    } else if matches!(t, DataType::Boolean) {
        Some("BOOLEAN")
    } else if matches!(
        t,
        DataType::Binary | DataType::LargeBinary | DataType::BinaryView
    ) {
        Some("BINARY")
    } else {
        None
    }
}

/// Rejects a function call that matches its signature only through a cast
/// from one type family to another: such a call has no overload of its own,
/// and the overload a hidden cast would pick is ambiguous (ADR-002 §4 rule
/// 4). Widening within a family stays implicit.
fn hidden_cast(expr: &Expr, schema: &DFSchema) -> DfResult<()> {
    use datafusion::logical_expr::type_coercion::functions::fields_with_udf;
    let (name, args, coerced) = match expr {
        Expr::ScalarFunction(ScalarFunction { func, args }) => {
            if func.name().starts_with("lakespace$") {
                return Ok(());
            }
            let Ok(fields) = arg_fields(args, schema) else {
                return Ok(());
            };
            (func.name(), args, fields_with_udf(&fields, func.as_ref()))
        }
        Expr::AggregateFunction(AggregateFunction { func, params }) => {
            let Ok(fields) = arg_fields(&params.args, schema) else {
                return Ok(());
            };
            (
                func.name(),
                &params.args,
                fields_with_udf(&fields, func.as_ref()),
            )
        }
        _ => return Ok(()),
    };
    let Ok(coerced) = coerced else {
        return Ok(());
    };
    for (arg, to) in args.iter().zip(&coerced) {
        let Ok(from) = arg.get_type(schema) else {
            continue;
        };
        if let (Some(f), Some(t)) = (family(&from), family(to.data_type()))
            && f != t
        {
            return Err(lakespace(
                LakeSpaceError::new(
                    ErrorCode::TypeMismatch,
                    format!("{name} has no overload that takes {f} there; it would need {t}"),
                )
                .with_hint("cast the argument to the type you mean"),
            ));
        }
    }
    Ok(())
}

fn arg_fields(args: &[Expr], schema: &DFSchema) -> DfResult<Vec<FieldRef>> {
    args.iter()
        .map(|a| a.to_field(schema).map(|(_, f)| f))
        .collect()
}

impl AnalyzerRule for LakeSpaceStrictTypes {
    fn analyze(&self, plan: LogicalPlan, _config: &ConfigOptions) -> DfResult<LogicalPlan> {
        rewrite_plan(plan, &Self::rewrite)
    }

    fn name(&self) -> &str {
        "lakespace_strict_types"
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum ArithOp {
    Add,
    Sub,
    Mul,
    Neg,
}

/// Integer arithmetic that fails with an overflow error instead of wrapping.
#[derive(Debug, PartialEq, Eq, Hash)]
struct CheckedArith {
    op: ArithOp,
    signature: Signature,
}

impl ScalarUDFImpl for CheckedArith {
    fn name(&self) -> &str {
        match self.op {
            ArithOp::Add => "lakespace$checked_add",
            ArithOp::Sub => "lakespace$checked_sub",
            ArithOp::Mul => "lakespace$checked_mul",
            ArithOp::Neg => "lakespace$checked_neg",
        }
    }

    fn signature(&self) -> &Signature {
        &self.signature
    }

    fn return_type(&self, arg_types: &[DataType]) -> DfResult<DataType> {
        match arg_types {
            [l, r] if l == r => Ok(l.clone()),
            [x] if self.op == ArithOp::Neg => Ok(x.clone()),
            _ => plan_err!("checked arithmetic takes operands of one type"),
        }
    }

    fn invoke_with_args(&self, args: ScalarFunctionArgs) -> DfResult<ColumnarValue> {
        let arrays = args
            .args
            .iter()
            .map(|a| a.to_array(args.number_rows))
            .collect::<DfResult<Vec<_>>>()?;
        let out = match (self.op, arrays.as_slice()) {
            (ArithOp::Add, [l, r]) => numeric::add(l, r),
            (ArithOp::Sub, [l, r]) => numeric::sub(l, r),
            (ArithOp::Mul, [l, r]) => numeric::mul(l, r),
            (ArithOp::Neg, [x]) => numeric::neg(x),
            _ => return plan_err!("checked arithmetic got the wrong operand count"),
        }?;
        Ok(ColumnarValue::Array(out))
    }
}

/// Replaces integer `+`, `-` and `*` with checked operations. Runs after type
/// coercion, when both operands have one type.
#[derive(Debug, Default)]
pub(crate) struct LakeSpaceCheckedArithmetic;

impl LakeSpaceCheckedArithmetic {
    fn rewrite(expr: Expr, schema: &DFSchema) -> DfResult<Transformed<Expr>> {
        if let Expr::Negative(x) = &expr
            && x.get_type(schema).is_ok_and(|t| is_integer(&t))
        {
            return Ok(Transformed::yes(Self::call(
                ArithOp::Neg,
                vec![x.as_ref().clone()],
            )));
        }
        let Expr::BinaryExpr(BinaryExpr { left, op, right }) = &expr else {
            return Ok(Transformed::no(expr));
        };
        let op = match op {
            Operator::Plus => ArithOp::Add,
            Operator::Minus => ArithOp::Sub,
            Operator::Multiply => ArithOp::Mul,
            _ => return Ok(Transformed::no(expr)),
        };
        match (left.get_type(schema), right.get_type(schema)) {
            (Ok(l), Ok(r)) if l == r && is_integer(&l) => {}
            _ => return Ok(Transformed::no(expr)),
        }
        Ok(Transformed::yes(Self::call(
            op,
            vec![left.as_ref().clone(), right.as_ref().clone()],
        )))
    }

    fn call(op: ArithOp, args: Vec<Expr>) -> Expr {
        let udf = ScalarUDF::new_from_impl(CheckedArith {
            op,
            signature: Signature::any(args.len(), Volatility::Immutable),
        });
        Expr::ScalarFunction(ScalarFunction::new_udf(Arc::new(udf), args))
    }
}

impl AnalyzerRule for LakeSpaceCheckedArithmetic {
    fn analyze(&self, plan: LogicalPlan, _config: &ConfigOptions) -> DfResult<LogicalPlan> {
        rewrite_plan(plan, &Self::rewrite)
    }

    fn name(&self) -> &str {
        "lakespace_checked_arithmetic"
    }
}

/// A function that returns `NULL` when any argument is `NULL`, wrapping one
/// that skips `NULL`s (DataFusion's `greatest` and `least`).
#[derive(Debug, PartialEq, Eq, Hash)]
struct NullStrict {
    inner: Arc<ScalarUDF>,
}

pub(crate) fn null_strict(inner: Arc<ScalarUDF>) -> ScalarUDF {
    ScalarUDF::new_from_impl(NullStrict { inner })
}

/// Whether `udf` is a null-strict wrapper.
pub(crate) fn is_null_strict(udf: &ScalarUDF) -> bool {
    udf.inner().downcast_ref::<NullStrict>().is_some()
}

/// The checked arithmetic functions a plan can carry.
pub(crate) fn internal() -> Vec<ScalarUDF> {
    [ArithOp::Add, ArithOp::Sub, ArithOp::Mul, ArithOp::Neg]
        .into_iter()
        .map(|op| {
            ScalarUDF::new_from_impl(CheckedArith {
                op,
                signature: Signature::any(
                    if op == ArithOp::Neg { 1 } else { 2 },
                    Volatility::Immutable,
                ),
            })
        })
        .collect()
}

impl ScalarUDFImpl for NullStrict {
    fn name(&self) -> &str {
        self.inner.name()
    }

    fn signature(&self) -> &Signature {
        self.inner.signature()
    }

    fn return_type(&self, arg_types: &[DataType]) -> DfResult<DataType> {
        self.inner.return_type(arg_types)
    }

    fn return_field_from_args(&self, args: ReturnFieldArgs) -> DfResult<FieldRef> {
        self.inner.return_field_from_args(args)
    }

    fn coerce_types(&self, arg_types: &[DataType]) -> DfResult<Vec<DataType>> {
        self.inner.coerce_types(arg_types)
    }

    fn invoke_with_args(&self, args: ScalarFunctionArgs) -> DfResult<ColumnarValue> {
        let rows = args.number_rows;
        let mut nulls: Option<NullBuffer> = None;
        for a in &args.args {
            let a = a.to_array(rows)?;
            nulls = NullBuffer::union(nulls.as_ref(), a.logical_nulls().as_ref());
        }
        let out: ArrayRef = self.inner.invoke_with_args(args)?.into_array(rows)?;
        let nulls = NullBuffer::union(nulls.as_ref(), out.logical_nulls().as_ref());
        let data = out.to_data().into_builder().nulls(nulls).build()?;
        Ok(ColumnarValue::Array(make_array(data)))
    }
}
