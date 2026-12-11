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
//! - Ordered conditional clauses ([`WhenMatched::Clauses`]): each matched
//!   row takes the first clause whose condition holds; a row no clause
//!   takes is not rewritten. An insert can be limited to the not-matched
//!   source rows whose [`Merge::insert_where`] column is true.
//!
//! The source is held in memory; a distributed MERGE is later work.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

use datafusion::arrow::array::{Array, ArrayRef, AsArray, BooleanArray, UInt32Array};
use datafusion::arrow::compute::{
    cast, concat_batches, interleave_record_batch, take_record_batch,
};
use datafusion::arrow::datatypes::{DataType, SchemaRef};
use datafusion::arrow::record_batch::RecordBatch;
use datafusion::arrow::row::{OwnedRow, RowConverter, Rows, SortField};
use iceberg::{Error, ErrorKind, Result};

use crate::actions::{Dml, RowPredicate, RowRewrite, RowUpdate, run_dml};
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

/// For matched target rows and their source rows (aligned row by row): the
/// index of the first clause whose condition holds, per row, or `None` when
/// no clause applies and the row stays as it is.
pub type MergeChoose =
    Arc<dyn Fn(&RecordBatch, &RecordBatch) -> Result<Vec<Option<usize>>> + Send + Sync>;

/// The action of one conditional `WHEN MATCHED` clause.
pub enum MatchedClause {
    Update(MergeUpdate),
    Delete,
}

pub enum WhenMatched {
    Update(MergeUpdate),
    Delete,
    /// Ordered `WHEN MATCHED [AND <condition>]` clauses.
    Clauses {
        choose: MergeChoose,
        clauses: Vec<MatchedClause>,
    },
}

pub struct Merge {
    /// Key columns, by name, present in both target and source.
    pub on: Vec<String>,
    pub source: Vec<RecordBatch>,
    pub when_matched: Option<WhenMatched>,
    /// `WHEN NOT MATCHED THEN INSERT`: the source row's columns named for
    /// the target's, cast to its types. Other source columns are not written.
    pub insert_not_matched: bool,
    /// `WHEN NOT MATCHED AND <condition> THEN INSERT`: a boolean source
    /// column; only not-matched rows where it is true are inserted.
    pub insert_where: Option<String>,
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
    choose: Option<MergeChoose>,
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

    /// The source row of each row of `target`, which all matched.
    fn aligned(&self, target: &RecordBatch) -> Result<RecordBatch> {
        let (rows, valid) = self.keys.of(target)?;
        let idx = (0..target.num_rows())
            .map(|i| {
                self.lookup(&rows, &valid, i)
                    .map(|v| v[0])
                    .ok_or_else(|| err("matched row lost its source row"))
            })
            .collect::<Result<Vec<u32>>>()?;
        take_record_batch(&self.source, &UInt32Array::from(idx)).map_err(err)
    }

    /// The clause each row of `target` (all matched) takes.
    fn chosen(&self, target: &RecordBatch) -> Result<Vec<Option<usize>>> {
        let choose = self
            .choose
            .as_ref()
            .ok_or_else(|| err("MERGE has no conditional clauses"))?;
        let chosen = choose(target, &self.aligned(target)?)?;
        if chosen.len() != target.num_rows() {
            return Err(err("a MERGE clause choice does not match its rows"));
        }
        Ok(chosen)
    }

    fn violation(n: usize) -> Error {
        Error::new(
            ErrorKind::DataInvalid,
            format!("{MERGE_CARDINALITY}: a target row matches {n} source rows"),
        )
    }
}

/// The matched action, split for planning the rewrite.
enum Matched {
    /// One unconditional clause: an update, or a delete (`None`).
    Single(Option<MergeUpdate>),
    Clauses(Vec<MatchedClause>),
}
use Matched::{Clauses, Single};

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
    let (when_matched, choose) = match m.when_matched {
        Some(WhenMatched::Clauses { choose, clauses }) => (Some(Clauses(clauses)), Some(choose)),
        Some(WhenMatched::Update(f)) => (Some(Single(Some(f))), None),
        Some(WhenMatched::Delete) => (Some(Single(None)), None),
        None => (None, None),
    };
    let insert_mask = match &m.insert_where {
        Some(column) => {
            let flag = source
                .column_by_name(column)
                .ok_or_else(|| err(format!("source has no column '{column}'")))?;
            let flag = cast(flag, &DataType::Boolean).map_err(err)?;
            let flag = flag.as_boolean();
            Some(
                (0..flag.len())
                    .map(|i| flag.is_valid(i) && flag.value(i))
                    .collect::<Vec<_>>(),
            )
        }
        None => None,
    };
    let state = Arc::new(State {
        keys,
        source,
        choose,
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
            let mut hits = vec![];
            for i in 0..b.num_rows() {
                match state.lookup(&rows, &valid, i) {
                    Some(src) => {
                        if src.len() > 1 {
                            return Err(State::violation(src.len()));
                        }
                        matched.source_indices.insert(src[0]);
                        hits.push(i as u32);
                        mask.push(rewrite);
                    }
                    None => mask.push(false),
                }
            }
            // Conditional clauses: only rows a clause takes are rewritten.
            if state.choose.is_some() && !hits.is_empty() {
                let rows = take_record_batch(b, &UInt32Array::from(hits.clone())).map_err(err)?;
                for (i, clause) in hits.iter().zip(state.chosen(&rows)?) {
                    mask[*i as usize] = clause.is_some();
                }
            }
            matched.changed_targets += mask.iter().filter(|m| **m).count() as u64;
            Ok(BooleanArray::from(mask))
        })
    };
    let (update, row_rewrite): (Option<RowUpdate>, Option<RowRewrite>) = match when_matched {
        Some(Single(Some(f))) => {
            let state = state.clone();
            let update: RowUpdate =
                Arc::new(move |target: &RecordBatch| f(target, &state.aligned(target)?));
            (Some(update), None)
        }
        Some(Clauses(clauses)) => {
            let state = state.clone();
            let rewrite: RowRewrite = Arc::new(move |target: &RecordBatch| {
                let chosen = state.chosen(target)?;
                let source = state.aligned(target)?;
                // Per clause: the rows it takes, then their new versions.
                let mut pieces: Vec<RecordBatch> = vec![target.clone()];
                let mut at: Vec<(usize, usize)> = vec![];
                let mut kept = Vec::with_capacity(target.num_rows());
                let mut placed: Vec<Option<(usize, usize)>> = vec![None; target.num_rows()];
                for (k, clause) in clauses.iter().enumerate() {
                    let rows: Vec<u32> = (0..chosen.len() as u32)
                        .filter(|&i| chosen[i as usize] == Some(k))
                        .collect();
                    if rows.is_empty() {
                        continue;
                    }
                    if let MatchedClause::Update(f) = clause {
                        let index = UInt32Array::from(rows.clone());
                        let new = f(
                            &take_record_batch(target, &index).map_err(err)?,
                            &take_record_batch(&source, &index).map_err(err)?,
                        )?;
                        let piece = pieces.len();
                        for (j, &i) in rows.iter().enumerate() {
                            placed[i as usize] = Some((piece, j));
                        }
                        pieces.push(new);
                    }
                }
                for (i, clause) in chosen.iter().enumerate() {
                    match clause.map(|k| &clauses[k]) {
                        Some(MatchedClause::Delete) => kept.push(false),
                        Some(MatchedClause::Update(_)) => {
                            kept.push(true);
                            at.push(
                                placed[i]
                                    .ok_or_else(|| err("an updated row has no new version"))?,
                            );
                        }
                        // Chosen by no clause now: kept as it is.
                        None => {
                            kept.push(true);
                            at.push((0, i));
                        }
                    }
                }
                let schema = pieces
                    .get(1)
                    .map(|b| b.schema())
                    .unwrap_or_else(|| target.schema());
                let pieces = pieces
                    .iter()
                    .map(|b| as_target_rows(b, &schema))
                    .collect::<Result<Vec<_>>>()?;
                let refs: Vec<&RecordBatch> = pieces.iter().collect();
                let new = interleave_record_batch(&refs, &at).map_err(err)?;
                Ok((BooleanArray::from(kept), new))
            });
            (None, Some(rewrite))
        }
        Some(Single(None)) | None => (None, None),
    };
    let after: Option<crate::actions::AfterRewrite> = if m.insert_not_matched {
        let state = state.clone();
        let insert_mask = insert_mask.clone();
        Some(Box::new(move || {
            let matched = state.matched.lock().unwrap();
            let idx: Vec<u32> = (0..state.source.num_rows() as u32)
                .filter(|i| !matched.source_indices.contains(i))
                .filter(|i| insert_mask.as_ref().is_none_or(|m| m[*i as usize]))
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
            rewrite: row_rewrite,
            after,
            write_base: Some(base),
            observer,
        },
        m.merge_on_read,
    )
    .await?;
    let matched = state.matched.lock().unwrap();
    let inserted = if m.insert_not_matched {
        (0..state.source.num_rows() as u32)
            .filter(|i| !matched.source_indices.contains(i))
            .filter(|i| insert_mask.as_ref().is_none_or(|m| m[*i as usize]))
            .count()
    } else {
        0
    };
    Ok((report, matched.changed_targets + inserted as u64))
}
