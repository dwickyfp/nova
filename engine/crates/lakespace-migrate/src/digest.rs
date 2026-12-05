//! Order-independent content digests of a table.
//!
//! Each column is first brought to its LakeSpace runtime type
//! ([`lakespace_sql::plan::types::arrow_field`]); the conversion must be exact
//! (converting back gives the same values) and stay within one kind of type,
//! so no string is read as a number and no timestamp loses precision. Each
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

use datafusion::arrow::array::{Array, ArrayRef};
use datafusion::arrow::compute::{CastOptions, cast_with_options};
use datafusion::arrow::datatypes::{DataType, Field};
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
        exact_cast(array, self.fields[i].data_type())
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
