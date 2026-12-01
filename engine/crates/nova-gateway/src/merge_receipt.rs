//! Tracks a Flight MERGE from its open query record to the writer commit boundary.
use std::sync::Arc;
use std::sync::atomic::{AtomicU8, Ordering};

use nova_iceberg_write::merge::BeforeMergeCommit;
use nova_iceberg_write::txn::Coordinator as Writer;
use nova_sql::error::{CommitOutcome, ErrorCode, NovaError};
use uuid::Uuid;

use crate::coordinator::Coordinator;
use crate::queries::Outcome;

const PREPARING: u8 = 0;
const COMMITTING: u8 = 1;
const COMMITTED: u8 = 2;

#[derive(Clone, Debug, Default)]
pub(crate) struct Progress(Arc<AtomicU8>);

impl Progress {
    pub(crate) fn stopped(&self, reason: &'static str) -> Outcome {
        match self.0.load(Ordering::Acquire) {
            COMMITTING => Outcome::Interrupted(reason),
            COMMITTED => Outcome::Succeeded,
            _ => Outcome::Cancelled(reason),
        }
    }

    pub(crate) fn stop_error(&self, cancelled: NovaError) -> NovaError {
        match self.0.load(Ordering::Acquire) {
            COMMITTING => NovaError::new(
                ErrorCode::CommitOutcomeUnknown,
                "the MERGE stopped while its commit was pending",
            )
            .with_commit_outcome(CommitOutcome::Unknown)
            .with_hint(
                "check the original query with DESCRIBE QUERY before submitting another statement",
            ),
            COMMITTED => cancelled.with_commit_outcome(CommitOutcome::Committed),
            _ => cancelled,
        }
    }
}

tokio::task_local! {
    pub(crate) static STATEMENT: (Arc<Coordinator>, Uuid, Progress);
}

pub(crate) struct Receipt {
    journal: Arc<Coordinator>,
    query_id: Uuid,
    progress: Progress,
    catalog: String,
    table_uuid: String,
}

impl Receipt {
    pub(crate) fn current(catalog: &str, table_uuid: &str) -> Option<Arc<Self>> {
        STATEMENT
            .try_with(|(journal, query_id, progress)| {
                Arc::new(Self {
                    journal: journal.clone(),
                    query_id: *query_id,
                    progress: progress.clone(),
                    catalog: catalog.into(),
                    table_uuid: table_uuid.into(),
                })
            })
            .ok()
    }

    pub(crate) fn confirmed(&self) {
        self.progress.0.store(COMMITTED, Ordering::Release);
    }
}

#[async_trait::async_trait]
impl BeforeMergeCommit for Receipt {
    async fn record(&self, writer: &Writer, txn_id: &str) -> iceberg::Result<()> {
        let key = format!("merge/query/{}", self.query_id);
        if writer
            .store
            .claim_idempotency(&key, txn_id)
            .await?
            .is_some_and(|other| other != txn_id)
        {
            return Err(iceberg::Error::new(
                iceberg::ErrorKind::DataInvalid,
                "the MERGE query already has a writer intent",
            ));
        }
        self.journal
            .record_merge(self.query_id, &self.catalog, &self.table_uuid, txn_id)
            .await
            .map_err(|_| {
                iceberg::Error::new(
                    iceberg::ErrorKind::Unexpected,
                    "the MERGE receipt could not be recorded",
                )
            })?;
        // The same polled future calls the writer next. If the deadline drops it
        // before this store, the writer can never mark this intent COMMITTING.
        self.progress.0.store(COMMITTING, Ordering::Release);
        Ok(())
    }
}
