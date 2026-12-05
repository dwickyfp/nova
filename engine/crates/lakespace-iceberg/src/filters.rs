//! DataFusion filters to Iceberg predicates, for file and row-group pruning.
//!
//! Pruning must never drop a row the query would return. Three rules keep it
//! sound:
//!
//! 1. Filters are pushed as `Inexact`: DataFusion still applies every filter
//!    above the scan, so the predicate only decides what may be skipped.
//! 2. A literal is converted only when its type equals the column's Iceberg
//!    type exactly. No cast happens during pruning, so no rounding can make a
//!    file look irrelevant.
//! 3. A conjunct that cannot be converted is dropped from an `AND` (a weaker
//!    predicate prunes less, never more), but anything under `NOT` must convert
//!    exactly or the whole `NOT` is dropped, because weakening the inside of a
//!    negation would strengthen it.
//!
//! Floating-point columns are never pushed: NaN ordering differs between SQL
//! and Iceberg metrics.

use datafusion::arrow::datatypes::{DataType, Schema as ArrowSchema, TimeUnit};
use datafusion::common::ScalarValue;
use datafusion::logical_expr::{BinaryExpr, Expr, Operator};
use iceberg::expr::{Predicate, Reference};
use iceberg::spec::{Datum, PrimitiveType, Schema as IcebergSchema, Type};

use crate::planner::ROW_LINEAGE_COLUMNS;

/// Looks up the Iceberg primitive type of a top-level column.
pub trait ColumnTypes {
    fn primitive(&self, column: &str) -> Option<PrimitiveType>;
}

impl ColumnTypes for IcebergSchema {
    fn primitive(&self, column: &str) -> Option<PrimitiveType> {
        if ROW_LINEAGE_COLUMNS.contains(&column) {
            return None;
        }
        // Top-level fields only: a dotted name is not a nested path here.
        let field = self
            .as_struct()
            .fields()
            .iter()
            .find(|f| f.name == column)?;
        match field.field_type.as_ref() {
            Type::Primitive(p) => Some(p.clone()),
            _ => None,
        }
    }
}

impl ColumnTypes for ArrowSchema {
    fn primitive(&self, column: &str) -> Option<PrimitiveType> {
        if ROW_LINEAGE_COLUMNS.contains(&column) {
            return None;
        }
        let field = self.field_with_name(column).ok()?;
        Some(match field.data_type() {
            DataType::Boolean => PrimitiveType::Boolean,
            DataType::Int32 => PrimitiveType::Int,
            DataType::Int64 => PrimitiveType::Long,
            DataType::Utf8 | DataType::LargeUtf8 | DataType::Utf8View => PrimitiveType::String,
            DataType::Date32 => PrimitiveType::Date,
            DataType::Decimal128(p, s) if *s >= 0 => PrimitiveType::Decimal {
                precision: u32::from(*p),
                scale: *s as u32,
            },
            DataType::Timestamp(TimeUnit::Microsecond, None) => PrimitiveType::Timestamp,
            DataType::Timestamp(TimeUnit::Microsecond, Some(_)) => PrimitiveType::Timestamptz,
            DataType::Timestamp(TimeUnit::Nanosecond, None) => PrimitiveType::TimestampNs,
            DataType::Timestamp(TimeUnit::Nanosecond, Some(_)) => PrimitiveType::TimestamptzNs,
            _ => return None,
        })
    }
}

/// True when some part of `expr` can be used for pruning.
pub fn can_prune(expr: &Expr, types: &dyn ColumnTypes) -> bool {
    convert(expr, types, false).is_some()
}

/// The conjunction of every filter that converts, or `None`.
pub fn to_predicate(filters: &[Expr], types: &dyn ColumnTypes) -> Option<Predicate> {
    filters
        .iter()
        .filter_map(|f| convert(f, types, false))
        .reduce(Predicate::and)
}

/// Converts `expr`. With `exact`, the result must match `expr` row for row on
/// non-null input; otherwise it may be weaker (match more rows).
fn convert(expr: &Expr, types: &dyn ColumnTypes, exact: bool) -> Option<Predicate> {
    match expr {
        Expr::BinaryExpr(BinaryExpr { left, op, right }) => match op {
            Operator::And => {
                let l = convert(left, types, exact);
                let r = convert(right, types, exact);
                match (l, r) {
                    (Some(l), Some(r)) => Some(l.and(r)),
                    (Some(p), None) | (None, Some(p)) if !exact => Some(p),
                    _ => None,
                }
            }
            Operator::Or => Some(convert(left, types, exact)?.or(convert(right, types, exact)?)),
            _ => comparison(left, *op, right, types),
        },
        Expr::Not(inner) => Some(convert(inner, types, true)?.negate()),
        Expr::IsNull(e) => Some(reference(e, types)?.0.is_null()),
        Expr::IsNotNull(e) => Some(reference(e, types)?.0.is_not_null()),
        Expr::Between(b) => {
            let (r, ty) = reference(&b.expr, types)?;
            let low = datum(&b.low, &ty)?;
            let high = datum(&b.high, &ty)?;
            Some(if b.negated {
                r.clone().less_than(low).or(r.greater_than(high))
            } else {
                r.clone()
                    .greater_than_or_equal_to(low)
                    .and(r.less_than_or_equal_to(high))
            })
        }
        Expr::InList(list) => {
            if list.list.is_empty() {
                return None;
            }
            let (r, ty) = reference(&list.expr, types)?;
            let values = list
                .list
                .iter()
                .map(|v| datum(v, &ty))
                .collect::<Option<Vec<_>>>()?;
            Some(if list.negated {
                r.is_not_in(values)
            } else {
                r.is_in(values)
            })
        }
        Expr::Like(like) => {
            if like.case_insensitive || like.escape_char.is_some() {
                return None;
            }
            let (r, ty) = reference(&like.expr, types)?;
            if ty != PrimitiveType::String {
                return None;
            }
            let prefix = like_prefix(literal(&like.pattern)?)?;
            let d = Datum::string(prefix);
            Some(if like.negated {
                r.not_starts_with(d)
            } else {
                r.starts_with(d)
            })
        }
        _ => None,
    }
}

fn comparison(
    left: &Expr,
    op: Operator,
    right: &Expr,
    types: &dyn ColumnTypes,
) -> Option<Predicate> {
    // Normalise `literal op column` to `column op' literal`.
    let (col, op, lit) = match (reference(left, types), reference(right, types)) {
        (Some(c), None) => (c, op, right),
        (None, Some(c)) => (c, flip(op)?, left),
        _ => return None,
    };
    let (r, ty) = col;
    let d = datum(lit, &ty)?;
    Some(match op {
        Operator::Eq => r.equal_to(d),
        Operator::NotEq => r.not_equal_to(d),
        Operator::Lt => r.less_than(d),
        Operator::LtEq => r.less_than_or_equal_to(d),
        Operator::Gt => r.greater_than(d),
        Operator::GtEq => r.greater_than_or_equal_to(d),
        _ => return None,
    })
}

fn flip(op: Operator) -> Option<Operator> {
    Some(match op {
        Operator::Eq => Operator::Eq,
        Operator::NotEq => Operator::NotEq,
        Operator::Lt => Operator::Gt,
        Operator::LtEq => Operator::GtEq,
        Operator::Gt => Operator::Lt,
        Operator::GtEq => Operator::LtEq,
        _ => return None,
    })
}

fn reference(expr: &Expr, types: &dyn ColumnTypes) -> Option<(Reference, PrimitiveType)> {
    let Expr::Column(c) = expr else {
        return None;
    };
    let ty = types.primitive(&c.name)?;
    Some((Reference::new(c.name.clone()), ty))
}

fn literal(expr: &Expr) -> Option<&ScalarValue> {
    match expr {
        Expr::Literal(v, _) => Some(v),
        _ => None,
    }
}

/// An Iceberg literal of exactly `ty`, or `None` (null, or any other type).
fn datum(expr: &Expr, ty: &PrimitiveType) -> Option<Datum> {
    use ScalarValue as S;
    Some(match (literal(expr)?, ty) {
        (S::Boolean(Some(v)), PrimitiveType::Boolean) => Datum::bool(*v),
        (S::Int32(Some(v)), PrimitiveType::Int) => Datum::int(*v),
        (S::Int64(Some(v)), PrimitiveType::Long) => Datum::long(*v),
        (
            S::Utf8(Some(v)) | S::LargeUtf8(Some(v)) | S::Utf8View(Some(v)),
            PrimitiveType::String,
        ) => Datum::string(v),
        (S::Date32(Some(v)), PrimitiveType::Date) => Datum::date(*v),
        (S::Decimal128(Some(v), p, s), PrimitiveType::Decimal { precision, scale })
            if u32::from(*p) == *precision && *s >= 0 && *s as u32 == *scale =>
        {
            let d = Datum::decimal_from_str(plain_decimal(*v, *s as u32)).ok()?;
            let d = d.to(&Type::Primitive(ty.clone())).ok()?;
            // Refuse anything the conversion did not keep exactly.
            if d.data_type() != ty {
                return None;
            }
            d
        }
        (S::TimestampMicrosecond(Some(v), None), PrimitiveType::Timestamp) => {
            Datum::timestamp_micros(*v)
        }
        (S::TimestampMicrosecond(Some(v), Some(_)), PrimitiveType::Timestamptz) => {
            Datum::timestamptz_micros(*v)
        }
        (S::TimestampNanosecond(Some(v), None), PrimitiveType::TimestampNs) => {
            Datum::timestamp_nanos(*v)
        }
        (S::TimestampNanosecond(Some(v), Some(_)), PrimitiveType::TimestamptzNs) => {
            Datum::timestamptz_nanos(*v)
        }
        _ => return None,
    })
}

/// `prefix%` with no other wildcard gives `prefix`; anything else gives `None`.
fn like_prefix(pattern: &ScalarValue) -> Option<String> {
    let p = match pattern {
        ScalarValue::Utf8(Some(p))
        | ScalarValue::LargeUtf8(Some(p))
        | ScalarValue::Utf8View(Some(p)) => p,
        _ => return None,
    };
    let prefix = p.strip_suffix('%')?;
    if prefix.is_empty() || prefix.contains(['%', '_', '\\']) {
        return None;
    }
    Some(prefix.to_string())
}

fn plain_decimal(v: i128, scale: u32) -> String {
    let neg = v < 0;
    let digits = v.unsigned_abs().to_string();
    let scale = scale as usize;
    let body = if scale == 0 {
        digits
    } else if digits.len() > scale {
        let (i, f) = digits.split_at(digits.len() - scale);
        format!("{i}.{f}")
    } else {
        format!("0.{}{digits}", "0".repeat(scale - digits.len()))
    };
    if neg { format!("-{body}") } else { body }
}

#[cfg(test)]
mod tests {
    use super::*;
    use datafusion::arrow::datatypes::Field;
    use datafusion::prelude::{col, lit};

    fn schema() -> ArrowSchema {
        ArrowSchema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new("name", DataType::Utf8, true),
            Field::new("price", DataType::Decimal128(10, 2), true),
            Field::new("score", DataType::Float64, true),
        ])
    }

    fn conv(e: Expr) -> Option<String> {
        to_predicate(&[e], &schema()).map(|p| p.to_string())
    }

    #[test]
    fn comparisons_and_flipped_literals() {
        assert_eq!(conv(col("id").gt(lit(5i64))).unwrap(), "id > 5");
        assert_eq!(conv(lit(5i64).gt(col("id"))).unwrap(), "id < 5");
    }

    #[test]
    fn mismatched_literal_types_are_not_pushed() {
        assert!(conv(col("id").eq(lit(5i32))).is_none());
        assert!(conv(col("score").gt(lit(1.0f64))).is_none());
    }

    #[test]
    fn and_drops_only_unconvertible_conjuncts() {
        let e = col("id").gt(lit(5i64)).and(col("score").gt(lit(1.0f64)));
        assert_eq!(conv(e).unwrap(), "id > 5");
    }

    #[test]
    fn not_requires_an_exact_inner_predicate() {
        let inner = col("id").gt(lit(5i64)).and(col("score").gt(lit(1.0f64)));
        assert!(conv(Expr::Not(Box::new(inner))).is_none());
        assert!(conv(Expr::Not(Box::new(col("id").gt(lit(5i64))))).is_some());
    }

    #[test]
    fn or_needs_both_sides() {
        let e = col("id").gt(lit(5i64)).or(col("score").gt(lit(1.0f64)));
        assert!(conv(e).is_none());
    }

    #[test]
    fn like_prefix_only() {
        assert!(
            conv(col("name").like(lit("ab%")))
                .unwrap()
                .contains("STARTS WITH")
        );
        assert!(conv(col("name").like(lit("a_b%"))).is_none());
        assert!(conv(col("name").like(lit("%ab"))).is_none());
        assert!(conv(col("name").ilike(lit("ab%"))).is_none());
    }

    #[test]
    fn decimals_need_the_column_scale() {
        let ok = Expr::Literal(ScalarValue::Decimal128(Some(1999), 10, 2), None);
        assert!(conv(col("price").lt(ok)).is_some());
        let other = Expr::Literal(ScalarValue::Decimal128(Some(19990), 10, 3), None);
        assert!(conv(col("price").lt(other)).is_none());
        assert_eq!(plain_decimal(-5, 3), "-0.005");
        assert_eq!(plain_decimal(1999, 2), "19.99");
    }
}
