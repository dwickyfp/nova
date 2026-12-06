//! Who may act as which user, as the assertion verifier asks it
//! (IDENTITY_ASSERTION.md, step 8).
//!
//! The grants live in the policy store (metadata 0070,
//! `GRANT IMPERSONATE ON USER <user> TO ROLE <role>`) and nowhere else. A
//! sign-in cannot wait on PostgreSQL, so the gateway keeps a snapshot that a
//! background task reads again every few seconds. The snapshot answers only
//! while it is fresh: before the first read succeeds, and once the last
//! successful read is older than its limit, every impersonation is refused.

use std::collections::BTreeSet;
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};

use crate::assertion::ImpersonationGrants;
use crate::config::GatewayConfig;
use crate::policy_store::PgImpersonations;

/// How often the grants are read again.
pub const REFRESH: Duration = Duration::from_secs(5);
/// How long after the last successful read the grants still answer: a
/// revoked grant stops being honoured within this time.
pub const MAX_AGE: Duration = Duration::from_secs(30);

/// The grants the assertion verifier asks, and the task that keeps them
/// fresh. Without a policy store the snapshot is never loaded, so every
/// impersonation is refused. A bad setting fails the start.
pub fn start(
    config: &GatewayConfig,
) -> Result<(Arc<Snapshot>, Option<tokio::task::JoinHandle<()>>), String> {
    let Some(store) = &config.policy_store else {
        return Ok((Arc::new(Snapshot::new(MAX_AGE)), None));
    };
    let client = PgImpersonations::new(&store.db, &store.epoch)
        .map_err(|e| format!("policy_store: {}", e.message))?;
    let client = Arc::new(client);
    let snapshot = Arc::new(Snapshot {
        store: Some(client.clone()),
        ..Snapshot::new(MAX_AGE)
    });
    let task = snapshot.clone().refresh(client, REFRESH);
    Ok((snapshot, Some(task)))
}

/// The grants as last read, and when.
struct Loaded {
    grants: BTreeSet<(String, String)>,
    at: Instant,
}

/// The policy store's impersonation grants, as last read.
pub struct Snapshot {
    store: Option<Arc<PgImpersonations>>,
    loaded: RwLock<Option<Loaded>>,
    max_age: Duration,
}

impl Snapshot {
    /// A snapshot that answers for `max_age` after each successful read.
    pub fn new(max_age: Duration) -> Self {
        Snapshot {
            store: None,
            loaded: RwLock::new(None),
            max_age,
        }
    }

    /// Replaces the grants with `grants`, each `(role, user)`, read now.
    pub fn replace(&self, grants: Vec<(String, String)>) {
        if let Ok(mut loaded) = self.loaded.write() {
            *loaded = Some(Loaded {
                grants: grants.into_iter().collect(),
                at: Instant::now(),
            });
        }
    }

    /// Reads the store now, then every `every`. A failed read keeps the
    /// last grants until they are too old to answer.
    pub fn refresh(
        self: Arc<Self>,
        store: Arc<PgImpersonations>,
        every: Duration,
    ) -> tokio::task::JoinHandle<()> {
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(every);
            loop {
                tick.tick().await;
                match store.grants().await {
                    Ok(grants) => self.replace(grants),
                    // The error is already the SQLSTATE only.
                    Err(e) => log::warn!("impersonation grants not read: {}", e.message),
                }
            }
        })
    }
}

#[async_trait::async_trait]
impl ImpersonationGrants for Snapshot {
    async fn grants_no_impersonation(&self, roles: &[String]) -> bool {
        let Some(store) = &self.store else {
            return false;
        };
        store
            .grants()
            .await
            .is_ok_and(|grants| !grants.iter().any(|(r, _)| roles.contains(r)))
    }

    fn may_impersonate(&self, role: &str, user: &str) -> Option<bool> {
        let loaded = self.loaded.read().ok()?;
        let loaded = loaded.as_ref()?;
        if loaded.at.elapsed() > self.max_age {
            return None;
        }
        Some(loaded.grants.contains(&(role.to_owned(), user.to_owned())))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_snapshot_answers_only_what_it_read_and_only_while_fresh() {
        let snapshot = Snapshot::new(Duration::from_millis(50));
        assert_eq!(snapshot.may_impersonate("task_role", "alice"), None);
        snapshot.replace(vec![("task_role".into(), "alice".into())]);
        assert_eq!(snapshot.may_impersonate("task_role", "alice"), Some(true));
        assert_eq!(snapshot.may_impersonate("task_role", "bob"), Some(false));
        assert_eq!(snapshot.may_impersonate("other", "alice"), Some(false));
        // Names are compared as stored: no folding here.
        assert_eq!(snapshot.may_impersonate("TASK_ROLE", "alice"), Some(false));
        std::thread::sleep(Duration::from_millis(80));
        assert_eq!(snapshot.may_impersonate("task_role", "alice"), None);
        snapshot.replace(Vec::new());
        assert_eq!(snapshot.may_impersonate("task_role", "alice"), Some(false));
    }
}
