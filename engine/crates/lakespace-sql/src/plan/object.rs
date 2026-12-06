//! Object functions on `VARIANT` (ADR-002 §4): `OBJECT_CONSTRUCT`,
//! `OBJECT_KEYS`, `OBJECT_INSERT` and `OBJECT_DELETE`.
//!
//! - A pair whose key or value is SQL `NULL` is left out of the object; a
//!   JSON `null` value is kept.
//! - A key given twice is `LAKESPACE_CONSTRAINT_VIOLATION`, as is inserting a key
//!   that exists unless the fourth argument of `OBJECT_INSERT` is `TRUE`.
//! - `OBJECT_KEYS` of a variant that is not an object is `NULL`;
//!   `OBJECT_INSERT` and `OBJECT_DELETE` on one fail with
//!   `LAKESPACE_TYPE_MISMATCH`.

use std::collections::HashSet;
use std::sync::Arc;

use arrow::array::{
    Array, ArrayRef, AsArray, BooleanArray, ListBuilder, StringArray, StringBuilder,
};
use arrow::compute::cast;
use arrow::datatypes::{DataType, Field, FieldRef};
use datafusion::common::Result as DfResult;
use datafusion::logical_expr::{
    ColumnarValue, ReturnFieldArgs, ScalarFunctionArgs, ScalarUDF, ScalarUDFImpl, Signature,
    Volatility,
};
use parquet_variant::{Variant, VariantBuilderExt};
use parquet_variant_compute::{VariantArray, VariantArrayBuilder, cast_to_variant};

use crate::error::{ErrorCode, LakeSpaceError};

use super::semantics::lakespace;
use super::types::{is_variant, variant_field};

/// `lakespace$object_from_pairs(ARRAY(STRUCT(k, v)))`: the object `OBJECT_AGG`
/// lowers to, from the group's non-NULL pairs.
pub(crate) const OBJECT_FROM_PAIRS: &str = "lakespace$object_from_pairs";

pub(crate) fn udfs() -> Vec<ScalarUDF> {
    [
        Op::Construct,
        Op::Keys,
        Op::Insert,
        Op::Delete,
        Op::FromPairs,
    ]
    .into_iter()
    .map(|op| ScalarUDF::new_from_impl(ObjectFn::new(op)))
    .collect()
}

#[derive(Debug, PartialEq, Eq, Hash, Clone, Copy)]
enum Op {
    Construct,
    Keys,
    Insert,
    Delete,
    FromPairs,
}

#[derive(Debug, PartialEq, Eq, Hash)]
struct ObjectFn {
    op: Op,
    signature: Signature,
}

impl ObjectFn {
    fn new(op: Op) -> Self {
        ObjectFn {
            op,
            signature: Signature::variadic_any(Volatility::Immutable),
        }
    }
}

fn error(code: ErrorCode, message: impl Into<String>) -> datafusion::error::DataFusionError {
    lakespace(LakeSpaceError::new(code, message))
}

fn is_string(t: &DataType) -> bool {
    matches!(
        t,
        DataType::Utf8 | DataType::Utf8View | DataType::LargeUtf8 | DataType::Null
    )
}

/// The value arguments of an object function that the plan converts to
/// `VARIANT` (see `LakeSpaceVariantCasts`), for a call with `args` arguments.
pub(crate) fn variant_values(name: &str, args: usize) -> Option<Vec<usize>> {
    match name {
        "object_construct" => Some((1..args).step_by(2).collect()),
        "object_insert" if args >= 3 => Some(vec![2]),
        _ => None,
    }
}

/// A column as variants: a `VARIANT` as it is, any other type converted.
/// The plan converts value arguments to `VARIANT` ([`variant_values`]), so a
/// struct here is a variant even when its field has lost the variant tag on
/// the way to an executor.
fn as_variants(field: &Field, array: &ArrayRef) -> DfResult<VariantArray> {
    if is_variant(field) || matches!(array.data_type(), DataType::Struct(_)) {
        Ok(VariantArray::try_new(array.as_ref())?)
    } else {
        Ok(cast_to_variant(array.as_ref())?)
    }
}

fn strings(array: &ArrayRef) -> DfResult<StringArray> {
    Ok(cast(array, &DataType::Utf8)?.as_string::<i32>().clone())
}

fn keys_type() -> DataType {
    DataType::List(Arc::new(Field::new("item", DataType::Utf8, true)))
}

impl ScalarUDFImpl for ObjectFn {
    fn name(&self) -> &str {
        match self.op {
            Op::Construct => "object_construct",
            Op::Keys => "object_keys",
            Op::Insert => "object_insert",
            Op::Delete => "object_delete",
            Op::FromPairs => OBJECT_FROM_PAIRS,
        }
    }

    fn signature(&self) -> &Signature {
        &self.signature
    }

    fn return_type(&self, _arg_types: &[DataType]) -> DfResult<DataType> {
        Ok(match self.op {
            Op::Keys => keys_type(),
            _ => variant_field("").data_type().clone(),
        })
    }

    fn return_field_from_args(&self, args: ReturnFieldArgs) -> DfResult<FieldRef> {
        let f = args.arg_fields;
        let name = self.name();
        let shape = |ok: bool, wants: &str| {
            if ok {
                Ok(())
            } else {
                Err(error(
                    ErrorCode::TypeMismatch,
                    format!("{name} takes {wants}"),
                ))
            }
        };
        let variant_first = !f.is_empty() && is_variant(&f[0]);
        match self.op {
            Op::Construct => shape(
                f.len().is_multiple_of(2) && f.iter().step_by(2).all(|k| is_string(k.data_type())),
                "pairs of a VARCHAR key and a value",
            )?,
            Op::Keys => shape(f.len() == 1 && variant_first, "a VARIANT object")?,
            Op::Insert => shape(
                (3..=4).contains(&f.len())
                    && variant_first
                    && is_string(f[1].data_type())
                    && f.get(3).is_none_or(|u| {
                        matches!(u.data_type(), DataType::Boolean | DataType::Null)
                    }),
                "a VARIANT object, a VARCHAR key, a value and an optional BOOLEAN",
            )?,
            Op::Delete => shape(
                f.len() >= 2 && variant_first && f[1..].iter().all(|k| is_string(k.data_type())),
                "a VARIANT object and VARCHAR keys",
            )?,
            Op::FromPairs => shape(
                f.len() == 1
                    && pair_fields(f[0].data_type()).is_some_and(|(k, _)| is_string(k.data_type())),
                "a VARCHAR key and a value",
            )
            .map_err(|_| {
                error(
                    ErrorCode::TypeMismatch,
                    "object_agg takes a VARCHAR key and a value",
                )
            })?,
        }
        Ok(Arc::new(match self.op {
            Op::Keys => Field::new(name, keys_type(), true),
            _ => variant_field(name),
        }))
    }

    fn invoke_with_args(&self, args: ScalarFunctionArgs) -> DfResult<ColumnarValue> {
        let rows = args.number_rows;
        let arrays: Vec<ArrayRef> = args
            .args
            .iter()
            .map(|a| a.to_array(rows))
            .collect::<DfResult<_>>()?;
        let fields = &args.arg_fields;
        let out: ArrayRef = match self.op {
            Op::Construct => construct(fields, &arrays, rows)?,
            Op::Keys => keys(&arrays[0])?,
            Op::Insert => insert(fields, &arrays, rows)?,
            Op::Delete => delete(&arrays, rows)?,
            Op::FromPairs => from_pairs(&arrays[0])?,
        };
        Ok(ColumnarValue::Array(out))
    }
}

fn construct(fields: &[FieldRef], arrays: &[ArrayRef], rows: usize) -> DfResult<ArrayRef> {
    let mut pairs = Vec::new();
    for i in (0..arrays.len()).step_by(2) {
        pairs.push((
            strings(&arrays[i])?,
            as_variants(&fields[i + 1], &arrays[i + 1])?,
        ));
    }
    let mut out = VariantArrayBuilder::new(rows);
    for r in 0..rows {
        let mut seen = HashSet::new();
        let mut obj = out.try_new_object()?;
        for (k, v) in &pairs {
            if k.is_null(r) || v.is_null(r) {
                continue;
            }
            let key = k.value(r);
            if !seen.insert(key) {
                return Err(error(
                    ErrorCode::ConstraintViolation,
                    "object_construct has the same key twice",
                ));
            }
            obj.insert(key, v.value(r));
        }
        obj.finish();
    }
    Ok(Arc::new(out.build().into_inner()))
}

fn keys(array: &ArrayRef) -> DfResult<ArrayRef> {
    let objects = VariantArray::try_new(array.as_ref())?;
    let mut out = ListBuilder::new(StringBuilder::new());
    for r in 0..objects.len() {
        match (!objects.is_null(r)).then(|| objects.value(r)) {
            Some(Variant::Object(o)) => {
                for (k, _) in o.iter() {
                    out.values().append_value(k);
                }
                out.append(true);
            }
            _ => out.append(false),
        }
    }
    Ok(Arc::new(out.finish()))
}

fn not_an_object(name: &str) -> datafusion::error::DataFusionError {
    error(
        ErrorCode::TypeMismatch,
        format!("{name} was given a variant that is not an object"),
    )
}

/// Copies an object, leaving out `skip` and applying `extra` (a new key and
/// value) at the end.
fn rebuild(
    out: &mut VariantArrayBuilder,
    source: &Variant,
    skip: &dyn Fn(&str) -> bool,
    extra: Option<(&str, Variant)>,
    name: &str,
) -> DfResult<()> {
    let Variant::Object(o) = source else {
        return Err(not_an_object(name));
    };
    let mut obj = out.try_new_object()?;
    for (k, v) in o.iter() {
        if !skip(k) {
            obj.insert(k, v);
        }
    }
    if let Some((k, v)) = extra {
        obj.insert(k, v);
    }
    obj.finish();
    Ok(())
}

fn insert(fields: &[FieldRef], arrays: &[ArrayRef], rows: usize) -> DfResult<ArrayRef> {
    let objects = VariantArray::try_new(arrays[0].as_ref())?;
    let keys = strings(&arrays[1])?;
    let values = as_variants(&fields[2], &arrays[2])?;
    let update: Option<BooleanArray> = match arrays.get(3) {
        Some(a) => Some(cast(a, &DataType::Boolean)?.as_boolean().clone()),
        None => None,
    };
    let mut out = VariantArrayBuilder::new(rows);
    for r in 0..rows {
        if objects.is_null(r) || keys.is_null(r) {
            out.append_null();
            continue;
        }
        let source = objects.value(r);
        let key = keys.value(r);
        let replace = update.as_ref().is_some_and(|u| !u.is_null(r) && u.value(r));
        if let Variant::Object(o) = &source
            && o.get(key).is_some()
            && !replace
        {
            return Err(lakespace(
                LakeSpaceError::new(
                    ErrorCode::ConstraintViolation,
                    "object_insert was given a key the object already has",
                )
                .with_hint("pass TRUE as the fourth argument to replace its value"),
            ));
        }
        let value = (!values.is_null(r)).then(|| values.value(r));
        rebuild(
            &mut out,
            &source,
            &|k| k == key,
            value.map(|v| (key, v)),
            "object_insert",
        )?;
    }
    Ok(Arc::new(out.build().into_inner()))
}

fn delete(arrays: &[ArrayRef], rows: usize) -> DfResult<ArrayRef> {
    let objects = VariantArray::try_new(arrays[0].as_ref())?;
    let keys: Vec<StringArray> = arrays[1..].iter().map(strings).collect::<DfResult<_>>()?;
    let mut out = VariantArrayBuilder::new(rows);
    for r in 0..rows {
        if objects.is_null(r) {
            out.append_null();
            continue;
        }
        let drop: HashSet<&str> = keys
            .iter()
            .filter(|k| !k.is_null(r))
            .map(|k| k.value(r))
            .collect();
        rebuild(
            &mut out,
            &objects.value(r),
            &|k| drop.contains(k),
            None,
            "object_delete",
        )?;
    }
    Ok(Arc::new(out.build().into_inner()))
}

/// The key and value fields of `ARRAY(STRUCT(k, v))`.
fn pair_fields(t: &DataType) -> Option<(FieldRef, FieldRef)> {
    let DataType::List(item) = t else {
        return None;
    };
    match item.data_type() {
        DataType::Struct(fs) if fs.len() == 2 => Some((fs[0].clone(), fs[1].clone())),
        _ => None,
    }
}

fn from_pairs(array: &ArrayRef) -> DfResult<ArrayRef> {
    pair_fields(array.data_type()).ok_or_else(|| error(ErrorCode::Internal, "object_agg pairs"))?;
    let lists = array.as_list::<i32>();
    let pairs = lists.values().as_struct();
    let keys = strings(pairs.column(0))?;
    // The lowering casts every value to VARIANT; only the extension
    // metadata is lost on the way through the list.
    let values = VariantArray::try_new(pairs.column(1).as_ref())?;
    let mut out = VariantArrayBuilder::new(lists.len());
    for r in 0..lists.len() {
        let mut seen = HashSet::new();
        let mut obj = out.try_new_object()?;
        if !lists.is_null(r) {
            let (start, end) = (lists.value_offsets()[r], lists.value_offsets()[r + 1]);
            for i in start as usize..end as usize {
                let key = keys.value(i);
                if !seen.insert(key) {
                    return Err(error(
                        ErrorCode::ConstraintViolation,
                        "object_agg has the same key twice in a group",
                    ));
                }
                obj.insert(key, values.value(i));
            }
        }
        obj.finish();
    }
    Ok(Arc::new(out.build().into_inner()))
}
