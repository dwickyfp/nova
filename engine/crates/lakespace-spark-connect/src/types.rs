//! LakeSpace result types as Spark types, and result batches as the client
//! reads them.
//!
//! A column type maps only where Spark has the same type: no value is
//! rounded, truncated or reinterpreted. Everything else is refused before
//! a row is sent, naming the column (`LAKESPACE_FEATURE_UNSUPPORTED`):
//! unsigned integers, half floats, nanosecond timestamps (Iceberg v3
//! `timestamp_ns`), times, intervals, 256-bit decimals, negative decimal
//! scales and nested or extension types (Spark Connect on LakeSpace serves flat
//! rows for now).
//!
//! On the wire, view arrays become their plain form and second or
//! millisecond timestamps become microseconds, which keeps every value.

use std::sync::Arc;

use arrow::array::RecordBatch;
use arrow::compute::cast;
use arrow::datatypes::{DataType, Field, Schema, SchemaRef, TimeUnit};
use lakespace_sql::error::{ErrorCode, LakeSpaceError};

use crate::proto::data_type::{self, Kind};

/// Spark's largest decimal precision.
const MAX_DECIMAL_PRECISION: u8 = 38;

fn unsupported(field: &Field, why: &str) -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::FeatureUnsupported,
        format!(
            "column {} has type {}, which Spark Connect on LakeSpace does not return{why}",
            crate::identifier::shown(field.name()),
            field.data_type()
        ),
    )
}

/// The Spark type of a LakeSpace result column.
pub fn spark_type(field: &Field) -> Result<data_type::Kind, LakeSpaceError> {
    if field.extension_type_name().is_some() {
        return Err(unsupported(field, ""));
    }
    Ok(match field.data_type() {
        DataType::Null => Kind::Null(data_type::Null::default()),
        DataType::Boolean => Kind::Boolean(data_type::Boolean::default()),
        DataType::Int8 => Kind::Byte(data_type::Byte::default()),
        DataType::Int16 => Kind::Short(data_type::Short::default()),
        DataType::Int32 => Kind::Integer(data_type::Integer::default()),
        DataType::Int64 => Kind::Long(data_type::Long::default()),
        DataType::Float32 => Kind::Float(data_type::Float::default()),
        DataType::Float64 => Kind::Double(data_type::Double::default()),
        DataType::Decimal128(p, s) if *p <= MAX_DECIMAL_PRECISION && *s >= 0 => {
            Kind::Decimal(data_type::Decimal {
                precision: Some(i32::from(*p)),
                scale: Some(i32::from(*s)),
                type_variation_reference: 0,
            })
        }
        DataType::Utf8 | DataType::LargeUtf8 | DataType::Utf8View => {
            Kind::String(data_type::String::default())
        }
        DataType::Binary | DataType::LargeBinary | DataType::BinaryView => {
            Kind::Binary(data_type::Binary::default())
        }
        DataType::Date32 => Kind::Date(data_type::Date::default()),
        DataType::Timestamp(
            TimeUnit::Second | TimeUnit::Millisecond | TimeUnit::Microsecond,
            z,
        ) => match z {
            Some(_) => Kind::Timestamp(data_type::Timestamp::default()),
            None => Kind::TimestampNtz(data_type::TimestampNtz::default()),
        },
        DataType::Timestamp(TimeUnit::Nanosecond, _) => {
            return Err(unsupported(
                field,
                "; nanosecond timestamps are not returned yet",
            ));
        }
        _ => return Err(unsupported(field, "")),
    })
}

/// The Spark schema of a LakeSpace result: a struct of its columns.
pub fn spark_schema(schema: &Schema) -> Result<crate::proto::DataType, LakeSpaceError> {
    let fields = schema
        .fields()
        .iter()
        .map(|f| {
            Ok(data_type::StructField {
                name: f.name().clone(),
                data_type: Some(crate::proto::DataType {
                    kind: Some(spark_type(f)?),
                }),
                nullable: f.is_nullable(),
                metadata: None,
            })
        })
        .collect::<Result<Vec<_>, LakeSpaceError>>()?;
    Ok(crate::proto::DataType {
        kind: Some(Kind::Struct(data_type::Struct {
            fields,
            type_variation_reference: 0,
        })),
    })
}

/// The Arrow type a column is sent as.
fn wire_type(t: &DataType) -> DataType {
    match t {
        DataType::Utf8View => DataType::Utf8,
        DataType::BinaryView => DataType::Binary,
        DataType::Timestamp(TimeUnit::Second | TimeUnit::Millisecond, z) => {
            DataType::Timestamp(TimeUnit::Microsecond, z.clone())
        }
        other => other.clone(),
    }
}

/// The schema a result is sent with, once its columns pass
/// [`spark_schema`].
pub fn wire_schema(schema: &Schema) -> SchemaRef {
    Arc::new(Schema::new_with_metadata(
        schema
            .fields()
            .iter()
            .map(|f| f.as_ref().clone().with_data_type(wire_type(f.data_type())))
            .collect::<Vec<_>>(),
        schema.metadata().clone(),
    ))
}

/// A batch as it is sent, in `schema` (from [`wire_schema`]).
pub fn wire_batch(batch: &RecordBatch, schema: &SchemaRef) -> Result<RecordBatch, LakeSpaceError> {
    let internal = |e: arrow::error::ArrowError| {
        LakeSpaceError::new(ErrorCode::Internal, format!("a result batch: {e}"))
    };
    let columns = batch
        .columns()
        .iter()
        .zip(schema.fields())
        .map(|(c, f)| {
            if c.data_type() == f.data_type() {
                Ok(c.clone())
            } else {
                cast(c, f.data_type()).map_err(internal)
            }
        })
        .collect::<Result<Vec<_>, _>>()?;
    RecordBatch::try_new(schema.clone(), columns).map_err(internal)
}

#[cfg(test)]
mod tests {
    use super::*;
    use arrow::array::{
        Array, Int32Array, StringViewArray, TimestampMicrosecondArray, TimestampMillisecondArray,
    };

    fn kind(t: DataType) -> Result<Kind, LakeSpaceError> {
        spark_type(&Field::new("c", t, true))
    }

    #[test]
    fn types_map_only_where_spark_has_them() {
        assert!(matches!(kind(DataType::Int32), Ok(Kind::Integer(_))));
        assert!(matches!(kind(DataType::Int64), Ok(Kind::Long(_))));
        assert!(matches!(kind(DataType::Utf8View), Ok(Kind::String(_))));
        assert!(matches!(
            kind(DataType::Timestamp(
                TimeUnit::Microsecond,
                Some("UTC".into())
            )),
            Ok(Kind::Timestamp(_))
        ));
        assert!(matches!(
            kind(DataType::Timestamp(TimeUnit::Millisecond, None)),
            Ok(Kind::TimestampNtz(_))
        ));
        match kind(DataType::Decimal128(38, 2)) {
            Ok(Kind::Decimal(d)) => assert_eq!((d.precision, d.scale), (Some(38), Some(2))),
            other => panic!("{other:?}"),
        }
        for t in [
            DataType::UInt8,
            DataType::UInt64,
            DataType::Float16,
            DataType::Decimal128(10, -2),
            DataType::Decimal256(40, 2),
            DataType::Timestamp(TimeUnit::Nanosecond, None),
            DataType::Time64(TimeUnit::Microsecond),
            DataType::List(Arc::new(Field::new("item", DataType::Int32, true))),
        ] {
            let e = kind(t.clone()).unwrap_err();
            assert_eq!(e.code, ErrorCode::FeatureUnsupported, "{t}");
            assert!(e.message.contains("column `c`"), "{}", e.message);
        }
    }

    #[test]
    fn the_schema_is_a_struct_with_nullability() {
        let schema = Schema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new("name", DataType::Utf8, true),
        ]);
        let Some(Kind::Struct(s)) = spark_schema(&schema).unwrap().kind else {
            panic!("not a struct")
        };
        let fields: Vec<_> = s
            .fields
            .iter()
            .map(|f| (f.name.as_str(), f.nullable))
            .collect();
        assert_eq!(fields, [("id", false), ("name", true)]);
    }

    /// Views and coarser timestamps are sent in Spark's form; every value
    /// is kept.
    #[test]
    fn wire_batches_keep_every_value() {
        let schema = Schema::new(vec![
            Field::new("s", DataType::Utf8View, true),
            Field::new("t", DataType::Timestamp(TimeUnit::Millisecond, None), true),
            Field::new("i", DataType::Int32, true),
        ]);
        let batch = RecordBatch::try_new(
            Arc::new(schema.clone()),
            vec![
                Arc::new(StringViewArray::from(vec![Some("a"), None])),
                Arc::new(TimestampMillisecondArray::from(vec![Some(1_500), None])),
                Arc::new(Int32Array::from(vec![Some(1), None])),
            ],
        )
        .unwrap();
        let wire = wire_schema(&schema);
        let out = wire_batch(&batch, &wire).unwrap();
        assert_eq!(out.column(0).data_type(), &DataType::Utf8);
        let t = out
            .column(1)
            .as_any()
            .downcast_ref::<TimestampMicrosecondArray>()
            .unwrap();
        assert_eq!(t.value(0), 1_500_000);
        assert!(t.is_null(1));
    }
}
