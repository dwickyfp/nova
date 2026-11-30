//! `VARIANT` paths, casts and functions (ADR-002 §3.2, grammar/query.md §3.2).
//!
//! - `v:a.b[0]` is lowered to `nova$variant_get(v, 'a', 'b', 0)`; bracket and
//!   dot access on a variant-typed expression plan to the same function
//!   through [`NovaExprPlanner`]. The result is a `VARIANT`; a missing key or
//!   index is SQL `NULL`, and a JSON `null` stays a variant null.
//! - A cast from `VARIANT` reads the value as the target type
//!   ([`NovaVariantCasts`]); `TRY_CAST` returns `NULL` when it cannot.

use std::sync::{Arc, LazyLock};

use arrow::array::{Array, ArrayRef, BooleanArray};
use arrow::compute::CastOptions;
use arrow::datatypes::{DataType, Field, FieldRef};
use arrow::util::display::FormatOptions;
use datafusion::common::config::ConfigOptions;
use datafusion::common::tree_node::{Transformed, TreeNode};
use datafusion::common::{DFSchema, Result as DfResult, ScalarValue, plan_err};
use datafusion::logical_expr::ExprSchemable;
use datafusion::logical_expr::expr::ScalarFunction;
use datafusion::logical_expr::expr_rewriter::NamePreserver;
use datafusion::logical_expr::planner::{ExprPlanner, PlannerResult, RawFieldAccessExpr};
use datafusion::logical_expr::utils::merge_schema;
use datafusion::logical_expr::{
    Cast, ColumnarValue, Expr, GetFieldAccess, LogicalPlan, ReturnFieldArgs, ScalarFunctionArgs,
    ScalarUDF, ScalarUDFImpl, Signature, TryCast, Volatility,
};
use datafusion::optimizer::AnalyzerRule;
use parquet_variant::{Variant, VariantPath, VariantPathElement};
use parquet_variant_compute::{
    GetOptions, VariantArray, cast_to_variant, json_to_variant, variant_get,
};

use super::types::{is_variant, variant_field};

/// `nova$variant_get(v, key, ...)`: the variant at a path of literal keys
/// (strings) and indexes (integers).
pub(crate) const VARIANT_GET: &str = "nova$variant_get";

pub(crate) static VARIANT_GET_UDF: LazyLock<Arc<ScalarUDF>> =
    LazyLock::new(|| Arc::new(ScalarUDF::new_from_impl(VariantGet::default())));

/// The functions this module registers on a Nova session.
pub(crate) fn udfs() -> Vec<ScalarUDF> {
    vec![
        VARIANT_GET_UDF.as_ref().clone(),
        ScalarUDF::new_from_impl(ParseJson::default()),
        ScalarUDF::new_from_impl(IsVariantNull::default()),
    ]
}

fn one_array(args: &ScalarFunctionArgs) -> DfResult<ArrayRef> {
    match args.args.first() {
        Some(v) => v.to_array(args.number_rows),
        None => plan_err!("missing argument"),
    }
}

#[derive(Debug, PartialEq, Eq, Hash)]
struct VariantGet {
    signature: Signature,
}

impl Default for VariantGet {
    fn default() -> Self {
        VariantGet {
            signature: Signature::variadic_any(Volatility::Immutable),
        }
    }
}

/// One path step from a literal key.
fn path_element(v: &ScalarValue) -> DfResult<Option<VariantPathElement<'static>>> {
    Ok(match v {
        ScalarValue::Utf8(Some(s))
        | ScalarValue::Utf8View(Some(s))
        | ScalarValue::LargeUtf8(Some(s)) => Some(VariantPathElement::field(s.clone())),
        ScalarValue::Int64(Some(i)) => usize::try_from(*i).ok().map(VariantPathElement::index),
        ScalarValue::Int32(Some(i)) => usize::try_from(*i).ok().map(VariantPathElement::index),
        // A NULL key or a negative index matches nothing.
        v if v.is_null() => None,
        _ => return plan_err!("a variant path key must be a string or an integer"),
    })
}

impl ScalarUDFImpl for VariantGet {
    fn name(&self) -> &str {
        VARIANT_GET
    }

    fn signature(&self) -> &Signature {
        &self.signature
    }

    fn return_type(&self, _arg_types: &[DataType]) -> DfResult<DataType> {
        Ok(variant_field("").data_type().clone())
    }

    fn return_field_from_args(&self, args: ReturnFieldArgs) -> DfResult<FieldRef> {
        let Some((first, keys)) = args.arg_fields.split_first() else {
            return plan_err!("a variant path needs a value");
        };
        if !is_variant(first) {
            return plan_err!("a path applies to a VARIANT value");
        }
        if keys.is_empty() {
            return plan_err!("a variant path needs at least one key");
        }
        for (i, k) in args.scalar_arguments.iter().enumerate().skip(1) {
            if k.is_none() {
                return plan_err!("variant path key {i} must be a literal");
            }
        }
        Ok(Arc::new(variant_field(VARIANT_GET)))
    }

    fn invoke_with_args(&self, args: ScalarFunctionArgs) -> DfResult<ColumnarValue> {
        let input = one_array(&args)?;
        let mut path = Vec::with_capacity(args.args.len() - 1);
        for key in &args.args[1..] {
            let ColumnarValue::Scalar(key) = key else {
                return plan_err!("a variant path key must be a literal");
            };
            match path_element(key)? {
                Some(e) => path.push(e),
                // No element can match: every row is SQL NULL.
                None => {
                    let nulls = arrow::array::new_null_array(input.data_type(), input.len());
                    return Ok(ColumnarValue::Array(nulls));
                }
            }
        }
        let out = variant_get(&input, GetOptions::new_with_path(VariantPath::new(path)))?;
        Ok(ColumnarValue::Array(out))
    }
}

/// Reads a variant as another type: the cast from `VARIANT`.
#[derive(Debug, PartialEq, Eq, Hash)]
struct VariantCast {
    signature: Signature,
    target: FieldRef,
    safe: bool,
}

impl ScalarUDFImpl for VariantCast {
    fn name(&self) -> &str {
        if self.safe {
            "nova$variant_try_cast"
        } else {
            "nova$variant_cast"
        }
    }

    fn signature(&self) -> &Signature {
        &self.signature
    }

    fn return_type(&self, _arg_types: &[DataType]) -> DfResult<DataType> {
        Ok(self.target.data_type().clone())
    }

    fn return_field_from_args(&self, _args: ReturnFieldArgs) -> DfResult<FieldRef> {
        Ok(Arc::new(
            self.target
                .as_ref()
                .clone()
                .with_name(self.name())
                .with_nullable(true),
        ))
    }

    fn invoke_with_args(&self, args: ScalarFunctionArgs) -> DfResult<ColumnarValue> {
        let input = one_array(&args)?;
        let options = GetOptions::new()
            .with_as_type(Some(self.target.clone()))
            .with_cast_options(CastOptions {
                safe: self.safe,
                format_options: FormatOptions::default(),
            });
        Ok(ColumnarValue::Array(variant_get(&input, options)?))
    }
}

/// Converts a value of another type to `VARIANT`: the cast to `VARIANT`.
#[derive(Debug, PartialEq, Eq, Hash)]
struct ToVariant {
    signature: Signature,
}

impl ScalarUDFImpl for ToVariant {
    fn name(&self) -> &str {
        "nova$to_variant"
    }

    fn signature(&self) -> &Signature {
        &self.signature
    }

    fn return_type(&self, _arg_types: &[DataType]) -> DfResult<DataType> {
        Ok(variant_field("").data_type().clone())
    }

    fn return_field_from_args(&self, _args: ReturnFieldArgs) -> DfResult<FieldRef> {
        Ok(Arc::new(variant_field(self.name())))
    }

    fn invoke_with_args(&self, args: ScalarFunctionArgs) -> DfResult<ColumnarValue> {
        let input = one_array(&args)?;
        let out: VariantArray = cast_to_variant(input.as_ref())?;
        Ok(ColumnarValue::Array(Arc::new(out.into_inner())))
    }
}

/// `PARSE_JSON(VARCHAR) -> VARIANT`.
#[derive(Debug, PartialEq, Eq, Hash)]
struct ParseJson {
    signature: Signature,
}

impl Default for ParseJson {
    fn default() -> Self {
        ParseJson {
            signature: Signature::string(1, Volatility::Immutable),
        }
    }
}

impl ScalarUDFImpl for ParseJson {
    fn name(&self) -> &str {
        "parse_json"
    }

    fn signature(&self) -> &Signature {
        &self.signature
    }

    fn return_type(&self, _arg_types: &[DataType]) -> DfResult<DataType> {
        Ok(variant_field("").data_type().clone())
    }

    fn return_field_from_args(&self, _args: ReturnFieldArgs) -> DfResult<FieldRef> {
        Ok(Arc::new(variant_field("parse_json")))
    }

    fn invoke_with_args(&self, args: ScalarFunctionArgs) -> DfResult<ColumnarValue> {
        let input = one_array(&args)?;
        Ok(ColumnarValue::Array(Arc::new(
            json_to_variant(&input)?.into_inner(),
        )))
    }
}

/// `IS_VARIANT_NULL(VARIANT) -> BOOLEAN`: true for a JSON `null`, false for
/// any other variant value, and `NULL` for SQL `NULL` (a missing path).
#[derive(Debug, PartialEq, Eq, Hash)]
struct IsVariantNull {
    signature: Signature,
}

impl Default for IsVariantNull {
    fn default() -> Self {
        IsVariantNull {
            signature: Signature::any(1, Volatility::Immutable),
        }
    }
}

impl ScalarUDFImpl for IsVariantNull {
    fn name(&self) -> &str {
        "is_variant_null"
    }

    fn signature(&self) -> &Signature {
        &self.signature
    }

    fn return_type(&self, _arg_types: &[DataType]) -> DfResult<DataType> {
        Ok(DataType::Boolean)
    }

    fn return_field_from_args(&self, args: ReturnFieldArgs) -> DfResult<FieldRef> {
        match args.arg_fields.first() {
            Some(f) if is_variant(f) => {
                Ok(Arc::new(Field::new(self.name(), DataType::Boolean, true)))
            }
            _ => plan_err!("is_variant_null takes a VARIANT"),
        }
    }

    fn invoke_with_args(&self, args: ScalarFunctionArgs) -> DfResult<ColumnarValue> {
        let input = one_array(&args)?;
        let variants = VariantArray::try_new(input.as_ref())?;
        let out: BooleanArray = (0..variants.len())
            .map(|i| (!variants.is_null(i)).then(|| matches!(variants.value(i), Variant::Null)))
            .collect();
        Ok(ColumnarValue::Array(Arc::new(out)))
    }
}

/// Plans dot and bracket access on a `VARIANT` expression as a variant path.
#[derive(Debug, Default)]
pub(crate) struct NovaExprPlanner;

impl ExprPlanner for NovaExprPlanner {
    fn plan_field_access(
        &self,
        expr: RawFieldAccessExpr,
        schema: &DFSchema,
    ) -> DfResult<PlannerResult<RawFieldAccessExpr>> {
        let Ok((_, field)) = expr.expr.to_field(schema) else {
            return Ok(PlannerResult::Original(expr));
        };
        if !is_variant(&field) {
            return Ok(PlannerResult::Original(expr));
        }
        let key = match &expr.field_access {
            GetFieldAccess::NamedStructField { name } => Expr::Literal(name.clone(), None),
            GetFieldAccess::ListIndex { key } if matches!(key.as_ref(), Expr::Literal(..)) => {
                key.as_ref().clone()
            }
            _ => return plan_err!("a variant path key must be a literal string or integer"),
        };
        // Extend an existing path instead of nesting calls.
        if let Expr::ScalarFunction(ScalarFunction { func, args }) = &expr.expr
            && func.name() == VARIANT_GET
        {
            let mut args = args.clone();
            args.push(key);
            return Ok(PlannerResult::Planned(VARIANT_GET_UDF.call(args)));
        }
        Ok(PlannerResult::Planned(
            VARIANT_GET_UDF.call(vec![expr.expr, key]),
        ))
    }
}

/// Rewrites casts from and to `VARIANT` into the variant conversions. Runs
/// before type coercion, which cannot cast the variant storage struct.
#[derive(Debug, Default)]
pub(crate) struct NovaVariantCasts;

impl NovaVariantCasts {
    fn rewrite(expr: Expr, schema: &DFSchema) -> DfResult<Transformed<Expr>> {
        let (inner, target, safe) = match &expr {
            Expr::Cast(Cast { expr: inner, field }) => (inner, field, false),
            Expr::TryCast(TryCast { expr: inner, field }) => (inner, field, true),
            _ => return Ok(Transformed::no(expr)),
        };
        let Ok((_, source)) = inner.to_field(schema) else {
            return Ok(Transformed::no(expr));
        };
        let call = match (is_variant(&source), is_variant(target)) {
            (true, true) => inner.as_ref().clone(),
            (true, false) => ScalarUDF::new_from_impl(VariantCast {
                signature: Signature::any(1, Volatility::Immutable),
                target: target.clone(),
                safe,
            })
            .call(vec![inner.as_ref().clone()]),
            (false, true) => ScalarUDF::new_from_impl(ToVariant {
                signature: Signature::any(1, Volatility::Immutable),
            })
            .call(vec![inner.as_ref().clone()]),
            (false, false) => return Ok(Transformed::no(expr)),
        };
        Ok(Transformed::yes(call))
    }
}

impl AnalyzerRule for NovaVariantCasts {
    fn analyze(&self, plan: LogicalPlan, _config: &ConfigOptions) -> DfResult<LogicalPlan> {
        plan.transform_up_with_subqueries(|node| {
            if matches!(node, LogicalPlan::TableScan(_)) {
                return Ok(Transformed::no(node));
            }
            let schema = merge_schema(&node.inputs());
            let names = NamePreserver::new(&node);
            let out = node.map_expressions(|e| {
                let name = names.save(&e);
                let t = e.transform_up(|e| Self::rewrite(e, &schema))?;
                Ok(t.update_data(|e| name.restore(e)))
            })?;
            if out.transformed {
                out.map_data(|p| p.recompute_schema())
            } else {
                Ok(out)
            }
        })
        .map(|t| t.data)
    }

    fn name(&self) -> &str {
        "nova_variant_casts"
    }
}
