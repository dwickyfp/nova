//! The gateway's side of object ownership (POLICY_STORE.md): the engine
//! object catalog as the reconciler reads it, and where repairs are
//! reported (an audit record and a metric each).
//!
//! The policy store client, the `CREATE` path's grant and starting the
//! reconciler with the gateway follow once migration 0066 is installed.

use std::sync::Arc;

use async_trait::async_trait;
use nova_policy::ownership::{CatalogObject, CatalogObjects, RepairSink};
use nova_sql::error::{NovaError, Result};

use crate::audit::AuditRecord;
use crate::metrics::Metrics;
use crate::objects::ObjectCatalog;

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
