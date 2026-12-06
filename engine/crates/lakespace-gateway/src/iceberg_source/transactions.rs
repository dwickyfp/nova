use super::*;
use lakespace_iceberg_write::intent::{Intent, TxnState};
use lakespace_iceberg_write::merge::BeforeMergeCommit;
use lakespace_iceberg_write::producer::{Change, WriteBase};
use lakespace_iceberg_write::txn::{Begun, EXPLICIT_APPEND};
use lakespace_sql::plan::transactions::{TransactionalAppend, conflict, stream_conflict};
use lakespace_sql::plan::txn_changes::{self, BaseChange};

fn outcome(state: Option<TxnState>) -> LakeSpaceResult<()> {
    match state {
        Some(TxnState::Committed | TxnState::Done) => Ok(()),
        Some(TxnState::Aborted) => Err(conflict()),
        _ => Err(LakeSpaceError::new(
            ErrorCode::CommitOutcomeUnknown,
            "the transaction commit is unconfirmed",
        )
        .with_commit_outcome(lakespace_sql::error::CommitOutcome::Unknown)
        .with_hint("use DESCRIBE QUERY with the COMMIT query ID before retrying")),
    }
}

// No catalog dispatch has occurred for this transaction while it claims the stream.
// An unresolved earlier writer holds the range and cannot make this COMMIT uncertain.
fn claim_error(error: LakeSpaceError) -> LakeSpaceError {
    match error.code {
        ErrorCode::CatalogConflict | ErrorCode::CommitOutcomeUnknown => stream_conflict(),
        _ => error,
    }
}

fn verified_intent(intent: Intent) -> LakeSpaceResult<()> {
    outcome(Some(intent.state))?;
    if let (Some(uuid), Some(id)) = (intent.table_uuid, intent.committed_snapshot_id) {
        crate::query_history::wrote(uuid, id, intent.txn_id);
    }
    Ok(())
}

#[async_trait]
impl TransactionalAppend for IcebergDdl {
    async fn append_target(&self, table: &TableReference) -> LakeSpaceResult<MergeTarget> {
        self.write_target(table)
            .await?
            .ok_or_else(|| not_found(table))
    }

    fn pin_read(
        &self,
        table: Arc<dyn TableProvider>,
        base: &MergeBase,
        partitions: usize,
    ) -> LakeSpaceResult<Arc<dyn TableProvider>> {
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
        consumed: Option<ConsumedStream>,
        changes: Vec<BaseChange>,
        query_id: &str,
    ) -> LakeSpaceResult<()> {
        self.bind_write_lineage(table, Some(&base.table_uuid), "commit")
            .await?;
        if !changes.is_empty() {
            if consumed.is_some() {
                return Err(LakeSpaceError::new(
                    ErrorCode::FeatureUnsupported,
                    "an explicit transaction that consumes a stream cannot also UPDATE or DELETE",
                ));
            }
            return self.commit_rewrite(table, base, batches, changes).await;
        }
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
            Begun::Existing(intent) => {
                if matches!(
                    intent.state,
                    TxnState::Done | TxnState::Committed | TxnState::Aborted
                ) && consume::finish_verified(
                    &writer.objects,
                    &intent.txn_id,
                    intent.state != TxnState::Aborted,
                )
                .await
                .is_err()
                {
                    return outcome(None);
                }
                return verified_intent(*intent);
            }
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
        let mut change = Change {
            added_data: files,
            write_base: Some(expected),
            ..Default::default()
        };
        let claimed = if let Some(range) = consumed {
            let claims = match claim_consumed(
                writer,
                table,
                &txn.base.metadata().uuid().to_string(),
                &[range],
            )
            .await
            {
                Ok(claims) => claims,
                Err(e) => {
                    let _ = c
                        .abort(&mut txn, "the staged stream range could not be claimed")
                        .await;
                    return Err(claim_error(e));
                }
            };
            record_consumption(writer, &mut txn, &claims)
                .await
                .map_err(claim_error)?;
            let (key, marker) = consume::marker(&claims);
            change.summary.insert(key, marker);
            change.operation = Some(iceberg::spec::Operation::Append);
            claims
        } else {
            Vec::new()
        };
        let observer = receipt.clone().map(|r| r as Arc<dyn BeforeMergeCommit>);
        let result = match c.commit_recorded(&mut txn, change, observer).await {
            Ok(report) => outcome(Some(report.state)).and_then(|()| committed(table, report)),
            Err(error) => match c.store.get(&txn.intent.txn_id).await {
                Ok(intent)
                    if intent.state == TxnState::Open || intent.state == TxnState::Aborted =>
                {
                    if error
                        .to_string()
                        .contains(lakespace_iceberg_write::producer::CONFLICT)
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
        if !claimed.is_empty() {
            if result.is_ok() {
                let ids: Vec<_> = claimed.iter().map(|b| b.batch_id.clone()).collect();
                if writer.objects.complete_batches(&ids).await.is_err() {
                    return outcome(None);
                }
            } else if c
                .store
                .get(&txn.intent.txn_id)
                .await
                .is_ok_and(|i| i.state == TxnState::Aborted)
            {
                consume::release(&writer.objects, &claimed).await;
            }
        }
        if result.is_ok()
            && let Some(receipt) = receipt
        {
            receipt.confirmed();
        }
        result
    }
}

impl IcebergDdl {
    /// Commits a transaction that updated or deleted rows of its pinned
    /// target, with the rows it inserted, as one snapshot. It is verified by
    /// query ID like a standalone `UPDATE` or `DELETE`.
    async fn commit_rewrite(
        &self,
        table: &TableReference,
        base: MergeBase,
        batches: Vec<RecordBatch>,
        changes: Vec<BaseChange>,
    ) -> LakeSpaceResult<()> {
        use lakespace_iceberg_write::actions::{
            NO_ROWS_MATCHED, PinnedRewrite, RowPredicate, RowRewrite, rewrite_rows_at,
        };
        let (writer, ident) = self.writer(table)?;
        let name = format!("{}.{}", ident.namespace().join("."), ident.name());
        let updates = changes.iter().any(|c| c.assign.is_some());
        let base = WriteBase {
            table_uuid: base.table_uuid,
            schema_id: base.schema_id,
            snapshot_id: base.snapshot_id,
        };
        let receipt = crate::merge_receipt::Receipt::for_operation(
            table.catalog().unwrap_or_default(),
            &base.table_uuid,
            "rewrite",
        )?;
        let (touched, rewrite) = txn_changes::commit_functions(changes);
        let failed = RowFailure::default();
        let pred: RowPredicate = {
            let failed = failed.clone();
            Arc::new(move |b| touched(b).map_err(|e| failed.keep(e)))
        };
        let rewrite: RowRewrite = {
            let failed = failed.clone();
            Arc::new(move |b| rewrite(b).map_err(|e| failed.keep(e)))
        };
        let observer = receipt.clone().map(|r| r as Arc<dyn BeforeMergeCommit>);
        let result = rewrite_rows_at(
            &writer.coordinator,
            &name,
            base,
            PinnedRewrite {
                pred,
                rewrite,
                appended: batches,
                updates,
            },
            observer,
        )
        .await;
        if let (Err(_), Some(e)) = (&result, failed.take()) {
            return Err(e);
        }
        match result {
            Ok(report) => {
                committed(table, report)?;
                if let Some(r) = receipt {
                    r.confirmed();
                }
                Ok(())
            }
            // The transaction changed and added no row.
            Err(e) if e.message() == NO_ROWS_MATCHED => Ok(()),
            Err(e) => Err(row_write_error("transaction", &e)),
        }
    }
}
