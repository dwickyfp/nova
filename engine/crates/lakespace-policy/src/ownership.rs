//! Object ownership in the policy store (POLICY_STORE.md): who owns each
//! engine object, by the object catalog's object ID.
//!
//! The object catalog and the policy store are separate databases, so a
//! `CREATE` records the creating role in the catalog first (the intent) and
//! then grants ownership here ([`grant_on_create`]). If that grant fails,
//! the statement still succeeds with [`PENDING_WARNING`]. The object has no
//! owner until then, so only administrators may change it.
//!
//! The [`Reconciler`] makes the store follow the catalog:
//!
//! - every catalog object with a recorded owner that the store has no owner
//!   for gets one ([`Source::Reconcile`]);
//! - every owner whose object the catalog no longer has is retired.
//!
//! [`OwnershipStore::grant_if_unowned`] grants only to an object without an
//! owner, so neither a retry nor the reconciler ever overrides a later
//! `GRANT OWNERSHIP`.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use lakespace_sql::error::{ErrorCode, LakeSpaceError, Result};
use lakespace_sql::plan::policy::Actor;

/// The warning a `CREATE` leaves when its ownership grant failed.
pub const PENDING_WARNING: &str = "ownership pending; reconciler will apply it";

/// Why ownership is granted.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Source {
    /// The object's `CREATE`.
    Create,
    /// A repair: the catalog records an owner the store did not have.
    Reconcile,
}

impl Source {
    pub fn as_str(self) -> &'static str {
        match self {
            Source::Create => "create",
            Source::Reconcile => "reconcile",
        }
    }
}

/// What [`OwnershipStore::grant_if_unowned`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Granted {
    Granted,
    /// The object already had an owner; nothing changed.
    AlreadyOwned,
}

/// The policy store's ownership (migration 0066).
#[async_trait]
pub trait OwnershipStore: Send + Sync {
    /// Grants `role` ownership of `object` if it has no owner.
    async fn grant_if_unowned(&self, object: &str, role: &str, source: Source) -> Result<Granted>;

    /// The owners of those of `objects` that have one, as `(object, role)`.
    async fn owners(&self, objects: &[String]) -> Result<Vec<(String, String)>>;

    /// Owned objects after `after` in object ID order, at most `limit`.
    async fn owned(&self, after: Option<&str>, limit: usize) -> Result<Vec<String>>;

    /// Removes the owners of `objects`, and any privilege grants on them;
    /// returns the objects that had an owner.
    async fn retire(&self, objects: &[String]) -> Result<Vec<String>>;

    /// The store revision; it changes with every ownership change.
    async fn revision(&self) -> Result<i64>;

    /// `GRANT OWNERSHIP`: makes `role` the owner of the owned `object`, as
    /// `actor`, whom the store checks again (an administrator role or the
    /// current owner). With `drop_grants` (`DROP CURRENT GRANTS`) the
    /// privileges granted on `object` are removed in the same transaction.
    /// An object without an owner is refused.
    async fn transfer(
        &self,
        object: &str,
        role: &str,
        actor: &Actor,
        drop_grants: bool,
    ) -> Result<()> {
        let _ = (object, role, actor, drop_grants);
        Err(LakeSpaceError::new(
            ErrorCode::FeatureUnsupported,
            "this ownership store does not transfer ownership",
        ))
    }
}

/// An object as the object catalog has it, live or dropped.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CatalogObject {
    pub id: String,
    /// The role that created it; `None` when LakeSpace did not see its creation.
    pub owner_role: Option<String>,
}

/// The engine object catalog, as the reconciler reads it.
#[async_trait]
pub trait CatalogObjects: Send + Sync {
    /// Objects after `after` in object ID order, live and dropped, at most
    /// `limit`.
    async fn scan(&self, after: Option<&str>, limit: i64) -> Result<Vec<CatalogObject>>;

    /// Those of `ids` the catalog has no object for.
    async fn missing(&self, ids: &[String]) -> Result<Vec<String>>;

    /// Refreshes a writable catalog's display and run role from the authority.
    async fn refresh_owner(&self, _id: &str, _store: &dyn OwnershipStore) -> Result<()> {
        Ok(())
    }
}

/// What a `CREATE` did about the new object's owner.
#[derive(Debug, Clone, PartialEq)]
pub enum CreateOwnership {
    Granted,
    /// The object already had an owner (a retried `CREATE`).
    AlreadyOwned,
    /// The grant failed; the statement leaves [`PENDING_WARNING`] and the
    /// reconciler grants it later.
    Pending(LakeSpaceError),
}

/// Grants the creating role ownership of a new object. A failure does not
/// fail the `CREATE`: the object exists and has no owner, which only
/// administrators can act on, until the reconciler grants it.
pub async fn grant_on_create(
    store: &dyn OwnershipStore,
    object: &str,
    role: &str,
) -> CreateOwnership {
    match store.grant_if_unowned(object, role, Source::Create).await {
        Ok(Granted::Granted) => CreateOwnership::Granted,
        Ok(Granted::AlreadyOwned) => CreateOwnership::AlreadyOwned,
        Err(e) => CreateOwnership::Pending(e),
    }
}

/// Where the reconciler reports each repair: audit and metrics.
pub trait RepairSink: Send + Sync {
    /// `role` was granted ownership of `object` from the catalog record.
    fn granted(&self, object: &str, role: &str);
    /// `object` is gone from the catalog; its owner was removed.
    fn retired(&self, object: &str);
    /// A reconciler pass failed; the next one tries again.
    fn failed(&self, error: &LakeSpaceError);
    /// A reconciler pass completed.
    fn passed(&self) {}
}

/// What one reconciler pass repaired.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Report {
    pub granted: usize,
    pub retired: usize,
}

/// Makes the policy store's owners follow the object catalog.
pub struct Reconciler {
    store: Arc<dyn OwnershipStore>,
    catalog: Arc<dyn CatalogObjects>,
    sink: Arc<dyn RepairSink>,
    page: i64,
}

impl Reconciler {
    /// Objects read per catalog scan and per store page.
    pub const PAGE: i64 = 500;

    pub fn new(
        store: Arc<dyn OwnershipStore>,
        catalog: Arc<dyn CatalogObjects>,
        sink: Arc<dyn RepairSink>,
    ) -> Self {
        Reconciler {
            store,
            catalog,
            sink,
            page: Self::PAGE,
        }
    }

    /// The same reconciler reading `page` objects at a time.
    pub fn with_page(mut self, page: i64) -> Self {
        self.page = page.clamp(1, 10_000);
        self
    }

    /// One pass: grants the owners the store lacks, then retires the owners
    /// of objects the catalog no longer has.
    pub async fn run_once(&self) -> Result<Report> {
        let mut report = Report::default();
        let mut after: Option<String> = None;
        loop {
            let objects = self.catalog.scan(after.as_deref(), self.page).await?;
            let Some(last) = objects.last() else { break };
            after = Some(last.id.clone());
            let ids: Vec<String> = objects.iter().map(|o| o.id.clone()).collect();
            let owned: BTreeMap<_, _> = self.store.owners(&ids).await?.into_iter().collect();
            for object in &objects {
                let id = object.id.as_str();
                if let Some(authority) = owned.get(id) {
                    if object.owner_role.as_ref() != Some(authority) {
                        self.catalog.refresh_owner(id, self.store.as_ref()).await?;
                    }
                    continue;
                }
                let Some(role) = object.owner_role.as_deref() else {
                    continue;
                };
                if self
                    .store
                    .grant_if_unowned(id, role, Source::Reconcile)
                    .await?
                    == Granted::Granted
                {
                    self.sink.granted(id, role);
                    report.granted += 1;
                }
            }
            if (objects.len() as i64) < self.page {
                break;
            }
        }
        let page = usize::try_from(self.page).unwrap_or(1);
        let mut after: Option<String> = None;
        loop {
            let owned = self.store.owned(after.as_deref(), page).await?;
            let Some(last) = owned.last() else { break };
            after = Some(last.clone());
            let gone = self.catalog.missing(&owned).await?;
            if !gone.is_empty() {
                for id in self.store.retire(&gone).await? {
                    self.sink.retired(&id);
                    report.retired += 1;
                }
            }
            if owned.len() < page {
                break;
            }
        }
        Ok(report)
    }

    /// Runs a pass now and then every `every`, until the task is aborted. A
    /// failed pass is reported and retried at the next tick.
    pub fn spawn(self: Arc<Self>, every: Duration) -> tokio::task::JoinHandle<()> {
        tokio::spawn(async move {
            let mut ticks = tokio::time::interval(every);
            ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                ticks.tick().await;
                match self.run_once().await {
                    Ok(_) => self.sink.passed(),
                    Err(e) => self.sink.failed(&e),
                }
            }
        })
    }
}

/// The ownership store in memory, for tests and for a gateway without a
/// policy database.
#[derive(Debug, Default)]
pub struct MemoryOwnership {
    state: Mutex<MemoryState>,
}

#[derive(Debug)]
struct MemoryState {
    revision: i64,
    owners: BTreeMap<String, (String, Source)>,
}

impl Default for MemoryState {
    fn default() -> Self {
        MemoryState {
            revision: 1,
            owners: BTreeMap::new(),
        }
    }
}

impl MemoryOwnership {
    fn state(&self) -> Result<std::sync::MutexGuard<'_, MemoryState>> {
        self.state.lock().map_err(|_| {
            LakeSpaceError::new(ErrorCode::Internal, "the ownership store is unusable")
        })
    }

    /// The owner of `object` and why, if it has one.
    pub fn owner(&self, object: &str) -> Option<(String, Source)> {
        self.state().ok()?.owners.get(object).cloned()
    }
}

#[async_trait]
impl OwnershipStore for MemoryOwnership {
    async fn grant_if_unowned(&self, object: &str, role: &str, source: Source) -> Result<Granted> {
        let mut state = self.state()?;
        if state.owners.contains_key(object) {
            return Ok(Granted::AlreadyOwned);
        }
        state
            .owners
            .insert(object.to_owned(), (role.to_owned(), source));
        state.revision += 1;
        Ok(Granted::Granted)
    }

    async fn owners(&self, objects: &[String]) -> Result<Vec<(String, String)>> {
        let state = self.state()?;
        Ok(objects
            .iter()
            .filter_map(|id| Some((id.clone(), state.owners.get(id)?.0.clone())))
            .collect())
    }

    async fn owned(&self, after: Option<&str>, limit: usize) -> Result<Vec<String>> {
        let state = self.state()?;
        Ok(state
            .owners
            .keys()
            .filter(|id| after.is_none_or(|a| id.as_str() > a))
            .take(limit)
            .cloned()
            .collect())
    }

    async fn retire(&self, objects: &[String]) -> Result<Vec<String>> {
        let mut state = self.state()?;
        let retired: Vec<String> = objects
            .iter()
            .filter(|id| state.owners.contains_key(id.as_str()))
            .cloned()
            .collect();
        for id in &retired {
            state.owners.remove(id);
        }
        if !retired.is_empty() {
            state.revision += 1;
        }
        Ok(retired)
    }

    async fn revision(&self) -> Result<i64> {
        Ok(self.state()?.revision)
    }
}
