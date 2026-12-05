//! Tracks Flight writes from admission to the catalog commit boundary.
use std::sync::{Arc, Mutex};

use lakespace_iceberg_write::merge::BeforeMergeCommit;
use lakespace_iceberg_write::txn::Coordinator as Writer;
use lakespace_sql::error::{CommitOutcome, ErrorCode, LakeSpaceError};
use uuid::Uuid;

use crate::coordinator::Coordinator;
use crate::queries::Outcome;

#[derive(Debug, Default)]
enum Stage {
    #[default]
    Preparing,
    Committing(String),
    Committed,
}

#[derive(Clone, Debug, Default)]
pub(crate) struct Progress(Arc<Mutex<Stage>>);

impl Progress {
    fn stage(&self) -> std::sync::MutexGuard<'_, Stage> {
        self.0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub(crate) fn committing(&self) -> bool {
        matches!(*self.stage(), Stage::Committing(_))
    }

    pub(crate) fn stopped(&self, reason: &'static str, snapshots_captured: bool) -> Outcome {
        match &*self.stage() {
            Stage::Committing(_) => Outcome::Interrupted(reason),
            Stage::Committed if snapshots_captured => Outcome::Succeeded,
            Stage::Committed => Outcome::Interrupted(reason),
            Stage::Preparing => Outcome::Cancelled(reason),
        }
    }

    pub(crate) fn stop_error(&self, cancelled: LakeSpaceError) -> LakeSpaceError {
        match &*self.stage() {
            Stage::Committing(id) => LakeSpaceError::new(
                ErrorCode::CommitOutcomeUnknown,
                "the statement stopped while its commit was pending",
            )
            .with_commit_outcome(CommitOutcome::Unknown)
            .with_hint(format!("verify writer transaction {id} or use DESCRIBE QUERY with the original query ID before submitting another statement")),
            Stage::Committed => cancelled.with_commit_outcome(CommitOutcome::Committed),
            Stage::Preparing => cancelled,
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
    operation: &'static str,
}

impl Receipt {
    pub(crate) fn current(
        catalog: &str,
        table_uuid: &str,
    ) -> lakespace_sql::error::Result<Option<Arc<Self>>> {
        Self::for_operation(catalog, table_uuid, "merge")
    }

    pub(crate) fn for_operation(
        catalog: &str,
        table_uuid: &str,
        operation: &'static str,
    ) -> lakespace_sql::error::Result<Option<Arc<Self>>> {
        STATEMENT
            .try_with(|(journal, query_id, progress)| {
                if !journal.has_records() {
                    return Err(LakeSpaceError::new(
                        ErrorCode::FeatureUnsupported,
                        "this Flight write needs durable query records",
                    ));
                }
                Ok(Some(Arc::new(Self {
                    journal: journal.clone(),
                    query_id: *query_id,
                    progress: progress.clone(),
                    catalog: catalog.into(),
                    table_uuid: table_uuid.into(),
                    operation,
                })))
            })
            .unwrap_or(Ok(None))
    }

    pub(crate) fn confirmed(&self) {
        *self.progress.stage() = Stage::Committed;
    }
}

#[async_trait::async_trait]
impl BeforeMergeCommit for Receipt {
    async fn record(&self, writer: &Writer, txn_id: &str) -> iceberg::Result<()> {
        let key = format!("{}/query/{}", self.operation, self.query_id);
        if writer
            .store
            .claim_idempotency(&key, txn_id)
            .await?
            .is_some_and(|other| other != txn_id)
        {
            return Err(iceberg::Error::new(
                iceberg::ErrorKind::DataInvalid,
                "the query already has a writer intent",
            ));
        }
        self.journal
            .record_merge(self.query_id, &self.catalog, &self.table_uuid, txn_id)
            .await
            .map_err(|_| {
                iceberg::Error::new(
                    iceberg::ErrorKind::Unexpected,
                    "the write receipt could not be recorded",
                )
            })?;
        Ok(())
    }

    fn dispatching(&self, txn_id: &str) {
        *self.progress.stage() = Stage::Committing(txn_id.to_owned());
    }
}
