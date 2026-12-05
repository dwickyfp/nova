//! Values a column's type refuses on write (ADR-002 §2): a `MAP` key that
//! appears twice in one map, at any depth. (Arrow maps cannot hold a `NULL`
//! key at all.)
//!
//! Every data file the writer produces is checked, so no statement, load or
//! rewrite stores such a value. A row that already holds one, written by
//! another engine, fails a rewrite of its file with the same error.

use std::collections::HashSet;

use datafusion::arrow::array::{Array, AsArray, MapArray};
use datafusion::arrow::datatypes::DataType;
use datafusion::arrow::record_batch::RecordBatch;
use datafusion::arrow::row::{RowConverter, SortField};
use iceberg::{Error, ErrorKind, Result};

/// Marks a value its column's type refuses. The message names the column
/// and the rule, never the value.
pub const INVALID_VALUE: &str = "NOVA_INVALID_VALUE";

fn invalid(column: &str, rule: &str) -> Error {
    Error::new(
        ErrorKind::DataInvalid,
        format!("{INVALID_VALUE}: column {column}: {rule}"),
    )
}

/// Checks every column of `batch`.
pub fn check(batch: &RecordBatch) -> Result<()> {
    for (field, column) in batch.schema().fields().iter().zip(batch.columns()) {
        check_array(field.name(), column.as_ref())?;
    }
    Ok(())
}

fn check_array(column: &str, array: &dyn Array) -> Result<()> {
    match array.data_type() {
        DataType::Map(..) => check_map(column, array.as_map()),
        DataType::List(_) => check_array(column, array.as_list::<i32>().values().as_ref()),
        DataType::LargeList(_) => check_array(column, array.as_list::<i64>().values().as_ref()),
        DataType::FixedSizeList(..) => check_array(column, array.as_fixed_size_list().values()),
        DataType::Struct(_) => array
            .as_struct()
            .columns()
            .iter()
            .try_for_each(|c| check_array(column, c.as_ref())),
        _ => Ok(()),
    }
}

fn check_map(column: &str, map: &MapArray) -> Result<()> {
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
            return Err(invalid(column, "a MAP has a duplicate key"));
        }
    }
    check_array(column, map.values().as_ref())
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use datafusion::arrow::array::{
        ArrayRef, Int32Builder, ListBuilder, MapBuilder, StringBuilder, StructArray,
    };
    use datafusion::arrow::datatypes::{Field, Schema};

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

    fn batch(column: ArrayRef) -> RecordBatch {
        let schema = Schema::new(vec![Field::new("m", column.data_type().clone(), true)]);
        RecordBatch::try_new(Arc::new(schema), vec![column]).unwrap()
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
        check(&batch(Arc::new(ok))).unwrap();
    }

    #[test]
    fn a_duplicate_key_fails_naming_the_column_not_the_value() {
        let mut dup = maps(&[Some(&[("a", 1)]), Some(&[("k", 1), ("k", 2)])]);
        assert_eq!(
            rule(check(&batch(Arc::new(dup.finish())))),
            "NOVA_INVALID_VALUE: column m: a MAP has a duplicate key"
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
        assert!(rule(check(&batch(Arc::new(list.clone())))).contains("duplicate key"));

        let inner: ArrayRef = Arc::new(list);
        let s = StructArray::from(vec![(
            Arc::new(Field::new("l", inner.data_type().clone(), true)),
            inner,
        )]);
        assert!(rule(check(&batch(Arc::new(s)))).contains("duplicate key"));
    }

    #[test]
    fn a_slice_checks_only_its_own_maps() {
        let m = maps(&[Some(&[("k", 1), ("k", 2)]), Some(&[("a", 1)])]).finish();
        check(&batch(Arc::new(m.slice(1, 1)))).unwrap();
    }
}
