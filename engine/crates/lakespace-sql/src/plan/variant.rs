//! `VARIANT` paths, casts and functions (ADR-002 §3.2, grammar/query.md §3.2).
//!
//! - `v:a.b[0]` is lowered to `lakespace$variant_get(v, 'a', 'b', 0)`; bracket and
//!   dot access on a variant-typed expression plan to the same function
//!   through [`LakeSpaceExprPlanner`]. The result is a `VARIANT`; a missing key or
//!   index is SQL `NULL`, and a JSON `null` stays a variant null.
//! - A cast from `VARIANT` reads the value as the target type
//!   ([`LakeSpaceVariantCasts`]); `TRY_CAST` returns `NULL` when it cannot.

use std::sync::{Arc, LazyLock};

use arrow::array::{Array, ArrayRef, BooleanArray, StringArray};
use arrow::compute::CastOptions;
use arrow::compute::kernels::nullif::nullif;
use arrow::datatypes::{DataType, Field, FieldRef};
use arrow::util::display::FormatOptions;
use datafusion::common::config::ConfigOptions;
use datafusion::common::tree_node::Transformed;
use datafusion::common::{DFSchema, Result as DfResult, ScalarValue, plan_err};
use datafusion::logical_expr::ExprSchemable;
use datafusion::logical_expr::expr::ScalarFunction;
use datafusion::logical_expr::planner::{ExprPlanner, PlannerResult, RawFieldAccessExpr};
use datafusion::logical_expr::{
    Cast, ColumnarValue, Expr, GetFieldAccess, LogicalPlan, ReturnFieldArgs, ScalarFunctionArgs,
    ScalarUDF, ScalarUDFImpl, Signature, TryCast, Volatility,
};
use datafusion::optimizer::AnalyzerRule;
use parquet_variant::{Variant, VariantPath, VariantPathElement};
use parquet_variant_compute::{
    GetOptions, VariantArray, cast_to_variant, json_to_variant, variant_get, variant_to_json,
};

use crate::error::{ErrorCode, LakeSpaceError};

use super::object;
use super::semantics::{lakespace, rewrite_plan};
use super::types::{VARIANT_STORAGE, is_uuid, is_variant, variant_field};

/// `lakespace$variant_get(v, key, ...)`: the variant at a path of literal keys
/// (strings) and indexes (integers).
pub(crate) const VARIANT_GET: &str = "lakespace$variant_get";

pub(crate) static VARIANT_GET_UDF: LazyLock<Arc<ScalarUDF>> =
    LazyLock::new(|| Arc::new(ScalarUDF::new_from_impl(VariantGet::default())));

/// The functions this module registers on a LakeSpace session.
pub(crate) fn udfs() -> Vec<ScalarUDF> {
    vec![
        VARIANT_GET_UDF.as_ref().clone(),
        ScalarUDF::new_from_impl(ParseJson::new("parse_json", false)),
        ScalarUDF::new_from_impl(ParseJson::new("try_parse_json", true)),
        ScalarUDF::new_from_impl(ToJson::default()),
        ScalarUDF::new_from_impl(IsVariantNull::default()),
        ScalarUDF::new_from_impl(Inspect::new(Inspection::Type)),
        ScalarUDF::new_from_impl(Inspect::new(Inspection::IsArray)),
        ScalarUDF::new_from_impl(Inspect::new(Inspection::IsObject)),
    ]
}

/// The cast from `VARIANT` to `target`.
pub(crate) fn variant_cast(target: FieldRef, safe: bool) -> ScalarUDF {
    ScalarUDF::new_from_impl(VariantCast {
        signature: Signature::any(1, Volatility::Immutable),
        target,
        safe,
    })
}

/// The target of a cast from `VARIANT`, if `udf` is one.
pub(crate) fn variant_cast_target(udf: &ScalarUDF) -> Option<&FieldRef> {
    udf.inner().downcast_ref::<VariantCast>().map(|c| &c.target)
}

/// The cast to `VARIANT`.
pub(crate) fn to_variant() -> ScalarUDF {
    ScalarUDF::new_from_impl(ToVariant {
        signature: Signature::any(1, Volatility::Immutable),
    })
}

/// The variant functions a plan can carry besides [`udfs`]: the cast to
/// `VARIANT`. Casts from `VARIANT` carry their target; see
/// [`variant_cast`].
pub(crate) fn internal() -> Vec<ScalarUDF> {
    vec![to_variant()]
}

/// A variant function called on another type.
fn takes_variant<T>(name: &str) -> DfResult<T> {
    Err(lakespace(
        LakeSpaceError::new(
            ErrorCode::TypeMismatch,
            format!("{name} takes a VARIANT argument"),
        )
        .with_hint(format!("use {name}(PARSE_JSON(text)) for JSON text")),
    ))
}

/// The first argument as an array. A variant comes in LakeSpace's storage
/// ([`VARIANT_STORAGE`]): one read from a table holds binaries, and a
/// function that returns part of its input declares LakeSpace's.
fn one_array(args: &ScalarFunctionArgs) -> DfResult<ArrayRef> {
    let Some(v) = args.args.first() else {
        return plan_err!("missing argument");
    };
    let array = v.to_array(args.number_rows)?;
    let variant = args.arg_fields.first().is_some_and(|f| is_variant(f));
    if variant && array.data_type() != &*VARIANT_STORAGE {
        return Ok(arrow::compute::cast(&array, &VARIANT_STORAGE)?);
    }
    Ok(array)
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
            "lakespace$variant_try_cast"
        } else {
            "lakespace$variant_cast"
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
        "lakespace$to_variant"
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

/// `PARSE_JSON(VARCHAR) -> VARIANT`, and `TRY_PARSE_JSON`, which returns
/// `NULL` for text that is not JSON instead of failing.
#[derive(Debug, PartialEq, Eq, Hash)]
struct ParseJson {
    name: &'static str,
    safe: bool,
    signature: Signature,
}

impl ParseJson {
    fn new(name: &'static str, safe: bool) -> Self {
        ParseJson {
            name,
            safe,
            signature: Signature::string(1, Volatility::Immutable),
        }
    }
}

impl ScalarUDFImpl for ParseJson {
    fn name(&self) -> &str {
        self.name
    }

    fn signature(&self) -> &Signature {
        &self.signature
    }

    fn return_type(&self, _arg_types: &[DataType]) -> DfResult<DataType> {
        Ok(variant_field("").data_type().clone())
    }

    fn return_field_from_args(&self, _args: ReturnFieldArgs) -> DfResult<FieldRef> {
        Ok(Arc::new(variant_field(self.name)))
    }

    fn invoke_with_args(&self, args: ScalarFunctionArgs) -> DfResult<ColumnarValue> {
        let input = one_array(&args)?;
        let parsed = match json_to_variant(&input) {
            Ok(v) => v,
            Err(e) if !self.safe => return Err(e.into()),
            Err(_) => {
                // Null the rows that are not JSON, then parse the rest.
                let invalid: BooleanArray = (0..input.len())
                    .map(|i| {
                        Some(!input.is_null(i) && json_to_variant(&input.slice(i, 1)).is_err())
                    })
                    .collect();
                json_to_variant(&nullif(&input, &invalid)?)?
            }
        };
        Ok(ColumnarValue::Array(Arc::new(parsed.into_inner())))
    }
}

/// `TO_JSON(VARIANT) -> VARCHAR`: the value as JSON text.
#[derive(Debug, PartialEq, Eq, Hash)]
struct ToJson {
    signature: Signature,
}

impl Default for ToJson {
    fn default() -> Self {
        ToJson {
            signature: Signature::any(1, Volatility::Immutable),
        }
    }
}

impl ScalarUDFImpl for ToJson {
    fn name(&self) -> &str {
        "to_json"
    }

    fn signature(&self) -> &Signature {
        &self.signature
    }

    fn return_type(&self, _arg_types: &[DataType]) -> DfResult<DataType> {
        Ok(DataType::Utf8)
    }

    fn return_field_from_args(&self, args: ReturnFieldArgs) -> DfResult<FieldRef> {
        match args.arg_fields.first() {
            Some(f) if is_variant(f) => Ok(Arc::new(Field::new(self.name(), DataType::Utf8, true))),
            _ => takes_variant(self.name()),
        }
    }

    fn invoke_with_args(&self, args: ScalarFunctionArgs) -> DfResult<ColumnarValue> {
        let input = one_array(&args)?;
        Ok(ColumnarValue::Array(Arc::new(variant_to_json(&input)?)))
    }
}

#[derive(Debug, PartialEq, Eq, Hash, Clone, Copy)]
enum Inspection {
    Type,
    IsArray,
    IsObject,
}

/// `VARIANT_TYPE(VARIANT) -> VARCHAR`, `IS_ARRAY` and `IS_OBJECT`
/// `(VARIANT) -> BOOLEAN`. SQL `NULL` gives `NULL`; a JSON `null` is the type
/// `NULL`.
#[derive(Debug, PartialEq, Eq, Hash)]
struct Inspect {
    what: Inspection,
    signature: Signature,
}

impl Inspect {
    fn new(what: Inspection) -> Self {
        Inspect {
            what,
            signature: Signature::any(1, Volatility::Immutable),
        }
    }
}

/// The LakeSpace type name of a variant value.
fn variant_type_name(v: &Variant) -> &'static str {
    match v {
        Variant::Null => "NULL",
        Variant::BooleanTrue | Variant::BooleanFalse => "BOOLEAN",
        Variant::Int8(_) | Variant::Int16(_) | Variant::Int32(_) | Variant::Int64(_) => "BIGINT",
        Variant::Decimal4(_) | Variant::Decimal8(_) | Variant::Decimal16(_) => "DECIMAL",
        Variant::Float(_) => "REAL",
        Variant::Double(_) => "DOUBLE",
        Variant::String(_) | Variant::ShortString(_) => "VARCHAR",
        Variant::Binary(_) => "BINARY",
        Variant::Date(_) => "DATE",
        Variant::Time(_) => "TIME",
        Variant::TimestampNtzMicros(_) | Variant::TimestampNtzNanos(_) => "TIMESTAMP",
        Variant::TimestampMicros(_) | Variant::TimestampNanos(_) => "TIMESTAMPTZ",
        Variant::Uuid(_) => "UUID",
        Variant::List(_) => "ARRAY",
        Variant::Object(_) => "OBJECT",
    }
}

impl ScalarUDFImpl for Inspect {
    fn name(&self) -> &str {
        match self.what {
            Inspection::Type => "variant_type",
            Inspection::IsArray => "is_array",
            Inspection::IsObject => "is_object",
        }
    }

    fn signature(&self) -> &Signature {
        &self.signature
    }

    fn return_type(&self, _arg_types: &[DataType]) -> DfResult<DataType> {
        Ok(match self.what {
            Inspection::Type => DataType::Utf8,
            _ => DataType::Boolean,
        })
    }

    fn return_field_from_args(&self, args: ReturnFieldArgs) -> DfResult<FieldRef> {
        match args.arg_fields.first() {
            Some(f) if is_variant(f) => Ok(Arc::new(Field::new(
                self.name(),
                self.return_type(&[])?,
                true,
            ))),
            _ => takes_variant(self.name()),
        }
    }

    fn invoke_with_args(&self, args: ScalarFunctionArgs) -> DfResult<ColumnarValue> {
        let input = one_array(&args)?;
        let variants = VariantArray::try_new(input.as_ref())?;
        let value = |i: usize| (!variants.is_null(i)).then(|| variants.value(i));
        let out: ArrayRef = match self.what {
            Inspection::Type => Arc::new(
                (0..variants.len())
                    .map(|i| value(i).map(|v| variant_type_name(&v)))
                    .collect::<StringArray>(),
            ),
            Inspection::IsArray => Arc::new(
                (0..variants.len())
                    .map(|i| value(i).map(|v| matches!(v, Variant::List(_))))
                    .collect::<BooleanArray>(),
            ),
            Inspection::IsObject => Arc::new(
                (0..variants.len())
                    .map(|i| value(i).map(|v| matches!(v, Variant::Object(_))))
                    .collect::<BooleanArray>(),
            ),
        };
        Ok(ColumnarValue::Array(out))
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
            _ => takes_variant(self.name()),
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
pub(crate) struct LakeSpaceExprPlanner;

impl ExprPlanner for LakeSpaceExprPlanner {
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
pub(crate) struct LakeSpaceVariantCasts;

impl LakeSpaceVariantCasts {
    fn rewrite(expr: Expr, schema: &DFSchema) -> DfResult<Transformed<Expr>> {
        if let Expr::ScalarFunction(f) = &expr
            && let Some(values) = object::variant_values(f.func.name(), f.args.len())
        {
            return Self::values_as_variants(expr, values, schema);
        }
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
            (true, false) => variant_cast(target.clone(), safe).call(vec![inner.as_ref().clone()]),
            (false, true) => to_variant().call(vec![inner.as_ref().clone()]),
            (false, false) => {
                let text = |f: &Field| {
                    matches!(
                        f.data_type(),
                        DataType::Utf8 | DataType::Utf8View | DataType::LargeUtf8
                    )
                };
                if is_uuid(target) && text(&source) {
                    super::context::uuid_from_text(safe).call(vec![inner.as_ref().clone()])
                } else if is_uuid(&source) && text(target) {
                    Expr::Cast(Cast::new(
                        Box::new(super::context::uuid_to_text().call(vec![inner.as_ref().clone()])),
                        target.data_type().clone(),
                    ))
                } else {
                    return Ok(Transformed::no(expr));
                }
            }
        };
        Ok(Transformed::yes(call))
    }
}

impl LakeSpaceVariantCasts {
    /// Converts the arguments at `values` to `VARIANT` in the plan, so the
    /// function gets variants however the plan travels (a plan sent to an
    /// executor loses the variant tag of a function's result).
    fn values_as_variants(
        expr: Expr,
        values: Vec<usize>,
        schema: &DFSchema,
    ) -> DfResult<Transformed<Expr>> {
        let Expr::ScalarFunction(mut f) = expr else {
            return Ok(Transformed::no(expr));
        };
        let mut changed = false;
        for i in values {
            let Ok((_, field)) = f.args[i].to_field(schema) else {
                continue;
            };
            if !is_variant(&field) {
                let arg = std::mem::replace(&mut f.args[i], Expr::Literal(ScalarValue::Null, None));
                f.args[i] = to_variant().call(vec![arg]);
                changed = true;
            }
        }
        let expr = Expr::ScalarFunction(f);
        Ok(if changed {
            Transformed::yes(expr)
        } else {
            Transformed::no(expr)
        })
    }
}

impl AnalyzerRule for LakeSpaceVariantCasts {
    fn analyze(&self, plan: LogicalPlan, _config: &ConfigOptions) -> DfResult<LogicalPlan> {
        rewrite_plan(plan, &Self::rewrite)
    }

    fn name(&self) -> &str {
        "lakespace_variant_casts"
    }
}
