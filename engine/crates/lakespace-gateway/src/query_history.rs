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
use lakespace_sql::error::{ErrorCode, LakeSpaceError, Result};
use lakespace_sql::plan::queries::Whose;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::coordinator::Coordinator;
use crate::iceberg_source::pin_iceberg_provider;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Snapshot {
    pub id: i64,
    /// A write must also match this marker in the recorded snapshot's summary.
    pub transaction: Option<String>,
}

// Iceberg UUID -> snapshot. None means multiple snapshots of that table were read.
pub(crate) type Receipts = BTreeMap<String, Option<Snapshot>>;

tokio::task_local! {
    static RECEIPTS: RefCell<Receipts>;
}

pub(crate) fn pinned_sources() -> Result<Receipts> {
    RECEIPTS.try_with(|r| r.borrow().clone()).map_err(|_| {
        LakeSpaceError::new(
            ErrorCode::Internal,
            "the MERGE statement has no snapshot capture scope",
        )
    })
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
            let output = crate::lineage::SOURCES
                .scope(RefCell::default(), work)
                .await;
            (output, RECEIPTS.with(RefCell::take))
        })
        .await
}

#[async_trait]
impl lakespace_sql::plan::travel::QueryHistory for Coordinator {
    fn pin_reads(&self, plan: LogicalPlan, partitions: usize) -> Result<LogicalPlan> {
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
                if let Some(table) = provider.downcast_ref::<crate::iceberg_source::IcebergTable>()
                    && let Some(endpoint) = &table.lineage
                {
                    crate::lineage::read(endpoint.clone());
                }
                let Some(pinned) = pin_iceberg_provider(provider.clone(), partitions) else {
                    return Ok(Transformed::no(LogicalPlan::TableScan(scan)));
                };
                if let Some(id) = provider
                    .downcast_ref::<lakespace_iceberg::provider::LakeSpaceIcebergTableProvider>()
                    .and_then(|p| p.catalog_object_id())
                {
                    crate::lineage::read(crate::lineage::Endpoint::engine(id));
                }
                let binding = pinned.binding();
                let snapshot = Snapshot {
                    id: binding.snapshot_id,
                    transaction: None,
                };
                RECEIPTS.with(|receipts| {
                    receipts
                        .borrow_mut()
                        .entry(binding.table_uuid.clone())
                        .and_modify(|old| {
                            if old.as_ref() != Some(&snapshot) {
                                *old = None;
                            }
                        })
                        .or_insert(Some(snapshot));
                });
                scan.source = provider_as_source(Arc::new(pinned));
                Ok(Transformed::yes(LogicalPlan::TableScan(scan)))
            })
            .map_err(lakespace_sql::plan::engine_error)?;
        Ok(out.data)
    }

    fn copy_from_stage(&self, stage_id: &str) {
        crate::lineage::read(crate::lineage::Endpoint::Stage {
            object_id: stage_id.to_owned(),
        });
    }

    async fn copy_to_stage(&self, stage_id: &str) -> Result<()> {
        crate::lineage::bind(stage_id, "copy_into_stage").await
    }

    fn lineage_sources(&self) -> std::collections::BTreeSet<crate::lineage::Endpoint> {
        crate::lineage::sources()
    }

    fn resume_lineage(&self, sources: std::collections::BTreeSet<crate::lineage::Endpoint>) {
        for source in sources {
            crate::lineage::read(source);
        }
    }

    async fn at_query(
        &self,
        _table: &TableReference,
        provider: Arc<dyn TableProvider>,
        id: Uuid,
        whose: Whose<'_>,
        before: bool,
    ) -> Result<Arc<dyn TableProvider>> {
        let user = match whose {
            Whose::Everyone => None,
            Whose::User(u) => Some(u),
        };
        let iceberg = crate::iceberg_source::recorded_table(provider.as_ref())?;
        if let Some(id) = &iceberg.lineage {
            crate::lineage::read(id.clone());
        }
        let table_uuid = iceberg.table_uuid();
        let snapshot = self.snapshot(id, table_uuid, user).await?;
        iceberg.at_recorded(&snapshot, before).await
    }
}

pub(crate) fn wrote(table_uuid: String, id: i64, txn: String) {
    let _ = RECEIPTS.try_with(|receipts| {
        receipts.borrow_mut().insert(
            table_uuid,
            Some(Snapshot {
                id,
                transaction: Some(txn),
            }),
        );
    });
}

pub(crate) fn not_found() -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::ObjectNotFound,
        "no such completed query is visible to the active role",
    )
}
