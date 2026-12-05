//! Target rows matched by value against rows a statement has already read.
//!
//! A transactional `MERGE` and `UPDATE ... FROM` / `DELETE ... USING` read
//! their other relations once, when the statement runs. What they change is
//! then a function of each target row alone: whether its key is among the
//! keys read, and the values read with that key. The same function serves
//! the transaction's reads, the statement's count and the writer at commit,
//! so they agree ([`super::txn_changes`]).

use std::collections::HashMap;
use std::sync::Arc;

use arrow::array::{Array, ArrayRef, BooleanArray, RecordBatch, UInt32Array};
use arrow::compute::{cast, take_record_batch};
use arrow::datatypes::{DataType, Field};
use arrow::row::{OwnedRow, RowConverter, Rows, SortField};

use super::engine_error;
use super::merge::MergeApply;
use super::row_change::{RowAssign, RowMatch};
use crate::error::{ErrorCode, LakeSpaceError, Result};

/// How keys compare.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum KeyKind {
    /// `MERGE ... ON` keys: a key with a `NULL` part matches nothing, and a
    /// key given twice is a target row matching two source rows.
    Merge,
    /// A target row's whole value: `NULL` equals `NULL`, and identical rows
    /// are one key that keeps its first values.
    WholeRow,
}

/// Keys over target columns, each with the row of `values` it selects.
pub(super) struct KeyedRows {
    names: Vec<String>,
    types: Vec<DataType>,
    converter: RowConverter,
    /// Values by target column name, one row per indexed key.
    values: RecordBatch,
    index: HashMap<OwnedRow, Vec<u32>>,
    kind: KeyKind,
    statement: &'static str,
}

impl KeyedRows {
    /// `keys` are the key columns of `values`' rows, in `names` order.
    pub(super) fn new(
        keys: &[ArrayRef],
        names: Vec<String>,
        types: Vec<DataType>,
        values: RecordBatch,
        kind: KeyKind,
        statement: &'static str,
    ) -> Result<Self> {
        let fields: Vec<SortField> = types.iter().cloned().map(SortField::new).collect();
        let supported = RowConverter::supports_fields(&fields);
        if !supported {
            return Err(fail(
                ErrorCode::FeatureUnsupported,
                format!("{statement} cannot match rows by a column of this type yet"),
            ));
        }
        let converter = RowConverter::new(fields).map_err(|e| engine_error(e.into()))?;
        let mut built = KeyedRows {
            names,
            types,
            converter,
            values,
            index: HashMap::new(),
            kind,
            statement,
        };
        let (rows, valid) = built.rows(keys)?;
        for (i, ok) in valid.iter().enumerate() {
            if *ok {
                let entry = built.index.entry(rows.row(i).owned()).or_default();
                if entry.is_empty() || kind == KeyKind::Merge {
                    entry.push(i as u32);
                }
            }
        }
        Ok(built)
    }

    /// The indexed values, one row per key.
    pub(super) fn values(&self) -> &RecordBatch {
        &self.values
    }

    fn rows(&self, keys: &[ArrayRef]) -> Result<(Rows, Vec<bool>)> {
        let columns = keys
            .iter()
            .zip(&self.types)
            .map(|(c, t)| cast(c, t).map_err(|e| engine_error(e.into())))
            .collect::<Result<Vec<ArrayRef>>>()?;
        let len = columns.first().map_or(0, |c| c.len());
        let valid = (0..len)
            .map(|i| self.kind == KeyKind::WholeRow || columns.iter().all(|c| c.is_valid(i)))
            .collect();
        let rows = self
            .converter
            .convert_columns(&columns)
            .map_err(|e| engine_error(e.into()))?;
        Ok((rows, valid))
    }

    /// The row of [`Self::values`] each target row of `batch` matches. A
    /// target row that matches several is nondeterministic.
    pub(super) fn matches(&self, batch: &RecordBatch) -> Result<Vec<Option<u32>>> {
        let keys = self
            .names
            .iter()
            .map(|name| {
                batch.column_by_name(name).cloned().ok_or_else(|| {
                    fail(
                        ErrorCode::SerializationConflict,
                        format!("the target no longer has column {name}"),
                    )
                })
            })
            .collect::<Result<Vec<_>>>()?;
        let (rows, valid) = self.rows(&keys)?;
        (0..batch.num_rows())
            .map(|i| {
                if !valid[i] {
                    return Ok(None);
                }
                match self.index.get(&rows.row(i).owned()).map(Vec::as_slice) {
                    None => Ok(None),
                    Some([one]) => Ok(Some(*one)),
                    Some(_) => Err(fail(
                        ErrorCode::DmlNondeterministic,
                        "a target row matched multiple source rows",
                    )),
                }
            })
            .collect()
    }

    /// The rows of a batch that have a key.
    pub(super) fn row_match(self: &Arc<Self>) -> RowMatch {
        let keyed = self.clone();
        Arc::new(move |batch: &RecordBatch| {
            Ok(BooleanArray::from_iter(
                keyed.matches(batch)?.iter().map(|m| Some(m.is_some())),
            ))
        })
    }

    /// Matched rows with `columns` (name, nullable) set to their key's values,
    /// cast to the reading batch's types.
    pub(super) fn assign(self: &Arc<Self>, columns: Vec<(String, bool)>) -> RowAssign {
        let keyed = self.clone();
        Arc::new(move |batch: &RecordBatch| {
            let aligned = keyed.aligned(batch)?;
            let schema = batch.schema();
            let mut out = batch.columns().to_vec();
            for (name, nullable) in &columns {
                let value = aligned.column_by_name(name).ok_or_else(|| {
                    fail(ErrorCode::Internal, format!("no value for column {name}"))
                })?;
                if !nullable && value.null_count() > 0 {
                    return Err(fail(
                        ErrorCode::ConstraintViolation,
                        format!(
                            "column {name} is NOT NULL and the {} gives it NULL",
                            keyed.statement
                        ),
                    ));
                }
                let (i, field): (usize, &Field) =
                    schema.column_with_name(name).ok_or_else(|| {
                        fail(
                            ErrorCode::SerializationConflict,
                            format!("the target no longer has column {name}"),
                        )
                    })?;
                // Keep the reading batch's field types exactly.
                out[i] = cast(value, field.data_type()).map_err(|e| engine_error(e.into()))?;
            }
            RecordBatch::try_new(schema, out).map_err(|e| engine_error(e.into()))
        })
    }

    /// The values of each matched row of `batch`, row by row.
    fn aligned(&self, batch: &RecordBatch) -> Result<RecordBatch> {
        let idx = self
            .matches(batch)?
            .into_iter()
            .map(|m| m.ok_or_else(|| fail(ErrorCode::Internal, "a matched row lost its values")))
            .collect::<Result<Vec<u32>>>()?;
        take_record_batch(&self.values, &UInt32Array::from(idx)).map_err(|e| engine_error(e.into()))
    }

    /// Matched rows as `apply` makes them from each row and its key's values.
    pub(super) fn assign_with(self: &Arc<Self>, apply: MergeApply) -> RowAssign {
        let keyed = self.clone();
        Arc::new(move |batch: &RecordBatch| apply(batch, &keyed.aligned(batch)?))
    }
}

/// A refusal or internal error of a change keyed by matched rows.
pub(super) fn fail(code: ErrorCode, message: impl Into<String>) -> LakeSpaceError {
    LakeSpaceError::new(code, message)
}
