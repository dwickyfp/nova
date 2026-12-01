//! Canonical row encoding shared with the Iceberg Java reference reader
//! (`FixtureGen.canonical`): one JSON object per row, keys sorted, doubles as
//! IEEE-754 bit patterns, decimals as plain strings, dates as ISO strings and
//! timestamps as microseconds since the epoch.

use std::collections::BTreeMap;

use datafusion::arrow::array::{
    Array, AsArray, BooleanArray, Date32Array, Decimal128Array, Float64Array, Int32Array,
    Int64Array, TimestampMicrosecondArray, TimestampNanosecondArray,
};
use datafusion::arrow::datatypes::{DataType, TimeUnit};
use datafusion::arrow::record_batch::RecordBatch;
use datafusion::arrow::temporal_conversions::date32_to_datetime;
use serde_json::Value;

/// Canonical, sorted rows of `batches`.
pub fn rows(batches: &[RecordBatch]) -> Vec<String> {
    let mut out = Vec::new();
    for batch in batches {
        let schema = batch.schema();
        for row in 0..batch.num_rows() {
            let mut map = BTreeMap::new();
            for (i, field) in schema.fields().iter().enumerate() {
                map.insert(field.name().clone(), value(batch.column(i).as_ref(), row));
            }
            out.push(serde_json::to_string(&map).expect("serializes"));
        }
    }
    out.sort();
    out
}

fn value(col: &dyn Array, row: usize) -> Value {
    if col.is_null(row) {
        return Value::Null;
    }
    match col.data_type() {
        DataType::Int32 => col
            .as_any()
            .downcast_ref::<Int32Array>()
            .unwrap()
            .value(row)
            .into(),
        DataType::Int64 => col
            .as_any()
            .downcast_ref::<Int64Array>()
            .unwrap()
            .value(row)
            .into(),
        DataType::Boolean => col
            .as_any()
            .downcast_ref::<BooleanArray>()
            .unwrap()
            .value(row)
            .into(),
        DataType::Float64 => {
            let bits = col
                .as_any()
                .downcast_ref::<Float64Array>()
                .unwrap()
                .value(row)
                .to_bits();
            Value::String(format!("f64:{bits:x}"))
        }
        DataType::Decimal128(_, scale) => {
            let v = col
                .as_any()
                .downcast_ref::<Decimal128Array>()
                .unwrap()
                .value(row);
            Value::String(plain_decimal(v, *scale))
        }
        DataType::Date32 => {
            let days = col
                .as_any()
                .downcast_ref::<Date32Array>()
                .unwrap()
                .value(row);
            Value::String(
                date32_to_datetime(days)
                    .expect("date in range")
                    .format("%Y-%m-%d")
                    .to_string(),
            )
        }
        DataType::Timestamp(TimeUnit::Microsecond, _) => col
            .as_any()
            .downcast_ref::<TimestampMicrosecondArray>()
            .unwrap()
            .value(row)
            .into(),
        DataType::Timestamp(TimeUnit::Nanosecond, _) => col
            .as_any()
            .downcast_ref::<TimestampNanosecondArray>()
            .unwrap()
            .value(row)
            .into(),
        // Iceberg variant: Struct { metadata: binary, value: binary }.
        DataType::Struct(fields)
            if fields.len() == 2
                && fields[0].name() == "metadata"
                && fields[1].name() == "value" =>
        {
            let s = col.as_struct();
            Value::String(format!(
                "variant:{}:{}",
                hex(binary(s.column(0).as_ref(), row)),
                hex(binary(s.column(1).as_ref(), row))
            ))
        }
        DataType::Utf8 => Value::String(col.as_string::<i32>().value(row).to_string()),
        DataType::LargeUtf8 => Value::String(col.as_string::<i64>().value(row).to_string()),
        DataType::Utf8View => Value::String(col.as_string_view().value(row).to_string()),
        other => panic!("canonical form does not cover {other}"),
    }
}

fn binary(col: &dyn Array, row: usize) -> &[u8] {
    match col.data_type() {
        DataType::Binary => col.as_binary::<i32>().value(row),
        DataType::LargeBinary => col.as_binary::<i64>().value(row),
        DataType::BinaryView => col.as_binary_view().value(row),
        other => panic!("variant child is {other}, not binary"),
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// `BigDecimal.toPlainString()` for a non-negative scale.
fn plain_decimal(v: i128, scale: i8) -> String {
    let scale = scale.max(0) as usize;
    let digits = v.unsigned_abs().to_string();
    let sign = if v < 0 { "-" } else { "" };
    if scale == 0 {
        return format!("{sign}{digits}");
    }
    let padded = format!("{digits:0>width$}", width = scale + 1);
    let (int, frac) = padded.split_at(padded.len() - scale);
    format!("{sign}{int}.{frac}")
}

#[cfg(test)]
mod tests {
    use super::plain_decimal;

    #[test]
    fn decimals_match_java_plain_strings() {
        assert_eq!(plain_decimal(52, 2), "0.52");
        assert_eq!(plain_decimal(110, 2), "1.10");
        assert_eq!(plain_decimal(-5, 2), "-0.05");
        assert_eq!(plain_decimal(1234567, 2), "12345.67");
        assert_eq!(plain_decimal(7, 0), "7");
    }
}
