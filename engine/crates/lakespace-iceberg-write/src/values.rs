//! Values a column's type refuses on write (ADR-002 §2):
//!
//! - a `MAP` key that appears twice in one map, at any depth (Arrow maps
//!   cannot hold a `NULL` key at all);
//! - a `SMALLINT` value outside its range, and a `VARCHAR(n)` value longer
//!   than `n` characters. Iceberg stores these as `int` and `string`; the
//!   declared type is kept by field ID in the table property
//!   [`DECLARED_TYPES`], so it follows renames and changes with the schema.
//!
//! Every data file the writer produces is checked, so no statement, load or
//! rewrite stores such a value. A row that already holds one, written by
//! another engine, fails a rewrite of its file with the same error.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt;

use datafusion::arrow::array::{Array, AsArray, MapArray};
use datafusion::arrow::datatypes::{DataType, Field, Int32Type};
use datafusion::arrow::record_batch::RecordBatch;
use datafusion::arrow::row::{RowConverter, SortField};
use iceberg::{Error, ErrorKind, Result};
use parquet::arrow::PARQUET_FIELD_ID_META_KEY;

/// Marks a value its column's type refuses. The message names the column
/// and the rule, never the value.
pub const INVALID_VALUE: &str = "LAKESPACE_INVALID_VALUE";

/// The table property holding [`DeclaredTypes`] as a JSON object from field
/// ID to type name, for example `{"3":"SMALLINT","4":"VARCHAR(20)"}`.
pub const DECLARED_TYPES: &str = "nova.declared-types";

/// A type narrower than the Iceberg type that stores it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Declared {
    /// Stored as `int`.
    SmallInt,
    /// Stored as `string`; at most this many characters.
    Varchar(u32),
}

impl fmt::Display for Declared {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Declared::SmallInt => f.write_str("SMALLINT"),
            Declared::Varchar(n) => write!(f, "VARCHAR({n})"),
        }
    }
}

impl Declared {
    fn parse(text: &str) -> Option<Self> {
        if text == "SMALLINT" {
            return Some(Declared::SmallInt);
        }
        let n = text.strip_prefix("VARCHAR(")?.strip_suffix(')')?;
        n.parse().ok().filter(|n| *n > 0).map(Declared::Varchar)
    }
}

/// Declared types by field ID.
pub type DeclaredTypes = BTreeMap<i32, Declared>;

/// The declared types of a table's properties. A property that does not
/// parse fails, so no write skips a check it should make.
pub fn declared_types(props: &HashMap<String, String>) -> Result<DeclaredTypes> {
    let Some(text) = props.get(DECLARED_TYPES) else {
        return Ok(DeclaredTypes::new());
    };
    let bad = || {
        Error::new(
            ErrorKind::DataInvalid,
            format!("table property {DECLARED_TYPES} is not valid"),
        )
    };
    let raw: BTreeMap<String, String> = serde_json::from_str(text).map_err(|_| bad())?;
    raw.into_iter()
        .map(|(id, t)| {
            Ok((
                id.parse().map_err(|_| bad())?,
                Declared::parse(&t).ok_or_else(bad)?,
            ))
        })
        .collect()
}

/// The property value of `declared`; `None` when nothing is declared.
pub fn declared_property(declared: &DeclaredTypes) -> Option<String> {
    if declared.is_empty() {
        return None;
    }
    let raw: BTreeMap<String, String> = declared
        .iter()
        .map(|(id, t)| (id.to_string(), t.to_string()))
        .collect();
    serde_json::to_string(&raw).ok()
}

/// Why a value was refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// A `MAP` repeats a key.
    DuplicateKey,
    /// A number outside its declared type.
    OutOfRange,
    /// A string longer than its declared length.
    TooLong,
}

impl Refusal {
    fn tag(self) -> &'static str {
        match self {
            Refusal::DuplicateKey => "key",
            Refusal::OutOfRange => "range",
            Refusal::TooLong => "length",
        }
    }
}

fn refuse(refusal: Refusal, column: &str, rule: &str) -> Error {
    Error::new(
        ErrorKind::DataInvalid,
        format!(
            "{INVALID_VALUE}[{}]: column {column}: {rule}",
            refusal.tag()
        ),
    )
}

/// The refusal of a writer error message, and its text after the marker.
pub fn refusal(message: &str) -> Option<(Refusal, &str)> {
    let rest = message.strip_prefix(INVALID_VALUE)?.strip_prefix('[')?;
    let (tag, text) = rest.split_once(']')?;
    let refusal = [Refusal::DuplicateKey, Refusal::OutOfRange, Refusal::TooLong]
        .into_iter()
        .find(|r| r.tag() == tag)?;
    Some((refusal, text.trim_start_matches(':').trim()))
}

/// Checks every column of `batch`, whose fields carry their Iceberg field
/// IDs, against the column types and `declared`.
pub fn check(batch: &RecordBatch, declared: &DeclaredTypes) -> Result<()> {
    for (field, column) in batch.schema().fields().iter().zip(batch.columns()) {
        check_array(field.name(), field, column.as_ref(), declared)?;
    }
    Ok(())
}

fn field_id(field: &Field) -> Option<i32> {
    field
        .metadata()
        .get(PARQUET_FIELD_ID_META_KEY)?
        .parse()
        .ok()
}

fn check_array(
    column: &str,
    field: &Field,
    array: &dyn Array,
    declared: &DeclaredTypes,
) -> Result<()> {
    if let Some(d) = field_id(field).and_then(|id| declared.get(&id)) {
        check_declared(column, *d, array)?;
    }
    match array.data_type() {
        DataType::Map(entries, _) => {
            let DataType::Struct(kv) = entries.data_type() else {
                return Ok(());
            };
            let map = array.as_map();
            check_keys(column, map)?;
            check_array(column, &kv[0], map.keys().as_ref(), declared)?;
            check_array(column, &kv[1], map.values().as_ref(), declared)
        }
        DataType::List(item) => check_array(
            column,
            item,
            array.as_list::<i32>().values().as_ref(),
            declared,
        ),
        DataType::LargeList(item) => check_array(
            column,
            item,
            array.as_list::<i64>().values().as_ref(),
            declared,
        ),
        DataType::FixedSizeList(item, _) => {
            check_array(column, item, array.as_fixed_size_list().values(), declared)
        }
        DataType::Struct(fields) => fields
            .iter()
            .zip(array.as_struct().columns())
            .try_for_each(|(f, c)| check_array(column, f, c.as_ref(), declared)),
        _ => Ok(()),
    }
}

fn check_declared(column: &str, declared: Declared, array: &dyn Array) -> Result<()> {
    match declared {
        Declared::SmallInt => {
            let Some(values) = array.as_primitive_opt::<Int32Type>() else {
                return Ok(());
            };
            let range = i32::from(i16::MIN)..=i32::from(i16::MAX);
            if values.iter().flatten().any(|v| !range.contains(&v)) {
                return Err(refuse(
                    Refusal::OutOfRange,
                    column,
                    "a value is out of range for SMALLINT",
                ));
            }
        }
        Declared::Varchar(n) => {
            let n = n as usize;
            // A string of at most n bytes has at most n characters.
            let long = |s: &str| s.len() > n && s.chars().count() > n;
            let too_long = match array.data_type() {
                DataType::Utf8 => array.as_string::<i32>().iter().flatten().any(long),
                DataType::LargeUtf8 => array.as_string::<i64>().iter().flatten().any(long),
                DataType::Utf8View => array.as_string_view().iter().flatten().any(long),
                _ => false,
            };
            if too_long {
                return Err(refuse(
                    Refusal::TooLong,
                    column,
                    &format!("a value is longer than VARCHAR({n})"),
                ));
            }
        }
    }
    Ok(())
}

fn check_keys(column: &str, map: &MapArray) -> Result<()> {
    let keys = map.keys();
    let offsets = map.value_offsets();
    let converter = RowConverter::new(vec![SortField::new(keys.data_type().clone())])
        .map_err(|e| Error::new(ErrorKind::Unexpected, e.to_string()))?;
    let rows = converter
        .convert_columns(std::slice::from_ref(keys))
        .map_err(|e| Error::new(ErrorKind::Unexpected, e.to_string()))?;
    // Entries of a NULL map are not values; only live maps are checked.
    for i in (0..map.len()).filter(|&i| map.is_valid(i)) {
        let (start, end) = (offsets[i] as usize, offsets[i + 1] as usize);
        let mut seen = HashSet::with_capacity(end - start);
        if !(start..end).all(|k| seen.insert(rows.row(k))) {
            return Err(refuse(
                Refusal::DuplicateKey,
                column,
                "a MAP has a duplicate key",
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use datafusion::arrow::array::{
        ArrayRef, Int32Array, Int32Builder, ListArray, ListBuilder, MapBuilder, StringArray,
        StringBuilder, StructArray,
    };
    use datafusion::arrow::datatypes::Schema;

    use super::*;

    type Maps = MapBuilder<StringBuilder, Int32Builder>;

    /// One map per row; `None` is a NULL map.
    fn maps(rows: &[Option<&[(&str, i32)]>]) -> Maps {
        let mut b = MapBuilder::new(None, StringBuilder::new(), Int32Builder::new());
        for row in rows {
            match row {
                None => b.append(false).unwrap(),
                Some(entries) => {
                    for (k, v) in *entries {
                        b.keys().append_value(k);
                        b.values().append_value(*v);
                    }
                    b.append(true).unwrap();
                }
            }
        }
        b
    }

    fn with_id(field: Field, id: i32) -> Field {
        field.with_metadata([(PARQUET_FIELD_ID_META_KEY.to_string(), id.to_string())])
    }

    fn batch(column: ArrayRef) -> RecordBatch {
        let field = with_id(Field::new("m", column.data_type().clone(), true), 1);
        RecordBatch::try_new(Arc::new(Schema::new(vec![field])), vec![column]).unwrap()
    }

    fn none() -> DeclaredTypes {
        DeclaredTypes::new()
    }

    fn rule(r: Result<()>) -> String {
        r.unwrap_err().message().to_string()
    }

    #[test]
    fn distinct_non_null_keys_pass_and_the_same_key_may_repeat_across_maps() {
        let ok = maps(&[
            Some(&[("a", 1), ("b", 2)]),
            Some(&[("a", 3)]),
            Some(&[]),
            None,
        ])
        .finish();
        check(&batch(Arc::new(ok)), &none()).unwrap();
    }

    #[test]
    fn a_duplicate_key_fails_naming_the_column_not_the_value() {
        let mut dup = maps(&[Some(&[("a", 1)]), Some(&[("k", 1), ("k", 2)])]);
        let message = rule(check(&batch(Arc::new(dup.finish())), &none()));
        assert_eq!(
            message,
            "LAKESPACE_INVALID_VALUE[key]: column m: a MAP has a duplicate key"
        );
        assert_eq!(
            refusal(&message),
            Some((Refusal::DuplicateKey, "column m: a MAP has a duplicate key"))
        );
    }

    #[test]
    fn maps_inside_lists_and_structs_are_checked() {
        let mut list = ListBuilder::new(maps(&[]));
        list.values().keys().append_value("x");
        list.values().values().append_value(1);
        list.values().keys().append_value("x");
        list.values().values().append_value(2);
        list.values().append(true).unwrap();
        list.append(true);
        let list = list.finish();
        assert!(rule(check(&batch(Arc::new(list.clone())), &none())).contains("duplicate key"));

        let inner: ArrayRef = Arc::new(list);
        let s = StructArray::from(vec![(
            Arc::new(Field::new("l", inner.data_type().clone(), true)),
            inner,
        )]);
        assert!(rule(check(&batch(Arc::new(s)), &none())).contains("duplicate key"));
    }

    #[test]
    fn a_slice_checks_only_its_own_maps() {
        let m = maps(&[Some(&[("k", 1), ("k", 2)]), Some(&[("a", 1)])]).finish();
        check(&batch(Arc::new(m.slice(1, 1))), &none()).unwrap();
    }

    #[test]
    fn smallint_columns_take_only_its_range() {
        let declared = DeclaredTypes::from([(1, Declared::SmallInt)]);
        let fits = Int32Array::from(vec![Some(-32768), None, Some(32767)]);
        check(&batch(Arc::new(fits)), &declared).unwrap();
        for bad in [32768, -32769] {
            let message = rule(check(
                &batch(Arc::new(Int32Array::from(vec![1, bad]))),
                &declared,
            ));
            assert_eq!(
                refusal(&message),
                Some((
                    Refusal::OutOfRange,
                    "column m: a value is out of range for SMALLINT"
                ))
            );
        }
        // Another field ID is not declared.
        check(
            &batch(Arc::new(Int32Array::from(vec![70000]))),
            &DeclaredTypes::from([(2, Declared::SmallInt)]),
        )
        .unwrap();
    }

    #[test]
    fn varchar_n_counts_characters_not_bytes() {
        let declared = DeclaredTypes::from([(1, Declared::Varchar(3))]);
        // Three characters in six bytes fit; four do not.
        check(
            &batch(Arc::new(StringArray::from(vec![
                Some("éèê"),
                None,
                Some("abc"),
            ]))),
            &declared,
        )
        .unwrap();
        let message = rule(check(
            &batch(Arc::new(StringArray::from(vec!["abcd"]))),
            &declared,
        ));
        assert_eq!(
            refusal(&message),
            Some((
                Refusal::TooLong,
                "column m: a value is longer than VARCHAR(3)"
            ))
        );
        let view = datafusion::arrow::array::StringViewArray::from(vec!["éèêë"]);
        assert!(rule(check(&batch(Arc::new(view)), &declared)).contains("VARCHAR(3)"));
    }

    #[test]
    fn declared_types_inside_a_list_are_found_by_their_field_id() {
        let item = Arc::new(with_id(Field::new("element", DataType::Utf8, true), 7));
        let list = ListArray::new(
            item,
            datafusion::arrow::buffer::OffsetBuffer::from_lengths([2]),
            Arc::new(StringArray::from(vec!["ok", "too long"])),
            None,
        );
        let declared = DeclaredTypes::from([(7, Declared::Varchar(4))]);
        assert!(rule(check(&batch(Arc::new(list)), &declared)).contains("VARCHAR(4)"));
    }

    #[test]
    fn the_property_round_trips_and_a_bad_one_refuses_every_write() {
        let declared = DeclaredTypes::from([(3, Declared::SmallInt), (12, Declared::Varchar(20))]);
        let text = declared_property(&declared).unwrap();
        assert_eq!(text, r#"{"12":"VARCHAR(20)","3":"SMALLINT"}"#);
        let props = HashMap::from([(DECLARED_TYPES.to_string(), text)]);
        assert_eq!(declared_types(&props).unwrap(), declared);
        assert_eq!(declared_property(&DeclaredTypes::new()), None);
        assert!(declared_types(&HashMap::new()).unwrap().is_empty());
        for bad in [
            r#"{"x":"SMALLINT"}"#,
            r#"{"3":"TINYINT"}"#,
            r#"{"3":"VARCHAR(0)"}"#,
            "[",
        ] {
            let props = HashMap::from([(DECLARED_TYPES.to_string(), bad.to_string())]);
            assert!(declared_types(&props).is_err(), "{bad}");
        }
    }
}
