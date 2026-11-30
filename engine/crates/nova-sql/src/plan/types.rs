//! Nova types as Arrow fields (ADR-002 §3), planned through DataFusion's
//! `TypePlanner` so casts and typed literals use Nova's mapping instead of
//! DataFusion's defaults.

use std::sync::{Arc, LazyLock};

use arrow::datatypes::{DataType, Field, FieldRef, Fields, TimeUnit};
use arrow_schema::extension::{ExtensionType, Uuid as UuidType, VariantType};
use datafusion::common::Result as DfResult;
use datafusion::logical_expr::planner::TypePlanner;
use sqlparser::ast::{DataType as SqlType, ObjectNamePart};
use sqlparser::parser::Parser;

use crate::dialect::NovaDialect;
use crate::types::{NovaType, classify_data_type, parse_type};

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
pub(crate) fn is_variant(field: &Field) -> bool {
    field.extension_type_name() == Some(VariantType::NAME)
}

pub(crate) fn is_uuid(field: &Field) -> bool {
    field.extension_type_name() == Some(UuidType::NAME)
}

/// The Nova type name of a column, for `DESCRIBE` and
/// `information_schema.columns`. A column of an Arrow type outside the Nova
/// mapping shows the Arrow type.
pub fn type_name(field: &Field) -> String {
    match nova_type(field) {
        Some(t) => t.to_string(),
        None => field.data_type().to_string(),
    }
}

/// The Nova type of an Arrow field, the inverse of [`arrow_field`].
pub(crate) fn nova_type(field: &Field) -> Option<NovaType> {
    if is_variant(field) {
        return Some(NovaType::Variant);
    }
    if is_uuid(field) {
        return Some(NovaType::Uuid);
    }
    Some(match field.data_type() {
        DataType::Boolean => NovaType::Boolean,
        DataType::Int16 => NovaType::SmallInt,
        DataType::Int32 => NovaType::Int,
        DataType::Int64 => NovaType::BigInt,
        DataType::Decimal128(p, s) if *s >= 0 => NovaType::Decimal {
            precision: *p,
            scale: *s as u8,
        },
        DataType::Float32 => NovaType::Real,
        DataType::Float64 => NovaType::Double,
        DataType::Utf8 | DataType::LargeUtf8 | DataType::Utf8View => NovaType::Varchar(None),
        DataType::Binary | DataType::LargeBinary | DataType::BinaryView => NovaType::Binary,
        DataType::Date32 => NovaType::Date,
        DataType::Time64(TimeUnit::Microsecond) => NovaType::Time,
        DataType::Timestamp(u @ (TimeUnit::Microsecond | TimeUnit::Nanosecond), zone) => {
            let nanos = *u == TimeUnit::Nanosecond;
            match zone {
                None => NovaType::Timestamp { nanos },
                Some(_) => NovaType::TimestampTz { nanos },
            }
        }
        DataType::List(item) | DataType::LargeList(item) | DataType::ListView(item) => {
            NovaType::Array(Box::new(nova_type(item)?))
        }
        DataType::Map(entries, _) => match entries.data_type() {
            DataType::Struct(kv) if kv.len() == 2 => {
                NovaType::Map(Box::new(nova_type(&kv[0])?), Box::new(nova_type(&kv[1])?))
            }
            _ => return None,
        },
        DataType::Struct(fields) => NovaType::Struct(
            fields
                .iter()
                .map(|f| {
                    Some(crate::types::StructField {
                        name: sqlparser::ast::Ident::new(f.name()),
                        data_type: nova_type(f)?,
                    })
                })
                .collect::<Option<Vec<_>>>()?,
        ),
        _ => return None,
    })
}

/// The Arrow field for a Nova type (ADR-002 §3 type table).
pub fn arrow_field(name: &str, t: &NovaType) -> Field {
    let plain = |dt: DataType| Field::new(name, dt, true);
    match t {
        NovaType::Boolean => plain(DataType::Boolean),
        NovaType::SmallInt => plain(DataType::Int16),
        NovaType::Int => plain(DataType::Int32),
        NovaType::BigInt => plain(DataType::Int64),
        NovaType::Decimal { precision, scale } => {
            plain(DataType::Decimal128(*precision, *scale as i8))
        }
        NovaType::Real => plain(DataType::Float32),
        NovaType::Double => plain(DataType::Float64),
        NovaType::Varchar(_) => plain(DataType::Utf8View),
        NovaType::Binary => plain(DataType::BinaryView),
        NovaType::Date => plain(DataType::Date32),
        NovaType::Time => plain(DataType::Time64(TimeUnit::Microsecond)),
        NovaType::Timestamp { nanos } => plain(DataType::Timestamp(unit(*nanos), None)),
        NovaType::TimestampTz { nanos } => {
            plain(DataType::Timestamp(unit(*nanos), Some("UTC".into())))
        }
        NovaType::Uuid => plain(DataType::FixedSizeBinary(16)).with_extension_type(UuidType),
        NovaType::Variant => variant_field(name),
        NovaType::Array(item) => plain(DataType::List(Arc::new(arrow_field("item", item)))),
        NovaType::Map(k, v) => {
            let mut key = arrow_field("key", k);
            key.set_nullable(false);
            let entries = Field::new(
                "entries",
                DataType::Struct(Fields::from(vec![key, arrow_field("value", v)])),
                false,
            );
            plain(DataType::Map(Arc::new(entries), false))
        }
        NovaType::Struct(fields) => plain(DataType::Struct(Fields::from(
            fields
                .iter()
                .map(|f| arrow_field(&f.name.value, &f.data_type))
                .collect::<Vec<_>>(),
        ))),
        // The validator gates these to a later phase before planning.
        NovaType::Geometry | NovaType::Geography => plain(DataType::BinaryView),
    }
}

fn unit(nanos: bool) -> TimeUnit {
    if nanos {
        TimeUnit::Nanosecond
    } else {
        TimeUnit::Microsecond
    }
}

/// Plans every SQL type in a validated statement with the Nova mapping.
#[derive(Debug, Default)]
pub(crate) struct NovaTypePlanner;

impl TypePlanner for NovaTypePlanner {
    fn plan_type_field(&self, sql_type: &SqlType) -> DfResult<Option<FieldRef>> {
        let t = match sql_type {
            // A complex type, written back by the lowering pass as its
            // canonical text.
            SqlType::Custom(name, modifiers) if matches!(name.0.as_slice(), [ObjectNamePart::Identifier(id)] if id.value == RESOLVED_TYPE) =>
            {
                let [text] = modifiers.as_slice() else {
                    return Err(internal("malformed resolved type"));
                };
                let dialect = NovaDialect::new();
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
