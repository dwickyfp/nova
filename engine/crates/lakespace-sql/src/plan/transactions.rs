//! Private writes of a single-target transaction: inserted rows, and the
//! `UPDATE` and `DELETE` statements over the pinned target
//! ([`super::txn_changes`]).
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use arrow::array::RecordBatch;
use async_trait::async_trait;
use datafusion::catalog::TableProvider;
use datafusion::common::TableReference;
use datafusion::common::tree_node::Transformed;
use datafusion::datasource::{MemTable, ViewTable, provider_as_source, source_as_provider};
use datafusion::execution::SendableRecordBatchStream;
use datafusion::logical_expr::{LogicalPlan, LogicalPlanBuilder};
use futures::{Stream, StreamExt};
use tokio::sync::watch;

use super::merge::{MergeBase, MergeTarget};
use super::streams::ConsumedStream;
use super::txn_changes::{self, BaseChange, ChangedBase};
use super::{LakeSpaceSession, engine_error, policy};
use crate::error::{ErrorCode, LakeSpaceError, Result};

const MAX_STAGED_BYTES: usize = 16 << 20;

#[async_trait]
pub trait TransactionalAppend: Send + Sync {
    /// Capture identity, schema and snapshot in the same catalog load.
    async fn append_target(&self, table: &TableReference) -> Result<MergeTarget>;
    fn pin_read(
        &self,
        table: Arc<dyn TableProvider>,
        base: &MergeBase,
        partitions: usize,
    ) -> Result<Arc<dyn TableProvider>>;
    async fn commit_append(
        &self,
        table: &TableReference,
        base: MergeBase,
        batches: Vec<RecordBatch>,
        consumed: Option<ConsumedStream>,
        changes: Vec<BaseChange>,
        query_id: &str,
    ) -> Result<()>;
}

pub(super) struct Transaction {
    pub(super) state: Arc<StatementState>,
    staged: Option<Staged>,
}

pub(super) struct StatementState {
    invalidated: watch::Sender<bool>,
    streaming: AtomicBool,
}

impl StatementState {
    fn invalidate(&self) {
        self.invalidated.send_replace(true);
    }

    pub(super) fn cannot_continue(&self) -> bool {
        if self.streaming.load(Ordering::SeqCst) {
            self.invalidate();
        }
        *self.invalidated.borrow()
    }
}

/// Cancellation may drop the statement future while the session remains open.
pub struct ActiveStatement {
    state: Arc<StatementState>,
    finished: bool,
    owns_stream: bool,
}

impl ActiveStatement {
    pub(super) fn new(txn: &Transaction) -> Self {
        Self {
            state: txn.state.clone(),
            finished: false,
            owns_stream: false,
        }
    }
    pub fn finish(&mut self) {
        self.finished = true;
    }
    pub(super) fn rows(mut self, stream: super::RowStream) -> super::RowStream {
        self.owns_stream = true;
        self.state.streaming.store(true, Ordering::SeqCst);
        Box::pin(futures::stream::unfold(
            (self, stream),
            |(mut active, mut stream)| async move {
                match stream.next().await {
                    Some(row) => {
                        if row.is_err() {
                            active.state.invalidate();
                        }
                        Some((row, (active, stream)))
                    }
                    None => {
                        active.finish();
                        None
                    }
                }
            },
        ))
    }
}

impl Drop for ActiveStatement {
    fn drop(&mut self) {
        if !self.finished {
            self.state.invalidate();
        }
        if self.owns_stream {
            self.state.streaming.store(false, Ordering::SeqCst);
        }
    }
}

/// Invalidates outstanding reads when their SQL transaction ends.
#[derive(Clone, Debug)]
pub struct TransactionRead(watch::Receiver<bool>);

impl TransactionRead {
    pub(super) fn error() -> LakeSpaceError {
        LakeSpaceError::new(
            ErrorCode::TransactionAborted,
            "the transaction owning this result has ended",
        )
    }

    pub fn ended(&self) -> bool {
        *self.0.borrow()
    }

    pub fn guard<T, E>(
        self,
        stream: impl Stream<Item = std::result::Result<T, E>>,
        error: fn() -> E,
    ) -> impl Stream<Item = std::result::Result<T, E>> {
        let stream = Box::pin(stream);
        futures::stream::try_unfold((self.0, stream), move |(mut ended, mut rows)| async move {
            let item = tokio::select! {
                biased;
                _ = ended.wait_for(|v| *v) => return Err(error()),
                item = rows.next() => item,
            };
            if *ended.borrow() {
                return Err(error());
            }
            Ok(item.transpose()?.map(|row| (row, (ended, rows))))
        })
    }
}

impl Drop for Transaction {
    fn drop(&mut self) {
        self.state.invalidate();
    }
}

struct Staged {
    sources: std::collections::BTreeSet<super::travel::LineageEndpoint>,
    table: TableReference,
    base: MergeBase,
    context: (String, String, String),
    batches: Vec<RecordBatch>,
    consumed: Option<ConsumedStream>,
    /// `UPDATE` and `DELETE` of the pinned target's rows, in order.
    changes: Vec<BaseChange>,
    inserted: bool,
    updated: bool,
    deleted: bool,
    bytes: usize,
}

impl Staged {
    fn new(table: TableReference, base: MergeBase, context: (String, String, String)) -> Self {
        Staged {
            sources: Default::default(),
            table,
            base,
            context,
            batches: vec![],
            consumed: None,
            changes: vec![],
            inserted: false,
            updated: false,
            deleted: false,
            bytes: 0,
        }
    }
}

fn changes_with_stream() -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::FeatureUnsupported,
        "an explicit transaction that consumes a stream cannot also UPDATE or DELETE",
    )
}

impl Transaction {
    pub(super) fn new() -> Self {
        Self {
            state: Arc::new(StatementState {
                invalidated: watch::Sender::new(false),
                streaming: AtomicBool::new(false),
            }),
            staged: None,
        }
    }
    pub(super) fn remember_sources(&mut self, history: Option<&dyn super::travel::QueryHistory>) {
        if let (Some(staged), Some(history)) = (&mut self.staged, history) {
            staged.sources.extend(history.lineage_sources());
        }
    }

    pub(super) async fn stage(
        &mut self,
        table: TableReference,
        base: MergeBase,
        context: (String, String, String),
        mut rows: SendableRecordBatchStream,
        consumed: Option<ConsumedStream>,
    ) -> Result<u64> {
        let staged = self
            .staged
            .get_or_insert_with(|| Staged::new(table.clone(), base, context.clone()));
        if staged.context != context {
            return Err(LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                "the transaction's security context changed",
            ));
        }
        staged.inserted = true;
        if let Some(range) = consumed {
            if !staged.changes.is_empty() {
                return Err(changes_with_stream());
            }
            if staged.consumed.is_some() {
                return Err(LakeSpaceError::new(
                    ErrorCode::FeatureUnsupported,
                    "an explicit transaction can consume one stream range",
                ));
            }
            staged.consumed = Some(range);
        }
        let mut count = 0;
        while let Some(batch) = rows.next().await {
            let batch = batch.map_err(engine_error)?;
            if batch.num_rows() == 0 {
                continue;
            }
            staged.bytes = staged.bytes.saturating_add(batch.get_array_memory_size());
            if staged.bytes > MAX_STAGED_BYTES {
                return Err(LakeSpaceError::new(
                    ErrorCode::ResourceExhausted,
                    "transaction rows exceed the 16 MiB session limit",
                ));
            }
            count += batch.num_rows() as u64;
            staged.batches.push(batch);
        }
        Ok(count)
    }
    /// Stages an `UPDATE` (with `assign`) or `DELETE`: the rows the
    /// transaction inserted change now, the pinned target's rows at COMMIT.
    pub(super) fn stage_change(
        &mut self,
        table: TableReference,
        base: MergeBase,
        context: (String, String, String),
        change: BaseChange,
    ) -> Result<()> {
        let staged = self
            .staged
            .get_or_insert_with(|| Staged::new(table, base, context.clone()));
        if staged.context != context {
            return Err(LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                "the transaction's security context changed",
            ));
        }
        if staged.consumed.is_some() {
            return Err(changes_with_stream());
        }
        let mut batches = Vec::with_capacity(staged.batches.len());
        let mut bytes = 0usize;
        for batch in &staged.batches {
            let rows = txn_changes::apply(std::slice::from_ref(&change), batch)?.rows;
            if rows.num_rows() > 0 {
                bytes = bytes.saturating_add(rows.get_array_memory_size());
                batches.push(rows);
            }
        }
        if bytes > MAX_STAGED_BYTES {
            return Err(LakeSpaceError::new(
                ErrorCode::ResourceExhausted,
                "transaction rows exceed the 16 MiB session limit",
            ));
        }
        staged.batches = batches;
        staged.bytes = bytes;
        if change.assign.is_some() {
            staged.updated = true;
        } else {
            staged.deleted = true;
        }
        staged.changes.push(change);
        Ok(())
    }

    pub(super) fn check_target(&self, table: &TableReference, base: &MergeBase) -> Result<()> {
        if let Some(staged) = &self.staged {
            if &staged.table != table {
                return Err(LakeSpaceError::new(
                    ErrorCode::FeatureUnsupported,
                    "an explicit transaction can write to one table",
                ));
            }
            if &staged.base != base {
                return Err(conflict());
            }
        }
        Ok(())
    }
}

pub fn conflict() -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::SerializationConflict,
        "the transaction's write target changed",
    )
    .with_hint("retry the whole transaction")
}

pub fn stream_conflict() -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::SerializationConflict,
        "the stream changed or another statement claimed its range",
    )
    .with_hint("retry the whole transaction")
}

impl LakeSpaceSession {
    pub(super) fn admit_transaction_read(&self) -> Result<()> {
        if self
            .transaction
            .as_ref()
            .is_some_and(|txn| txn.state.cannot_continue())
        {
            return Err(LakeSpaceError::new(
                ErrorCode::TransactionAborted,
                "the transaction is aborted; only ROLLBACK is accepted",
            )
            .with_hint("ROLLBACK, then run the transaction again"));
        }
        Ok(())
    }

    /// Abort the open transaction if statement submission or execution is interrupted.
    pub fn active_statement(&self) -> Option<ActiveStatement> {
        self.transaction.as_ref().map(ActiveStatement::new)
    }
    pub fn transaction_read(&self) -> Option<TransactionRead> {
        self.transaction
            .as_ref()
            .map(|t| TransactionRead(t.state.invalidated.subscribe()))
    }

    fn append_store(&self) -> Result<&dyn TransactionalAppend> {
        self.table_write
            .as_ref()
            .and_then(|w| w.transactional_append())
            .ok_or_else(|| {
                LakeSpaceError::new(
                    ErrorCode::FeatureUnsupported,
                    "this database does not support transactional append",
                )
            })
    }
    pub(super) async fn commit_staged(&mut self) -> Result<()> {
        let Some(staged) = self.transaction.take().and_then(|mut t| t.staged.take()) else {
            return Ok(());
        };
        if self.refresh_context()? != staged.context {
            return Err(LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                "the transaction's security context changed",
            ));
        }
        let securable = policy::Securable::Table(staged.table.clone());
        if staged.inserted {
            self.authorize(policy::Privilege::Insert, &securable)
                .await?;
        }
        if staged.updated {
            self.authorize_row_change(&staged.table, policy::Privilege::Update, "UPDATE")
                .await?;
        }
        if staged.deleted {
            self.authorize_row_change(&staged.table, policy::Privilege::Delete, "DELETE")
                .await?;
        }
        if let Some(range) = &staged.consumed {
            self.check_stream_grant(&range.stream.name).await?;
            let source = range.stream.source.as_ref().ok_or_else(|| {
                LakeSpaceError::new(ErrorCode::StreamStale, "the stream source is unavailable")
            })?;
            let policy = self.policy.as_ref().ok_or_else(|| {
                LakeSpaceError::new(
                    ErrorCode::PermissionDenied,
                    "consuming a stream requires an access policy",
                )
            })?;
            super::policy::read_policy(policy.as_ref(), source, &staged.context.1).await?;
            let streams = self.table_ddl.as_ref().ok_or_else(|| {
                LakeSpaceError::new(
                    ErrorCode::FeatureUnsupported,
                    "this database does not keep streams",
                )
            })?;
            let current = streams.stream(&range.stream.name).await?;
            if current.as_ref() != Some(&range.stream) {
                return Err(stream_conflict());
            }
            if staged.batches.is_empty()
                && !range.stream.initial_rows
                && range.stream.offset == range.through
            {
                return Ok(());
            }
        }
        let query_id = self
            .query_id()
            .ok_or_else(|| LakeSpaceError::new(ErrorCode::Internal, "COMMIT has no query ID"))?;
        if let Some(history) = &self.query_history {
            history.resume_lineage(staged.sources);
        }
        self.append_store()?
            .commit_append(
                &staged.table,
                staged.base,
                staged.batches,
                staged.consumed,
                staged.changes,
                &query_id,
            )
            .await
    }

    /// Runs before policy injection and before historical scans recover their public names.
    pub(super) fn own_writes(&self, plan: LogicalPlan) -> Result<LogicalPlan> {
        let Some(staged) = self.transaction.as_ref().and_then(|t| t.staged.as_ref()) else {
            return Ok(plan);
        };
        if self.refresh_context()? != staged.context {
            return Err(LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                "the transaction's security context changed",
            ));
        }
        let (db, ns) = self.current();
        let store = self.append_store()?;
        let partitions = self.ctx.state().config().target_partitions();
        plan.transform_up_with_subqueries(|node| {
            let LogicalPlan::TableScan(mut scan) = node else {
                return Ok(Transformed::no(node));
            };
            let n = scan.table_name.clone().resolve(&db, &ns);
            if TableReference::full(n.catalog, n.schema, n.table) != staged.table {
                return Ok(Transformed::no(LogicalPlan::TableScan(scan)));
            }
            let pinned = store
                .pin_read(source_as_provider(&scan.source)?, &staged.base, partitions)
                .map_err(super::semantics::lakespace)?;
            let schema = pinned.schema();
            let batches = staged
                .batches
                .iter()
                .map(|b| RecordBatch::try_new(schema.clone(), b.columns().to_vec()))
                .collect::<std::result::Result<Vec<_>, _>>()?;
            let private = MemTable::try_new(schema, vec![batches])?;
            let pinned: Arc<dyn TableProvider> = if staged.changes.is_empty() {
                pinned
            } else {
                Arc::new(ChangedBase {
                    inner: pinned,
                    changes: Arc::new(staged.changes.clone()),
                })
            };
            let base = LogicalPlanBuilder::scan(
                scan.table_name.clone(),
                provider_as_source(pinned),
                None,
            )?;
            let delta = LogicalPlanBuilder::scan(
                scan.table_name.clone(),
                provider_as_source(Arc::new(private)),
                None,
            )?
            .build()?;
            let view = ViewTable::new(base.union(delta)?.build()?, None);
            scan.source = provider_as_source(Arc::new(view));
            Ok(Transformed::yes(LogicalPlan::TableScan(scan)))
        })
        .map(|t| t.data)
        .map_err(engine_error)
    }
}
