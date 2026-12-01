//! The gateway's side of object ownership (POLICY_STORE.md): the engine
//! object catalog as the reconciler reads it, and where repairs are
//! reported (an audit record and a metric each).
//!
//! [`open`] makes the policy store client from the configuration and
//! [`start`] runs the reconciler for the gateway's object catalog.

use std::sync::Arc;

use std::time::Duration;

use async_trait::async_trait;
use nova_policy::ownership::{
    CatalogObject, CatalogObjects, OwnershipStore, Reconciler, RepairSink,
};
use nova_sql::error::{NovaError, Result};

use crate::audit::AuditRecord;
use crate::config::GatewayConfig;
use crate::metrics::Metrics;
use crate::objects::ObjectCatalog;
use crate::policy_store::PgOwnership;

/// The policy store's ownership, when `policy_store` is configured. Nothing
/// connects yet; a bad setting fails the start.
pub fn open(
    config: &GatewayConfig,
) -> std::result::Result<Option<Arc<dyn OwnershipStore>>, String> {
    let Some(store) = &config.policy_store else {
        return Ok(None);
    };
    let client = PgOwnership::new(&store.db, &store.epoch)
        .map_err(|e| format!("policy_store: {}", e.message))?;
    Ok(Some(Arc::new(client)))
}

/// Starts the ownership reconciler over the configured object catalog: a
/// pass now, then every `reconcile_secs`. Without a policy store or an
/// object catalog there is nothing to reconcile. A catalog that cannot be
/// reached fails the start, as it does for DDL.
pub async fn start(
    config: &GatewayConfig,
    store: Option<Arc<dyn OwnershipStore>>,
    metrics: Arc<Metrics>,
) -> std::result::Result<Option<tokio::task::JoinHandle<()>>, String> {
    let (Some(settings), Some(store)) = (&config.policy_store, store) else {
        return Ok(None);
    };
    // GatewayConfig::check allows one object catalog with a policy store.
    let Some(db) = config
        .databases
        .iter()
        .find_map(|d| d.iceberg.engine_db.as_deref())
    else {
        return Ok(None);
    };
    let catalog = ObjectCatalog::connect(db)
        .await
        .map_err(|_| "the object catalog cannot be reached for ownership".to_owned())?;
    let reconciler = Reconciler::new(
        store,
        Arc::new(catalog),
        Arc::new(AuditedRepairs::new(metrics)),
    );
    Ok(Some(
        Arc::new(reconciler).spawn(Duration::from_secs(settings.reconcile_secs)),
    ))
}

#[async_trait]
impl CatalogObjects for ObjectCatalog {
    async fn scan(&self, after: Option<&str>, limit: i64) -> Result<Vec<CatalogObject>> {
        Ok(ObjectCatalog::scan(self, after, limit)
            .await?
            .into_iter()
            .map(|o| CatalogObject {
                id: o.id,
                owner_role: o.owner_role,
            })
            .collect())
    }

    async fn missing(&self, ids: &[String]) -> Result<Vec<String>> {
        ObjectCatalog::missing(self, ids).await
    }
}

/// Reports each reconciler repair as an `ownership_repair` audit record
/// and in `nova_gateway_ownership_repairs_total`.
pub struct AuditedRepairs {
    metrics: Arc<Metrics>,
}

impl AuditedRepairs {
    pub fn new(metrics: Arc<Metrics>) -> Self {
        AuditedRepairs { metrics }
    }
}

impl RepairSink for AuditedRepairs {
    fn granted(&self, object: &str, role: &str) {
        self.metrics.ownership_repair("granted");
        AuditRecord {
            event: "ownership_repair",
            outcome: "granted",
            role: Some(role),
            object: Some(object),
            ..AuditRecord::default()
        }
        .emit();
    }

    fn retired(&self, object: &str) {
        self.metrics.ownership_repair("retired");
        AuditRecord {
            event: "ownership_repair",
            outcome: "retired",
            object: Some(object),
            ..AuditRecord::default()
        }
        .emit();
    }

    fn failed(&self, error: &NovaError) {
        self.metrics.ownership_repair("failed");
        // The code only: a message may name storage locations.
        AuditRecord {
            event: "ownership_repair",
            outcome: "failed",
            code: Some(error.code.as_str()),
            ..AuditRecord::default()
        }
        .emit();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use nova_sql::error::ErrorCode;

    #[test]
    fn every_repair_is_counted_by_action() {
        let metrics = Arc::new(Metrics::default());
        let sink = AuditedRepairs::new(metrics.clone());
        sink.granted("0190a0b1-0000-7000-8000-000000000001", "ANALYST");
        sink.retired("0190a0b1-0000-7000-8000-000000000002");
        sink.failed(&NovaError::new(ErrorCode::Internal, "store down"));
        let text = metrics.render(0);
        for action in ["granted", "retired", "failed"] {
            let line = format!("nova_gateway_ownership_repairs_total{{action=\"{action}\"}} 1");
            assert!(text.lines().any(|l| l == line), "missing {line}");
        }
    }
}
