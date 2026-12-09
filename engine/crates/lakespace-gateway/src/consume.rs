//! Consuming DML on streams (grammar/pipelines.md §4, NSQL-STRM-002;
//! NOVA-CDC-002 §3): an `INSERT` that reads a stream moves the stream's
//! offset to the end of the range it read once its write is verified
//! committed, and never when the write fails or its outcome is unknown.
//!
//! 1. **Claim.** Before any row is written the statement claims one batch
//!    per stream it read ([`ObjectCatalog::claim_batches`]): the range after
//!    the offset it read through the snapshot it read up to, at the stream
//!    revision it read. One claimed batch per stream at a time, so two
//!    statements never consume the same range; a stream consumed since it
//!    was read is `LAKESPACE_CATALOG_CONFLICT`.
//! 2. **Record.** The sink transaction's ID is recorded on the batches
//!    before its commit, and the sink snapshot's summary carries the batch
//!    IDs under [`MARKER`].
//! 3. **Complete.** After a committed write each offset moves to its
//!    batch's end and the batch is DONE in one metadata transaction. A
//!    query that returns no rows completes its batches without a commit. A
//!    write that never committed releases them (ABORTED). An unknown
//!    outcome leaves them claimed and fails the statement with
//!    `LAKESPACE_COMMIT_OUTCOME_UNKNOWN`.
//! 4. **Resolve.** A batch left claimed (a crash, an unknown outcome, a
//!    lost metadata write) holds its stream until the next statement that
//!    claims the stream resolves it ([`resolve`]) from its sink
//!    transaction through the transaction coordinator: a committed write
//!    completes it, a write that never committed releases it, and an
//!    outcome that stays unknown keeps the stream held. Nothing is written
//!    again and no range is skipped. A batch whose statement may still be
//!    running (its lease has not run out and its transaction is still open
//!    or unrecorded) is left alone: `LAKESPACE_CATALOG_CONFLICT`.

use std::sync::LazyLock;
use std::time::Duration;

use lakespace_iceberg_write::intent::TxnState;
use lakespace_iceberg_write::txn::{Coordinator, EXPLICIT_APPEND};
use lakespace_sql::error::{ErrorCode, LakeSpaceError, Result};

use crate::objects::{BatchClaim, BatchState, Claimed, ObjectCatalog, StreamBatch};

/// The sink snapshot summary property that names the batches a consuming
/// commit completes (comma-separated batch IDs).
pub const MARKER: &str = "lakespace.stream-batches";

/// How long a claim holds its streams before another statement may take
/// its statement to be gone. Longer than the longest statement the
/// workload pools let run.
pub const BATCH_LEASE: Duration = Duration::from_secs(6 * 60 * 60);

/// This process, as the holder of the batches it claims.
pub static HOLDER: LazyLock<String> = LazyLock::new(|| {
    format!(
        "lakespace-gateway:{}:{}",
        std::process::id(),
        uuid::Uuid::now_v7().simple()
    )
});

/// How often a claim resolves a held batch and tries again.
const CLAIM_ATTEMPTS: usize = 4;

fn held() -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::CatalogConflict,
        "the stream is being consumed by another statement",
    )
    .with_hint("run the statement again once the other one finishes")
}

fn unresolved() -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::CommitOutcomeUnknown,
        "whether an earlier statement that consumed the stream committed is not known yet",
    )
    .with_hint("run the statement again later; the stream stays where it is until then")
}

/// Claims a batch for each of `claims` into the sink table
/// `sink_table_uuid`, resolving any batch an earlier statement left
/// claimed on those streams first.
pub async fn claim(
    objects: &ObjectCatalog,
    coordinator: &Coordinator,
    claims: &[BatchClaim],
    sink_table_uuid: &str,
    lease: Duration,
) -> Result<Vec<StreamBatch>> {
    for _ in 0..CLAIM_ATTEMPTS {
        match objects
            .claim_batches(claims, sink_table_uuid, &HOLDER, lease)
            .await?
        {
            Claimed::Batches(batches) => return Ok(batches),
            Claimed::Held(batch) => resolve(objects, coordinator, &batch).await?,
        }
    }
    Err(held())
}

/// Resolves a batch another statement left claimed, with every batch of
/// its sink transaction. `LAKESPACE_CATALOG_CONFLICT` while its statement may
/// still be running; `LAKESPACE_COMMIT_OUTCOME_UNKNOWN` while its write's
/// outcome cannot be established.
pub async fn resolve(
    objects: &ObjectCatalog,
    coordinator: &Coordinator,
    batch: &StreamBatch,
) -> Result<()> {
    let Some(txn) = &batch.sink_txn_id else {
        if !batch.lease_expired {
            return Err(held());
        }
        // Nothing can commit without a recorded transaction; a statement
        // that records one now finds the batch released and never commits.
        objects
            .release_batches(std::slice::from_ref(&batch.batch_id), true)
            .await?;
        return Ok(());
    };
    let intent = coordinator.store.get(txn).await.map_err(|e| {
        log::warn!(
            "stream batch {}: sink transaction unreadable: {e}",
            batch.batch_id
        );
        unresolved()
    })?;
    if intent.state == TxnState::Open && !batch.lease_expired {
        return Err(held());
    }
    // Recovering an OPEN transaction aborts it, so its statement (whose
    // lease ran out) can no longer commit.
    let report = if intent.operation == EXPLICIT_APPEND {
        coordinator
            .observe_append(&batch.sink_table_uuid, txn)
            .await
    } else {
        coordinator.recover(txn).await.map(Some)
    }
    .map_err(|e| {
        log::warn!(
            "stream batch {}: sink transaction not recovered: {e}",
            batch.batch_id
        );
        unresolved()
    })?
    .ok_or_else(unresolved)?;
    match report.state {
        TxnState::Done | TxnState::Committed => finish_verified(objects, txn, true).await,
        TxnState::Aborted => finish_verified(objects, txn, false).await,
        TxnState::Open | TxnState::Committing | TxnState::Unknown => Err(unresolved()),
    }
}

pub(crate) async fn finish_verified(
    objects: &ObjectCatalog,
    txn: &str,
    committed: bool,
) -> Result<()> {
    let group: Vec<String> = objects
        .batches_of_txn(txn)
        .await?
        .into_iter()
        .filter(|b| committed || b.state == BatchState::Claimed)
        .map(|b| b.batch_id)
        .collect();
    if group.is_empty() {
        return Ok(());
    }
    if committed {
        objects.complete_batches(&group).await
    } else {
        objects.release_batches(&group, false).await.map(|_| ())
    }
}

/// The summary [`MARKER`] of `batches`.
pub fn marker(batches: &[StreamBatch]) -> (String, String) {
    (
        MARKER.to_owned(),
        batches
            .iter()
            .map(|b| b.batch_id.as_str())
            .collect::<Vec<_>>()
            .join(","),
    )
}

/// Settles `batches` after their sink transaction ended in `state`: a
/// committed write completes them, a write that never committed releases
/// them, and an unknown outcome leaves them for [`resolve`]. A completed
/// write whose offsets could not be recorded also stays for [`resolve`]:
/// the write stands, and the next statement on the stream records them.
pub async fn settle(objects: &ObjectCatalog, batches: &[StreamBatch], state: TxnState) {
    let ids: Vec<String> = batches.iter().map(|b| b.batch_id.clone()).collect();
    let settled = match state {
        TxnState::Done | TxnState::Committed => objects.complete_batches(&ids).await,
        TxnState::Aborted => objects.release_batches(&ids, false).await.map(|_| ()),
        TxnState::Open | TxnState::Committing | TxnState::Unknown => Ok(()),
    };
    if let Err(e) = settled {
        log::warn!(
            "stream batches {ids:?} left for the next statement: {}",
            e.message
        );
    }
}

/// Completes `batches` of a statement that wrote no rows: nothing was
/// committed, so the range is consumed without a sink commit.
pub async fn complete_empty(objects: &ObjectCatalog, batches: &[StreamBatch]) -> Result<()> {
    let ids: Vec<String> = batches.iter().map(|b| b.batch_id.clone()).collect();
    objects.complete_batches(&ids).await
}

/// Releases `batches` of a statement that failed before its commit.
pub async fn release(objects: &ObjectCatalog, batches: &[StreamBatch]) {
    let ids: Vec<String> = batches.iter().map(|b| b.batch_id.clone()).collect();
    if let Err(e) = objects.release_batches(&ids, false).await {
        log::warn!(
            "stream batches {ids:?} left for the next statement: {}",
            e.message
        );
    }
}
