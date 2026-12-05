//! Order-independent content digests of a table.
//!
//! Each column is first brought to its LakeSpace runtime type
//! ([`lakespace_sql::plan::types::arrow_field`]); the conversion must be exact
//! (converting back gives the same values) and stay within one kind of type,
//! so no string is read as a number and no timestamp loses precision. A
//! `VARIANT` (a source `JSON` column, nested or not) is read from the
//! export's JSON text and encoded as the gateway writes it; the text must
//! convert exactly: every number keeps its decimal value and no object
//! repeats a key ([`json_exact`]). A target's `VARIANT` is already encoded
//! and is compared by its bytes. Each
//! row is then encoded with Arrow's row format, hashed with SHA-256, and the
//! row hashes are added modulo 2^256. The sum does not depend on row order
//! and counts duplicate rows, so two inputs have equal digests when they hold
//! the same multiset of rows (up to SHA-256 collisions). A digest per column
//! names the columns that differ.
//!
//! Row encodings depend on the Arrow version, so a digest is compared only
//! with one computed by the same process. Digests and findings carry no
//! value.

use std::sync::Arc;

use datafusion::arrow::array::{
    Array, ArrayRef, AsArray, LargeListArray, ListArray, MapArray, StructArray,
};
use datafusion::arrow::compute::{CastOptions, cast_with_options};
use datafusion::arrow::datatypes::{DataType, Field, FieldRef};
use datafusion::arrow::row::{RowConverter, SortField};
use lakespace_sql::plan::ddl::NewColumn;
use sha2::{Digest as _, Sha256};

/// A sum of SHA-256 row hashes, modulo 2^256, as four little-endian limbs.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Sum([u64; 4]);

impl Sum {
    fn add(&mut self, bytes: &[u8]) {
        let h = Sha256::digest(bytes);
        let mut carry = 0u128;
        for (i, limb) in self.0.iter_mut().enumerate() {
            let mut word = [0u8; 8];
            word.copy_from_slice(&h[i * 8..i * 8 + 8]);
            let s = u128::from(*limb) + u128::from(u64::from_le_bytes(word)) + carry;
            *limb = s as u64;
            carry = s >> 64;
        }
    }

    /// Hex, most significant limb first.
    pub fn hex(&self) -> String {
        self.0.iter().rev().map(|l| format!("{l:016x}")).collect()
    }
}

/// The digest of a whole input.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TableDigest {
    pub rows: u64,
    pub content: Sum,
    pub columns: Vec<Sum>,
}

/// Why a column's values cannot be compared.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ColumnError {
    /// The input type is of another kind than the LakeSpace type.
    Incompatible { found: DataType },
    /// A value does not convert exactly.
    Inexact,
    /// A `NOT NULL` column holds a NULL.
    NullInNotNull,
}

/// Accumulates a [`TableDigest`] over batches.
pub struct Digester {
    fields: Vec<Field>,
    not_null: Vec<bool>,
    all: RowConverter,
    each: Vec<RowConverter>,
    digest: TableDigest,
}

impl Digester {
    pub fn new(columns: &[NewColumn]) -> Result<Self, String> {
        let fields: Vec<Field> = columns
            .iter()
            .map(|c| lakespace_sql::plan::types::arrow_field(&c.name, &c.data_type))
            .collect();
        let sort = |f: &Field| SortField::new(f.data_type().clone());
        let converter = |s: Vec<SortField>| {
            RowConverter::new(s).map_err(|e| format!("the row encoding is not available: {e}"))
        };
        Ok(Self {
            all: converter(fields.iter().map(sort).collect())?,
            each: fields
                .iter()
                .map(|f| converter(vec![sort(f)]))
                .collect::<Result<_, _>>()?,
            not_null: columns.iter().map(|c| !c.nullable).collect(),
            digest: TableDigest {
                rows: 0,
                content: Sum::default(),
                columns: vec![Sum::default(); fields.len()],
            },
            fields,
        })
    }

    /// Brings column `i` of a batch to its LakeSpace type.
    pub fn conform(&self, i: usize, array: &ArrayRef) -> Result<ArrayRef, ColumnError> {
        if self.not_null[i] && array.null_count() > 0 {
            return Err(ColumnError::NullInNotNull);
        }
        conform_field(array, &self.fields[i])
    }

    /// Adds one batch of conformed columns, in column order.
    pub fn update(&mut self, columns: &[ArrayRef]) -> Result<(), String> {
        let rows = self
            .all
            .convert_columns(columns)
            .map_err(|e| format!("rows cannot be encoded: {e}"))?;
        for r in rows.iter() {
            self.digest.content.add(r.as_ref());
        }
        for (i, column) in columns.iter().enumerate() {
            let rows = self.each[i]
                .convert_columns(std::slice::from_ref(column))
                .map_err(|e| format!("rows cannot be encoded: {e}"))?;
            for r in rows.iter() {
                self.digest.columns[i].add(r.as_ref());
            }
        }
        self.digest.rows += columns.first().map_or(0, |c| c.len() as u64);
        Ok(())
    }

    pub fn finish(self) -> TableDigest {
        self.digest
    }
}

/// `array` as `target`, when both are the same kind of type and every value
/// converts exactly.
pub fn exact_cast(array: &ArrayRef, target: &DataType) -> Result<ArrayRef, ColumnError> {
    if !compatible(array.data_type(), target) {
        return Err(ColumnError::Incompatible {
            found: array.data_type().clone(),
        });
    }
    if array.data_type() == target {
        return Ok(array.clone());
    }
    let strict = CastOptions {
        safe: false,
        ..Default::default()
    };
    let out = cast_with_options(array, target, &strict).map_err(|_| ColumnError::Inexact)?;
    let back =
        cast_with_options(&out, array.data_type(), &strict).map_err(|_| ColumnError::Inexact)?;
    if back.as_ref() != array.as_ref() {
        return Err(ColumnError::Inexact);
    }
    Ok(out)
}

#[derive(PartialEq, Eq)]
enum Kind {
    Boolean,
    Integer,
    Float,
    Decimal,
    Text,
    Bytes,
    Date,
    Time,
    /// With or without a time zone.
    Timestamp(bool),
    Nested,
    Other,
}

fn kind(t: &DataType) -> Kind {
    use DataType::*;
    match t {
        Boolean => Kind::Boolean,
        Int8 | Int16 | Int32 | Int64 | UInt8 | UInt16 | UInt32 | UInt64 => Kind::Integer,
        Float16 | Float32 | Float64 => Kind::Float,
        Decimal32(..) | Decimal64(..) | Decimal128(..) | Decimal256(..) => Kind::Decimal,
        Utf8 | LargeUtf8 | Utf8View => Kind::Text,
        Binary | LargeBinary | BinaryView | FixedSizeBinary(_) => Kind::Bytes,
        Date32 | Date64 => Kind::Date,
        Time32(_) | Time64(_) => Kind::Time,
        Timestamp(_, tz) => Kind::Timestamp(tz.is_some()),
        List(_) | LargeList(_) | ListView(_) | LargeListView(_) | FixedSizeList(..) | Map(..)
        | Struct(_) => Kind::Nested,
        _ => Kind::Other,
    }
}

fn item(t: &DataType) -> Option<&Arc<Field>> {
    match t {
        DataType::List(f)
        | DataType::LargeList(f)
        | DataType::ListView(f)
        | DataType::LargeListView(f)
        | DataType::FixedSizeList(f, _) => Some(f),
        _ => None,
    }
}

/// Whether `from` is the same kind of type as `to`, recursively.
fn compatible(from: &DataType, to: &DataType) -> bool {
    if let DataType::Dictionary(_, values) = from {
        return compatible(values, to);
    }
    let k = kind(from);
    if k != kind(to) || k == Kind::Other {
        return false;
    }
    if k != Kind::Nested {
        return true;
    }
    match (from, to) {
        (DataType::Struct(a), DataType::Struct(b)) => {
            a.len() == b.len()
                && a.iter().zip(b.iter()).all(|(x, y)| {
                    x.name().eq_ignore_ascii_case(y.name())
                        && compatible(x.data_type(), y.data_type())
                })
        }
        (DataType::Map(a, _), DataType::Map(b, _)) => compatible(a.data_type(), b.data_type()),
        _ => match (item(from), item(to)) {
            (Some(a), Some(b)) => compatible(a.data_type(), b.data_type()),
            _ => false,
        },
    }
}

/// `array` as `field`'s type. A `VARIANT` field, at any depth, takes JSON
/// text and encodes it ([`variant_from_json`]); everything else is an
/// [`exact_cast`].
fn conform_field(array: &ArrayRef, field: &Field) -> Result<ArrayRef, ColumnError> {
    if lakespace_sql::plan::types::is_variant(field) {
        return match array.data_type() {
            DataType::Utf8 | DataType::LargeUtf8 | DataType::Utf8View => {
                variant_from_json(array, field.data_type())
            }
            _ => exact_cast(array, field.data_type()),
        };
    }
    if !holds_variant(field) {
        return exact_cast(array, field.data_type());
    }
    let incompatible = || ColumnError::Incompatible {
        found: array.data_type().clone(),
    };
    match (array.data_type(), field.data_type()) {
        (DataType::List(_), DataType::List(item)) => {
            let list = array.as_list::<i32>();
            let values = conform_field(list.values(), item)?;
            let out = ListArray::try_new(
                item.clone(),
                list.offsets().clone(),
                values,
                list.nulls().cloned(),
            )
            .map_err(|_| ColumnError::Inexact)?;
            Ok(Arc::new(out))
        }
        (DataType::LargeList(_), DataType::List(item)) => {
            let list = array.as_list::<i64>();
            let values = conform_field(list.values(), item)?;
            let out = LargeListArray::try_new(
                item.clone(),
                list.offsets().clone(),
                values,
                list.nulls().cloned(),
            )
            .map_err(|_| ColumnError::Inexact)?;
            exact_cast(&(Arc::new(out) as ArrayRef), field.data_type())
        }
        (DataType::Struct(from), DataType::Struct(to)) => {
            let s = array.as_struct();
            if from.len() != to.len() {
                return Err(incompatible());
            }
            let mut columns = vec![];
            for (to_field, from_field) in to.iter().zip(from.iter()) {
                if !from_field.name().eq_ignore_ascii_case(to_field.name()) {
                    return Err(incompatible());
                }
                let column = s
                    .column_by_name(from_field.name())
                    .ok_or_else(incompatible)?;
                columns.push(conform_field(column, to_field)?);
            }
            let out = StructArray::try_new(to.clone(), columns, s.nulls().cloned())
                .map_err(|_| ColumnError::Inexact)?;
            Ok(Arc::new(out))
        }
        (DataType::Map(_, _), DataType::Map(entries, sorted)) => {
            let map = array.as_map();
            let entries_array: ArrayRef = Arc::new(map.entries().clone());
            let conformed = conform_field(&entries_array, entries)?;
            let out = MapArray::try_new(
                entries.clone(),
                map.offsets().clone(),
                conformed.as_struct().clone(),
                map.nulls().cloned(),
                *sorted,
            )
            .map_err(|_| ColumnError::Inexact)?;
            Ok(Arc::new(out))
        }
        _ => Err(incompatible()),
    }
}

/// Whether `field` is a `VARIANT` or nests one.
fn holds_variant(field: &Field) -> bool {
    if lakespace_sql::plan::types::is_variant(field) {
        return true;
    }
    let any = |f: &FieldRef| holds_variant(f);
    match field.data_type() {
        DataType::List(f) | DataType::LargeList(f) | DataType::Map(f, _) => any(f),
        DataType::Struct(fields) => fields.iter().any(any),
        _ => false,
    }
}

/// JSON text encoded as a `VARIANT` of storage type `target`, when every
/// value converts exactly ([`json_exact`]). SQL `NULL` stays `NULL`.
pub fn variant_from_json(text: &ArrayRef, target: &DataType) -> Result<ArrayRef, ColumnError> {
    let utf8 = datafusion::arrow::compute::cast(text, &DataType::Utf8)
        .map_err(|_| ColumnError::Inexact)?;
    if utf8
        .as_string::<i32>()
        .iter()
        .flatten()
        .any(|json| !json_exact(json))
    {
        return Err(ColumnError::Inexact);
    }
    let variants =
        parquet_variant_compute::json_to_variant(&utf8).map_err(|_| ColumnError::Inexact)?;
    let encoded: ArrayRef = Arc::new(variants.into_inner());
    exact_cast(&encoded, target)
}

/// Whether the JSON document `json` converts to a `VARIANT` without loss.
/// The encoder keeps strings, booleans, nulls, arrays and objects as they
/// are and reads a number as an integer when it fits 64 bits, otherwise as
/// a double: a number is exact when that keeps its decimal value (`1.10`
/// and `1.1` are the same value, `0.1000000000000000055511` is not). An
/// object that repeats a key would keep only one of its values. Invalid
/// JSON is not exact.
pub fn json_exact(json: &str) -> bool {
    if serde_json::from_str::<serde::de::IgnoredAny>(json).is_err() {
        return false;
    }
    let bytes = json.as_bytes();
    // One entry per open container: the keys of an object, `None` for an
    // array.
    let mut open: Vec<Option<std::collections::BTreeSet<String>>> = vec![];
    let mut want_key = false;
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'{' => {
                open.push(Some(Default::default()));
                want_key = true;
                i += 1;
            }
            b'[' => {
                open.push(None);
                i += 1;
            }
            b'}' | b']' => {
                open.pop();
                i += 1;
            }
            b',' => {
                want_key = matches!(open.last(), Some(Some(_)));
                i += 1;
            }
            b':' => {
                want_key = false;
                i += 1;
            }
            b'"' => {
                let mut end = i + 1;
                while end < bytes.len() && bytes[end] != b'"' {
                    end += if bytes[end] == b'\\' { 2 } else { 1 };
                }
                if want_key {
                    let Some(Ok(key)) = json.get(i..=end).map(serde_json::from_str::<String>)
                    else {
                        return false;
                    };
                    if let Some(Some(keys)) = open.last_mut()
                        && !keys.insert(key)
                    {
                        return false;
                    }
                    want_key = false;
                }
                i = end + 1;
            }
            b'-' | b'0'..=b'9' => {
                let start = i;
                while i < bytes.len()
                    && matches!(bytes[i], b'-' | b'+' | b'.' | b'e' | b'E' | b'0'..=b'9')
                {
                    i += 1;
                }
                if !number_exact(&json[start..i]) {
                    return false;
                }
            }
            _ => i += 1,
        }
    }
    true
}

/// Whether the JSON number `n` keeps its decimal value in the encoder: as
/// a 64-bit integer, or as the double nearest to it.
fn number_exact(n: &str) -> bool {
    if n.parse::<i64>().is_ok() {
        return true;
    }
    match n.parse::<f64>() {
        Ok(f) if f.is_finite() => {
            let (a, b) = (decimal(n), decimal(&format!("{f:e}")));
            a.is_some() && a == b
        }
        _ => false,
    }
}

/// A decimal number as its sign, significant digits and power of ten;
/// zero is `(false, "", 0)`.
fn decimal(n: &str) -> Option<(bool, String, i64)> {
    let (mantissa, exponent) = match n.find(['e', 'E']) {
        Some(at) => (&n[..at], n[at + 1..].parse::<i64>().ok()?),
        None => (n, 0),
    };
    let (negative, mantissa) = match mantissa.strip_prefix('-') {
        Some(m) => (true, m),
        None => (false, mantissa),
    };
    let (int, frac) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    let mut digits: String = format!("{int}{frac}");
    let mut exponent = exponent.checked_sub(i64::try_from(frac.len()).ok()?)?;
    let trimmed = digits.trim_start_matches('0').len();
    digits = digits[digits.len() - trimmed..].to_owned();
    while digits.ends_with('0') {
        digits.pop();
        exponent = exponent.checked_add(1)?;
    }
    if digits.is_empty() {
        return Some((false, String::new(), 0));
    }
    Some((negative, digits, exponent))
}
