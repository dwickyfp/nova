//! `UPDATE` and `DELETE` staged by an explicit transaction against the rows
//! of its pinned target (grammar/dml.md §5).
//!
//! A transaction keeps two kinds of private state. Rows it inserted are held
//! in memory, and a later `UPDATE` or `DELETE` changes them in place. Rows of
//! the pinned target version are not copied: each statement that changes
//! them is kept as a [`BaseChange`], in order. The same [`apply`] runs the
//! list for the transaction's own reads ([`ChangedBase`]) and, at `COMMIT`,
//! inside the writer over each data file of that version, so what the
//! transaction read is what it commits. Every change is a scalar function of
//! one row, so applying the list to any subset of rows gives each row the
//! result it has in the whole table.

use std::fmt;
use std::sync::Arc;

use arrow::array::{Array, BooleanArray, RecordBatch};
use arrow::compute::{filter_record_batch, interleave, not, prep_null_mask_filter};
use arrow::datatypes::SchemaRef;
use async_trait::async_trait;
use datafusion::catalog::{Session, TableProvider};
use datafusion::common::tree_node::TreeNodeRecursion;
use datafusion::datasource::TableType;
use datafusion::execution::{SendableRecordBatchStream, TaskContext};
use datafusion::logical_expr::Expr;
use datafusion::physical_expr::{EquivalenceProperties, PhysicalExpr};
use datafusion::physical_plan::execution_plan::{Boundedness, EmissionType};
use datafusion::physical_plan::stream::RecordBatchStreamAdapter;
use datafusion::physical_plan::{
    ChildrenPropertiesMode, DisplayAs, DisplayFormatType, ExecutionPlan, PlanProperties,
    ReplaceChildrenOptions,
};
use futures::StreamExt;

use super::engine_error;
use super::row_change::{RowAssign, RowMatch};
use super::semantics::lakespace;
use crate::error::{ErrorCode, LakeSpaceError, Result};

/// One `UPDATE` (with `assign`) or `DELETE` of the target's rows.
#[derive(Clone)]
pub struct BaseChange {
    pub matches: RowMatch,
    /// `None` deletes the matched rows.
    pub assign: Option<RowAssign>,
}

impl fmt::Debug for BaseChange {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("BaseChange")
            .field("update", &self.assign.is_some())
            .finish_non_exhaustive()
    }
}

/// The surviving rows of a batch after its changes, in their input order.
pub struct Applied {
    pub rows: RecordBatch,
    /// The input position of each surviving row.
    pub origin: Vec<usize>,
    /// The input rows any change matched.
    pub touched: BooleanArray,
}

/// Which rows `change` matches: a `NULL` condition matches nothing.
fn matched(change: &BaseChange, batch: &RecordBatch) -> Result<BooleanArray> {
    let mask = (change.matches)(batch)?;
    if mask.len() != batch.num_rows() {
        return Err(LakeSpaceError::new(
            ErrorCode::Internal,
            "a row condition returned the wrong number of rows",
        ));
    }
    Ok(if mask.null_count() > 0 {
        prep_null_mask_filter(&mask)
    } else {
        mask
    })
}

/// `batch` with its rows at `mask` replaced by `updated`, in order.
fn replace(batch: &RecordBatch, mask: &BooleanArray, updated: &RecordBatch) -> Result<RecordBatch> {
    if updated.num_rows() != mask.true_count() || updated.schema() != batch.schema() {
        return Err(LakeSpaceError::new(
            ErrorCode::Internal,
            "an UPDATE returned rows that do not match its input",
        ));
    }
    let mut next = 0;
    let indices: Vec<(usize, usize)> = mask
        .values()
        .iter()
        .enumerate()
        .map(|(i, hit)| {
            if hit {
                next += 1;
                (1, next - 1)
            } else {
                (0, i)
            }
        })
        .collect();
    let columns = batch
        .columns()
        .iter()
        .zip(updated.columns())
        .map(|(old, new)| interleave(&[old.as_ref(), new.as_ref()], &indices))
        .collect::<std::result::Result<Vec<_>, _>>()
        .map_err(|e| engine_error(e.into()))?;
    RecordBatch::try_new(batch.schema(), columns).map_err(|e| engine_error(e.into()))
}

/// Runs `changes` in order over `batch`.
pub fn apply(changes: &[BaseChange], batch: &RecordBatch) -> Result<Applied> {
    let mut rows = batch.clone();
    let mut origin: Vec<usize> = (0..batch.num_rows()).collect();
    let mut touched = vec![false; batch.num_rows()];
    for change in changes {
        if rows.num_rows() == 0 {
            break;
        }
        let mask = matched(change, &rows)?;
        if mask.true_count() == 0 {
            continue;
        }
        for (i, hit) in mask.values().iter().enumerate() {
            if hit {
                touched[origin[i]] = true;
            }
        }
        match &change.assign {
            None => {
                let keep = not(&mask).map_err(|e| engine_error(e.into()))?;
                rows = filter_record_batch(&rows, &keep).map_err(|e| engine_error(e.into()))?;
                origin = origin
                    .into_iter()
                    .zip(keep.values().iter())
                    .filter_map(|(o, k)| k.then_some(o))
                    .collect();
            }
            Some(assign) => {
                let hits = filter_record_batch(&rows, &mask).map_err(|e| engine_error(e.into()))?;
                rows = replace(&rows, &mask, &assign(&hits)?)?;
            }
        }
    }
    Ok(Applied {
        rows,
        origin,
        touched: BooleanArray::from(touched),
    })
}

/// Which matched rows survive, and their new versions in order.
pub type RowRewrite =
    Arc<dyn Fn(&RecordBatch) -> Result<(BooleanArray, RecordBatch)> + Send + Sync>;

/// The writer's functions for `changes`: the rows any change touches, and
/// for those, which survive and how.
pub fn commit_functions(changes: Vec<BaseChange>) -> (RowMatch, RowRewrite) {
    let changes = Arc::new(changes);
    let touched: RowMatch = {
        let changes = changes.clone();
        Arc::new(move |batch: &RecordBatch| Ok(apply(&changes, batch)?.touched))
    };
    let rewrite: RowRewrite = Arc::new(move |batch: &RecordBatch| {
        let applied = apply(&changes, batch)?;
        let mut kept = vec![false; batch.num_rows()];
        for o in &applied.origin {
            kept[*o] = true;
        }
        Ok((BooleanArray::from(kept), applied.rows))
    });
    (touched, rewrite)
}

/// The pinned target as the transaction sees it: its rows after the
/// transaction's changes. Filters are not pushed into the pinned scan,
/// because a change can make a row match one.
pub struct ChangedBase {
    pub inner: Arc<dyn TableProvider>,
    pub changes: Arc<Vec<BaseChange>>,
}

impl fmt::Debug for ChangedBase {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ChangedBase")
            .field("changes", &self.changes.len())
            .finish_non_exhaustive()
    }
}

#[async_trait]
impl TableProvider for ChangedBase {
    fn schema(&self) -> SchemaRef {
        self.inner.schema()
    }

    fn table_type(&self) -> TableType {
        TableType::Base
    }

    async fn scan(
        &self,
        state: &dyn Session,
        projection: Option<&[usize]>,
        _filters: &[Expr],
        _limit: Option<usize>,
    ) -> datafusion::error::Result<Arc<dyn ExecutionPlan>> {
        let input = self.inner.scan(state, None, &[], None).await?;
        Ok(Arc::new(ChangesExec::try_new(
            input,
            self.changes.clone(),
            projection.map(<[usize]>::to_vec),
        )?))
    }
}

/// Applies a transaction's changes to each batch of the pinned scan, then
/// projects.
struct ChangesExec {
    input: Arc<dyn ExecutionPlan>,
    changes: Arc<Vec<BaseChange>>,
    projection: Option<Vec<usize>>,
    schema: SchemaRef,
    properties: Arc<PlanProperties>,
}

impl ChangesExec {
    fn try_new(
        input: Arc<dyn ExecutionPlan>,
        changes: Arc<Vec<BaseChange>>,
        projection: Option<Vec<usize>>,
    ) -> datafusion::error::Result<Self> {
        let full = input.schema();
        let schema = match &projection {
            Some(p) => Arc::new(full.project(p)?),
            None => full,
        };
        let properties = PlanProperties::new(
            EquivalenceProperties::new(schema.clone()),
            input.properties().partitioning.clone(),
            EmissionType::Incremental,
            Boundedness::Bounded,
        );
        Ok(Self {
            input,
            changes,
            projection,
            schema,
            properties: Arc::new(properties),
        })
    }
}

impl fmt::Debug for ChangesExec {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ChangesExec")
            .field("changes", &self.changes.len())
            .finish_non_exhaustive()
    }
}

impl DisplayAs for ChangesExec {
    fn fmt_as(&self, _t: DisplayFormatType, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "TransactionChangesExec: changes={}", self.changes.len())
    }
}

impl ExecutionPlan for ChangesExec {
    fn name(&self) -> &str {
        "TransactionChangesExec"
    }

    fn properties(&self) -> &Arc<PlanProperties> {
        &self.properties
    }

    fn children(&self) -> Vec<&Arc<dyn ExecutionPlan>> {
        vec![&self.input]
    }

    fn apply_expressions(
        &self,
        _f: &mut dyn FnMut(&Arc<dyn PhysicalExpr>) -> datafusion::error::Result<TreeNodeRecursion>,
    ) -> datafusion::error::Result<TreeNodeRecursion> {
        Ok(TreeNodeRecursion::Continue)
    }

    fn with_new_children(
        self: Arc<Self>,
        children: Vec<Arc<dyn ExecutionPlan>>,
    ) -> datafusion::error::Result<Arc<dyn ExecutionPlan>> {
        self.replace_children(
            children,
            ReplaceChildrenOptions::new(ChildrenPropertiesMode::Recompute),
        )
    }

    fn replace_children(
        self: Arc<Self>,
        children: Vec<Arc<dyn ExecutionPlan>>,
        _options: ReplaceChildrenOptions,
    ) -> datafusion::error::Result<Arc<dyn ExecutionPlan>> {
        let [input] = <[_; 1]>::try_from(children).map_err(|_| {
            datafusion::error::DataFusionError::Internal(
                "TransactionChangesExec has one input".into(),
            )
        })?;
        Ok(Arc::new(Self::try_new(
            input,
            self.changes.clone(),
            self.projection.clone(),
        )?))
    }

    fn execute(
        &self,
        partition: usize,
        context: Arc<TaskContext>,
    ) -> datafusion::error::Result<SendableRecordBatchStream> {
        let input = self.input.execute(partition, context)?;
        let (changes, projection) = (self.changes.clone(), self.projection.clone());
        let rows = input.map(move |batch| {
            let applied = apply(&changes, &batch?).map_err(lakespace)?.rows;
            match &projection {
                Some(p) => Ok(applied.project(p)?),
                None => Ok(applied),
            }
        });
        Ok(Box::pin(RecordBatchStreamAdapter::new(
            self.schema.clone(),
            rows,
        )))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use arrow::array::{AsArray, Int64Array};
    use arrow::datatypes::{DataType, Field, Int64Type, Schema};

    fn batch(ids: &[i64], v: &[i64]) -> RecordBatch {
        RecordBatch::try_new(
            Arc::new(Schema::new(vec![
                Field::new("id", DataType::Int64, false),
                Field::new("v", DataType::Int64, true),
            ])),
            vec![
                Arc::new(Int64Array::from(ids.to_vec())),
                Arc::new(Int64Array::from(v.to_vec())),
            ],
        )
        .unwrap()
    }

    fn column(b: &RecordBatch, name: &str) -> Vec<i64> {
        b.column_by_name(name)
            .unwrap()
            .as_primitive::<Int64Type>()
            .values()
            .to_vec()
    }

    /// Rows whose `name` is at least `low`.
    fn at_least(name: &'static str, low: i64) -> RowMatch {
        Arc::new(move |b: &RecordBatch| {
            Ok(BooleanArray::from_iter(
                column(b, name).into_iter().map(|x| Some(x >= low)),
            ))
        })
    }

    /// `SET v = v + by`.
    fn add(by: i64) -> RowAssign {
        Arc::new(move |b: &RecordBatch| {
            let v: Int64Array = column(b, "v").into_iter().map(|x| x + by).collect();
            let mut columns = b.columns().to_vec();
            columns[1] = Arc::new(v);
            RecordBatch::try_new(b.schema(), columns).map_err(|e| engine_error(e.into()))
        })
    }

    /// A later change sees an earlier one's values; deleted rows are gone
    /// for later changes; order and origins are kept.
    #[test]
    fn changes_apply_in_order_over_each_row() {
        let changes = vec![
            // UPDATE SET v = v + 10 WHERE id >= 2
            BaseChange {
                matches: at_least("id", 2),
                assign: Some(add(10)),
            },
            // DELETE WHERE v >= 13: ids 3 and 4 after the update
            BaseChange {
                matches: at_least("v", 13),
                assign: None,
            },
            // UPDATE SET v = v + 100 WHERE v >= 12: id 2 only, deleted rows are gone
            BaseChange {
                matches: at_least("v", 12),
                assign: Some(add(100)),
            },
        ];
        let input = batch(&[0, 1, 2, 3, 4], &[0, 1, 2, 3, 4]);
        let applied = apply(&changes, &input).unwrap();
        assert_eq!(column(&applied.rows, "id"), [0, 1, 2]);
        assert_eq!(column(&applied.rows, "v"), [0, 1, 112]);
        assert_eq!(applied.origin, [0, 1, 2]);
        assert_eq!(
            applied.touched,
            BooleanArray::from(vec![false, false, true, true, true])
        );

        // The writer sees the touched rows of a file, in any grouping: the
        // result for each row is the same.
        let (touched, rewrite) = commit_functions(changes);
        let mask = touched(&input).unwrap();
        let hits = filter_record_batch(&input, &mask).unwrap();
        let (kept, versions) = rewrite(&hits).unwrap();
        assert_eq!(kept, BooleanArray::from(vec![true, false, false]));
        assert_eq!(column(&versions, "id"), [2]);
        assert_eq!(column(&versions, "v"), [112]);
    }

    /// A NULL condition matches nothing, and an error in a change fails the
    /// batch instead of skipping it.
    #[test]
    fn a_null_condition_matches_nothing_and_errors_surface() {
        let nulls: RowMatch =
            Arc::new(|b: &RecordBatch| Ok(BooleanArray::from(vec![None; b.num_rows()])));
        let applied = apply(
            &[BaseChange {
                matches: nulls,
                assign: None,
            }],
            &batch(&[1, 2], &[1, 2]),
        )
        .unwrap();
        assert_eq!(applied.rows.num_rows(), 2);
        let failing: RowAssign = Arc::new(|_: &RecordBatch| {
            Err(LakeSpaceError::new(ErrorCode::ConstraintViolation, "no"))
        });
        let err = apply(
            &[BaseChange {
                matches: at_least("id", 0),
                assign: Some(failing),
            }],
            &batch(&[1], &[1]),
        )
        .err()
        .unwrap();
        assert_eq!(err.code, ErrorCode::ConstraintViolation);
    }
}
