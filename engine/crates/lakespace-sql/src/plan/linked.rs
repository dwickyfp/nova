//! Session binding for read-only databases backed by a connection.

use std::collections::BTreeMap;
use std::sync::Arc;

use async_trait::async_trait;
use datafusion::catalog::{
    CatalogProvider, MemoryCatalogProvider, MemorySchemaProvider, SchemaProvider, TableProvider,
};
use datafusion::common::TableReference;
use sqlparser::ast::{ObjectName, Query};

use super::connections::{ConnectionInfo, connection_name};
use super::policy::{Privilege, Securable};
use super::{LakeSpaceSession, engine_error, parts, views};
use crate::ast::Create;
use crate::error::{ErrorCode, LakeSpaceError, Result};

pub struct LinkedDatabase {
    pub connection: ConnectionInfo,
    pub owner: String,
}

pub struct Reader {
    pub principal: String,
    pub role: String,
    pub session_id: String,
    pub context_version: u64,
}

#[async_trait]
pub trait LinkedCatalog: Send + Sync {
    async fn get(&self, database: &str) -> Result<Option<LinkedDatabase>>;
    async fn create(
        &self,
        database: &str,
        connection: &ConnectionInfo,
        owner: &str,
        if_missing: bool,
    ) -> Result<()>;
    async fn drop_link(&self, database: &str, connection_id: &str, owner: &str) -> Result<()>;
    async fn table(
        &self,
        reader: &Reader,
        connection: &ConnectionInfo,
        db: &str,
        schema: &str,
        table: &str,
    ) -> Result<Arc<dyn TableProvider>>;
}

impl LakeSpaceSession {
    pub fn set_linked_catalog(&mut self, catalog: Arc<dyn LinkedCatalog>) {
        self.linked_catalog = Some(catalog);
    }

    pub fn set_reader_identity(&mut self, session: String, version: u64) {
        self.reader_session = Some((session, version));
    }

    pub(super) async fn create_link(&self, c: &Create, connection: &ObjectName) -> Result<()> {
        let name = parts(&c.name);
        let [database] = name.as_slice() else {
            return Err(LakeSpaceError::new(
                ErrorCode::SyntaxError,
                "a database has a one-part name",
            ));
        };
        let database = database.to_owned();
        self.authorize(Privilege::CreateDatabase, &Securable::Account)
            .await?;
        let catalog = self.connection_catalog()?;
        let connection = self
            .visible_connection(catalog.as_ref(), &connection_name(connection)?)
            .await?
            .ok_or_else(|| {
                LakeSpaceError::new(ErrorCode::ObjectNotFound, "connection does not exist")
            })?;
        if connection.connector_type != "POSTGRES" {
            return Err(LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                "linked databases require a PostgreSQL connection",
            ));
        }
        let owner = self.role().ok_or_else(|| {
            LakeSpaceError::new(ErrorCode::PermissionDenied, "missing active role")
        })?;
        if self.ctx.catalog(&database).is_some() {
            return Err(LakeSpaceError::new(
                ErrorCode::ObjectExists,
                "database already exists",
            ));
        }
        self.linked_catalog
            .as_ref()
            .ok_or_else(|| {
                LakeSpaceError::new(
                    ErrorCode::FeatureUnsupported,
                    "the PostgreSQL reader is not configured",
                )
            })?
            .create(&database, &connection, owner, c.if_not_exists)
            .await
    }

    async fn authorize_link(&self, database: &str, link: &LinkedDatabase) -> Result<()> {
        if self.role() != Some(link.owner.as_str()) {
            self.authorize(Privilege::Usage, &Securable::Database(database.to_owned()))
                .await?;
        }
        self.authorize_connection(Privilege::Usage, &link.connection)
            .await
    }

    pub(super) async fn check_linked_target(&self, stmt: &crate::ParsedStatement) -> Result<()> {
        let Some(catalog) = &self.linked_catalog else {
            return Ok(());
        };
        let (db, schema) = self.current();
        let analysis = crate::analyze::analyze_parsed(stmt, &db, &schema);
        let Some(target) = analysis.target.map(|i| &analysis.objects[i]) else {
            return Ok(());
        };
        if matches!(
            target.access,
            crate::analyze::Access::Write
                | crate::analyze::Access::Create
                | crate::analyze::Access::Alter
                | crate::analyze::Access::Drop
        ) && target.name.len() >= 2
            && self.ctx.catalog(&target.name[0]).is_none()
            && let Some(link) = catalog.get(&target.name[0]).await?
        {
            self.authorize_link(&target.name[0], &link).await?;
            return Err(LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                "a linked database is read-only",
            ));
        }
        Ok(())
    }

    // Only this plan's state gets the foreign providers, so a later role or statement
    // cannot reuse a source connection opened under an earlier authorization.
    pub(super) async fn linked_providers(
        &self,
        query: &Query,
    ) -> Result<BTreeMap<String, Arc<dyn CatalogProvider>>> {
        let mut providers = BTreeMap::<String, Arc<dyn CatalogProvider>>::new();
        let Some(catalog) = &self.linked_catalog else {
            return Ok(providers);
        };
        for written in views::table_names(query) {
            let TableReference::Full {
                catalog: db,
                schema,
                table,
            } = self.full_name(&written)?
            else {
                continue;
            };
            if self.ctx.catalog(&db).is_some() {
                continue;
            }
            let Some(link) = catalog.get(&db).await? else {
                continue;
            };
            let (principal, role, _) = self.refresh_context()?;
            self.authorize_link(&db, &link).await?;
            let source = TableReference::full(db.clone(), schema.clone(), table.clone());
            let provider = self.policy.as_ref().ok_or_else(|| {
                LakeSpaceError::new(ErrorCode::PermissionDenied, "missing access policy")
            })?;
            super::policy::read_policy(provider.as_ref(), &source, &role).await?;
            let (sid, scv) = self.reader_session.as_ref().ok_or_else(|| {
                LakeSpaceError::new(ErrorCode::PermissionDenied, "missing reader session")
            })?;
            let reader = Reader {
                principal,
                role,
                session_id: sid.clone(),
                context_version: *scv,
            };
            let provider = providers
                .entry(db.to_string())
                .or_insert_with(|| Arc::new(MemoryCatalogProvider::new()));
            let namespace = match provider.schema(&schema) {
                Some(found) => found,
                None => {
                    let new: Arc<dyn SchemaProvider> = Arc::new(MemorySchemaProvider::new());
                    provider
                        .register_schema(&schema, new.clone())
                        .map_err(engine_error)?;
                    new
                }
            };
            if !namespace.table_exist(&table) {
                let foreign = catalog
                    .table(&reader, &link.connection, &db, &schema, &table)
                    .await?;
                namespace
                    .register_table(table.to_string(), foreign)
                    .map_err(engine_error)?;
            }
        }
        Ok(providers)
    }
}
