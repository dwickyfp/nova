//! Table statistics for the optimizer, from manifest metadata only.
//!
//! The planner already reads the snapshot's data manifests. Each live data
//! file's entry carries its record count, size, null counts and column
//! bounds. Summed over the files a scan keeps after pruning, they give
//! DataFusion row counts and min/max/null counts, so it can order joins and
//! pick build sides as it does for plain Parquet. Every figure is `Inexact`:
//! delete files remove rows, string bounds may be truncated, and the reader
//! may skip row groups.

use std::collections::HashMap;

use datafusion::arrow::datatypes::{DataType, SchemaRef};
use datafusion::common::stats::Precision;
use datafusion::common::{ColumnStatistics, ScalarValue, Statistics};
use iceberg::spec::{DataFile, Datum, PrimitiveLiteral};

/// The statistics one live data file's manifest entry carries.
#[derive(Debug, Clone, Default)]
pub struct FileStats {
    pub record_count: u64,
    pub file_size: u64,
    pub null_counts: HashMap<i32, u64>,
    pub lower: HashMap<i32, Datum>,
    pub upper: HashMap<i32, Datum>,
}

impl FileStats {
    pub fn from_data_file(file: &DataFile) -> Self {
        Self {
            record_count: file.record_count(),
            file_size: file.file_size_in_bytes(),
            null_counts: file.null_value_counts().clone(),
            lower: file.lower_bounds().clone(),
            upper: file.upper_bounds().clone(),
        }
    }
}

/// Converts an Iceberg bound to the scalar of the column's Arrow type, or
/// `None` for types the optimizer would not use (or that do not match).
pub fn scalar(datum: &Datum, arrow: &DataType) -> Option<ScalarValue> {
    Some(match (datum.literal(), arrow) {
        (PrimitiveLiteral::Boolean(v), DataType::Boolean) => ScalarValue::Boolean(Some(*v)),
        (PrimitiveLiteral::Int(v), DataType::Int32) => ScalarValue::Int32(Some(*v)),
        (PrimitiveLiteral::Int(v), DataType::Date32) => ScalarValue::Date32(Some(*v)),
        (PrimitiveLiteral::Long(v), DataType::Int64) => ScalarValue::Int64(Some(*v)),
        (
            PrimitiveLiteral::Long(v),
            DataType::Timestamp(datafusion::arrow::datatypes::TimeUnit::Microsecond, tz),
        ) => ScalarValue::TimestampMicrosecond(Some(*v), tz.clone()),
        (PrimitiveLiteral::Float(v), DataType::Float32) => ScalarValue::Float32(Some(v.0)),
        (PrimitiveLiteral::Double(v), DataType::Float64) => ScalarValue::Float64(Some(v.0)),
        (PrimitiveLiteral::String(v), DataType::Utf8) => ScalarValue::Utf8(Some(v.clone())),
        (PrimitiveLiteral::String(v), DataType::LargeUtf8) => {
            ScalarValue::LargeUtf8(Some(v.clone()))
        }
        (PrimitiveLiteral::String(v), DataType::Utf8View) => ScalarValue::Utf8View(Some(v.clone())),
        (PrimitiveLiteral::Int128(v), DataType::Decimal128(p, s)) => {
            ScalarValue::Decimal128(Some(*v), *p, *s)
        }
        _ => return None,
    })
}

fn fold(
    acc: Option<Option<ScalarValue>>,
    next: Option<ScalarValue>,
    keep: std::cmp::Ordering,
) -> Option<Option<ScalarValue>> {
    // `None`: nothing seen yet; `Some(None)`: some file had no usable bound.
    match (acc, next) {
        (_, None) | (Some(None), _) => Some(None),
        (None, Some(v)) => Some(Some(v)),
        (Some(Some(a)), Some(v)) => match v.partial_cmp(&a) {
            Some(o) if o == keep => Some(Some(v)),
            Some(_) => Some(Some(a)),
            None => Some(None),
        },
    }
}

/// Statistics of a scan over `files`, for the columns of `schema` whose
/// Iceberg field ids are `field_ids` (same order).
pub fn scan_statistics(schema: &SchemaRef, field_ids: &[i32], files: &[&FileStats]) -> Statistics {
    let rows: u64 = files.iter().map(|f| f.record_count).sum();
    let columns = schema
        .fields()
        .iter()
        .zip(field_ids)
        .map(|(field, id)| {
            let mut nulls: Option<u64> = Some(0);
            let (mut min, mut max) = (None, None);
            for f in files {
                nulls = match (nulls, f.null_counts.get(id)) {
                    (Some(n), Some(c)) => Some(n + c),
                    _ => None,
                };
                min = fold(
                    min,
                    f.lower.get(id).and_then(|d| scalar(d, field.data_type())),
                    std::cmp::Ordering::Less,
                );
                max = fold(
                    max,
                    f.upper.get(id).and_then(|d| scalar(d, field.data_type())),
                    std::cmp::Ordering::Greater,
                );
            }
            let inexact = |v: Option<Option<ScalarValue>>| match v.flatten() {
                Some(s) => Precision::Inexact(s),
                None => Precision::Absent,
            };
            ColumnStatistics {
                null_count: match nulls {
                    Some(n) if !files.is_empty() => Precision::Inexact(n as usize),
                    _ => Precision::Absent,
                },
                min_value: inexact(min),
                max_value: inexact(max),
                ..ColumnStatistics::new_unknown()
            }
        })
        .collect();
    Statistics {
        num_rows: Precision::Inexact(rows as usize),
        // Arrow output size is not known from compressed file sizes.
        total_byte_size: Precision::Absent,
        column_statistics: columns,
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use datafusion::arrow::datatypes::{Field, Schema};

    use super::*;

    fn file(rows: u64, lo: i64, hi: i64, nulls: u64) -> FileStats {
        FileStats {
            record_count: rows,
            file_size: 1,
            null_counts: HashMap::from([(1, nulls)]),
            lower: HashMap::from([(1, Datum::long(lo)), (2, Datum::string("b"))]),
            upper: HashMap::from([(1, Datum::long(hi)), (2, Datum::string("y"))]),
        }
    }

    #[test]
    fn sums_rows_and_nulls_and_folds_bounds() {
        let schema = Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, true),
            Field::new("name", DataType::Utf8, true),
            Field::new("extra", DataType::Int32, true),
        ]));
        let (a, b) = (file(10, 5, 50, 1), file(20, -3, 40, 2));
        let s = scan_statistics(&schema, &[1, 2, 3], &[&a, &b]);
        assert_eq!(s.num_rows, Precision::Inexact(30));
        let id = &s.column_statistics[0];
        assert_eq!(id.null_count, Precision::Inexact(3));
        assert_eq!(
            id.min_value,
            Precision::Inexact(ScalarValue::Int64(Some(-3)))
        );
        assert_eq!(
            id.max_value,
            Precision::Inexact(ScalarValue::Int64(Some(50)))
        );
        let name = &s.column_statistics[1];
        assert_eq!(
            name.min_value,
            Precision::Inexact(ScalarValue::Utf8(Some("b".into())))
        );
        // No null counts for `name`; nothing at all for `extra`.
        assert_eq!(name.null_count, Precision::Absent);
        assert_eq!(s.column_statistics[2].min_value, Precision::Absent);
    }

    #[test]
    fn a_file_without_a_bound_makes_the_bound_unknown() {
        let schema = Arc::new(Schema::new(vec![Field::new("id", DataType::Int64, true)]));
        let a = file(10, 5, 50, 0);
        let mut b = file(10, 1, 9, 0);
        b.lower.clear();
        let s = scan_statistics(&schema, &[1], &[&a, &b]);
        assert_eq!(s.column_statistics[0].min_value, Precision::Absent);
        assert_eq!(
            s.column_statistics[0].max_value,
            Precision::Inexact(ScalarValue::Int64(Some(50)))
        );
    }

    #[test]
    fn mismatched_types_are_not_converted() {
        assert!(scalar(&Datum::long(1), &DataType::Int32).is_none());
        assert_eq!(
            scalar(&Datum::date(3), &DataType::Date32),
            Some(ScalarValue::Date32(Some(3)))
        );
    }

    #[test]
    fn no_files_means_zero_rows_and_unknown_columns() {
        let schema = Arc::new(Schema::new(vec![Field::new("id", DataType::Int64, true)]));
        let s = scan_statistics(&schema, &[1], &[]);
        assert_eq!(s.num_rows, Precision::Inexact(0));
        assert_eq!(s.column_statistics[0].null_count, Precision::Absent);
    }
}
