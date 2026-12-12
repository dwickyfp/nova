//! Internal databases (grammar/ddl.md §2, migration
//! `0037_internal_databases.sql`): `CREATE DATABASE d` makes a database the
//! deployment's own Iceberg catalog (Polaris) serves.
//!
//! Each one is a Polaris catalog of its own, `<catalog_prefix><d>`, allowed
//! only the folder `<lake_root>/<d>`, and read, written and maintained by
//! the principals of the configured template database, which are given the
//! configured catalog roles on it. Its row in
//! `lakespace_engine.internal_databases` holds its name, catalog and owner role
//! (the role that created it, which `SHOW DATABASES` reports): no address,
//! storage setting or credential.
//!
//! A create writes the row in state `creating` before it touches Polaris,
//! makes the catalog and its roles (each step accepts what exists, so a
//! repeated create finishes an interrupted one), serves the database, and
//! sets the row `ready`. A gateway serves the `ready` rows when it starts
//! and reads the table again every [`REFRESH`], so the databases other
//! gateways made are served too.
//!
//! `DROP DATABASE` sets the row `dropping` before anything in the database
//! goes (migration `0039_internal_database_drop.sql`); the session then
//! drops its schemas, and the drop removes the catalog's roles, the catalog
//! and the row, in that order, and stops serving it. Each step accepts what
//! is gone already, so a repeated drop finishes an interrupted one; a
//! `dropping` row is served until then, and its name is not taken by a
//! create. A gateway stops serving a database whose row is gone at its next
//! refresh.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use datafusion::catalog::CatalogProvider;
use lakespace_iceberg::{AddedProfiles, StorageProfiles};
use lakespace_policy::ownership::OwnershipStore;
use lakespace_sql::error::{ErrorCode, LakeSpaceError, Result};
use lakespace_sql::plan::internal::InternalDatabases;
use serde_json::{Value, json};
use tokio::sync::Mutex;
use tokio_postgres::Client;

use crate::config::{
    CatalogRoleConfig, DatabaseConfig, GatewayConfig, IcebergConfig, InternalCatalogConfig,
};
use crate::iceberg_source::{
    IcebergDatabase, IcebergSource, Readable, Sources, profile_name, read_profile,
};

/// How often a gateway reads the internal databases again.
pub const REFRESH: Duration = Duration::from_secs(30);

fn unavailable(what: &str) -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::StorageUnavailable,
        format!("the internal catalog could not {what}"),
    )
}

/// The settings of the template database every internal database uses.
struct Template {
    uri: String,
    credential: String,
    scope: String,
    storage: BTreeMap<String, String>,
    ddl_credential: Option<String>,
    engine_db: Option<String>,
    maintenance_credential: Option<String>,
}

/// The internal catalog: makes internal databases and serves them.
pub struct InternalCatalog {
    settings: Settings,
    template: Template,
    client: Mutex<Client>,
    table: String,
    served: Sources,
    names: std::sync::RwLock<Vec<String>>,
    /// Internal databases this process stopped serving and serves no more.
    dropped: std::sync::RwLock<std::collections::BTreeSet<String>>,
    /// The role that created each internal database, by name.
    owners: std::sync::RwLock<BTreeMap<String, String>>,
    added: AddedProfiles,
    profiles: Arc<StorageProfiles>,
    readable: Arc<Readable>,
    ownership: Option<Arc<dyn OwnershipStore>>,
    http: reqwest::Client,
    /// One create at a time in this process; across processes the row's
    /// primary key and Polaris's names decide.
    creating: Mutex<()>,
}

/// What the configuration says about new catalogs.
struct Settings {
    management_uri: String,
    admin_credential: String,
    realm: Option<String>,
    lake_root: String,
    catalog_prefix: String,
    storage_config: serde_json::Map<String, Value>,
    catalog_roles: Vec<CatalogRoleConfig>,
}

impl std::fmt::Debug for InternalCatalog {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("InternalCatalog")
            .field("served", &self.names)
            .finish_non_exhaustive()
    }
}

impl InternalCatalog {
    /// The internal catalog of `config`, serving the internal databases made
    /// so far; `None` when none is configured. A database that cannot be
    /// reached is left out and tried again at the next refresh.
    pub async fn open(
        config: &GatewayConfig,
        served: Sources,
        added: AddedProfiles,
        profiles: Arc<StorageProfiles>,
        readable: Arc<Readable>,
        ownership: Option<Arc<dyn OwnershipStore>>,
    ) -> std::result::Result<Option<Arc<Self>>, String> {
        let Some(internal) = &config.internal_catalog else {
            return Ok(None);
        };
        let template = config
            .databases
            .iter()
            .find(|d| d.name == internal.template)
            .ok_or("internal_catalog: template names no configured database")?;
        let engine_db = template
            .iceberg
            .engine_db
            .as_deref()
            .ok_or("internal_catalog: the template database has no engine database")?;
        let catalog = Self::connect(
            internal, template, engine_db, served, added, profiles, readable, ownership,
        )
        .await
        .map_err(|_| "the internal databases cannot be read from the engine database".to_owned())?;
        let catalog = Arc::new(catalog);
        catalog.refresh().await;
        Ok(Some(catalog))
    }

    #[allow(clippy::too_many_arguments)]
    async fn connect(
        internal: &InternalCatalogConfig,
        template: &DatabaseConfig,
        engine_db: &str,
        served: Sources,
        added: AddedProfiles,
        profiles: Arc<StorageProfiles>,
        readable: Arc<Readable>,
        ownership: Option<Arc<dyn OwnershipStore>>,
    ) -> Result<Self> {
        let (client, connection) = tokio_postgres::connect(engine_db, tokio_postgres::NoTls)
            .await
            .map_err(|_| unavailable("reach the engine database"))?;
        tokio::spawn(async move {
            if connection.await.is_err() {
                log::warn!("internal databases connection closed");
            }
        });
        let i = &template.iceberg;
        Ok(Self {
            settings: Settings {
                management_uri: internal.management_uri.trim_end_matches('/').to_owned(),
                admin_credential: internal.admin_credential.clone(),
                realm: internal.realm.clone(),
                lake_root: internal.lake_root.trim_end_matches('/').to_owned(),
                catalog_prefix: internal.catalog_prefix.clone(),
                storage_config: internal.storage_config.clone(),
                catalog_roles: internal.catalog_roles.clone(),
            },
            template: Template {
                uri: i.uri.clone(),
                credential: i.credential.clone(),
                scope: i.scope.clone(),
                storage: i.storage.clone(),
                ddl_credential: i.ddl_credential.clone(),
                engine_db: i.engine_db.clone(),
                maintenance_credential: i.maintenance_credential.clone(),
            },
            client: Mutex::new(client),
            table: "lakespace_engine.internal_databases".to_owned(),
            served,
            names: std::sync::RwLock::new(vec![]),
            dropped: std::sync::RwLock::new(std::collections::BTreeSet::new()),
            owners: std::sync::RwLock::new(BTreeMap::new()),
            added,
            profiles,
            readable,
            ownership,
            http: reqwest::Client::builder()
                .timeout(Duration::from_secs(30))
                .build()
                .map_err(|_| unavailable("start its HTTP client"))?,
            creating: Mutex::new(()),
        })
    }

    /// Reads the internal databases every [`REFRESH`] until the process ends.
    pub fn spawn_refresh(self: &Arc<Self>) -> tokio::task::JoinHandle<()> {
        let catalog = self.clone();
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(REFRESH).await;
                catalog.refresh().await;
            }
        })
    }

    /// Serves every `ready` (or `dropping`) internal database not served
    /// yet, and stops serving one whose row is gone (dropped elsewhere).
    pub async fn refresh(&self) {
        let sql = format!(
            "SELECT database_name, warehouse, owner_role, state FROM {} ORDER BY 1",
            self.table
        );
        let rows = match self.client.lock().await.query(&sql, &[]).await {
            Ok(rows) => rows,
            Err(_) => {
                log::warn!("the internal databases could not be read");
                return;
            }
        };
        let mut recorded = std::collections::BTreeSet::new();
        for row in rows {
            let (Ok(name), Ok(warehouse), Ok(state)) = (
                row.try_get::<_, String>(0),
                row.try_get::<_, String>(1),
                row.try_get::<_, String>(3),
            ) else {
                continue;
            };
            recorded.insert(name.clone());
            if state == "creating" {
                continue;
            }
            if let Ok(Some(owner)) = row.try_get::<_, Option<String>>(2) {
                self.record_owner(&name, &owner);
            }
            if self.is_internal(&name) {
                continue;
            }
            if self.serve(&name, &warehouse).await.is_err() {
                log::warn!("internal database {name} cannot be served yet");
            }
        }
        let served = self.names.read().map(|n| n.clone()).unwrap_or_default();
        for name in served.iter().filter(|n| !recorded.contains(*n)) {
            self.stop_serving(name);
        }
    }

    /// Stops serving the dropped database `name` in this process.
    fn stop_serving(&self, name: &str) {
        if let Ok(mut names) = self.names.write() {
            names.retain(|n| n != name);
        }
        if let Ok(mut dropped) = self.dropped.write() {
            dropped.insert(name.to_owned());
        }
        if let Ok(mut owners) = self.owners.write() {
            owners.remove(name);
        }
        if let Ok(mut added) = self.added.write() {
            added.remove(&profile_name(name));
        }
        self.served.remove(name);
    }

    /// The database's configuration: the template's, with its own catalog
    /// and folder. Its stage files take the template's storage user, which
    /// `crate::stage_vending` finds by the database's name.
    fn database_config(&self, name: &str, warehouse: &str) -> DatabaseConfig {
        let t = &self.template;
        DatabaseConfig {
            name: name.to_owned(),
            iceberg: IcebergConfig {
                uri: t.uri.clone(),
                warehouse: warehouse.to_owned(),
                credential: t.credential.clone(),
                scope: t.scope.clone(),
                lake_root: self.location(name),
                storage: t.storage.clone(),
                ddl_credential: t.ddl_credential.clone(),
                engine_db: t.engine_db.clone(),
                maintenance_credential: t.maintenance_credential.clone(),
                maintenance_workers: 0,
                stage_vendor: None,
            },
        }
    }

    fn record_owner(&self, name: &str, owner: &str) {
        if let Ok(mut owners) = self.owners.write() {
            owners.insert(name.to_owned(), owner.to_owned());
        }
    }

    fn location(&self, name: &str) -> String {
        format!("{}/{name}", self.settings.lake_root)
    }

    /// Connects to the database's catalog and serves it.
    async fn serve(&self, name: &str, warehouse: &str) -> Result<()> {
        let config = self.database_config(name, warehouse);
        if let Ok(mut added) = self.added.write() {
            added.insert(profile_name(name), read_profile(&config));
        }
        let source = IcebergSource::connect(
            &config,
            self.profiles.clone(),
            self.readable.clone(),
            self.ownership.clone(),
        )
        .await
        .map_err(|_| unavailable(&format!("reach the catalog of database {name}")))?;
        self.served.insert(name.to_owned(), Arc::new(source));
        if let Ok(mut dropped) = self.dropped.write() {
            dropped.remove(name);
        }
        if let Ok(mut names) = self.names.write()
            && !names.iter().any(|n| n == name)
        {
            names.push(name.to_owned());
            names.sort();
        }
        Ok(())
    }

    /// Writes the row in state `creating`, or takes over one a create left
    /// there. `LAKESPACE_OBJECT_EXISTS` when the database is `ready`.
    async fn claim(&self, name: &str, warehouse: &str, owner: &str) -> Result<()> {
        let insert = format!(
            "INSERT INTO {} (database_name, warehouse, owner_role) VALUES ($1, $2, $3)
             ON CONFLICT (database_name) DO UPDATE SET owner_role = EXCLUDED.owner_role
             WHERE {}.state = 'creating' RETURNING state",
            self.table, self.table
        );
        let client = self.client.lock().await;
        match client
            .query_opt(&insert, &[&name, &warehouse, &owner])
            .await
        {
            Ok(Some(_)) => Ok(()),
            Ok(None) => Err(LakeSpaceError::new(
                ErrorCode::ObjectExists,
                format!("database {name} already exists"),
            )),
            Err(_) => Err(unavailable("record the database")),
        }
    }

    async fn ready(&self, name: &str) -> Result<()> {
        let sql = format!(
            "UPDATE {} SET state = 'ready' WHERE database_name = $1",
            self.table
        );
        match self.client.lock().await.execute(&sql, &[&name]).await {
            Ok(1) => Ok(()),
            _ => Err(unavailable("record the database as ready")),
        }
    }

    /// Makes the Polaris catalog `warehouse` at the database's folder, and
    /// gives the configured principal roles their catalog roles on it.
    async fn make_catalog(&self, name: &str, warehouse: &str) -> Result<()> {
        let token = self.admin_token().await?;
        let location = self.location(name);
        let mut storage = self.settings.storage_config.clone();
        storage.insert("allowedLocations".into(), json!([location]));
        self.management(
            reqwest::Method::POST,
            "/catalogs",
            json!({"catalog": {
                "name": warehouse,
                "type": "INTERNAL",
                "properties": {"default-base-location": location},
                "storageConfigInfo": storage,
            }}),
            &token,
        )
        .await?;
        for role in &self.settings.catalog_roles {
            let roles = format!("/catalogs/{warehouse}/catalog-roles");
            self.management(
                reqwest::Method::POST,
                &roles,
                json!({"catalogRole": {"name": role.catalog_role}}),
                &token,
            )
            .await?;
            for privilege in &role.privileges {
                self.management(
                    reqwest::Method::PUT,
                    &format!("{roles}/{}/grants", role.catalog_role),
                    json!({"grant": {"type": "catalog", "privilege": privilege}}),
                    &token,
                )
                .await?;
            }
            self.management(
                reqwest::Method::PUT,
                &format!(
                    "/principal-roles/{}/catalog-roles/{warehouse}",
                    role.principal_role
                ),
                json!({"catalogRole": {"name": role.catalog_role}}),
                &token,
            )
            .await?;
        }
        Ok(())
    }

    fn request(&self, method: reqwest::Method, url: &str) -> reqwest::RequestBuilder {
        let request = self.http.request(method, url);
        match &self.settings.realm {
            Some(realm) => request.header("Polaris-Realm", realm),
            None => request,
        }
    }

    /// A bearer token for the admin principal. Neither the credential nor
    /// any response body is ever quoted.
    async fn admin_token(&self) -> Result<String> {
        let (id, secret) = self
            .settings
            .admin_credential
            .split_once(':')
            .ok_or_else(|| unavailable("sign in"))?;
        let form = format!(
            "grant_type=client_credentials&client_id={}&client_secret={}&scope={}",
            form_value(id),
            form_value(secret),
            form_value("PRINCIPAL_ROLE:ALL")
        );
        let url = format!(
            "{}/v1/oauth/tokens",
            self.template.uri.trim_end_matches('/')
        );
        let response = self
            .request(reqwest::Method::POST, &url)
            .header("Content-Type", "application/x-www-form-urlencoded")
            .body(form)
            .send()
            .await
            .map_err(|_| unavailable("sign in"))?;
        if !response.status().is_success() {
            return Err(unavailable("sign in"));
        }
        let body: Value = response.json().await.map_err(|_| unavailable("sign in"))?;
        body["access_token"]
            .as_str()
            .map(str::to_owned)
            .ok_or_else(|| unavailable("sign in"))
    }

    /// One management call; a conflict (it exists) is success.
    async fn management(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Value,
        token: &str,
    ) -> Result<()> {
        let url = format!("{}{path}", self.settings.management_uri);
        let response = self
            .request(method, &url)
            .bearer_auth(token)
            .json(&body)
            .send()
            .await
            .map_err(|_| unavailable("reach its management service"))?;
        let status = response.status();
        if status.is_success() || status == reqwest::StatusCode::CONFLICT {
            return Ok(());
        }
        Err(LakeSpaceError::new(
            ErrorCode::StorageUnavailable,
            format!("the internal catalog refused to set up the database (HTTP {status})"),
        ))
    }
}

impl InternalCatalog {
    /// One management removal; what is gone already is success.
    async fn remove(&self, path: &str, token: &str) -> Result<()> {
        let url = format!("{}{path}", self.settings.management_uri);
        let response = self
            .request(reqwest::Method::DELETE, &url)
            .bearer_auth(token)
            .send()
            .await
            .map_err(|_| unavailable("reach its management service"))?;
        let status = response.status();
        if status.is_success() || status == reqwest::StatusCode::NOT_FOUND {
            return Ok(());
        }
        Err(LakeSpaceError::new(
            ErrorCode::StorageUnavailable,
            format!("the internal catalog refused to remove the database (HTTP {status})"),
        ))
    }

    /// The warehouse of the `dropping` row of `name`; `None` when there is
    /// no such row.
    async fn dropping(&self, name: &str) -> Result<Option<String>> {
        let sql = format!(
            "SELECT warehouse FROM {} WHERE database_name = $1 AND state = 'dropping'",
            self.table
        );
        match self.client.lock().await.query_opt(&sql, &[&name]).await {
            Ok(row) => Ok(row.and_then(|r| r.try_get::<_, String>(0).ok())),
            Err(_) => Err(unavailable("read the database")),
        }
    }
}

/// `application/x-www-form-urlencoded` encoding of one value.
fn form_value(value: &str) -> String {
    value
        .bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

#[async_trait]
impl InternalDatabases for InternalCatalog {
    async fn create(&self, database: &str, owner_role: &str) -> Result<()> {
        let _one = self.creating.lock().await;
        if self.is_internal(database) {
            return Err(LakeSpaceError::new(
                ErrorCode::ObjectExists,
                format!("database {database} already exists"),
            ));
        }
        let warehouse = format!("{}{database}", self.settings.catalog_prefix);
        if let Err(e) = self.claim(database, &warehouse, owner_role).await {
            if e.code == ErrorCode::ObjectExists {
                // Another gateway made it: serve it here too.
                self.refresh().await;
            }
            return Err(e);
        }
        self.make_catalog(database, &warehouse).await?;
        self.serve(database, &warehouse).await?;
        self.ready(database).await?;
        self.record_owner(database, owner_role);
        Ok(())
    }

    fn served(&self) -> Vec<(String, Arc<dyn CatalogProvider>)> {
        let names = self.names.read().map(|n| n.clone()).unwrap_or_default();
        names
            .into_iter()
            .filter_map(|name| {
                let source = self.served.get(&name)?;
                let catalog: Arc<dyn CatalogProvider> =
                    Arc::new(IcebergDatabase(Arc::clone(source)));
                Some((name, catalog))
            })
            .collect()
    }

    fn is_internal(&self, database: &str) -> bool {
        self.names
            .read()
            .is_ok_and(|names| names.iter().any(|n| n == database))
    }

    fn owner(&self, database: &str) -> Option<String> {
        self.owners.read().ok()?.get(database).cloned()
    }

    fn dropped(&self, database: &str) -> bool {
        !self.is_internal(database)
            && self
                .dropped
                .read()
                .is_ok_and(|dropped| dropped.contains(database))
    }

    async fn begin_drop(&self, database: &str) -> Result<()> {
        let _one = self.creating.lock().await;
        let sql = format!(
            "UPDATE {} SET state = 'dropping' WHERE database_name = $1 \
             AND state IN ('ready', 'dropping') RETURNING state",
            self.table
        );
        let marked = self
            .client
            .lock()
            .await
            .query_opt(&sql, &[&database])
            .await
            .map_err(|_| unavailable("record the drop of the database"))?;
        if marked.is_some() {
            return Ok(());
        }
        // Gone, or being created: neither is dropped here.
        self.refresh().await;
        Err(LakeSpaceError::new(
            ErrorCode::ObjectNotFound,
            format!("database {database} does not exist"),
        ))
    }

    async fn finish_drop(&self, database: &str) -> Result<()> {
        let _one = self.creating.lock().await;
        let Some(warehouse) = self.dropping(database).await? else {
            // Finished by another gateway: only stop serving it here.
            self.stop_serving(database);
            return Ok(());
        };
        let token = self.admin_token().await?;
        for role in &self.settings.catalog_roles {
            self.remove(
                &format!("/catalogs/{warehouse}/catalog-roles/{}", role.catalog_role),
                &token,
            )
            .await?;
        }
        self.remove(&format!("/catalogs/{warehouse}"), &token)
            .await?;
        let sql = format!(
            "DELETE FROM {} WHERE database_name = $1 AND state = 'dropping'",
            self.table
        );
        self.client
            .lock()
            .await
            .execute(&sql, &[&database])
            .await
            .map_err(|_| unavailable("remove the database's record"))?;
        self.stop_serving(database);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::form_value;

    #[test]
    fn form_values_are_percent_encoded() {
        assert_eq!(form_value("abc-_.~09"), "abc-_.~09");
        assert_eq!(form_value("PRINCIPAL_ROLE:ALL"), "PRINCIPAL_ROLE%3AALL");
        assert_eq!(form_value("a+b/c=&"), "a%2Bb%2Fc%3D%26");
    }
}
