//! MERGE (M3-002; NOVA-TXN-002 TX2-006).
//!
//! `MERGE INTO target USING source ON target.k = source.k` with
//! `WHEN MATCHED THEN UPDATE | DELETE` and `WHEN NOT MATCHED THEN INSERT`,
//! as one Iceberg commit, copy-on-write or merge-on-read.
//!
//! Semantics, fixed and tested:
//! - Keys compare with SQL equality over one or more columns. A key with any
//!   NULL part matches nothing: its source row is "not matched" (inserted if
//!   the statement inserts) and its target row is untouched.
//! - A target row matched by more than one source row is a cardinality
//!   violation ([`MERGE_CARDINALITY`]); the transaction is aborted. Duplicate
//!   source keys that match no target row are each inserted.
//! - A source row that matches several target rows updates (or deletes) each
//!   of them.
//! - Without a WHEN MATCHED clause, matched target rows are not rewritten.
//!
//! The source is held in memory; a distributed MERGE is later work.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

use datafusion::arrow::array::{Array, ArrayRef, BooleanArray, UInt32Array};
use datafusion::arrow::compute::{cast, concat_batches, take_record_batch};
use datafusion::arrow::datatypes::{DataType, SchemaRef};
use datafusion::arrow::record_batch::RecordBatch;
use datafusion::arrow::row::{OwnedRow, RowConverter, Rows, SortField};
use iceberg::{Error, ErrorKind, Result};

use crate::actions::{Dml, RowPredicate, RowUpdate, run_dml};
use crate::files::{self, err};
use crate::producer::WriteBase;
use crate::txn::{CommitReport, Coordinator, parse_ident};

/// Marker: a target row matched more than one source row.
pub const MERGE_CARDINALITY: &str = "LAKESPACE_MERGE_CARDINALITY_VIOLATION";
/// An interrupted MERGE can still commit. Its message carries the original transaction ID.
pub use crate::txn::OUTCOME_UNKNOWN;

/// Builds the new version of matched target rows from them and their source
/// rows (aligned row by row). Returns the target rows' columns.
pub type MergeUpdate = Arc<dyn Fn(&RecordBatch, &RecordBatch) -> Result<RecordBatch> + Send + Sync>;

pub enum WhenMatched {
    Update(MergeUpdate),
    Delete,
}

pub struct Merge {
    /// Key columns, by name, present in both target and source.
    pub on: Vec<String>,
    pub source: Vec<RecordBatch>,
    pub when_matched: Option<WhenMatched>,
    /// `WHEN NOT MATCHED THEN INSERT`: the source row's columns named for
    /// the target's, cast to its types. Other source columns are not written.
    pub insert_not_matched: bool,
    pub merge_on_read: bool,
}

/// `UPDATE SET c = source.c` for `columns`: the target rows with those
/// columns replaced by the source's (cast to the target's types).
pub fn set_from_source(columns: &[&str]) -> MergeUpdate {
    let columns: Vec<String> = columns.iter().map(|c| c.to_string()).collect();
    Arc::new(move |target: &RecordBatch, source: &RecordBatch| {
        let schema = target.schema();
        let mut cols = target.columns().to_vec();
        for c in &columns {
            let i = schema.index_of(c).map_err(err)?;
            let s = source
                .column_by_name(c)
                .ok_or_else(|| err(format!("source has no column '{c}'")))?;
            cols[i] = cast(s, schema.field(i).data_type()).map_err(err)?;
        }
        RecordBatch::try_new(schema, cols).map_err(err)
    })
}

/// `rows`' columns named for `target`'s, in its order and types.
fn as_target_rows(rows: &RecordBatch, target: &SchemaRef) -> Result<RecordBatch> {
    let columns = target
        .fields()
        .iter()
        .map(|f| {
            let c = rows
                .column_by_name(f.name())
                .ok_or_else(|| err(format!("source has no column '{}'", f.name())))?;
            cast(c, f.data_type()).map_err(err)
        })
        .collect::<Result<Vec<ArrayRef>>>()?;
    RecordBatch::try_new(target.clone(), columns).map_err(err)
}

struct Keys {
    on: Vec<String>,
    types: Vec<DataType>,
    converter: RowConverter,
}

impl Keys {
    /// The key rows of `batch` and whether each key is fully non-null.
    fn of(&self, batch: &RecordBatch) -> Result<(Rows, Vec<bool>)> {
        let cols = self
            .on
            .iter()
            .zip(&self.types)
            .map(|(name, t)| {
                let c = batch
                    .column_by_name(name)
                    .ok_or_else(|| err(format!("no key column '{name}'")))?;
                cast(c, t).map_err(err)
            })
            .collect::<Result<Vec<ArrayRef>>>()?;
        let valid = (0..batch.num_rows())
            .map(|i| cols.iter().all(|c| c.is_valid(i)))
            .collect();
        Ok((self.converter.convert_columns(&cols).map_err(err)?, valid))
    }
}

struct State {
    keys: Keys,
    source: RecordBatch,
    /// Source row indices per non-null key.
    index: HashMap<OwnedRow, Vec<u32>>,
    matched: Mutex<Matches>,
}

#[derive(Default)]
struct Matches {
    source_indices: HashSet<u32>,
    changed_targets: u64,
}

impl State {
    fn lookup(&self, rows: &Rows, valid: &[bool], i: usize) -> Option<&Vec<u32>> {
        if !valid[i] {
            return None;
        }
        self.index.get(&rows.row(i).owned())
    }

    fn violation(n: usize) -> Error {
        Error::new(
            ErrorKind::DataInvalid,
            format!("{MERGE_CARDINALITY}: a target row matches {n} source rows"),
        )
    }
}

/// Records a client statement's association with the OPEN intent, before
/// the coordinator can persist a recoverable change or dispatch a commit.
#[async_trait::async_trait]
pub trait BeforeMergeCommit: Send + Sync {
    async fn record(&self, writer: &Coordinator, txn_id: &str) -> Result<()>;
    /// The next durable write records a sendable attempt. Until then recovery
    /// sees OPEN, which cannot publish files.
    fn dispatching(&self, txn_id: &str);
}

/// Runs `m` against `table` as one transaction.
pub async fn merge(c: &Coordinator, table: &str, m: Merge) -> Result<CommitReport> {
    let (report, _) = merge_with_base(c, table, None, m, None).await?;
    Ok(report)
}

/// Runs a MERGE whose target was bound by the caller. Returns the committed
/// transaction and the total number of inserted, updated and deleted rows.
pub async fn merge_at(
    c: &Coordinator,
    table: &str,
    base: WriteBase,
    m: Merge,
) -> Result<(CommitReport, u64)> {
    merge_with_base(c, table, Some(base), m, None).await
}

/// A pinned MERGE associated with its client query before commit.
pub async fn merge_recorded(
    c: &Coordinator,
    table: &str,
    base: WriteBase,
    m: Merge,
    observer: Arc<dyn BeforeMergeCommit>,
) -> Result<(CommitReport, u64)> {
    merge_with_base(c, table, Some(base), m, Some(observer)).await
}

async fn merge_with_base(
    c: &Coordinator,
    table: &str,
    base: Option<WriteBase>,
    m: Merge,
    observer: Option<Arc<dyn BeforeMergeCommit>>,
) -> Result<(CommitReport, u64)> {
    if m.when_matched.is_none() && !m.insert_not_matched {
        return Err(Error::new(
            ErrorKind::DataInvalid,
            "MERGE needs a WHEN MATCHED or a WHEN NOT MATCHED clause",
        ));
    }
    if m.on.is_empty() {
        return Err(Error::new(
            ErrorKind::DataInvalid,
            "MERGE needs key columns",
        ));
    }
    // Key types come from the target table, so source keys compare as the
    // target's values.
    let t = c.load(&parse_ident(table)?).await?;
    let base = match base {
        Some(bound) => {
            bound.verify(&t)?;
            bound
        }
        None => WriteBase::from_table(&t),
    };
    let target_schema = files::arrow_schema(t.metadata().current_schema())?;
    let types =
        m.on.iter()
            .map(|k| {
                target_schema
                    .field_with_name(k)
                    .map(|f| f.data_type().clone())
                    .map_err(|_| err(format!("target has no key column '{k}'")))
            })
            .collect::<Result<Vec<_>>>()?;
    let converter = RowConverter::new(types.iter().map(|t| SortField::new(t.clone())).collect())
        .map_err(err)?;
    let keys = Keys {
        on: m.on.clone(),
        types,
        converter,
    };
    let source = match m.source.first() {
        Some(first) => concat_batches(&first.schema(), &m.source).map_err(err)?,
        None => return Err(Error::new(ErrorKind::DataInvalid, "MERGE source is empty")),
    };
    let (rows, valid) = keys.of(&source)?;
    let mut index: HashMap<OwnedRow, Vec<u32>> = HashMap::new();
    for (i, ok) in valid.iter().enumerate() {
        if *ok {
            index.entry(rows.row(i).owned()).or_default().push(i as u32);
        }
    }
    let rewrite = m.when_matched.is_some();
    let state = Arc::new(State {
        keys,
        source,
        index,
        matched: Mutex::default(),
    });

    // Matched target rows are selected for rewriting only when the
    // statement changes them; otherwise matches are only recorded.
    let pred: RowPredicate = {
        let state = state.clone();
        Arc::new(move |b: &RecordBatch| {
            let (rows, valid) = state.keys.of(b)?;
            let mut matched = state.matched.lock().unwrap();
            let mut mask = Vec::with_capacity(b.num_rows());
            for i in 0..b.num_rows() {
                match state.lookup(&rows, &valid, i) {
                    Some(src) => {
                        if src.len() > 1 {
                            return Err(State::violation(src.len()));
                        }
                        matched.source_indices.insert(src[0]);
                        matched.changed_targets += u64::from(rewrite);
                        mask.push(rewrite);
                    }
                    None => mask.push(false),
                }
            }
            Ok(BooleanArray::from(mask))
        })
    };
    let update: Option<RowUpdate> = match m.when_matched {
        Some(WhenMatched::Update(f)) => {
            let state = state.clone();
            Some(Arc::new(move |target: &RecordBatch| {
                let (rows, valid) = state.keys.of(target)?;
                let idx = (0..target.num_rows())
                    .map(|i| {
                        state
                            .lookup(&rows, &valid, i)
                            .map(|v| v[0])
                            .ok_or_else(|| err("matched row lost its source row"))
                    })
                    .collect::<Result<Vec<u32>>>()?;
                let aligned =
                    take_record_batch(&state.source, &UInt32Array::from(idx)).map_err(err)?;
                f(target, &aligned)
            }))
        }
        Some(WhenMatched::Delete) | None => None,
    };
    let after: Option<crate::actions::AfterRewrite> = if m.insert_not_matched {
        let state = state.clone();
        Some(Box::new(move || {
            let matched = state.matched.lock().unwrap();
            let idx: Vec<u32> = (0..state.source.num_rows() as u32)
                .filter(|i| !matched.source_indices.contains(i))
                .collect();
            let rows = take_record_batch(&state.source, &UInt32Array::from(idx)).map_err(err)?;
            Ok(vec![as_target_rows(&rows, &target_schema)?])
        }))
    } else {
        None
    };
    let op = if m.merge_on_read {
        "merge-mor"
    } else {
        "merge-cow"
    };
    let report = run_dml(
        c,
        table,
        Dml {
            op,
            pred,
            update,
            rewrite: None,
            after,
            write_base: Some(base),
            observer,
        },
        m.merge_on_read,
    )
    .await?;
    let matched = state.matched.lock().unwrap();
    let inserted = if m.insert_not_matched {
        state.source.num_rows() - matched.source_indices.len()
    } else {
        0
    };
    Ok((report, matched.changed_targets + inserted as u64))
}
