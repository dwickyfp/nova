use super::*;
use nova_iceberg_write::intent::{Intent, TxnState};
use nova_iceberg_write::merge::BeforeMergeCommit;
use nova_iceberg_write::producer::{Change, WriteBase};
use nova_iceberg_write::txn::{Begun, EXPLICIT_APPEND};
use nova_sql::plan::transactions::{TransactionalAppend, conflict};

fn outcome(state: Option<TxnState>) -> NovaResult<()> {
    match state {
        Some(TxnState::Committed | TxnState::Done) => Ok(()),
        Some(TxnState::Aborted) => Err(conflict()),
        _ => Err(NovaError::new(
            ErrorCode::CommitOutcomeUnknown,
            "the transaction commit is unconfirmed",
        )
        .with_commit_outcome(nova_sql::error::CommitOutcome::Unknown)
        .with_hint("use DESCRIBE QUERY with the COMMIT query ID before retrying")),
    }
}

fn verified_intent(intent: Intent) -> NovaResult<()> {
    outcome(Some(intent.state))?;
    if let (Some(uuid), Some(id)) = (intent.table_uuid, intent.committed_snapshot_id) {
        crate::query_history::wrote(uuid, id, intent.txn_id);
    }
    Ok(())
}

#[async_trait]
impl TransactionalAppend for IcebergDdl {
    async fn append_target(&self, table: &TableReference) -> NovaResult<MergeTarget> {
        self.write_target(table)
            .await?
            .ok_or_else(|| not_found(table))
    }

    fn pin_read(
        &self,
        table: Arc<dyn TableProvider>,
        base: &MergeBase,
        partitions: usize,
    ) -> NovaResult<Arc<dyn TableProvider>> {
        let read = pin_iceberg_provider(table, partitions).ok_or_else(conflict)?;
        let binding = read.binding();
        if binding.table_uuid != base.table_uuid || binding.schema_id != base.schema_id {
            return Err(conflict());
        }
        Ok(Arc::new(read))
    }

    async fn commit_append(
        &self,
        table: &TableReference,
        base: MergeBase,
        batches: Vec<RecordBatch>,
        query_id: &str,
    ) -> NovaResult<()> {
        let (writer, ident) = self.writer(table)?;
        let c = &writer.coordinator;
        let receipt = crate::merge_receipt::Receipt::for_operation(
            table.catalog().unwrap_or_default(),
            &base.table_uuid,
            EXPLICIT_APPEND,
        )?;
        let key = format!("{EXPLICIT_APPEND}/query/{query_id}");
        let mut txn = match c
            .begin_idempotent(&ident.to_string(), EXPLICIT_APPEND, &key)
            .await
            .map_err(|_| unavailable("begin the transaction commit"))?
        {
            Begun::New(txn) => txn,
            Begun::Existing(intent) => return verified_intent(*intent),
        };
        let expected = WriteBase {
            table_uuid: base.table_uuid,
            schema_id: base.schema_id,
            snapshot_id: base.snapshot_id,
        };
        if WriteBase::from_table(&txn.base) != expected {
            c.abort(&mut txn, "transaction target changed")
                .await
                .map_err(|_| unavailable("abort the transaction commit"))?;
            return Err(conflict());
        }
        let files = match c.write_local(&txn, "append", false, batches).await {
            Ok(files) => files,
            Err(e) => {
                let _ = c
                    .abort(&mut txn, "could not stage the transaction files")
                    .await;
                return Err(write_failed(&e));
            }
        };
        let change = Change {
            added_data: files,
            write_base: Some(expected),
            ..Default::default()
        };
        let observer = receipt.clone().map(|r| r as Arc<dyn BeforeMergeCommit>);
        let result = match c.commit_recorded(&mut txn, change, observer).await {
            Ok(report) => {
                outcome(Some(report.state))?;
                committed(table, report)
            }
            Err(error) => match c.store.get(&txn.intent.txn_id).await {
                Ok(intent)
                    if intent.state == TxnState::Open || intent.state == TxnState::Aborted =>
                {
                    if error
                        .to_string()
                        .contains(nova_iceberg_write::producer::CONFLICT)
                    {
                        Err(conflict())
                    } else {
                        Err(write_failed(&error))
                    }
                }
                Ok(intent) => verified_intent(intent),
                Err(_) => outcome(None),
            },
        };
        if result.is_ok()
            && let Some(receipt) = receipt
        {
            receipt.confirmed();
        }
        result
    }
}
