//! LakeSpace types as Arrow fields (ADR-002 §3), planned through DataFusion's
//! `TypePlanner` so casts and typed literals use LakeSpace's mapping instead of
//! DataFusion's defaults.

use std::sync::{Arc, LazyLock};

use arrow::datatypes::{DataType, Field, FieldRef, Fields, TimeUnit};
use arrow_schema::extension::{ExtensionType, Uuid as UuidType, VariantType};
use datafusion::common::Result as DfResult;
use datafusion::logical_expr::planner::TypePlanner;
use sqlparser::ast::{DataType as SqlType, ObjectNamePart};
use sqlparser::parser::Parser;

use crate::dialect::LakeSpaceDialect;
use crate::types::{LakeSpaceType, classify_data_type, parse_type};

use super::{RESOLVED_TYPE, internal};

/// The Arrow storage type of an unshredded `VARIANT`.
pub(crate) static VARIANT_STORAGE: LazyLock<DataType> = LazyLock::new(|| {
    let empty: arrow::array::ArrayRef =
        Arc::new(arrow::array::StringArray::from(Vec::<&str>::new()));
    parquet_variant_compute::json_to_variant(&empty)
        .map(|v| v.data_type().clone())
        .unwrap_or(DataType::Null)
});

/// A nullable `VARIANT` field carrying the `arrow.parquet.variant` extension.
pub(crate) fn variant_field(name: &str) -> Field {
    Field::new(name, VARIANT_STORAGE.clone(), true).with_extension_type(VariantType)
}

/// Whether a field holds a `VARIANT`.
pub fn is_variant(field: &Field) -> bool {
    field.extension_type_name() == Some(VariantType::NAME)
}

pub(crate) fn is_uuid(field: &Field) -> bool {
    field.extension_type_name() == Some(UuidType::NAME)
}

/// The LakeSpace type name of a column, for `DESCRIBE` and
/// `information_schema.columns`. A column of an Arrow type outside the LakeSpace
/// mapping shows the Arrow type.
pub fn type_name(field: &Field) -> String {
    match lakespace_type(field) {
        Some(t) => t.to_string(),
        None => field.data_type().to_string(),
    }
}

/// The LakeSpace type of an Arrow field, the inverse of [`arrow_field`].
pub(crate) fn lakespace_type(field: &Field) -> Option<LakeSpaceType> {
    if is_variant(field) {
        return Some(LakeSpaceType::Variant);
    }
    if is_uuid(field) {
        return Some(LakeSpaceType::Uuid);
    }
    Some(match field.data_type() {
        DataType::Boolean => LakeSpaceType::Boolean,
        DataType::Int16 => LakeSpaceType::SmallInt,
        DataType::Int32 => LakeSpaceType::Int,
        DataType::Int64 => LakeSpaceType::BigInt,
        DataType::Decimal128(p, s) if *s >= 0 => LakeSpaceType::Decimal {
            precision: *p,
            scale: *s as u8,
        },
        DataType::Float32 => LakeSpaceType::Real,
        DataType::Float64 => LakeSpaceType::Double,
        DataType::Utf8 | DataType::LargeUtf8 | DataType::Utf8View => LakeSpaceType::Varchar(
            field
                .metadata()
                .get("lakespace.varchar-length")
                .and_then(|s| s.parse().ok()),
        ),
        DataType::Binary | DataType::LargeBinary | DataType::BinaryView => LakeSpaceType::Binary,
        DataType::Date32 => LakeSpaceType::Date,
        DataType::Time64(TimeUnit::Microsecond) => LakeSpaceType::Time,
        DataType::Timestamp(u @ (TimeUnit::Microsecond | TimeUnit::Nanosecond), zone) => {
            let nanos = *u == TimeUnit::Nanosecond;
            match zone {
                None => LakeSpaceType::Timestamp { nanos },
                Some(_) => LakeSpaceType::TimestampTz { nanos },
            }
        }
        DataType::List(item) | DataType::LargeList(item) | DataType::ListView(item) => {
            LakeSpaceType::Array(Box::new(lakespace_type(item)?))
        }
        DataType::Map(entries, _) => match entries.data_type() {
            DataType::Struct(kv) if kv.len() == 2 => LakeSpaceType::Map(
                Box::new(lakespace_type(&kv[0])?),
                Box::new(lakespace_type(&kv[1])?),
            ),
            _ => return None,
        },
        DataType::Struct(fields) => LakeSpaceType::Struct(
            fields
                .iter()
                .map(|f| {
                    Some(crate::types::StructField {
                        name: sqlparser::ast::Ident::new(f.name()),
                        data_type: lakespace_type(f)?,
                    })
                })
                .collect::<Option<Vec<_>>>()?,
        ),
        _ => return None,
    })
}

/// The Arrow field for a LakeSpace type (ADR-002 §3 type table).
pub fn arrow_field(name: &str, t: &LakeSpaceType) -> Field {
    let plain = |dt: DataType| Field::new(name, dt, true);
    match t {
        LakeSpaceType::Boolean => plain(DataType::Boolean),
        LakeSpaceType::SmallInt => plain(DataType::Int16),
        LakeSpaceType::Int => plain(DataType::Int32),
        LakeSpaceType::BigInt => plain(DataType::Int64),
        LakeSpaceType::Decimal { precision, scale } => {
            plain(DataType::Decimal128(*precision, *scale as i8))
        }
        LakeSpaceType::Real => plain(DataType::Float32),
        LakeSpaceType::Double => plain(DataType::Float64),
        LakeSpaceType::Varchar(_) => plain(DataType::Utf8View),
        LakeSpaceType::Binary => plain(DataType::BinaryView),
        LakeSpaceType::Date => plain(DataType::Date32),
        LakeSpaceType::Time => plain(DataType::Time64(TimeUnit::Microsecond)),
        LakeSpaceType::Timestamp { nanos } => plain(DataType::Timestamp(unit(*nanos), None)),
        LakeSpaceType::TimestampTz { nanos } => {
            plain(DataType::Timestamp(unit(*nanos), Some("UTC".into())))
        }
        LakeSpaceType::Uuid => plain(DataType::FixedSizeBinary(16)).with_extension_type(UuidType),
        LakeSpaceType::Variant => variant_field(name),
        LakeSpaceType::Array(item) => plain(DataType::List(Arc::new(arrow_field("item", item)))),
        LakeSpaceType::Map(k, v) => {
            let mut key = arrow_field("key", k);
            key.set_nullable(false);
            let entries = Field::new(
                "entries",
                DataType::Struct(Fields::from(vec![key, arrow_field("value", v)])),
                false,
            );
            plain(DataType::Map(Arc::new(entries), false))
        }
        LakeSpaceType::Struct(fields) => plain(DataType::Struct(Fields::from(
            fields
                .iter()
                .map(|f| arrow_field(&f.name.value, &f.data_type))
                .collect::<Vec<_>>(),
        ))),
        // The validator gates these to a later phase before planning.
        LakeSpaceType::Geometry | LakeSpaceType::Geography => plain(DataType::BinaryView),
    }
}

fn unit(nanos: bool) -> TimeUnit {
    if nanos {
        TimeUnit::Nanosecond
    } else {
        TimeUnit::Microsecond
    }
}

/// Plans every SQL type in a validated statement with the LakeSpace mapping.
#[derive(Debug, Default)]
pub(crate) struct LakeSpaceTypePlanner;

impl TypePlanner for LakeSpaceTypePlanner {
    fn plan_type_field(&self, sql_type: &SqlType) -> DfResult<Option<FieldRef>> {
        let t = match sql_type {
            // A complex type, written back by the lowering pass as its
            // canonical text.
            SqlType::Custom(name, modifiers) if matches!(name.0.as_slice(), [ObjectNamePart::Identifier(id)] if id.value == RESOLVED_TYPE) =>
            {
                let [text] = modifiers.as_slice() else {
                    return Err(internal("malformed resolved type"));
                };
                let dialect = LakeSpaceDialect::new();
                let mut parser = Parser::new(&dialect)
                    .try_with_sql(text)
                    .map_err(|e| internal(e.to_string()))?;
                parse_type(&mut parser).map_err(|e| internal(e.message))?
            }
            other => classify_data_type(other, None).map_err(|e| internal(e.message))?,
        };
        Ok(Some(Arc::new(arrow_field("", &t))))
    }
}
