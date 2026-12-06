//! The gateway's query inspector (M6-004): `SHOW QUERIES` and `DESCRIBE
//! QUERY` read the query records ([`crate::queries`]); `CANCEL QUERY`
//! stops a statement in this gateway's sessions through the same path as
//! Flight SQL `CancelFlightInfo` ([`crate::cancel`]). Which statements a
//! caller may see or stop is decided by the LakeSpace session
//! (`lakespace_sql::plan::queries`); this only carries it out.

use std::sync::{Arc, Weak};

use async_trait::async_trait;
use lakespace_sql::error::Result;
use lakespace_sql::plan::queries::{QueryInspector, QueryRow, Whose};
use uuid::Uuid;

use crate::coordinator::Coordinator;
use crate::sessions::Sessions;

/// Serves one gateway's sessions. Holds its sessions weakly: they hold it.
#[derive(Debug)]
pub struct Inspector {
    sessions: Weak<Sessions>,
    coordinator: Arc<Coordinator>,
}

impl Inspector {
    pub fn new(sessions: &Arc<Sessions>, coordinator: Arc<Coordinator>) -> Arc<Self> {
        Arc::new(Inspector {
            sessions: Arc::downgrade(sessions),
            coordinator,
        })
    }
}

fn user<'a>(whose: Whose<'a>) -> Option<&'a str> {
    match whose {
        Whose::Everyone => None,
        Whose::User(u) => Some(u),
    }
}

#[async_trait]
impl QueryInspector for Inspector {
    async fn queries(&self, whose: Whose<'_>, limit: usize) -> Result<Vec<QueryRow>> {
        let rows = self.coordinator.records(user(whose), limit).await?;
        Ok(self.coordinator.with_live_statistics(rows))
    }

    async fn query(&self, query_id: &str) -> Result<Option<QueryRow>> {
        let Ok(id) = Uuid::parse_str(query_id) else {
            return Ok(None);
        };
        let row = self.coordinator.record(id).await?;
        Ok(row.and_then(|r| {
            self.coordinator
                .with_live_statistics(vec![r])
                .into_iter()
                .next()
        }))
    }

    async fn resolve_interrupted(
        &self,
        row: QueryRow,
        tables: &dyn lakespace_sql::plan::dml::TableWrite,
    ) -> Result<QueryRow> {
        self.coordinator.resolve_merge(row, tables).await
    }

    async fn cancel(
        &self,
        query_id: &str,
        whose: Whose<'_>,
        actor: &str,
        active_role: Option<&str>,
    ) -> Result<bool> {
        Ok(self
            .sessions
            .upgrade()
            .is_some_and(|s| s.cancel_query(query_id, user(whose), actor, active_role)))
    }
}
