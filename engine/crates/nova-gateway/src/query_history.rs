//! Snapshot receipts live and expire with the gateway query record. The
//! successful outcome publishes them in the same database update.
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::future::Future;
use std::sync::Arc;

use async_trait::async_trait;
use datafusion::catalog::TableProvider;
use datafusion::common::TableReference;
use datafusion::common::tree_node::Transformed;
use datafusion::datasource::{provider_as_source, source_as_provider};
use datafusion::logical_expr::LogicalPlan;
use nova_sql::error::{ErrorCode, NovaError, Result};
use nova_sql::plan::queries::Whose;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::coordinator::Coordinator;
use crate::iceberg_source::pinned_provider;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) enum Proof {
    Table(String),
    Transaction(String),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Snapshot {
    pub id: i64,
    pub proof: Proof,
}

// None means this query read the same table at different snapshots.
pub(crate) type Receipts = BTreeMap<String, Option<Snapshot>>;

tokio::task_local! {
    static RECEIPTS: RefCell<Receipts>;
}

pub(crate) async fn capture<T>(
    coordinator: &Arc<Coordinator>,
    work: impl Future<Output = T>,
) -> (T, Receipts) {
    if !coordinator.has_records() {
        return (work.await, Receipts::new());
    }
    RECEIPTS
        .scope(RefCell::default(), async {
            let output = work.await;
            (output, RECEIPTS.with(RefCell::take))
        })
        .await
}

#[async_trait]
impl nova_sql::plan::travel::QueryHistory for Coordinator {
    fn pin_reads(
        &self,
        plan: LogicalPlan,
        current: (&str, &str),
        partitions: usize,
    ) -> Result<LogicalPlan> {
        if RECEIPTS.try_with(|_| ()).is_err() {
            return Ok(plan);
        }
        let out = plan
            .transform_up_with_subqueries(|node| {
                let LogicalPlan::TableScan(mut scan) = node else {
                    return Ok(Transformed::no(node));
                };
                let Ok(provider) = source_as_provider(&scan.source) else {
                    return Ok(Transformed::no(LogicalPlan::TableScan(scan)));
                };
                let Some(pinned) = pinned_provider(provider, partitions) else {
                    return Ok(Transformed::no(LogicalPlan::TableScan(scan)));
                };
                let name = scan.table_name.clone().resolve(current.0, current.1);
                let name =
                    TableReference::full(name.catalog, name.schema, name.table).to_quoted_string();
                let binding = pinned.binding();
                let snapshot = Snapshot {
                    id: binding.snapshot_id,
                    proof: Proof::Table(binding.table_uuid.clone()),
                };
                RECEIPTS.with(|receipts| {
                    receipts
                        .borrow_mut()
                        .entry(name)
                        .and_modify(|old| {
                            if old.as_ref() != Some(&snapshot) {
                                *old = None;
                            }
                        })
                        .or_insert(Some(snapshot));
                });
                scan.source = provider_as_source(pinned);
                Ok(Transformed::yes(LogicalPlan::TableScan(scan)))
            })
            .map_err(nova_sql::plan::engine_error)?;
        Ok(out.data)
    }

    async fn at_query(
        &self,
        table: &TableReference,
        provider: Arc<dyn TableProvider>,
        id: Uuid,
        whose: Whose<'_>,
        before: bool,
    ) -> Result<Arc<dyn TableProvider>> {
        let user = match whose {
            Whose::Everyone => None,
            Whose::User(u) => Some(u),
        };
        let snapshot = self.snapshot(id, &table.to_quoted_string(), user).await?;
        crate::iceberg_source::at_recorded(provider, snapshot, before).await
    }
}

pub(crate) fn wrote(table: &TableReference, id: i64, txn: String) {
    let _ = RECEIPTS.try_with(|receipts| {
        receipts.borrow_mut().insert(
            table.to_quoted_string(),
            Some(Snapshot {
                id,
                proof: Proof::Transaction(txn),
            }),
        );
    });
}

pub(crate) fn not_found() -> NovaError {
    NovaError::new(
        ErrorCode::ObjectNotFound,
        "no such completed query is visible to the active role",
    )
}
