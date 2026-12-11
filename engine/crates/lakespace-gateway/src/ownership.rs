//! The gateway's side of object ownership (POLICY_STORE.md): the engine
//! object catalog as the reconciler reads it, and where repairs are
//! reported (an audit record and a metric each).
//!
//! [`open`] makes the policy store client from the configuration and
//! [`start`] runs the reconciler for the gateway's object catalog.

use std::sync::Arc;

use std::time::Duration;

use async_trait::async_trait;
use lakespace_policy::ownership::{
    CatalogObject, CatalogObjects, OwnershipStore, Reconciler, RepairSink,
};
use lakespace_sql::error::{ErrorCode, LakeSpaceError, Result};
use lakespace_sql::plan::policy::{
    Actor, GrantLookup, OwnerLookup, PolicyProvider, Privilege, Securable, TablePolicy,
};

use crate::assertion::ImpersonationGrants;

use crate::audit::AuditRecord;
use crate::config::GatewayConfig;
use crate::metrics::Metrics;
use crate::objects::{Change, Kind, Object, ObjectCatalog};
use crate::policy_store::PgOwnership;
use lakespace_sql::ast::ObjectKind;
use lakespace_sql::plan::tasks::TaskChange;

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
    coordinator: Arc<crate::coordinator::Coordinator>,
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
        Arc::new(AuditedRepairs::new(metrics).with_readiness(coordinator)),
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

    async fn refresh_owner(&self, id: &str, store: &dyn OwnershipStore) -> Result<()> {
        let Some(record) = self.by_id(id).await?.filter(|r| r.dropped_at.is_none()) else {
            return Ok(());
        };
        // Read the authority after the catalog revision. A concurrent publication
        // invalidates this revision and the next pass reads both owners again.
        if let Some((_, role)) = store
            .owners(std::slice::from_ref(&record.id))
            .await?
            .into_iter()
            .find(|(key, _)| key == id)
            && record.owner_role.as_ref() != Some(&role)
        {
            publish_owner(self, &record, &role).await?;
        }
        Ok(())
    }

    async fn missing(&self, ids: &[String]) -> Result<Vec<String>> {
        ObjectCatalog::missing(self, ids).await
    }
}

/// Owners from the policy store, by the object catalog's live object of
/// each name: resolved again for every statement, so a dropped or replaced
/// object's owner never passes to the object that now has its name.
pub struct StoreOwners {
    catalog: Arc<dyn LiveObjects>,
    store: Arc<dyn OwnershipStore>,
}

/// A live catalog object by name: `kind` is the store's kind name; `name` is
/// `None` for a schema.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Named {
    pub kind: &'static str,
    pub database: String,
    pub schema: String,
    pub name: Option<String>,
}

/// The object catalog's live object of a name, by its object ID.
#[async_trait]
pub trait LiveObjects: Send + Sync {
    /// The object ID of the live `object`; `None` when there is none, or
    /// for a database, which is not a catalog object.
    async fn live(&self, object: &Securable) -> Result<Option<String>>;

    async fn in_database(&self, _id: &str, _database: &str) -> Result<bool> {
        Ok(false)
    }

    /// Whether the live object `id` is a view.
    async fn is_view(&self, _id: &str) -> Result<bool> {
        Ok(false)
    }

    /// Whether the live object `id` is a stream.
    async fn is_stream(&self, _id: &str) -> Result<bool> {
        Ok(false)
    }

    /// The live object with `id`, by name; `None` when there is none (a
    /// dropped or unknown object).
    async fn named(&self, _id: &str) -> Result<Option<Named>> {
        Ok(None)
    }

    fn writable_catalog(&self) -> Option<&ObjectCatalog> {
        None
    }
}

#[async_trait]
impl LiveObjects for ObjectCatalog {
    async fn in_database(&self, id: &str, database: &str) -> Result<bool> {
        Ok(self
            .by_id(id)
            .await?
            .is_some_and(|object| object.name.database == database))
    }

    fn writable_catalog(&self) -> Option<&ObjectCatalog> {
        Some(self)
    }

    async fn is_view(&self, id: &str) -> Result<bool> {
        Ok(self
            .by_id(id)
            .await?
            .is_some_and(|object| object.kind == crate::objects::Kind::View))
    }

    async fn is_stream(&self, id: &str) -> Result<bool> {
        Ok(self
            .by_id(id)
            .await?
            .is_some_and(|object| object.kind == crate::objects::Kind::Stream))
    }

    async fn named(&self, id: &str) -> Result<Option<Named>> {
        Ok(self
            .by_id(id)
            .await?
            .filter(|o| o.dropped_at.is_none())
            .map(|o| Named {
                kind: o.kind.as_str(),
                name: (o.kind != crate::objects::Kind::Schema).then(|| o.name.name.clone()),
                database: o.name.database,
                schema: o.name.schema,
            }))
    }

    async fn live(&self, object: &Securable) -> Result<Option<String>> {
        let live = self.ownership_record(object).await?;
        Ok(live
            .filter(|o| match o.kind {
                crate::objects::Kind::Task => matches!(object, Securable::Task(_)),
                crate::objects::Kind::DynamicTable => matches!(object, Securable::DynamicTable(_)),
                crate::objects::Kind::Stage => matches!(object, Securable::Stage(_)),
                crate::objects::Kind::Pipe => matches!(object, Securable::Pipe(_)),
                crate::objects::Kind::Function => matches!(object, Securable::Function(_)),
                _ => !matches!(
                    object,
                    Securable::Task(_)
                        | Securable::Pipe(_)
                        | Securable::DynamicTable(_)
                        | Securable::Stage(_)
                        | Securable::Function(_)
                ),
            })
            .map(|o| o.id))
    }
}

impl ObjectCatalog {
    async fn ownership_record(&self, object: &Securable) -> Result<Option<Object>> {
        match object {
            // Not catalog objects: a connection's owner is the role its
            // row records.
            Securable::Database(_) | Securable::Account | Securable::Connection(_) => Ok(None),
            Securable::Schema { database, schema } => self.schema(database, schema).await,
            Securable::Table(t)
            | Securable::Task(t)
            | Securable::Pipe(t)
            | Securable::DynamicTable(t)
            | Securable::Stage(t)
            | Securable::Function(t) => {
                let (Some(database), Some(schema)) = (t.catalog(), t.schema()) else {
                    return Ok(None);
                };
                self.get(&crate::objects::ObjectName::new(
                    database,
                    schema,
                    t.table(),
                ))
                .await
            }
        }
    }
}

impl std::fmt::Debug for StoreOwners {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StoreOwners").finish_non_exhaustive()
    }
}

impl StoreOwners {
    pub fn new(catalog: Arc<dyn LiveObjects>, store: Arc<dyn OwnershipStore>) -> Self {
        StoreOwners { catalog, store }
    }
}

#[async_trait]
impl OwnerLookup for StoreOwners {
    async fn only_owns_in(&self, roles: &[String], database: &str) -> Result<bool> {
        let revision = self.store.revision().await?;
        let mut after = None;
        loop {
            let ids = self.store.owned(after.as_deref(), 256).await?;
            if ids.is_empty() {
                break;
            }
            for (id, role) in self.store.owners(&ids).await? {
                if roles.contains(&role) && !self.catalog.in_database(&id, database).await? {
                    return Ok(false);
                }
            }
            after = ids.last().cloned();
        }
        Ok(revision == self.store.revision().await?)
    }

    async fn owner(&self, object: &Securable) -> Result<Option<String>> {
        let Some(id) = self.catalog.live(object).await? else {
            return Ok(None);
        };
        Ok(self
            .store
            .owners(std::slice::from_ref(&id))
            .await?
            .into_iter()
            .find(|(owned, _)| *owned == id)
            .map(|(_, role)| role))
    }

    async fn transfer(
        &self,
        object: &Securable,
        role: &str,
        actor: &Actor,
        drop_grants: bool,
    ) -> Result<()> {
        let Some(id) = self.catalog.live(object).await? else {
            return Err(LakeSpaceError::new(
                ErrorCode::ObjectNotFound,
                format!("{object} does not exist"),
            ));
        };
        self.store.transfer(&id, role, actor, drop_grants).await
    }

    async fn transfer_catalog_object(
        &self,
        kind: ObjectKind,
        object: &Securable,
        role: &str,
        actor: &Actor,
        drop_grants: bool,
    ) -> Result<()> {
        let catalog = self.catalog.writable_catalog().ok_or_else(|| {
            LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                "ownership transfer needs a writable catalog",
            )
        })?;
        let missing = || {
            LakeSpaceError::new(
                ErrorCode::ObjectNotFound,
                format!("{kind} {object} does not exist"),
            )
        };
        let record = catalog
            .ownership_record(object)
            .await?
            .filter(|r| matches_kind(r.kind, kind))
            .ok_or_else(missing)?;
        self.store
            .transfer(&record.id, role, actor, drop_grants)
            .await?;
        publish_owner(catalog, &record, role).await
    }
}

async fn publish_owner(catalog: &ObjectCatalog, record: &Object, role: &str) -> Result<()> {
    if matches!(record.kind, Kind::Task | Kind::Pipe) {
        catalog
            .alter_task(record, &TaskChange::Owner(role.to_owned()))
            .await
    } else {
        catalog
            .update(
                &record.id,
                record.revision,
                &Change {
                    owner_role: Some(role.to_owned()),
                    ..Change::default()
                },
            )
            .await
            .map(|_| ())
    }
}

fn matches_kind(record: Kind, requested: ObjectKind) -> bool {
    matches!(
        (record, requested),
        (Kind::Schema, ObjectKind::Schema)
            | (Kind::Table, ObjectKind::Table)
            | (Kind::View, ObjectKind::View)
            | (Kind::Stream, ObjectKind::Stream)
            | (Kind::Stage, ObjectKind::Stage)
            | (Kind::Task, ObjectKind::Task)
            | (Kind::DynamicTable, ObjectKind::DynamicTable)
            | (Kind::Function, ObjectKind::Function)
            | (Kind::Pipe, ObjectKind::Pipe)
    )
}

/// A policy provider whose answers stand, with the policy store's owners
/// ([`PolicyProvider::owners`]) and privileges ([`PolicyProvider::grants`])
/// added.
struct WithOwners {
    inner: Arc<dyn PolicyProvider>,
    owners: Arc<dyn OwnerLookup>,
    grants: Option<Arc<crate::store_grants::StoreGrants>>,
    impersonations: Arc<dyn ImpersonationGrants>,
    /// The store is the only source of grants (no governance script): a
    /// read the store grants, or the owner's read, is the table itself with
    /// the store's row access and masking policies. Without it, `inner`
    /// answers those reads, and a provider that does not know them refuses.
    store_only: bool,
}

impl std::fmt::Debug for WithOwners {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WithOwners")
            .field("inner", &self.inner)
            .field("owners", &self.owners)
            .finish_non_exhaustive()
    }
}

impl WithOwners {
    /// `allowed` (the read the provider allows, with the governance
    /// script's policies on `table`) with the policy store's row access and
    /// masking policies on it added. The store's snapshot must be fresh: a
    /// read cannot know whether a mask applies without it. A table governed
    /// by both is refused rather than combined.
    fn with_store_policies(
        &self,
        table: &datafusion::common::TableReference,
        role: &str,
        allowed: Result<TablePolicy>,
    ) -> Result<TablePolicy> {
        let mut policy = allowed?;
        let Some(grants) = &self.grants else {
            return Ok(policy);
        };
        let Some(name) = lakespace_policy::provider::full_name(table) else {
            return Ok(policy);
        };
        let store = grants.current().ok_or_else(|| {
            LakeSpaceError::new(
                ErrorCode::StorageUnavailable,
                "the row access and masking policies of the policy store are not loaded",
            )
        })?;
        let Some(stored) = store.data_policies().on(&name, role)? else {
            return Ok(policy);
        };
        merge_policies(&mut policy, stored, table)?;
        Ok(policy)
    }
}

/// Adds `stored` to `policy`. A row filter or a column mask from both
/// sources is refused (`LAKESPACE_PERMISSION_DENIED`): a table's policies
/// move from the governance script to the store, not into both.
fn merge_policies(
    policy: &mut TablePolicy,
    stored: TablePolicy,
    table: &datafusion::common::TableReference,
) -> Result<()> {
    let both = || {
        LakeSpaceError::new(
            ErrorCode::PermissionDenied,
            format!(
                "table {table} has policies in both the governance script and the policy store"
            ),
        )
        .with_hint("ask an administrator to keep the table's policies in one place")
    };
    if let Some(filter) = stored.row_filter {
        if policy.row_filter.is_some() {
            return Err(both());
        }
        policy.row_filter = Some(filter);
    }
    for (column, mask) in stored.column_masks {
        if policy.column_masks.iter().any(|(c, _)| *c == column) {
            return Err(both());
        }
        policy.column_masks.push((column, mask));
    }
    for bound in stored.bound {
        if !policy.bound.contains(&bound) {
            policy.bound.push(bound);
        }
    }
    Ok(())
}

impl PolicyProvider for WithOwners {
    fn table_policy(
        &self,
        table: &datafusion::common::TableReference,
        role: &str,
    ) -> Result<TablePolicy> {
        self.with_store_policies(table, role, self.inner.table_policy(table, role))
    }

    fn dynamic_table_policy(
        &self,
        table: &datafusion::common::TableReference,
        role: &str,
    ) -> Result<TablePolicy> {
        self.with_store_policies(table, role, self.inner.dynamic_table_policy(table, role))
    }

    /// The planner asks only for a table the store names `role` the owner
    /// of; with the store as the only source of grants it has also checked
    /// `USAGE` there ([`GrantLookup::owner_may_read`]).
    fn owner_table_policy(
        &self,
        table: &datafusion::common::TableReference,
        role: &str,
    ) -> Result<TablePolicy> {
        let allowed = if self.store_only {
            Ok(TablePolicy::default())
        } else {
            self.inner.owner_table_policy(table, role)
        };
        self.with_store_policies(table, role, allowed)
    }

    /// The planner asks only after the store answered that `role` holds
    /// `SELECT` on the table, with `USAGE` on its database and schema.
    fn granted_table_policy(
        &self,
        table: &datafusion::common::TableReference,
        role: &str,
    ) -> Result<TablePolicy> {
        let allowed = if self.store_only {
            Ok(TablePolicy::default())
        } else {
            self.inner.granted_table_policy(table, role)
        };
        self.with_store_policies(table, role, allowed)
    }

    /// The policy's answer, or the user store's grants as last read (W5 R2).
    /// When the policy refuses and the store's grants are too old to
    /// answer, the activation fails rather than refuse or allow.
    fn may_activate(&self, user: &str, role: &str) -> Result<bool> {
        if self.inner.may_activate(user, role)? {
            return Ok(true);
        }
        let Some(grants) = &self.grants else {
            return Ok(false);
        };
        grants
            .current()
            .map(|store| store.may_activate(user, role))
            .ok_or_else(|| {
                LakeSpaceError::new(
                    ErrorCode::StorageUnavailable,
                    "the role grants of the policy store are not loaded",
                )
            })
    }

    fn sandbox_roles(&self, role: &str, database: &str) -> Result<Option<Vec<String>>> {
        self.inner.sandbox_roles(role, database)
    }

    fn revision(&self) -> Result<String> {
        self.inner.revision()
    }

    fn may(&self, role: &str, privilege: Privilege, object: &Securable) -> Result<bool> {
        self.inner.may(role, privilege, object)
    }

    fn owners(&self) -> Option<Arc<dyn OwnerLookup>> {
        Some(self.owners.clone())
    }

    fn grants(&self) -> Option<Arc<dyn GrantLookup>> {
        self.grants.clone().map(|g| g as Arc<dyn GrantLookup>)
    }

    /// From the policy store's grants as last read: grants that are too old
    /// to answer fail the statement rather than refuse or allow.
    fn may_impersonate(&self, role: &str, user: &str) -> Result<bool> {
        self.impersonations
            .may_impersonate(role, user)
            .ok_or_else(|| {
                LakeSpaceError::new(
                    ErrorCode::StorageUnavailable,
                    "the impersonation grants of the policy store are not loaded",
                )
            })
    }

    fn bound_columns(&self, table: &datafusion::common::TableReference) -> Result<Vec<String>> {
        self.inner.bound_columns(table)
    }
}

/// `provider` with the policy store's owners, over the configured object
/// catalog, and the store's privileges with the task that reads them again
/// ([`crate::store_grants`]). Without an object catalog no object has a
/// recorded owner or grant, so the provider stands as it is. A catalog that
/// cannot be reached, or a bad store setting, fails the start.
pub async fn with_store_owners(
    provider: Arc<dyn PolicyProvider>,
    store: Arc<dyn OwnershipStore>,
    impersonations: Arc<dyn ImpersonationGrants>,
    config: &GatewayConfig,
    schemas: Arc<dyn crate::store_grants::PolicySchemas>,
) -> std::result::Result<StoreBacked, String> {
    // GatewayConfig::check allows one object catalog with a policy store.
    let (Some(db), Some(settings)) = (
        config
            .databases
            .iter()
            .find_map(|d| d.iceberg.engine_db.as_deref()),
        &config.policy_store,
    ) else {
        return Ok(StoreBacked {
            provider,
            grants: None,
            refresh: None,
        });
    };
    let catalog: Arc<dyn LiveObjects> = Arc::new(
        ObjectCatalog::connect(db)
            .await
            .map_err(|_| "the object catalog cannot be reached for ownership".to_owned())?,
    );
    let reader = Arc::new(
        crate::policy_store::PgPrivileges::new(&settings.db, &settings.epoch)
            .map_err(|e| format!("policy_store: {}", e.message))?,
    );
    // The same store records GRANT and REVOKE as the signed-in user (0078).
    // Without a governance script it is the only source of grants
    // (GatewayConfig::check refuses static grants beside it).
    let store_only = config.governance.is_none();
    let mut grants =
        crate::store_grants::StoreGrants::new(catalog.clone(), crate::store_grants::MAX_AGE)
            .with_writer(reader.clone())
            .with_schemas(schemas);
    if store_only {
        grants = grants.store_only();
    }
    let grants = Arc::new(grants);
    // The users and grants are read before the gateway serves, so a caller's
    // first statement is not refused for a snapshot not read yet. A read that
    // still fails (a store changing under it) is left to the refresh.
    for attempt in 1..=5 {
        match reader.read().await {
            Ok(read) => {
                grants.load(read).await;
                break;
            }
            Err(e) if attempt == 5 => {
                log::warn!("policy store grants not read at start: {}", e.message)
            }
            Err(_) => tokio::time::sleep(Duration::from_millis(200)).await,
        }
    }
    let refresh = grants.clone().refresh(reader, crate::store_grants::REFRESH);
    Ok(StoreBacked {
        provider: over_store(
            provider,
            Arc::new(StoreOwners::new(catalog, store)),
            grants.clone(),
            impersonations,
            store_only,
        ),
        grants: Some(grants),
        refresh: Some(refresh),
    })
}

/// `provider` with the policy store's `owners`, `grants` (with their row
/// access and masking policies) and `impersonations` added, as
/// [`with_store_owners`] serves it. With `store_only` the store is the only
/// source of grants: a read it grants, or an owner's read, is the table
/// itself under the store's policies.
pub fn over_store(
    provider: Arc<dyn PolicyProvider>,
    owners: Arc<dyn OwnerLookup>,
    grants: Arc<crate::store_grants::StoreGrants>,
    impersonations: Arc<dyn ImpersonationGrants>,
    store_only: bool,
) -> Arc<dyn PolicyProvider> {
    Arc::new(WithOwners {
        inner: provider,
        owners,
        grants: Some(grants),
        impersonations,
        store_only,
    })
}

/// What [`with_store_owners`] returns: the provider, the store's grants and
/// users as last read, and the task that reads them again.
pub struct StoreBacked {
    pub provider: Arc<dyn PolicyProvider>,
    pub grants: Option<Arc<crate::store_grants::StoreGrants>>,
    pub refresh: Option<tokio::task::JoinHandle<()>>,
}

/// Reports each reconciler repair as an `ownership_repair` audit record
/// and in `lakespace_gateway_ownership_repairs_total`.
pub struct AuditedRepairs {
    metrics: Arc<Metrics>,
    /// Told whether each pass reached the policy store, for readiness.
    coordinator: Option<Arc<crate::coordinator::Coordinator>>,
}

impl AuditedRepairs {
    pub fn new(metrics: Arc<Metrics>) -> Self {
        AuditedRepairs {
            metrics,
            coordinator: None,
        }
    }

    /// Also reports each pass's outcome to `coordinator`'s readiness.
    pub fn with_readiness(mut self, coordinator: Arc<crate::coordinator::Coordinator>) -> Self {
        coordinator.expect_policy_store();
        self.coordinator = Some(coordinator);
        self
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

    fn passed(&self) {
        if let Some(c) = &self.coordinator {
            c.policy_store_reachable(true);
        }
    }

    fn failed(&self, error: &LakeSpaceError) {
        if let Some(c) = &self.coordinator {
            c.policy_store_reachable(false);
        }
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
    use lakespace_sql::error::ErrorCode;

    #[derive(Debug)]
    struct Janitor;

    impl PolicyProvider for Janitor {
        fn table_policy(
            &self,
            _: &datafusion::common::TableReference,
            _: &str,
        ) -> Result<TablePolicy> {
            Ok(TablePolicy::default())
        }

        fn may_activate(&self, user: &str, role: &str) -> Result<bool> {
            Ok(user == "jan" && role == "JANITOR")
        }

        fn revision(&self) -> Result<String> {
            Ok("r7".into())
        }

        fn may(&self, role: &str, privilege: Privilege, _: &Securable) -> Result<bool> {
            Ok(role == "JANITOR" && privilege == Privilege::Drop)
        }
    }

    #[derive(Debug)]
    struct NoOwners;

    #[async_trait]
    impl OwnerLookup for NoOwners {
        async fn owner(&self, _: &Securable) -> Result<Option<String>> {
            Ok(None)
        }
    }

    #[derive(Debug)]
    struct NoObjects;

    #[async_trait]
    impl LiveObjects for NoObjects {
        async fn live(&self, _: &Securable) -> Result<Option<String>> {
            Ok(None)
        }
    }

    /// A role the policy refuses is activated from the user store's grants
    /// as last read; grants too old to answer fail the activation.
    #[test]
    fn the_user_store_adds_role_activations() {
        let grants = Arc::new(crate::store_grants::StoreGrants::new(
            Arc::new(NoObjects),
            Duration::from_millis(50),
        ));
        let wrapped = WithOwners {
            inner: Arc::new(Janitor),
            owners: Arc::new(NoOwners),
            grants: Some(grants.clone()),
            impersonations: Arc::new(crate::impersonation::Snapshot::new(Duration::from_secs(60))),
            store_only: false,
        };
        // The policy's own answer needs no store.
        assert!(wrapped.may_activate("jan", "JANITOR").unwrap());
        let unloaded = wrapped.may_activate("ana", "analyst").unwrap_err();
        assert_eq!(unloaded.code, ErrorCode::StorageUnavailable);
        grants.replace(crate::policy_store::StoredPrivileges {
            revision: 3,
            roles: vec![("analyst".into(), vec![])],
            grants: vec![],
            users: vec![("ana".into(), vec!["analyst".into()])],
            ..Default::default()
        });
        assert!(wrapped.may_activate("ana", "analyst").unwrap());
        assert!(!wrapped.may_activate("bo", "analyst").unwrap());
        std::thread::sleep(Duration::from_millis(80));
        assert_eq!(
            wrapped.may_activate("ana", "analyst").unwrap_err().code,
            ErrorCode::StorageUnavailable
        );
    }

    /// The store's owners are added; every other answer is the policy's.
    #[test]
    fn owners_are_added_to_what_the_policy_answers() {
        let grants = Arc::new(crate::impersonation::Snapshot::new(Duration::from_secs(60)));
        let wrapped = WithOwners {
            inner: Arc::new(Janitor),
            owners: Arc::new(NoOwners),
            grants: None,
            impersonations: grants.clone(),
            store_only: false,
        };
        let db = Securable::Database("lake".into());
        assert!(wrapped.may("JANITOR", Privilege::Drop, &db).unwrap());
        assert!(!wrapped.may("JANITOR", Privilege::Alter, &db).unwrap());
        assert!(wrapped.may_activate("jan", "JANITOR").unwrap());
        assert_eq!(wrapped.revision().unwrap(), "r7");
        assert!(wrapped.owners().is_some());
        assert!(Janitor.owners().is_none());
        // Impersonation: the store's grants, and no answer before a read.
        let unread = wrapped.may_impersonate("JANITOR", "jan").unwrap_err();
        assert_eq!(unread.code, ErrorCode::StorageUnavailable);
        grants.replace(vec![("JANITOR".into(), "jan".into())]);
        assert!(wrapped.may_impersonate("JANITOR", "jan").unwrap());
        assert!(!wrapped.may_impersonate("JANITOR", "bob").unwrap());
        assert!(!Janitor.may_impersonate("JANITOR", "jan").unwrap());
    }

    #[test]
    fn every_repair_is_counted_by_action() {
        let metrics = Arc::new(Metrics::default());
        let sink = AuditedRepairs::new(metrics.clone());
        sink.granted("0190a0b1-0000-7000-8000-000000000001", "ANALYST");
        sink.retired("0190a0b1-0000-7000-8000-000000000002");
        sink.failed(&LakeSpaceError::new(ErrorCode::Internal, "store down"));
        let text = metrics.render(0);
        for action in ["granted", "retired", "failed"] {
            let line =
                format!("lakespace_gateway_ownership_repairs_total{{action=\"{action}\"}} 1");
            assert!(text.lines().any(|l| l == line), "missing {line}");
        }
    }

    fn bound(name: &str) -> lakespace_sql::plan::policy::BoundColumn {
        lakespace_sql::plan::policy::BoundColumn {
            name: name.into(),
            field_id: None,
        }
    }

    #[test]
    fn store_policies_add_to_the_script_but_never_override_it() {
        use datafusion::logical_expr::{col, lit};
        let table = datafusion::common::TableReference::full("lake", "sales", "orders");
        let script = TablePolicy {
            row_filter: Some(col("region").eq(lit("north"))),
            column_masks: vec![("email".into(), lit("***"))],
            bound: vec![bound("region"), bound("email")],
        };
        // A mask on another column is added; its bound column once.
        let mut merged = script.clone();
        merge_policies(
            &mut merged,
            TablePolicy {
                row_filter: None,
                column_masks: vec![("phone".into(), lit("***"))],
                bound: vec![bound("phone"), bound("region")],
            },
            &table,
        )
        .unwrap();
        assert_eq!(merged.column_masks.len(), 2);
        assert_eq!(
            merged.bound,
            vec![bound("region"), bound("email"), bound("phone")]
        );
        assert!(merged.row_filter.is_some());
        // A row filter, or a mask on the same column, from both is refused.
        for stored in [
            TablePolicy {
                row_filter: Some(col("id").gt(lit(1))),
                ..Default::default()
            },
            TablePolicy {
                column_masks: vec![("email".into(), lit("x"))],
                ..Default::default()
            },
        ] {
            let mut policy = script.clone();
            let refused = merge_policies(&mut policy, stored, &table).unwrap_err();
            assert_eq!(refused.code, ErrorCode::PermissionDenied);
            assert!(refused.message.contains("both the governance script"));
        }
        // A table with no script policies takes the store's as they are.
        let mut empty = TablePolicy::default();
        merge_policies(
            &mut empty,
            TablePolicy {
                row_filter: Some(col("id").gt(lit(1))),
                ..Default::default()
            },
            &table,
        )
        .unwrap();
        assert!(empty.row_filter.is_some() && empty.column_masks.is_empty());
    }

    /// The gateway's static policy with no grants, as with the policy
    /// store: every table is refused, and the reads the store grants are
    /// left to the trait's defaults, which refuse.
    #[derive(Debug)]
    struct NoGrants;

    impl PolicyProvider for NoGrants {
        fn table_policy(
            &self,
            table: &datafusion::common::TableReference,
            role: &str,
        ) -> Result<TablePolicy> {
            Err(LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                format!("role {role} cannot read table {table}"),
            ))
        }

        fn may_activate(&self, _: &str, _: &str) -> Result<bool> {
            Ok(false)
        }

        fn revision(&self) -> Result<String> {
            Ok("r".into())
        }
    }

    /// `f` on a thread with a gateway-sized stack and a runtime: compiling
    /// the store's policies plans a query.
    fn on_gateway_stack<T: Send + 'static>(
        f: impl FnOnce() -> std::pin::Pin<Box<dyn std::future::Future<Output = T>>> + Send + 'static,
    ) -> T {
        std::thread::Builder::new()
            .stack_size(16 << 20)
            .spawn(move || {
                tokio::runtime::Builder::new_current_thread()
                    .enable_time()
                    .build()
                    .unwrap()
                    .block_on(f())
            })
            .unwrap()
            .join()
            .unwrap()
    }

    /// `WithOwners` over [`NoGrants`] and the store's grants and policies
    /// ([`with_policies`]: `analyst` inherits `reader`, a row access policy
    /// for `reader` and a mask on `email` for `analyst` on
    /// `lake.sales.orders`), with `grants` added.
    async fn over_the_store(
        grants: Vec<crate::policy_store::StoredGrant>,
        store_only: bool,
    ) -> (WithOwners, Arc<crate::store_grants::StoreGrants>) {
        use crate::store_grants::tests::{Catalog, Orders, with_policies};
        let mut store =
            crate::store_grants::StoreGrants::new(Arc::new(Catalog), Duration::from_secs(60))
                .with_schemas(Arc::new(Orders));
        if store_only {
            store = store.store_only();
        }
        let store = Arc::new(store);
        let mut read = with_policies();
        read.grants = grants;
        store.load(read).await;
        let wrapped = WithOwners {
            inner: Arc::new(NoGrants),
            owners: Arc::new(NoOwners),
            grants: Some(store.clone()),
            impersonations: Arc::new(crate::impersonation::Snapshot::new(Duration::from_secs(60))),
            store_only,
        };
        (wrapped, store)
    }

    fn orders() -> datafusion::common::TableReference {
        datafusion::common::TableReference::full("lake", "sales", "orders")
    }

    /// `reader` uses database `lake` and schema `lake.sales`; `analyst`,
    /// which inherits it, holds `SELECT` on `lake.sales.orders`.
    fn select_on_orders() -> Vec<crate::policy_store::StoredGrant> {
        use crate::store_grants::tests::{SCHEMA_ID, TABLE_ID, by_name, on_object};
        vec![
            by_name("database", None, (Some("lake"), None), "USAGE", "reader"),
            on_object(SCHEMA_ID, "schema", "USAGE", "reader"),
            on_object(TABLE_ID, "table", "SELECT", "analyst"),
        ]
    }

    /// With the store as the only source of grants, a read the store grants
    /// is the table with the store's row access and masking policies, and
    /// the provider itself still refuses the table.
    #[test]
    fn a_read_granted_in_the_store_applies_its_row_access_and_masking() {
        on_gateway_stack(|| {
            Box::pin(async {
                let (wrapped, store) = over_the_store(select_on_orders(), true).await;
                let table = Securable::Table(orders());
                assert!(
                    store
                        .may("analyst", Privilege::Select, &table)
                        .await
                        .unwrap()
                );
                let refused = wrapped.table_policy(&orders(), "analyst").unwrap_err();
                assert_eq!(refused.code, ErrorCode::PermissionDenied);
                let read = wrapped.granted_table_policy(&orders(), "analyst").unwrap();
                assert!(read.row_filter.is_some(), "the row access policy applies");
                assert!(read.column_masks.iter().any(|(c, _)| c == "email"));
                // A table without stored policies is read as it is.
                let other = datafusion::common::TableReference::full("lake", "sales", "other");
                let plain = wrapped.granted_table_policy(&other, "analyst").unwrap();
                assert!(plain.row_filter.is_none() && plain.column_masks.is_empty());
            })
        });
    }

    /// Beside a governance script the script decides, and a provider that
    /// does not know the read refuses it (fail closed).
    #[test]
    fn without_store_only_a_store_granted_read_is_the_providers() {
        on_gateway_stack(|| {
            Box::pin(async {
                let (wrapped, _) = over_the_store(select_on_orders(), false).await;
                for refused in [
                    wrapped.granted_table_policy(&orders(), "analyst"),
                    wrapped.owner_table_policy(&orders(), "analyst"),
                ] {
                    assert_eq!(refused.unwrap_err().code, ErrorCode::PermissionDenied);
                }
            })
        });
    }

    /// An owner reads its table only with `USAGE` on its database and
    /// schema in the store, under the store's policies; beside a governance
    /// script the store leaves it to the script.
    #[test]
    fn an_owner_without_usage_in_the_store_reads_nothing() {
        use crate::store_grants::tests::{SCHEMA_ID, by_name, on_object};
        on_gateway_stack(|| {
            Box::pin(async {
                let usage = vec![
                    by_name("database", None, (Some("lake"), None), "USAGE", "reader"),
                    on_object(SCHEMA_ID, "schema", "USAGE", "reader"),
                ];
                let (wrapped, store) = over_the_store(usage.clone(), true).await;
                assert_eq!(
                    store.owner_may_read("analyst", &orders()).await.unwrap(),
                    Some(true)
                );
                let read = wrapped.owner_table_policy(&orders(), "analyst").unwrap();
                assert!(read.row_filter.is_some());
                assert!(read.column_masks.iter().any(|(c, _)| c == "email"));
                // Without USAGE on the schema, or on the database, or for
                // another role, the owner reads nothing.
                for grants in [usage[..1].to_vec(), usage[1..].to_vec(), vec![]] {
                    let (_, store) = over_the_store(grants, true).await;
                    assert_eq!(
                        store.owner_may_read("analyst", &orders()).await.unwrap(),
                        Some(false)
                    );
                }
                assert_eq!(
                    store.owner_may_read("stranger", &orders()).await.unwrap(),
                    Some(false)
                );
                let (_, beside) = over_the_store(usage, false).await;
                assert_eq!(
                    beside.owner_may_read("analyst", &orders()).await.unwrap(),
                    None
                );
            })
        });
    }

    /// No grant, or a grant in another database, reads nothing.
    #[test]
    fn no_grant_or_a_grant_elsewhere_reads_nothing() {
        use crate::store_grants::tests::by_name;
        on_gateway_stack(|| {
            Box::pin(async {
                let (_, store) = over_the_store(select_on_orders(), true).await;
                let table = Securable::Table(orders());
                assert!(
                    !store
                        .may("stranger", Privilege::Select, &table)
                        .await
                        .unwrap()
                );
                assert!(
                    !store
                        .may("reader", Privilege::Select, &table)
                        .await
                        .unwrap()
                );
                // SELECT on every table of another database, with USAGE there.
                let elsewhere = vec![
                    by_name("database", None, (Some("other"), None), "USAGE", "analyst"),
                    by_name(
                        "all",
                        Some("table"),
                        (Some("other"), None),
                        "SELECT",
                        "analyst",
                    ),
                ];
                let (_, store) = over_the_store(elsewhere, true).await;
                assert!(
                    !store
                        .may("analyst", Privilege::Select, &table)
                        .await
                        .unwrap()
                );
                assert_eq!(
                    store.owner_may_read("analyst", &orders()).await.unwrap(),
                    Some(false)
                );
            })
        });
    }
}
