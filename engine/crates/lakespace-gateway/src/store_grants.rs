//! Privileges granted in the policy store (metadata 0068 and 0069), as the
//! planner asks them for DDL ([`GrantLookup`]), and the roles each user may
//! activate (the user store's grants, read through 0077).
//!
//! The roles, the role hierarchy and the grants live in PostgreSQL. A
//! statement cannot wait on a full read of the store, so the gateway keeps a
//! snapshot that a background task reads again every few seconds, as it does
//! for impersonation grants. The snapshot answers only while it is fresh:
//! before the first read succeeds, and once the last successful read is
//! older than its limit, every question fails the statement rather than
//! refuse or allow.
//!
//! Grants by name (on the account, a database, and `ALL` or `FUTURE` tables
//! in a schema) are held as read. A grant on one object is keyed by the
//! object catalog's object ID: each question resolves the live object of the
//! name it asks about (and of its schema), so a dropped or replaced object's
//! grants never pass to the object that now has its name. The answer is the
//! policy engine's own ([`Governance::may_ddl`]): `USAGE` on the database and
//! schema as well as the privilege, through the role and what it inherits.
//!
//! `SELECT` on a table is asked the same way for reads the governance script
//! does not grant: the planner then applies the table's row access and
//! masking policies.
//!
//! Row access and masking policies are read with the grants, at the same
//! store revision (0079), and compiled on each read against the live schema
//! of each table they are attached to, as the governance script's are. A
//! table whose policies do not compile, or whose schema cannot be read, is
//! refused to every reader until they do (fail closed); the other tables
//! keep theirs.
//!
//! Not read from the store yet (POLICY_STORE.md, open until W5): `ALL` and
//! `FUTURE` grants on kinds other than tables or on a whole database, and
//! grants on connections.

use std::collections::BTreeMap;
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use datafusion::arrow::datatypes::SchemaRef;
use datafusion::common::TableReference;
use lakespace_policy::provider::object_of;
use lakespace_policy::{Governance, LakeSpacePolicy, Object, ScopedKind, TableName};
use lakespace_sql::error::{ErrorCode, LakeSpaceError, Result};
use lakespace_sql::plan::policy::{
    Actor, GrantLookup, GrantOn, GrantRow, Inspection, PolicyChange, Privilege, PrivilegeChange,
    RoleChange, RoleDefined, RoleDefinition, RoleRow, Securable, TablePolicy,
};

use crate::assertion::{Kind, PrincipalRecord, PrincipalStore};
use crate::ownership::{LiveObjects, Named};
use crate::policy_store::{PgPrivileges, StoreTarget, StoredPrivileges};

/// The roles that administer the store (0065 `user_store_administrator`):
/// they see every role's grants.
const ADMINISTRATORS: &[&str] = &[
    "accountadmin",
    "securityadmin",
    "user_admin",
    "security_admin",
];

/// How often the store is read again.
pub const REFRESH: Duration = Duration::from_secs(5);
/// How long after the last successful read the grants still answer: a
/// revoked grant stops being honoured within this time.
pub const MAX_AGE: Duration = Duration::from_secs(30);

/// The store's roles and grants, ready to answer.
#[derive(Debug)]
pub struct StorePolicy {
    revision: i64,
    /// The roles, the hierarchy and the grants by name.
    by_name: Governance,
    /// Object ID to its grants, as `(privilege, role)`.
    on_objects: BTreeMap<String, Vec<(String, String)>>,
    /// The unlocked users that hold a role.
    users: std::collections::BTreeSet<String>,
    /// Every grant as read, for `SHOW GRANTS TO ROLE`.
    listed: Vec<crate::policy_store::StoredGrant>,
    /// The store's row access and masking policies, compiled.
    data: DataPolicies,
    /// Each masking policy's `CREATE` statement, by full name: an
    /// attachment is checked against the argument type it declares.
    masking: BTreeMap<String, String>,
}

/// The store's row access and masking policies as compiled for one read.
#[derive(Default)]
pub struct DataPolicies {
    compiled: Option<LakeSpacePolicy>,
    /// Tables whose policies are attached but did not compile, with why.
    failed: BTreeMap<TableName, String>,
}

impl std::fmt::Debug for DataPolicies {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DataPolicies")
            .field("failed", &self.failed.keys().collect::<Vec<_>>())
            .finish_non_exhaustive()
    }
}

/// The live schema of a table a stored policy is attached to.
#[async_trait]
pub trait PolicySchemas: Send + Sync {
    /// `None` when the table does not exist.
    async fn schema(&self, table: &TableName) -> Result<Option<SchemaRef>>;
}

impl DataPolicies {
    /// Every table `read` attaches a policy to, refused because its
    /// policies were not compiled against its schema.
    fn uncompiled(read: &StoredPrivileges) -> Self {
        DataPolicies {
            compiled: None,
            failed: read
                .attachments
                .iter()
                .map(|a| (a.table.clone(), "the policies are not compiled".to_owned()))
                .collect(),
        }
    }

    /// Compiles `read`'s policies, each table against its schema from
    /// `schemas`, through the store's roles and hierarchy.
    pub async fn compile(read: &StoredPrivileges, schemas: &dyn PolicySchemas) -> Self {
        if read.attachments.is_empty() && read.policies.is_empty() {
            return DataPolicies::default();
        }
        let mut governance = Governance::from_store(read.roles.clone(), read.revision.to_string());
        if let Err(e) = governance.add_policies(&read.policy_statements()) {
            // The store holds what the gateway checked; a definition this
            // gateway cannot load refuses every table with a policy.
            log::warn!("policy store policies do not load: {}", e.message);
            return DataPolicies::uncompiled(read);
        }
        let mut found = BTreeMap::new();
        let mut failed = BTreeMap::new();
        for table in governance.policy_tables() {
            match schemas.schema(&table).await {
                Ok(Some(schema)) => {
                    found.insert(table, schema);
                }
                Ok(None) => {
                    failed.insert(table, "the table does not exist".to_owned());
                }
                Err(e) => {
                    failed.insert(table, e.message);
                }
            }
        }
        let (compiled, mut refused) = LakeSpacePolicy::compile_each(governance, &found).await;
        for (table, why) in &refused {
            log::warn!(
                "policy store policies on {}.{}.{} do not compile: {why}",
                table.0,
                table.1,
                table.2
            );
        }
        refused.extend(failed);
        DataPolicies {
            compiled: Some(compiled),
            failed: refused,
        }
    }

    /// The store's row filter and masks on `table` for `role`; `None` when
    /// the store attaches none. A table whose policies did not compile is
    /// refused.
    pub fn on(&self, table: &TableName, role: &str) -> Result<Option<TablePolicy>> {
        if self.failed.contains_key(table) {
            return Err(LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                format!(
                    "the row access or masking policies of {}.{}.{} cannot be applied",
                    table.0, table.1, table.2
                ),
            )
            .with_hint("ask an administrator to check the table's policies"));
        }
        Ok(self
            .compiled
            .as_ref()
            .filter(|c| c.has_policies(table))
            .map(|c| c.policies_on(table, role)))
    }
}

impl StorePolicy {
    /// What `read` holds. A grant by name the policy engine cannot express
    /// is left out, so it grants nothing.
    pub fn new(read: StoredPrivileges) -> Self {
        let masking = read
            .policies
            .iter()
            .filter(|p| p.masking)
            .map(|p| (p.name.clone(), p.definition.clone()))
            .collect();
        let mut by_name = Governance::from_store(read.roles, read.revision.to_string());
        let mut users = std::collections::BTreeSet::new();
        for (user, roles) in read.users {
            by_name.add_user(&user, roles);
            users.insert(user);
        }
        let mut on_objects: BTreeMap<String, Vec<(String, String)>> = BTreeMap::new();
        let mut skipped = 0usize;
        let listed = read.grants.clone();
        for g in read.grants {
            let object = match (g.scope.as_str(), g.object_kind.as_deref()) {
                ("object", _) => {
                    if let Some(id) = g.object_id {
                        on_objects
                            .entry(id)
                            .or_default()
                            .push((g.privilege, g.role));
                    }
                    continue;
                }
                ("account", _) => Some(Object::Account),
                ("database", _) => g.database.map(Object::Database),
                ("all" | "future", Some("table")) => match (g.database, g.schema) {
                    (Some(d), Some(s)) => Some(Object::TablesIn(d, s)),
                    (Some(d), None) => Some(Object::TablesInDatabase(d)),
                    _ => None,
                },
                ("all" | "future", Some("view")) => match (g.database, g.schema) {
                    (Some(d), Some(s)) => Some(Object::ViewsIn(d, s)),
                    (Some(d), None) => Some(Object::ViewsInDatabase(d)),
                    _ => None,
                },
                ("all" | "future", Some(kind)) => {
                    let kind = match kind {
                        "task" => Some(ScopedKind::Task),
                        "stage" => Some(ScopedKind::Stage),
                        "pipe" => Some(ScopedKind::Pipe),
                        "dynamic_table" => Some(ScopedKind::DynamicTable),
                        "stream" => Some(ScopedKind::Stream),
                        _ => None,
                    };
                    match (kind, g.database) {
                        (Some(kind), Some(d)) => Some(Object::KindIn(kind, d, g.schema)),
                        _ => None,
                    }
                }
                _ => None,
            };
            match object {
                Some(object) => by_name.add_privilege(&g.role, &g.privilege, object),
                None => skipped += 1,
            }
        }
        if skipped > 0 {
            log::warn!("policy store: {skipped} grants by name are not applied by this gateway");
        }
        StorePolicy {
            revision: read.revision,
            by_name,
            on_objects,
            users,
            listed,
            data: DataPolicies::default(),
            masking,
        }
    }

    /// Whether `actor_role` may list the grants to `role`: an administrator
    /// role, or a role that holds `role` through the hierarchy.
    pub fn may_list(&self, actor_role: &str, role: &str) -> bool {
        ADMINISTRATORS.contains(&actor_role.to_lowercase().as_str())
            || self.by_name.closure([actor_role.to_owned()]).contains(role)
    }

    /// The grants to `role` directly, as read.
    pub fn granted_to<'a>(
        &'a self,
        role: &'a str,
    ) -> impl Iterator<Item = &'a crate::policy_store::StoredGrant> + 'a {
        self.listed.iter().filter(move |g| g.role == role)
    }

    pub fn revision(&self) -> i64 {
        self.revision
    }

    /// The store's row access and masking policies, compiled.
    pub fn data_policies(&self) -> &DataPolicies {
        &self.data
    }

    /// Whether the user store has `user`, unlocked and holding a role.
    pub fn has_user(&self, user: &str) -> bool {
        self.users.contains(user)
    }

    /// Whether `user` may activate `role`: granted to the user in the user
    /// store, directly or through the role hierarchy. A locked user is not
    /// in the snapshot, so it activates nothing.
    pub fn may_activate(&self, user: &str, role: &str) -> bool {
        self.by_name.may_activate(user, role)
    }

    /// Whether `role` may run DDL that needs `privilege` on `object`, with
    /// the grants on `live`: each live object of the question and its
    /// object ID.
    pub fn may(
        &self,
        role: &str,
        privilege: Privilege,
        object: &Securable,
        live: &[(Securable, String)],
    ) -> bool {
        let Some(target) = object_of(object) else {
            return false;
        };
        let governance = self.with_live(live);
        governance.may_ddl(role, privilege.as_str(), &target)
    }

    /// Whether `role` may read `view` through `SELECT` on all views of its
    /// schema, with the grants on `live` as for [`StorePolicy::may`].
    pub fn may_read_view_in_schema(
        &self,
        role: &str,
        view: &TableReference,
        live: &[(Securable, String)],
    ) -> bool {
        match (view.catalog(), view.schema()) {
            (Some(d), Some(s)) => self.with_live(live).may_read_views_in(role, d, s),
            _ => false,
        }
    }

    /// Whether `role` may read `stream` through `SELECT` on all streams of
    /// its schema or database, with the grants on `live` as for
    /// [`StorePolicy::may`].
    pub fn may_read_stream_in_scope(
        &self,
        role: &str,
        stream: &TableReference,
        live: &[(Securable, String)],
    ) -> bool {
        match (stream.catalog(), stream.schema()) {
            (Some(d), Some(s)) => self.with_live(live).may_read_streams_in(role, d, s),
            _ => false,
        }
    }

    /// Whether `role` holds `USAGE` on `table`'s database and schema, with
    /// the grants on `live` as for [`StorePolicy::may`].
    pub fn has_usage_for(
        &self,
        role: &str,
        table: &TableReference,
        live: &[(Securable, String)],
    ) -> bool {
        let (Some(d), Some(s)) = (table.catalog(), table.schema()) else {
            return false;
        };
        let governance = self.with_live(live);
        governance.has_privilege(role, "USAGE", &Object::Database(d.to_owned()))
            && governance.has_privilege(role, "USAGE", &Object::Schema(d.to_owned(), s.to_owned()))
    }

    /// The grants by name with the grants on each live object of `live`.
    fn with_live(&self, live: &[(Securable, String)]) -> Governance {
        let mut governance = self.by_name.clone();
        for (securable, id) in live {
            let (Some(granted), Some(on)) = (self.on_objects.get(id), object_of(securable)) else {
                continue;
            };
            for (privilege, grantee) in granted {
                governance.add_privilege(grantee, privilege, on.clone());
            }
        }
        governance
    }
}

/// The schema an object is in, which DDL also needs `USAGE` on.
fn schema_of(object: &Securable) -> Option<Securable> {
    match object {
        Securable::Table(t)
        | Securable::Task(t)
        | Securable::Pipe(t)
        | Securable::DynamicTable(t)
        | Securable::Stage(t)
        | Securable::Function(t) => Some(Securable::Schema {
            database: t.catalog()?.to_owned(),
            schema: t.schema()?.to_owned(),
        }),
        _ => None,
    }
}

/// The store's grants as last read, and when.
struct Loaded {
    policy: Arc<StorePolicy>,
    at: Instant,
}

/// The policy store's grants as last read, over the object catalog that
/// names the live objects.
pub struct StoreGrants {
    catalog: Arc<dyn LiveObjects>,
    loaded: RwLock<Option<Loaded>>,
    max_age: Duration,
    /// Records `GRANT` and `REVOKE`; without it they are refused.
    writer: Option<Arc<dyn PrivilegeWriter>>,
    /// The tables' schemas the store's policies compile against; without
    /// them a table with a stored policy is refused.
    schemas: Option<Arc<dyn PolicySchemas>>,
    /// The store is the gateway's only source of grants (no governance
    /// script): an owner's read needs `USAGE` granted here.
    store_only: bool,
}

/// The store's privilege functions as the gateway calls them: a change as
/// the signed-in user (0078), and the full read the snapshot is made of.
#[async_trait]
pub trait PrivilegeWriter: Send + Sync {
    async fn change(
        &self,
        grant: bool,
        grant_option: bool,
        privileges: &[String],
        target: &StoreTarget,
        role: &str,
        actor: &Actor,
    ) -> Result<()>;

    async fn read(&self) -> Result<StoredPrivileges>;

    /// Grants a new internal database's creator its privileges (0128).
    async fn grant_database_creator(
        &self,
        database: &str,
        role: &str,
        actor: &Actor,
    ) -> Result<()> {
        let _ = (database, role, actor);
        Err(LakeSpaceError::new(
            ErrorCode::FeatureUnsupported,
            "a database creator's grants need the policy store",
        ))
    }

    /// Records a policy change as the signed-in user (0079).
    async fn change_policy(&self, change: &PolicyChange, actor: &Actor) -> Result<()> {
        let _ = (change, actor);
        Err(LakeSpaceError::new(
            ErrorCode::FeatureUnsupported,
            "row access and masking policies need the policy store",
        ))
    }

    /// `GRANT ROLE` or `REVOKE ROLE` as the signed-in user (0136).
    async fn change_role(&self, change: &RoleChange, actor: &Actor) -> Result<()> {
        let _ = (change, actor);
        Err(LakeSpaceError::new(
            ErrorCode::FeatureUnsupported,
            "GRANT ROLE and REVOKE ROLE need the policy store",
        ))
    }

    /// `CREATE ROLE` or `DROP ROLE` as the signed-in user (0139).
    async fn define_role(&self, change: &RoleDefinition, actor: &Actor) -> Result<RoleDefined> {
        let _ = (change, actor);
        Err(LakeSpaceError::new(
            ErrorCode::FeatureUnsupported,
            "CREATE ROLE and DROP ROLE need the policy store",
        ))
    }

    /// Removes the grants by name on a dropped internal database (0139).
    async fn drop_database_grants(&self, database: &str, actor: &Actor) -> Result<()> {
        let _ = (database, actor);
        Err(LakeSpaceError::new(
            ErrorCode::FeatureUnsupported,
            "DROP DATABASE needs the policy store",
        ))
    }

    /// Every role with its comment, whether it is built in and the roles
    /// it inherits directly, and the roles `user` holds directly, read now
    /// (0068 `policy_store_roles`, 0077 `policy_store_user_roles`).
    async fn listed_roles(&self, user: &str) -> Result<(Vec<RoleRow>, Vec<String>)> {
        let _ = user;
        Err(LakeSpaceError::new(
            ErrorCode::FeatureUnsupported,
            "SHOW ROLES needs the policy store",
        ))
    }
}

#[async_trait]
impl PrivilegeWriter for PgPrivileges {
    async fn change_policy(&self, change: &PolicyChange, actor: &Actor) -> Result<()> {
        PgPrivileges::change_policy(self, change, actor).await
    }

    async fn change_role(&self, change: &RoleChange, actor: &Actor) -> Result<()> {
        PgPrivileges::change_role(self, change, actor).await
    }

    async fn define_role(&self, change: &RoleDefinition, actor: &Actor) -> Result<RoleDefined> {
        PgPrivileges::define_role(self, change, actor).await
    }

    async fn drop_database_grants(&self, database: &str, actor: &Actor) -> Result<()> {
        PgPrivileges::drop_database_grants(self, database, actor).await
    }

    async fn listed_roles(&self, user: &str) -> Result<(Vec<RoleRow>, Vec<String>)> {
        PgPrivileges::listed_roles(self, user).await
    }

    async fn change(
        &self,
        grant: bool,
        grant_option: bool,
        privileges: &[String],
        target: &StoreTarget,
        role: &str,
        actor: &Actor,
    ) -> Result<()> {
        PgPrivileges::change(self, grant, grant_option, privileges, target, role, actor).await
    }

    async fn read(&self) -> Result<StoredPrivileges> {
        PgPrivileges::read(self).await
    }

    async fn grant_database_creator(
        &self,
        database: &str,
        role: &str,
        actor: &Actor,
    ) -> Result<()> {
        PgPrivileges::grant_database_creator(self, database, role, actor).await
    }
}

impl std::fmt::Debug for StoreGrants {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StoreGrants").finish_non_exhaustive()
    }
}

impl StoreGrants {
    /// Grants that answer for `max_age` after each successful read.
    pub fn new(catalog: Arc<dyn LiveObjects>, max_age: Duration) -> Self {
        StoreGrants {
            catalog,
            loaded: RwLock::new(None),
            max_age,
            writer: None,
            schemas: None,
            store_only: false,
        }
    }

    /// These grants as the gateway's only source of grants: an owner reads
    /// its table only with `USAGE` on the database and schema granted here
    /// ([`GrantLookup::owner_may_read`]).
    pub fn store_only(mut self) -> Self {
        self.store_only = true;
        self
    }

    /// These grants, recording `GRANT` and `REVOKE` through `writer`.
    pub fn with_writer(mut self, writer: Arc<dyn PrivilegeWriter>) -> Self {
        self.writer = Some(writer);
        self
    }

    /// These grants, compiling the store's policies against `schemas`.
    pub fn with_schemas(mut self, schemas: Arc<dyn PolicySchemas>) -> Self {
        self.schemas = Some(schemas);
        self
    }

    /// Replaces the grants and policies with `read`, read now, compiling
    /// its policies first.
    pub async fn load(&self, read: StoredPrivileges) {
        let data = match &self.schemas {
            Some(schemas) => DataPolicies::compile(&read, schemas.as_ref()).await,
            None => DataPolicies::uncompiled(&read),
        };
        self.install(read, data);
    }

    /// Installs `read` unless the grants installed already come from a later
    /// store revision. The periodic refresh may have read the store before a
    /// `GRANT` through this gateway committed and finish after that grant's
    /// own read: installing it then would take the grant away until the
    /// next refresh. The store's revision only grows.
    fn install(&self, read: StoredPrivileges, data: DataPolicies) {
        let mut policy = StorePolicy::new(read);
        policy.data = data;
        if let Ok(mut loaded) = self.loaded.write() {
            if loaded
                .as_ref()
                .is_some_and(|l| l.policy.revision() > policy.revision())
            {
                return;
            }
            *loaded = Some(Loaded {
                policy: Arc::new(policy),
                at: Instant::now(),
            });
        }
    }

    /// Where `on` lands in the store: a grant on one object needs its live
    /// object ID.
    async fn target(&self, on: &GrantOn) -> Result<StoreTarget> {
        let by_name =
            |scope, database: Option<&String>, schema: Option<&String>, kind| StoreTarget::Scope {
                scope,
                database: database.cloned(),
                schema: schema.cloned(),
                kind,
            };
        Ok(match on {
            GrantOn::Account => by_name("account", None, None, None),
            GrantOn::Database(d) => by_name("database", Some(d), None, None),
            GrantOn::Scope {
                future,
                kind,
                database,
                schema,
            } => by_name(
                if *future { "future" } else { "all" },
                Some(database),
                schema.as_ref(),
                Some(*kind),
            ),
            GrantOn::Object { kind, object } => {
                let id = self.catalog.live(object).await?.ok_or_else(|| {
                    LakeSpaceError::new(
                        ErrorCode::ObjectNotFound,
                        format!("{object} does not exist"),
                    )
                })?;
                StoreTarget::Object { id, kind }
            }
        })
    }

    /// Replaces the grants with `read`, read now, without compiling its
    /// policies: a table with a stored policy is refused until [`load`].
    ///
    /// [`load`]: Self::load
    pub fn replace(&self, read: StoredPrivileges) {
        let data = DataPolicies::uncompiled(&read);
        self.install(read, data);
    }

    /// The grants, while they are fresh.
    pub fn current(&self) -> Option<Arc<StorePolicy>> {
        let loaded = self.loaded.read().ok()?;
        let loaded = loaded.as_ref()?;
        (loaded.at.elapsed() <= self.max_age).then(|| loaded.policy.clone())
    }

    /// Reads the store now, then every `every`. A failed read keeps the
    /// last grants until they are too old to answer.
    pub fn refresh(
        self: Arc<Self>,
        store: Arc<PgPrivileges>,
        every: Duration,
    ) -> tokio::task::JoinHandle<()> {
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(every);
            loop {
                tick.tick().await;
                match store.read().await {
                    Ok(read) => self.load(read).await,
                    // The error is already the SQLSTATE only.
                    Err(e) => log::warn!("policy store grants not read: {}", e.message),
                }
            }
        })
    }
}

/// The configured principals, with the user store's unlocked users added as
/// enabled user principals (IDENTITY_ASSERTION.md step 6). A configured
/// principal is answered as configured; a store user is known only while the
/// snapshot is fresh, so a stale snapshot refuses it.
pub struct StorePrincipals {
    pub configured: Arc<dyn PrincipalStore>,
    pub store: Arc<StoreGrants>,
}

impl PrincipalStore for StorePrincipals {
    fn principal(&self, name: &str) -> Option<PrincipalRecord> {
        self.configured.principal(name).or_else(|| {
            self.store
                .current()
                .filter(|policy| policy.has_user(name))
                .map(|_| PrincipalRecord {
                    enabled: true,
                    kind: Kind::User,
                    purposes: Vec::new(),
                })
        })
    }
}

#[async_trait]
impl GrantLookup for StoreGrants {
    async fn may(&self, role: &str, privilege: Privilege, object: &Securable) -> Result<bool> {
        let stale = || {
            LakeSpaceError::new(
                ErrorCode::StorageUnavailable,
                "the privileges of the policy store are not loaded",
            )
        };
        self.current().ok_or_else(stale)?;
        let mut live = Vec::new();
        let (mut view, mut stream) = (None, None);
        for securable in schema_of(object).into_iter().chain([object.clone()]) {
            if let Some(id) = self.catalog.live(&securable).await? {
                if let (Privilege::Select, Securable::Table(name)) = (privilege, &securable) {
                    if self.catalog.is_view(&id).await? {
                        view = Some(name.clone());
                    } else if self.catalog.is_stream(&id).await? {
                        stream = Some(name.clone());
                    }
                }
                live.push((securable, id));
            }
        }
        // Answer from the grants as they are after the catalog was read.
        let policy = self.current().ok_or_else(stale)?;
        Ok(policy.may(role, privilege, object, &live)
            || view.is_some_and(|v| policy.may_read_view_in_schema(role, &v, &live))
            || stream.is_some_and(|s| policy.may_read_stream_in_scope(role, &s, &live)))
    }

    /// With the store as the only source of grants, whether the owner `role`
    /// holds `USAGE` on `table`'s database and schema; otherwise `None`, and
    /// the governance script decides.
    async fn owner_may_read(&self, role: &str, table: &TableReference) -> Result<Option<bool>> {
        if !self.store_only {
            return Ok(None);
        }
        let stale = || {
            LakeSpaceError::new(
                ErrorCode::StorageUnavailable,
                "the privileges of the policy store are not loaded",
            )
        };
        self.current().ok_or_else(stale)?;
        let mut live = Vec::new();
        if let Some(schema) = schema_of(&Securable::Table(table.clone()))
            && let Some(id) = self.catalog.live(&schema).await?
        {
            live.push((schema, id));
        }
        let policy = self.current().ok_or_else(stale)?;
        Ok(Some(policy.has_usage_for(role, table, &live)))
    }

    /// From the snapshot, which must be fresh: each grant to `role`, an
    /// object grant under the live name of its object ID (left out when the
    /// object is gone).
    /// An administrator role reads a role's access with the policies'
    /// expressions; a role that holds `role` reads it without them.
    async fn inspection(&self, role: &str, actor: &Actor) -> Result<Inspection> {
        let policy = self.current().ok_or_else(|| {
            LakeSpaceError::new(
                ErrorCode::StorageUnavailable,
                "the privileges of the policy store are not loaded",
            )
        })?;
        Ok(
            if ADMINISTRATORS.contains(&actor.role.to_lowercase().as_str()) {
                Inspection::Expressions
            } else if policy.may_list(&actor.role, role) {
                Inspection::Effects
            } else {
                Inspection::Refused
            },
        )
    }

    async fn grants_to(&self, role: &str, actor: &Actor) -> Result<Vec<GrantRow>> {
        let policy = self.current().ok_or_else(|| {
            LakeSpaceError::new(
                ErrorCode::StorageUnavailable,
                "the privileges of the policy store are not loaded",
            )
        })?;
        if !policy.may_list(&actor.role, role) {
            return Err(LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                format!("the active role cannot see the grants to role {role}"),
            )
            .with_hint("use an administrator role, or a role that holds it"));
        }
        let mut rows = Vec::new();
        for g in policy.granted_to(role) {
            let (granted_on, database, schema, name) = match (g.scope.as_str(), &g.object_id) {
                ("object", Some(id)) => {
                    let Some(Named {
                        kind,
                        database,
                        schema,
                        name,
                    }) = self.catalog.named(id).await?
                    else {
                        continue;
                    };
                    (kind.to_owned(), Some(database), Some(schema), name)
                }
                ("all" | "future", _) => (
                    format!(
                        "{} {}",
                        g.scope,
                        g.object_kind.as_deref().unwrap_or_default()
                    ),
                    g.database.clone(),
                    g.schema.clone(),
                    None,
                ),
                (scope, _) => (scope.to_owned(), g.database.clone(), None, None),
            };
            rows.push(GrantRow {
                privilege: g.privilege.clone(),
                granted_on,
                database,
                schema,
                name,
                grant_option: g.grant_option,
                grantee: g.role.clone(),
            });
        }
        Ok(rows)
    }

    /// Records `change` in the store as `actor`, then reads the store again
    /// so the next statement sees it. A failed read leaves the snapshot to
    /// the next refresh; the change itself is already committed.
    async fn change(&self, change: &PrivilegeChange, actor: &Actor) -> Result<()> {
        let writer = self.writer.as_ref().ok_or_else(|| {
            LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                "GRANT and REVOKE of privileges need the policy store",
            )
        })?;
        let target = self.target(&change.on).await?;
        writer
            .change(
                change.grant,
                change.grant_option,
                &change.privileges,
                &target,
                &change.role,
                actor,
            )
            .await?;
        match writer.read().await {
            Ok(read) => self.load(read).await,
            Err(e) => log::warn!("policy store grants not read after a change: {}", e.message),
        }
        Ok(())
    }

    /// Grants a new internal database's creator its privileges as `actor`,
    /// then reads the store again so the next statement applies them.
    async fn grant_database_creator(
        &self,
        database: &str,
        role: &str,
        actor: &Actor,
    ) -> Result<()> {
        let writer = self.writer.as_ref().ok_or_else(|| {
            LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                "a database creator's grants need the policy store",
            )
        })?;
        writer.grant_database_creator(database, role, actor).await?;
        match writer.read().await {
            Ok(read) => self.load(read).await,
            Err(e) => log::warn!("policy store grants not read after a change: {}", e.message),
        }
        Ok(())
    }

    /// Records a role grant or revoke as `actor`, then reads the store
    /// again, so the next statement sees the grantee's privileges (the
    /// hierarchy) and roles (a user's activation).
    async fn change_role(&self, change: &RoleChange, actor: &Actor) -> Result<()> {
        let writer = self.writer.as_ref().ok_or_else(|| {
            LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                "GRANT ROLE and REVOKE ROLE need the policy store",
            )
        })?;
        writer.change_role(change, actor).await?;
        self.reload().await;
        Ok(())
    }

    /// Records a role's creation or drop as `actor`, then reads the store
    /// again, so the next statement sees the role (or its absence) and the
    /// privileges of the roles that inherited a dropped one.
    async fn define_role(&self, change: &RoleDefinition, actor: &Actor) -> Result<RoleDefined> {
        let writer = self.writer.as_ref().ok_or_else(|| {
            LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                "CREATE ROLE and DROP ROLE need the policy store",
            )
        })?;
        let defined = writer.define_role(change, actor).await?;
        if matches!(defined, RoleDefined::Created | RoleDefined::Dropped) {
            self.reload().await;
        }
        Ok(defined)
    }

    /// The roles `actor` may see, read from the store now: every role for an
    /// administrator role; otherwise the roles the user holds directly and
    /// its active role, with every role these inherit, as the app's role
    /// list shows a person who is not an administrator (0122
    /// `policy_store_session_roles`).
    async fn roles(&self, actor: &Actor) -> Result<Vec<RoleRow>> {
        let writer = self.writer.as_ref().ok_or_else(|| {
            LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                "SHOW ROLES needs the policy store",
            )
        })?;
        let (mut rows, held) = writer.listed_roles(&actor.user).await?;
        if ADMINISTRATORS.contains(&actor.role.to_lowercase().as_str()) {
            return Ok(rows);
        }
        let mut reached: std::collections::BTreeSet<String> = held.into_iter().collect();
        reached.insert(actor.role.to_lowercase());
        let mut queue: Vec<String> = reached.iter().cloned().collect();
        while let Some(role) = queue.pop() {
            if let Some(row) = rows.iter().find(|r| r.name == role) {
                for inherited in &row.inherits {
                    if reached.insert(inherited.clone()) {
                        queue.push(inherited.clone());
                    }
                }
            }
        }
        rows.retain(|r| reached.contains(&r.name));
        Ok(rows)
    }

    /// Removes the grants by name on the dropped internal `database` as
    /// `actor`, then reads the store again so no session keeps them.
    async fn drop_database_grants(&self, database: &str, actor: &Actor) -> Result<()> {
        let writer = self.writer.as_ref().ok_or_else(|| {
            LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                "DROP DATABASE needs the policy store",
            )
        })?;
        writer.drop_database_grants(database, actor).await?;
        self.reload().await;
        Ok(())
    }

    /// Reads the store again after a change made through another of its
    /// clients (`DROP CURRENT GRANTS` through the ownership store). A failed
    /// read leaves the snapshot to the next refresh.
    async fn reload(&self) {
        let Some(writer) = self.writer.as_ref() else {
            return;
        };
        match writer.read().await {
            Ok(read) => self.load(read).await,
            Err(e) => log::warn!("policy store grants not read after a change: {}", e.message),
        }
    }

    /// Records a policy `change` as `actor`, then reads the store again so
    /// the next statement applies it.
    async fn change_policy(&self, change: &PolicyChange, actor: &Actor) -> Result<()> {
        let writer = self.writer.as_ref().ok_or_else(|| {
            LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                "row access and masking policies need the policy store",
            )
        })?;
        self.check_policy(change).await?;
        writer.change_policy(change, actor).await?;
        match writer.read().await {
            Ok(read) => self.load(read).await,
            Err(e) => log::warn!("policy store not read after a policy change: {}", e.message),
        }
        Ok(())
    }
}

impl StoreGrants {
    /// Refuses a policy change the store would keep but no read could
    /// honour, before it is written: a policy whose branch names a role
    /// the store does not have (`LAKESPACE_OBJECT_NOT_FOUND`), and a mask
    /// attached to a column of a type other than its argument's
    /// (`LAKESPACE_TYPE_MISMATCH`). Asked of the snapshot, which must be
    /// fresh. A mask the snapshot does not hold, or a table or column it
    /// cannot see, is left to the store and the next compile.
    async fn check_policy(&self, change: &PolicyChange) -> Result<()> {
        let snapshot = || {
            self.current().ok_or_else(|| {
                LakeSpaceError::new(
                    ErrorCode::StorageUnavailable,
                    "the roles of the policy store are not loaded",
                )
            })
        };
        match change {
            PolicyChange::Create { definition, .. } | PolicyChange::Replace { definition, .. } => {
                let policy = snapshot()?;
                for role in policy_body(definition)?
                    .branches
                    .iter()
                    .flat_map(|b| b.roles.iter())
                {
                    // As the engine folds a name: unquoted to lower case.
                    let role = match role.quote_style {
                        None => role.value.to_lowercase(),
                        Some(_) => role.value.clone(),
                    };
                    if !policy.by_name.role_exists(&role) {
                        return Err(LakeSpaceError::new(
                            ErrorCode::ObjectNotFound,
                            format!("role {role} does not exist"),
                        )
                        .with_hint("create the role first, or leave it out of the policy"));
                    }
                }
                Ok(())
            }
            PolicyChange::Attach {
                table,
                column: Some(column),
                name,
                ..
            } => {
                let policy = snapshot()?;
                let (Some(definition), Some(schemas)) = (policy.masking.get(name), &self.schemas)
                else {
                    return Ok(());
                };
                let Some((_, argument)) = policy_body(definition)?.params.first().cloned() else {
                    return Ok(());
                };
                let key = (
                    table.database.clone(),
                    table.schema.clone(),
                    table.table.clone(),
                );
                let Some(schema) = schemas.schema(&key).await? else {
                    return Ok(());
                };
                let Ok(field) = schema.field_with_name(column) else {
                    return Ok(());
                };
                let found = lakespace_sql::plan::types::lakespace_type(field);
                if found.as_ref().map(any_length) == Some(any_length(&argument)) {
                    return Ok(());
                }
                Err(LakeSpaceError::new(
                    ErrorCode::TypeMismatch,
                    format!(
                        "masking policy {name} takes {argument}, and column {column} is {}",
                        lakespace_sql::plan::types::type_name(field)
                    ),
                )
                .with_hint("attach a masking policy whose argument has the column's type"))
            }
            _ => Ok(()),
        }
    }
}

/// The body of a stored policy's `CREATE` statement.
fn policy_body(definition: &str) -> Result<lakespace_sql::ast::CreatePolicy> {
    use lakespace_sql::ast::{CreateBody, Statement};
    let mut parsed = lakespace_sql::parse(definition)?;
    match parsed.pop().map(|p| p.statement) {
        Some(Statement::Create(create)) => match create.body {
            CreateBody::RowAccessPolicy(body) | CreateBody::MaskingPolicy(body) => Ok(body),
            _ => Err(not_a_policy()),
        },
        _ => Err(not_a_policy()),
    }
}

fn not_a_policy() -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::Internal,
        "a policy change carries no policy statement",
    )
}

/// `t` with any `VARCHAR` length left out: a mask on `VARCHAR` applies to
/// every `VARCHAR(n)` column.
fn any_length(t: &lakespace_sql::types::LakeSpaceType) -> lakespace_sql::types::LakeSpaceType {
    match t {
        lakespace_sql::types::LakeSpaceType::Varchar(_) => {
            lakespace_sql::types::LakeSpaceType::Varchar(None)
        }
        other => other.clone(),
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::policy_store::StoredGrant;

    pub(crate) fn by_name(
        scope: &str,
        kind: Option<&str>,
        at: (Option<&str>, Option<&str>),
        privilege: &str,
        role: &str,
    ) -> StoredGrant {
        StoredGrant {
            scope: scope.into(),
            object_id: None,
            object_kind: kind.map(Into::into),
            database: at.0.map(Into::into),
            schema: at.1.map(Into::into),
            privilege: privilege.into(),
            role: role.into(),
            grant_option: false,
        }
    }

    pub(crate) fn on_object(id: &str, kind: &str, privilege: &str, role: &str) -> StoredGrant {
        StoredGrant {
            scope: "object".into(),
            object_id: Some(id.into()),
            object_kind: Some(kind.into()),
            database: None,
            schema: None,
            privilege: privilege.into(),
            role: role.into(),
            grant_option: false,
        }
    }

    pub(crate) const SCHEMA_ID: &str = "00000000-0000-7000-8000-000000000001";
    pub(crate) const TABLE_ID: &str = "00000000-0000-7000-8000-000000000002";

    /// `analyst` inherits `reader`; `reader` has USAGE on database `lake`
    /// and schema `lake.sales` (by object ID), and `analyst` CREATE TABLE
    /// on the schema and INSERT on all its tables.
    fn policy() -> StorePolicy {
        StorePolicy::new(StoredPrivileges {
            revision: 7,
            roles: vec![
                ("analyst".into(), vec!["reader".into()]),
                ("reader".into(), vec![]),
                ("outsider".into(), vec![]),
            ],
            grants: vec![
                by_name("database", None, (Some("lake"), None), "USAGE", "reader"),
                by_name("account", None, (None, None), "CREATE DATABASE", "analyst"),
                by_name(
                    "all",
                    Some("table"),
                    (Some("lake"), Some("sales")),
                    "INSERT",
                    "analyst",
                ),
                // Without USAGE it reads nothing.
                by_name(
                    "future",
                    Some("view"),
                    (Some("lake"), Some("sales")),
                    "SELECT",
                    "outsider",
                ),
                on_object(SCHEMA_ID, "schema", "USAGE", "reader"),
                on_object(SCHEMA_ID, "schema", "CREATE TABLE", "analyst"),
                on_object(TABLE_ID, "table", "DELETE", "analyst"),
            ],
            users: vec![("ana".into(), vec!["analyst".into()])],
            ..Default::default()
        })
    }

    fn schema() -> Securable {
        Securable::Schema {
            database: "lake".into(),
            schema: "sales".into(),
        }
    }

    pub(crate) fn table() -> Securable {
        Securable::Table(TableReference::full("lake", "sales", "orders"))
    }

    #[test]
    fn grants_by_name_and_by_live_object_id_answer_through_the_hierarchy() {
        let p = policy();
        assert_eq!(p.revision(), 7);
        let live = [
            (schema(), SCHEMA_ID.to_owned()),
            (table(), TABLE_ID.to_owned()),
        ];
        // CREATE on a schema needs CREATE TABLE there and USAGE (inherited).
        assert!(p.may("analyst", Privilege::Create, &schema(), &live[..1]));
        assert!(!p.may("reader", Privilege::Create, &schema(), &live[..1]));
        // By name, ALL TABLES IN SCHEMA, and by the table's own ID.
        assert!(p.may("analyst", Privilege::Insert, &table(), &live));
        assert!(p.may("analyst", Privilege::Delete, &table(), &live));
        assert!(p.may(
            "analyst",
            Privilege::CreateDatabase,
            &Securable::Account,
            &[]
        ));
        // A role outside the hierarchy, and a role the store does not have.
        assert!(!p.may("outsider", Privilege::Insert, &table(), &live));
        assert!(!p.may("nobody", Privilege::Insert, &table(), &live));
    }

    /// `SELECT` on a table (reads, W5 R2): granted on the table's object ID
    /// or on all tables of its schema, with `USAGE` on both.
    #[test]
    fn select_on_a_table_is_read_from_the_store() {
        let mut read = StoredPrivileges {
            revision: 1,
            roles: vec![("reader".into(), vec![]), ("auditor".into(), vec![])],
            grants: vec![
                by_name("database", None, (Some("lake"), None), "USAGE", "reader"),
                by_name("database", None, (Some("lake"), None), "USAGE", "auditor"),
                on_object(SCHEMA_ID, "schema", "USAGE", "reader"),
                on_object(SCHEMA_ID, "schema", "USAGE", "auditor"),
                on_object(TABLE_ID, "table", "SELECT", "reader"),
            ],
            users: vec![],
            ..Default::default()
        };
        let live = [
            (schema(), SCHEMA_ID.to_owned()),
            (table(), TABLE_ID.to_owned()),
        ];
        let p = StorePolicy::new(read.clone());
        assert!(p.may("reader", Privilege::Select, &table(), &live));
        assert!(!p.may("auditor", Privilege::Select, &table(), &live));
        // A table that took the name of a dropped one keeps none of its grants.
        let replaced = [
            (schema(), SCHEMA_ID.to_owned()),
            (table(), "00000000-0000-7000-8000-000000000009".to_owned()),
        ];
        assert!(!p.may("reader", Privilege::Select, &table(), &replaced));
        read.grants.push(by_name(
            "all",
            Some("table"),
            (Some("lake"), Some("sales")),
            "SELECT",
            "auditor",
        ));
        let p = StorePolicy::new(read);
        assert!(p.may("auditor", Privilege::Select, &table(), &replaced));
    }

    #[test]
    fn a_user_activates_the_roles_the_user_store_grants_through_the_hierarchy() {
        let p = policy();
        assert!(p.may_activate("ana", "analyst"));
        // reader is inherited by analyst, which ana holds.
        assert!(p.may_activate("ana", "reader"));
        assert!(!p.may_activate("ana", "outsider"));
        assert!(!p.may_activate("ana", "nobody"));
        // A user the snapshot does not have (unknown, or locked) activates nothing.
        assert!(!p.may_activate("lee", "reader"));
    }

    struct Configured;

    impl PrincipalStore for Configured {
        fn principal(&self, name: &str) -> Option<PrincipalRecord> {
            (name == "svc").then(|| PrincipalRecord {
                enabled: false,
                kind: Kind::Service,
                purposes: vec![],
            })
        }
    }

    #[test]
    fn store_users_are_known_principals_while_the_snapshot_is_fresh() {
        let store = Arc::new(StoreGrants::new(
            Arc::new(Catalog),
            Duration::from_millis(50),
        ));
        let principals = StorePrincipals {
            configured: Arc::new(Configured),
            store: store.clone(),
        };
        assert!(principals.principal("ana").is_none());
        store.replace(StoredPrivileges {
            revision: 1,
            roles: vec![("analyst".into(), vec![])],
            grants: vec![],
            users: vec![
                ("ana".into(), vec!["analyst".into()]),
                ("svc".into(), vec!["analyst".into()]),
            ],
            ..Default::default()
        });
        let ana = principals.principal("ana").expect("a store user");
        assert!(ana.enabled && ana.kind == Kind::User && ana.purposes.is_empty());
        // A configured principal is answered as configured.
        assert!(!principals.principal("svc").expect("configured").enabled);
        assert!(principals.principal("lee").is_none());
        std::thread::sleep(Duration::from_millis(80));
        assert!(principals.principal("ana").is_none());
    }

    /// A refresh that read the store before a grant committed, and finishes
    /// after the grant's own read, does not take the grant away: a read of
    /// an older revision is not installed over a newer one.
    #[test]
    fn an_older_read_does_not_replace_a_newer_snapshot() {
        let store = StoreGrants::new(Arc::new(Catalog), Duration::from_secs(30));
        let read = |revision, granted: bool| StoredPrivileges {
            revision,
            roles: vec![("reader".into(), vec![])],
            grants: if granted {
                vec![on_object(TABLE_ID, "table", "SELECT", "reader")]
            } else {
                vec![]
            },
            users: vec![],
            ..Default::default()
        };
        store.replace(read(8, true));
        store.replace(read(7, false));
        let current = store.current().expect("fresh");
        assert_eq!(current.revision(), 8);
        assert_eq!(current.granted_to("reader").count(), 1);
        // The same or a later revision is installed.
        store.replace(read(9, false));
        assert_eq!(store.current().expect("fresh").revision(), 9);
    }

    #[test]
    fn an_object_grant_follows_the_object_id_not_the_name() {
        let p = policy();
        // The schema was replaced: its name has a new ID, so the old
        // schema's USAGE and CREATE TABLE no longer apply.
        let replaced = [(schema(), "00000000-0000-7000-8000-0000000000ff".to_owned())];
        assert!(!p.may("analyst", Privilege::Create, &schema(), &replaced));
        // The table was replaced: DELETE was on the old table.
        let live = [
            (schema(), SCHEMA_ID.to_owned()),
            (table(), "00000000-0000-7000-8000-0000000000fe".to_owned()),
        ];
        assert!(!p.may("analyst", Privilege::Delete, &table(), &live));
        assert!(p.may("analyst", Privilege::Insert, &table(), &live));
        // Without the live schema there is no USAGE on it.
        assert!(!p.may("analyst", Privilege::Insert, &table(), &[]));
    }

    #[derive(Debug, Default)]
    pub(crate) struct Catalog;

    #[async_trait]
    impl LiveObjects for Catalog {
        async fn live(&self, object: &Securable) -> Result<Option<String>> {
            Ok(if *object == schema() {
                Some(SCHEMA_ID.into())
            } else if *object == table() {
                Some(TABLE_ID.into())
            } else {
                None
            })
        }

        async fn named(&self, id: &str) -> Result<Option<Named>> {
            Ok((id == TABLE_ID).then(|| Named {
                kind: "table",
                database: "lake".into(),
                schema: "sales".into(),
                name: Some("orders".into()),
            }))
        }
    }

    /// `SHOW GRANTS TO ROLE`: the role's own grants with live names; a grant
    /// on a gone object is left out; administrators and holders of the role
    /// may list them, others are refused.
    #[tokio::test]
    async fn the_grants_to_a_role_are_listed_with_live_names() {
        let grants = StoreGrants::new(Arc::new(Catalog), MAX_AGE);
        let mut read = StoredPrivileges {
            revision: 3,
            roles: vec![
                ("analyst".into(), vec!["reader".into()]),
                ("reader".into(), vec![]),
                ("outsider".into(), vec![]),
            ],
            grants: vec![
                on_object(TABLE_ID, "table", "SELECT", "reader"),
                on_object(
                    "00000000-0000-7000-8000-00000000000f",
                    "table",
                    "SELECT",
                    "reader",
                ),
                by_name(
                    "future",
                    Some("table"),
                    (Some("lake"), Some("sales")),
                    "INSERT",
                    "reader",
                ),
                by_name("database", None, (Some("lake"), None), "USAGE", "reader"),
                by_name("account", None, (None, None), "MONITOR", "analyst"),
            ],
            users: vec![],
            ..Default::default()
        };
        read.grants[0].grant_option = true;
        grants.replace(read);
        let actor = |role: &str| Actor {
            user: "ana".into(),
            role: role.into(),
        };
        let rows = grants.grants_to("reader", &actor("analyst")).await.unwrap();
        let listed: Vec<_> = rows
            .iter()
            .map(|r| {
                (
                    r.privilege.as_str(),
                    r.granted_on.as_str(),
                    r.database.as_deref(),
                    r.schema.as_deref(),
                    r.name.as_deref(),
                    r.grant_option,
                )
            })
            .collect();
        assert_eq!(
            listed,
            [
                (
                    "SELECT",
                    "table",
                    Some("lake"),
                    Some("sales"),
                    Some("orders"),
                    true
                ),
                (
                    "INSERT",
                    "future table",
                    Some("lake"),
                    Some("sales"),
                    None,
                    false
                ),
                ("USAGE", "database", Some("lake"), None, None, false),
            ]
        );
        assert!(rows.iter().all(|r| r.grantee == "reader"));
        assert_eq!(
            grants
                .grants_to("reader", &actor("securityadmin"))
                .await
                .unwrap()
                .len(),
            3
        );
        let e = grants
            .grants_to("reader", &actor("outsider"))
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::PermissionDenied);
        // SHOW EFFECTIVE ACCESS follows the same rule, with the policies'
        // expressions for an administrator role only.
        for (who, seen) in [
            ("securityadmin", Inspection::Expressions),
            ("analyst", Inspection::Effects),
            ("outsider", Inspection::Refused),
        ] {
            assert_eq!(
                grants.inspection("reader", &actor(who)).await.unwrap(),
                seen,
                "{who}"
            );
        }
    }

    /// [`Catalog`], where the table is a view.
    #[derive(Debug, Default)]
    struct Views;

    #[async_trait]
    impl LiveObjects for Views {
        async fn live(&self, object: &Securable) -> Result<Option<String>> {
            Catalog.live(object).await
        }

        async fn is_view(&self, id: &str) -> Result<bool> {
            Ok(id == TABLE_ID)
        }
    }

    #[tokio::test]
    async fn select_on_all_views_of_a_schema_reads_its_views_only() {
        let read = |scope: &str| StoredPrivileges {
            revision: 1,
            roles: vec![("auditor".into(), vec![])],
            grants: vec![
                by_name("database", None, (Some("lake"), None), "USAGE", "auditor"),
                on_object(SCHEMA_ID, "schema", "USAGE", "auditor"),
                by_name(
                    scope,
                    Some("view"),
                    (Some("lake"), Some("sales")),
                    "SELECT",
                    "auditor",
                ),
            ],
            users: vec![],
            ..Default::default()
        };
        for scope in ["all", "future"] {
            let views = StoreGrants::new(Arc::new(Views), Duration::from_secs(30));
            views.replace(read(scope));
            assert!(
                views
                    .may("auditor", Privilege::Select, &table())
                    .await
                    .unwrap()
            );
            // It grants no row changes on the view.
            assert!(
                !views
                    .may("auditor", Privilege::Insert, &table())
                    .await
                    .unwrap()
            );
            // A table of the schema is not a view.
            let tables = StoreGrants::new(Arc::new(Catalog), Duration::from_secs(30));
            tables.replace(read(scope));
            assert!(
                !tables
                    .may("auditor", Privilege::Select, &table())
                    .await
                    .unwrap()
            );
        }
        // Without USAGE on the schema the views are not read.
        let mut without = read("all");
        without.grants.remove(1);
        let views = StoreGrants::new(Arc::new(Views), Duration::from_secs(30));
        views.replace(without);
        assert!(
            !views
                .may("auditor", Privilege::Select, &table())
                .await
                .unwrap()
        );
    }

    /// [`Catalog`], where the table is a stream.
    #[derive(Debug, Default)]
    struct Streams;

    #[async_trait]
    impl LiveObjects for Streams {
        async fn live(&self, object: &Securable) -> Result<Option<String>> {
            Catalog.live(object).await
        }

        async fn is_stream(&self, id: &str) -> Result<bool> {
            Ok(id == TABLE_ID)
        }
    }

    #[tokio::test]
    async fn select_on_all_and_future_streams_reads_the_streams_of_its_scope() {
        let read = |scope: &str, kind: &str, schema: Option<&str>| StoredPrivileges {
            revision: 1,
            roles: vec![("consumer".into(), vec![])],
            grants: vec![
                by_name("database", None, (Some("lake"), None), "USAGE", "consumer"),
                on_object(SCHEMA_ID, "schema", "USAGE", "consumer"),
                by_name(
                    scope,
                    Some(kind),
                    (Some("lake"), schema),
                    "SELECT",
                    "consumer",
                ),
            ],
            users: vec![],
            ..Default::default()
        };
        let other = Securable::Table(TableReference::full("other", "sales", "orders"));
        for scope in ["all", "future"] {
            for schema in [Some("sales"), None] {
                let streams = StoreGrants::new(Arc::new(Streams), Duration::from_secs(30));
                streams.replace(read(scope, "stream", schema));
                assert!(
                    streams
                        .may("consumer", Privilege::Select, &table())
                        .await
                        .unwrap(),
                    "{scope} {schema:?}"
                );
                // Reading only: never ownership, no row changes, nothing elsewhere.
                for privilege in [Privilege::Drop, Privilege::Alter, Privilege::Insert] {
                    assert!(!streams.may("consumer", privilege, &table()).await.unwrap());
                }
                assert!(
                    !streams
                        .may("consumer", Privilege::Select, &other)
                        .await
                        .unwrap()
                );
                // A table of the scope is not a stream.
                let tables = StoreGrants::new(Arc::new(Catalog), Duration::from_secs(30));
                tables.replace(read(scope, "stream", schema));
                assert!(
                    !tables
                        .may("consumer", Privilege::Select, &table())
                        .await
                        .unwrap()
                );
                // Granted on another kind, it does not read a stream.
                streams.replace(read(scope, "task", schema));
                assert!(
                    !streams
                        .may("consumer", Privilege::Select, &table())
                        .await
                        .unwrap()
                );
            }
        }
        // Without USAGE on the schema the streams are not read.
        let mut without = read("all", "stream", Some("sales"));
        without.grants.remove(1);
        let streams = StoreGrants::new(Arc::new(Streams), Duration::from_secs(30));
        streams.replace(without);
        assert!(
            !streams
                .may("consumer", Privilege::Select, &table())
                .await
                .unwrap()
        );
    }

    #[tokio::test]
    async fn select_on_all_tables_or_views_of_a_database_reads_every_schema() {
        let read = |scope: &str, kind: &str| StoredPrivileges {
            revision: 1,
            roles: vec![("auditor".into(), vec![])],
            grants: vec![
                by_name("database", None, (Some("lake"), None), "USAGE", "auditor"),
                on_object(SCHEMA_ID, "schema", "USAGE", "auditor"),
                by_name(scope, Some(kind), (Some("lake"), None), "SELECT", "auditor"),
            ],
            users: vec![],
            ..Default::default()
        };
        let other = Securable::Table(TableReference::full("other", "sales", "orders"));
        for scope in ["all", "future"] {
            // All tables of the database, as all tables of a schema.
            let tables = StoreGrants::new(Arc::new(Catalog), Duration::from_secs(30));
            tables.replace(read(scope, "table"));
            assert!(
                tables
                    .may("auditor", Privilege::Select, &table())
                    .await
                    .unwrap()
            );
            assert!(
                !tables
                    .may("auditor", Privilege::Insert, &table())
                    .await
                    .unwrap()
            );
            assert!(
                !tables
                    .may("auditor", Privilege::Select, &other)
                    .await
                    .unwrap()
            );
            let views = StoreGrants::new(Arc::new(Views), Duration::from_secs(30));
            // All views of the database: its views are read, not its tables.
            views.replace(read(scope, "view"));
            assert!(
                views
                    .may("auditor", Privilege::Select, &table())
                    .await
                    .unwrap()
            );
            assert!(
                !views
                    .may("auditor", Privilege::Insert, &table())
                    .await
                    .unwrap()
            );
            tables.replace(read(scope, "view"));
            assert!(
                !tables
                    .may("auditor", Privilege::Select, &table())
                    .await
                    .unwrap()
            );
        }
        // USAGE on the schema is still needed.
        let mut without = read("all", "table");
        without.grants.remove(1);
        let tables = StoreGrants::new(Arc::new(Catalog), Duration::from_secs(30));
        tables.replace(without);
        assert!(
            !tables
                .may("auditor", Privilege::Select, &table())
                .await
                .unwrap()
        );
    }

    #[tokio::test]
    async fn all_and_future_tasks_stages_pipes_and_dynamic_tables_apply() {
        let read =
            |scope: &str, kind: &str, schema: Option<&str>, privilege: &str| StoredPrivileges {
                revision: 1,
                roles: vec![("operator".into(), vec![])],
                grants: vec![
                    by_name("database", None, (Some("lake"), None), "USAGE", "operator"),
                    on_object(SCHEMA_ID, "schema", "USAGE", "operator"),
                    by_name(
                        scope,
                        Some(kind),
                        (Some("lake"), schema),
                        privilege,
                        "operator",
                    ),
                ],
                users: vec![],
                ..Default::default()
            };
        let name = TableReference::full("lake", "sales", "nightly");
        let cases = [
            (
                "task",
                "OPERATE",
                Securable::Task(name.clone()),
                Privilege::Operate,
            ),
            (
                "pipe",
                "MONITOR",
                Securable::Pipe(name.clone()),
                Privilege::Monitor,
            ),
            (
                "stage",
                "READ",
                Securable::Stage(name.clone()),
                Privilege::Read,
            ),
            (
                "dynamic_table",
                "SELECT",
                Securable::DynamicTable(name.clone()),
                Privilege::Select,
            ),
        ];
        let other = TableReference::full("other", "sales", "nightly");
        for (kind, granted, object, privilege) in cases {
            for scope in ["all", "future"] {
                for schema in [Some("sales"), None] {
                    let grants = StoreGrants::new(Arc::new(Catalog), Duration::from_secs(30));
                    grants.replace(read(scope, kind, schema, granted));
                    assert!(
                        grants.may("operator", privilege, &object).await.unwrap(),
                        "{scope} {kind} {schema:?}"
                    );
                    // Never ownership, and never the same kind elsewhere.
                    assert!(
                        !grants
                            .may("operator", Privilege::Drop, &object)
                            .await
                            .unwrap()
                    );
                    let elsewhere = match &object {
                        Securable::Task(_) => Securable::Task(other.clone()),
                        Securable::Pipe(_) => Securable::Pipe(other.clone()),
                        Securable::Stage(_) => Securable::Stage(other.clone()),
                        _ => Securable::DynamicTable(other.clone()),
                    };
                    assert!(!grants.may("operator", privilege, &elsewhere).await.unwrap());
                }
            }
            // Granted on another kind, it does not apply.
            let grants = StoreGrants::new(Arc::new(Catalog), Duration::from_secs(30));
            let wrong = if kind == "task" { "pipe" } else { "task" };
            grants.replace(read("all", wrong, Some("sales"), granted));
            assert!(
                !grants.may("operator", privilege, &object).await.unwrap(),
                "{kind}"
            );
        }
    }

    /// Records each change; its read returns revision 9 with `reader`
    /// granted SELECT on the table.
    /// grant, grant option, privileges, target, role, `user/role`.
    type Recorded = (bool, bool, Vec<String>, StoreTarget, String, String);

    #[derive(Default)]
    struct Writer {
        changes: std::sync::Mutex<Vec<Recorded>>,
    }

    #[async_trait]
    impl PrivilegeWriter for Writer {
        async fn change(
            &self,
            grant: bool,
            grant_option: bool,
            privileges: &[String],
            target: &StoreTarget,
            role: &str,
            actor: &Actor,
        ) -> Result<()> {
            self.changes.lock().unwrap().push((
                grant,
                grant_option,
                privileges.to_vec(),
                target.clone(),
                role.to_owned(),
                format!("{}/{}", actor.user, actor.role),
            ));
            Ok(())
        }

        async fn read(&self) -> Result<StoredPrivileges> {
            Ok(StoredPrivileges {
                revision: 9,
                roles: vec![("reader".into(), vec![])],
                grants: vec![on_object(TABLE_ID, "table", "SELECT", "reader")],
                users: vec![],
                ..Default::default()
            })
        }
    }

    /// The store's roles: `analyst` inherits `reader`, `bo` holds
    /// `analyst`.
    struct Roles;

    #[async_trait]
    impl PrivilegeWriter for Roles {
        async fn change(
            &self,
            _: bool,
            _: bool,
            _: &[String],
            _: &StoreTarget,
            _: &str,
            _: &Actor,
        ) -> Result<()> {
            unreachable!()
        }

        async fn read(&self) -> Result<StoredPrivileges> {
            Ok(StoredPrivileges::default())
        }

        async fn listed_roles(&self, user: &str) -> Result<(Vec<RoleRow>, Vec<String>)> {
            let row = |name: &str, built_in: bool, inherits: &[&str]| RoleRow {
                name: name.into(),
                comment: (name == "analyst").then(|| "Reads sales".into()),
                built_in,
                inherits: inherits.iter().map(|r| (*r).to_owned()).collect(),
            };
            let held = if user == "bo" {
                vec!["analyst".into()]
            } else {
                vec![]
            };
            Ok((
                vec![
                    row("accountadmin", true, &[]),
                    row("analyst", false, &["reader"]),
                    row("auditor", false, &[]),
                    row("reader", false, &[]),
                ],
                held,
            ))
        }
    }

    /// `SHOW ROLES`: an administrator role sees every role; anyone else the
    /// roles they hold and their active role, with what these inherit.
    #[tokio::test]
    async fn show_roles_follows_the_app_role_list() {
        let grants = StoreGrants::new(Arc::new(Catalog), MAX_AGE).with_writer(Arc::new(Roles));
        let names = |rows: Vec<RoleRow>| rows.into_iter().map(|r| r.name).collect::<Vec<_>>();
        let as_ = |user: &str, role: &str| Actor {
            user: user.into(),
            role: role.into(),
        };
        let all = grants.roles(&as_("ana", "SECURITYADMIN")).await.unwrap();
        assert_eq!(
            names(all.clone()),
            ["accountadmin", "analyst", "auditor", "reader"]
        );
        assert_eq!(all[1].comment.as_deref(), Some("Reads sales"));
        assert!(all[0].built_in);
        assert_eq!(
            names(grants.roles(&as_("bo", "analyst")).await.unwrap()),
            ["analyst", "reader"]
        );
        assert_eq!(
            names(grants.roles(&as_("cy", "auditor")).await.unwrap()),
            ["auditor"]
        );
        // Without the store's writer there is nothing to read.
        let none = StoreGrants::new(Arc::new(Catalog), MAX_AGE);
        let e = none.roles(&as_("ana", "securityadmin")).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::FeatureUnsupported);
    }

    /// A change on one object is recorded by its live object ID, a grant by
    /// name as written; the snapshot is read again at once. An object the
    /// catalog does not have is refused before the store is asked.
    #[tokio::test]
    async fn a_change_is_recorded_by_object_id_and_read_back() {
        let writer = Arc::new(Writer::default());
        let grants = StoreGrants::new(Arc::new(Catalog), MAX_AGE).with_writer(writer.clone());
        let actor = Actor {
            user: "ana".into(),
            role: "securityadmin".into(),
        };
        let change = |on| PrivilegeChange {
            grant: true,
            grant_option: false,
            privileges: vec!["SELECT".into()],
            on,
            role: "reader".into(),
        };
        grants
            .change(
                &change(GrantOn::Object {
                    kind: "table",
                    object: table(),
                }),
                &actor,
            )
            .await
            .unwrap();
        assert_eq!(grants.current().unwrap().revision(), 9);
        grants
            .change(
                &change(GrantOn::Scope {
                    future: true,
                    kind: "table",
                    database: "lake".into(),
                    schema: Some("sales".into()),
                }),
                &actor,
            )
            .await
            .unwrap();
        let gone = Securable::Table(TableReference::full("lake", "sales", "gone"));
        let e = grants
            .change(
                &change(GrantOn::Object {
                    kind: "table",
                    object: gone,
                }),
                &actor,
            )
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::ObjectNotFound);
        let changes = writer.changes.lock().unwrap();
        assert_eq!(changes.len(), 2);
        assert_eq!(
            changes[0].3,
            StoreTarget::Object {
                id: TABLE_ID.into(),
                kind: "table"
            }
        );
        assert_eq!(
            changes[1].3,
            StoreTarget::Scope {
                scope: "future",
                database: Some("lake".into()),
                schema: Some("sales".into()),
                kind: Some("table"),
            }
        );
        assert_eq!(changes[0].5, "ana/securityadmin");
    }

    /// Without a writer, GRANT and REVOKE are refused.
    #[tokio::test]
    async fn grants_without_a_writer_refuse_changes() {
        let grants = StoreGrants::new(Arc::new(Catalog), MAX_AGE);
        let e = grants
            .change(
                &PrivilegeChange {
                    grant: true,
                    grant_option: false,
                    privileges: vec!["USAGE".into()],
                    on: GrantOn::Account,
                    role: "reader".into(),
                },
                &Actor {
                    user: "ana".into(),
                    role: "securityadmin".into(),
                },
            )
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::FeatureUnsupported);
    }

    #[tokio::test]
    async fn the_snapshot_answers_only_while_fresh() {
        let grants = StoreGrants::new(Arc::new(Catalog), Duration::from_millis(50));
        let unloaded = grants.may("analyst", Privilege::Delete, &table()).await;
        assert_eq!(unloaded.unwrap_err().code, ErrorCode::StorageUnavailable);
        grants.replace(StoredPrivileges {
            revision: 7,
            ..StoredPrivileges::default()
        });
        assert!(
            !grants
                .may("analyst", Privilege::Delete, &table())
                .await
                .unwrap()
        );
        grants.replace(StoredPrivileges {
            revision: 8,
            roles: vec![
                ("analyst".into(), vec!["reader".into()]),
                ("reader".into(), vec![]),
            ],
            grants: vec![
                by_name("database", None, (Some("lake"), None), "USAGE", "reader"),
                on_object(SCHEMA_ID, "schema", "USAGE", "reader"),
                on_object(TABLE_ID, "table", "DELETE", "analyst"),
            ],
            users: vec![],
            ..Default::default()
        });
        assert!(
            grants
                .may("analyst", Privilege::Delete, &table())
                .await
                .unwrap()
        );
        assert_eq!(grants.current().map(|p| p.revision()), Some(8));
        tokio::time::sleep(Duration::from_millis(80)).await;
        let stale = grants.may("analyst", Privilege::Delete, &table()).await;
        assert_eq!(stale.unwrap_err().code, ErrorCode::StorageUnavailable);
    }

    /// `analyst` inherits `reader`; `lake.sales.orders` has a row access
    /// policy for `reader` and a mask on `email` for `analyst`, and
    /// `lake.sales.gone` a mask on a table that no longer exists.
    pub(crate) fn with_policies() -> StoredPrivileges {
        use crate::policy_store::{StoredAttachment, StoredDataPolicy};
        let table = |t: &str| ("lake".to_owned(), "sales".to_owned(), t.to_owned());
        StoredPrivileges {
            revision: 9,
            roles: vec![
                ("analyst".into(), vec!["reader".into()]),
                ("reader".into(), vec![]),
            ],
            policies: vec![
                StoredDataPolicy {
                    name: "lake.sales.rows".into(),
                    masking: false,
                    definition: "CREATE ROW ACCESS POLICY \"lake\".\"sales\".\"rows\" \
                                 ON (region VARCHAR) AS CASE WHEN CURRENT_ROLE() IN (reader) \
                                 THEN region = 'north' ELSE TRUE END"
                        .into(),
                },
                StoredDataPolicy {
                    name: "lake.sales.email".into(),
                    masking: true,
                    definition: "CREATE MASKING POLICY \"lake\".\"sales\".\"email\" \
                                 ON (val VARCHAR) AS CASE WHEN CURRENT_ROLE() IN (analyst) \
                                 THEN NULL ELSE val END"
                        .into(),
                },
            ],
            attachments: vec![
                StoredAttachment {
                    table: table("orders"),
                    column: None,
                    policy: "lake.sales.rows".into(),
                    masking: false,
                    bound: vec!["region".into()],
                },
                StoredAttachment {
                    table: table("orders"),
                    column: Some("email".into()),
                    policy: "lake.sales.email".into(),
                    masking: true,
                    bound: vec!["email".into()],
                },
                StoredAttachment {
                    table: table("gone"),
                    column: Some("email".into()),
                    policy: "lake.sales.email".into(),
                    masking: true,
                    bound: vec!["email".into()],
                },
            ],
            ..Default::default()
        }
    }

    /// `lake.sales.orders` (region, email); no other table exists.
    pub(crate) struct Orders;

    #[async_trait]
    impl PolicySchemas for Orders {
        async fn schema(&self, table: &TableName) -> Result<Option<SchemaRef>> {
            use datafusion::arrow::datatypes::{DataType, Field, Schema};
            Ok((table.2 == "orders").then(|| {
                Arc::new(Schema::new(vec![
                    Field::new("region", DataType::Utf8, true),
                    Field::new("email", DataType::Utf8, true),
                ]))
            }))
        }
    }

    #[test]
    fn stored_policies_are_loaded_as_quoted_statements() {
        let statements = with_policies().policy_statements();
        assert!(statements.contains(
            "ALTER TABLE \"lake\".\"sales\".\"orders\" ADD ROW ACCESS POLICY \
             \"lake\".\"sales\".\"rows\" ON (\"region\");"
        ));
        assert!(statements.contains(
            "ALTER TABLE \"lake\".\"sales\".\"orders\" ALTER COLUMN \"email\" SET MASKING \
             POLICY \"lake\".\"sales\".\"email\";"
        ));
        let mut governance = Governance::from_store(Vec::new(), "1".into());
        governance.add_policies(&statements).unwrap();
        assert_eq!(governance.policy_tables().len(), 2);
    }

    /// Compiling plans a query; on a gateway runtime thread (`THREAD_STACK`),
    /// not on the test harness' small default stack.
    fn compiled(read: StoredPrivileges) -> DataPolicies {
        std::thread::Builder::new()
            .stack_size(16 << 20)
            .spawn(move || {
                tokio::runtime::Builder::new_current_thread()
                    .build()
                    .unwrap()
                    .block_on(DataPolicies::compile(&read, &Orders))
            })
            .unwrap()
            .join()
            .unwrap()
    }

    #[test]
    fn stored_policies_apply_through_the_hierarchy_and_a_broken_table_is_refused() {
        let data = compiled(with_policies());
        let orders = ("lake".to_owned(), "sales".to_owned(), "orders".to_owned());
        // reader is filtered; analyst inherits reader, so it is filtered and
        // its own mask applies too.
        let reader = data.on(&orders, "reader").unwrap().unwrap();
        assert!(reader.row_filter.is_some());
        let analyst = data.on(&orders, "analyst").unwrap().unwrap();
        assert!(analyst.row_filter.is_some());
        assert!(analyst.column_masks.iter().any(|(c, _)| c == "email"));
        // A table without stored policies has none here.
        let other = ("lake".to_owned(), "sales".to_owned(), "other".to_owned());
        assert!(data.on(&other, "analyst").unwrap().is_none());
        // A table whose schema cannot be found is refused to every role.
        let gone = ("lake".to_owned(), "sales".to_owned(), "gone".to_owned());
        let refused = data.on(&gone, "reader").unwrap_err();
        assert_eq!(refused.code, ErrorCode::PermissionDenied);
    }

    #[test]
    fn a_snapshot_not_compiled_refuses_every_table_with_a_policy() {
        let grants = StoreGrants::new(Arc::new(NoObjects), MAX_AGE);
        grants.replace(with_policies());
        let orders = ("lake".to_owned(), "sales".to_owned(), "orders".to_owned());
        let current = grants.current().unwrap();
        assert_eq!(
            current
                .data_policies()
                .on(&orders, "reader")
                .unwrap_err()
                .code,
            ErrorCode::PermissionDenied
        );
    }

    /// `lake.sales.orders` with `region VARCHAR(16)`, `email VARCHAR` and
    /// `amount INT`.
    struct Typed;

    #[async_trait]
    impl PolicySchemas for Typed {
        async fn schema(&self, table: &TableName) -> Result<Option<SchemaRef>> {
            use datafusion::arrow::datatypes::{DataType, Field, Schema};
            let region = Field::new("region", DataType::Utf8, true).with_metadata(
                std::collections::HashMap::from([(
                    "lakespace.varchar-length".to_owned(),
                    "16".to_owned(),
                )]),
            );
            Ok((table.2 == "orders").then(|| {
                Arc::new(Schema::new(vec![
                    region,
                    Field::new("email", DataType::Utf8, true),
                    Field::new("amount", DataType::Int32, true),
                ]))
            }))
        }
    }

    /// Before a policy change is written: a branch naming a role the store
    /// does not have, and a mask on a column of another type than its
    /// argument, are refused; a `VARCHAR` mask fits a `VARCHAR(n)` column.
    /// A snapshot not read yet answers no role question.
    #[tokio::test]
    async fn policy_changes_no_read_could_honour_are_refused_before_writing() {
        let create = |role: &str| PolicyChange::Create {
            name: "lake.sales.m".into(),
            masking: true,
            definition: format!(
                "CREATE MASKING POLICY \"lake\".\"sales\".\"m\" ON (v VARCHAR) \
                 AS CASE WHEN CURRENT_ROLE() IN (reader, {role}) THEN v ELSE NULL END"
            ),
            if_not_exists: false,
        };
        let attach = |column: &str| PolicyChange::Attach {
            table: lakespace_sql::plan::policy::PolicyTable {
                database: "lake".into(),
                schema: "sales".into(),
                table: "orders".into(),
            },
            column: Some(column.into()),
            name: "lake.sales.email".into(),
            bound: vec![column.into()],
        };
        let unread = StoreGrants::new(Arc::new(NoObjects), MAX_AGE).with_schemas(Arc::new(Typed));
        let stale = unread.check_policy(&create("analyst")).await.unwrap_err();
        assert_eq!(stale.code, ErrorCode::StorageUnavailable);

        let grants = StoreGrants::new(Arc::new(NoObjects), MAX_AGE).with_schemas(Arc::new(Typed));
        grants.replace(with_policies());
        grants.check_policy(&create("Analyst")).await.unwrap();
        let missing = grants.check_policy(&create("ghost")).await.unwrap_err();
        assert_eq!(missing.code, ErrorCode::ObjectNotFound);
        assert!(missing.message.contains("ghost"), "{missing:?}");

        grants.check_policy(&attach("email")).await.unwrap();
        grants.check_policy(&attach("region")).await.unwrap();
        let mismatch = grants.check_policy(&attach("amount")).await.unwrap_err();
        assert_eq!(mismatch.code, ErrorCode::TypeMismatch, "{mismatch:?}");
        // A column the snapshot cannot see is left to the store.
        grants.check_policy(&attach("nope")).await.unwrap();
    }

    /// An object catalog with no objects.
    struct NoObjects;

    #[async_trait]
    impl LiveObjects for NoObjects {
        async fn live(&self, _: &Securable) -> Result<Option<String>> {
            Ok(None)
        }
    }
}
