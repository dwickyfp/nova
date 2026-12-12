//! Internal databases (grammar/ddl.md §2): `CREATE DATABASE d` makes a
//! database the deployment's own Iceberg catalog serves, with its own
//! catalog and lake folder. Nothing about it is stored per database but its
//! name and owner role: the gateway takes the catalog address, storage and
//! principals from its configuration.
//!
//! The statement needs `CREATE DATABASE` on the account. The new database
//! is then attached to every session, and the creating role is granted
//! `USAGE` and `CREATE SCHEMA` on it through the policy store, as the
//! signed-in user: a store that refuses (the role is not an administrator
//! role) leaves a notice instead of failing the statement, since the
//! database exists.
//!
//! `DROP DATABASE d [CASCADE | RESTRICT]` drops one: the role that created
//! it may, as may a role the policy grants `DROP` on it. `RESTRICT`
//! (the default) refuses while it holds anything but empty schemas;
//! `CASCADE` drops its schemas as `DROP SCHEMA ... CASCADE` does. The
//! grants by name on it go from the policy store first, then the database
//! is marked as being dropped, its schemas go, and its catalog and record
//! last; a drop that stops half way is finished by running it again.

use std::sync::Arc;

use async_trait::async_trait;
use datafusion::catalog::CatalogProvider;

use super::policy::{Privilege, Securable};
use super::{LakeSpaceSession, parts};
use crate::ast::Create;
use crate::error::{ErrorCode, LakeSpaceError, Result};

/// The databases the deployment's own catalog serves, made with
/// `CREATE DATABASE`.
#[async_trait]
pub trait InternalDatabases: Send + Sync {
    /// Makes the database `database` owned by `owner_role` and serves it.
    /// `LAKESPACE_OBJECT_EXISTS` when it exists already.
    async fn create(&self, database: &str, owner_role: &str) -> Result<()>;

    /// The internal databases served now, to attach to a session that does
    /// not hold them yet.
    fn served(&self) -> Vec<(String, Arc<dyn CatalogProvider>)>;

    /// Whether `database` is an internal database.
    fn is_internal(&self, database: &str) -> bool {
        self.served().iter().any(|(name, _)| name == database)
    }

    /// The role that created the internal `database` with `CREATE DATABASE`,
    /// which `SHOW DATABASES` reports as its `owner_role`; `None` when it is
    /// not recorded.
    fn owner(&self, database: &str) -> Option<String> {
        let _ = database;
        None
    }

    /// Records that the internal `database` is being dropped, before
    /// anything in it is: a drop that stops half way is finished by the next
    /// `DROP DATABASE` of that name, and the name is not taken by a create
    /// meanwhile. The database stays served until [`finish_drop`]
    /// (Self::finish_drop). `LAKESPACE_OBJECT_NOT_FOUND` when no such
    /// database is recorded.
    async fn begin_drop(&self, database: &str) -> Result<()> {
        let _ = database;
        Err(LakeSpaceError::new(
            ErrorCode::FeatureUnsupported,
            "DROP DATABASE of an internal database is not served by this deployment",
        ))
    }

    /// Whether `database` was an internal database this process stopped
    /// serving (dropped here or elsewhere) and is not served again. A
    /// session that attached it before still holds its catalog; it lets go
    /// of it ([`LakeSpaceSession::attach_internal_databases`]).
    fn dropped(&self, database: &str) -> bool {
        let _ = database;
        false
    }

    /// Removes the internal `database`, which [`begin_drop`](Self::begin_drop)
    /// marked and whose schemas are dropped: its catalog, then its record,
    /// and stops serving it. Repeating it after a failure finishes it.
    async fn finish_drop(&self, database: &str) -> Result<()> {
        let _ = database;
        Err(LakeSpaceError::new(
            ErrorCode::FeatureUnsupported,
            "DROP DATABASE of an internal database is not served by this deployment",
        ))
    }
}

impl LakeSpaceSession {
    pub fn set_internal_databases(&mut self, databases: Arc<dyn InternalDatabases>) {
        self.internal_databases = Some(databases);
    }

    /// Attaches the internal databases made since this session opened.
    pub fn attach_internal_databases(&self) {
        let Some(internal) = &self.internal_databases else {
            return;
        };
        for (name, catalog) in internal.served() {
            if self.ctx.catalog(&name).is_none() {
                self.ctx.register_catalog(name, catalog);
            }
        }
        // A dropped internal database leaves this session too, so its name
        // is not mistaken for a configured database and can be made again.
        // The session's catalog list is rebuilt without it: deregistering
        // asks the catalog to give up its schemas first, which an Iceberg
        // database does not do.
        let names = self.ctx.catalog_names();
        if !names.iter().any(|name| internal.dropped(name)) {
            return;
        }
        use datafusion::catalog::{CatalogProviderList, MemoryCatalogProviderList};
        let kept = MemoryCatalogProviderList::new();
        let state = self.ctx.state_ref();
        let mut state = state.write();
        let list = state.catalog_list().clone();
        for name in names {
            if internal.dropped(&name) {
                continue;
            }
            if let Some(catalog) = list.catalog(&name) {
                kept.register_catalog(name, catalog);
            }
        }
        state.register_catalog_list(Arc::new(kept));
    }

    /// The creating role of each internal database served now, by name.
    pub(super) fn internal_database_owners(&self) -> Vec<(String, String)> {
        let Some(internal) = &self.internal_databases else {
            return vec![];
        };
        internal
            .served()
            .into_iter()
            .filter_map(|(name, _)| internal.owner(&name).map(|owner| (name, owner)))
            .collect()
    }

    /// `CREATE DATABASE [IF NOT EXISTS] d`.
    pub(super) async fn create_internal(&self, c: &Create) -> Result<()> {
        let name = parts(&c.name);
        let [database] = name.as_slice() else {
            return Err(LakeSpaceError::new(
                ErrorCode::SyntaxError,
                "a database has a one-part name",
            ));
        };
        let database = database.to_owned();
        if c.or_replace {
            return Err(LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                "CREATE OR REPLACE DATABASE is not served",
            )
            .with_hint("use IF NOT EXISTS"));
        }
        if !plain(&database) {
            return Err(LakeSpaceError::new(
                ErrorCode::SyntaxError,
                "a database name uses lower-case letters, digits and underscores and starts with a letter",
            ));
        }
        let internal = self.internal_databases.clone().ok_or_else(|| {
            LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                "CREATE DATABASE is not served: this deployment has no internal catalog configured",
            )
            .with_hint("ask an administrator to configure the internal catalog of the gateway")
        })?;
        self.authorize(Privilege::CreateDatabase, &Securable::Account)
            .await?;
        let owner = self
            .role()
            .ok_or_else(|| LakeSpaceError::new(ErrorCode::PermissionDenied, "missing active role"))?
            .to_owned();
        self.attach_internal_databases();
        let linked = match &self.linked_catalog {
            Some(links) => links.get(&database).await?.is_some(),
            None => false,
        };
        if self.ctx.catalog(&database).is_some() || linked {
            if c.if_not_exists {
                self.leave_notice(format!(
                    "database {database} already exists; nothing was created"
                ));
                return Ok(());
            }
            return Err(LakeSpaceError::new(
                ErrorCode::ObjectExists,
                format!("database {database} already exists"),
            ));
        }
        match internal.create(&database, &owner).await {
            Err(e) if e.code == ErrorCode::ObjectExists && c.if_not_exists => {
                self.attach_internal_databases();
                self.leave_notice(format!(
                    "database {database} already exists; nothing was created"
                ));
                return Ok(());
            }
            other => other?,
        }
        self.attach_internal_databases();
        self.grant_creator(&database, &owner).await;
        self.create_public_schema(&database, &owner).await;
        Ok(())
    }

    /// `DROP DATABASE d [CASCADE | RESTRICT]` of the internal database `d`.
    pub(super) async fn drop_internal(&self, database: &str, cascade: bool) -> Result<()> {
        let internal = self.internal_databases.clone().ok_or_else(|| {
            LakeSpaceError::new(ErrorCode::Internal, "no internal databases are served")
        })?;
        let role = self
            .role()
            .ok_or_else(|| LakeSpaceError::new(ErrorCode::PermissionDenied, "missing active role"))?
            .to_owned();
        if internal.owner(database).as_deref() != Some(role.as_str()) {
            self.authorize(Privilege::Drop, &Securable::Database(database.to_owned()))
                .await
                .map_err(|e| {
                    if e.code == ErrorCode::PermissionDenied {
                        LakeSpaceError::new(
                            ErrorCode::PermissionDenied,
                            format!("only the role that created database {database} may drop it"),
                        )
                    } else {
                        e
                    }
                })?;
        }
        let hook = self.table_ddl.clone().ok_or_else(|| {
            LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                format!("database {database} does not take DDL"),
            )
        })?;
        // RESTRICT: nothing but empty schemas, before anything changes.
        let held = hook.database_contents(database).await?;
        if !cascade && !held.is_empty() {
            let shown: Vec<&str> = held.iter().take(10).map(String::as_str).collect();
            let more = if held.len() > shown.len() {
                format!(" and {} more", held.len() - shown.len())
            } else {
                String::new()
            };
            return Err(LakeSpaceError::new(
                ErrorCode::DependentObjects,
                format!(
                    "database {database} cannot be dropped: it holds {}{more}",
                    shown.join(", ")
                ),
            )
            .with_hint(format!(
                "drop them first, or use DROP DATABASE {database} CASCADE"
            )));
        }
        // The grants by name on it go first: the store refuses while a row
        // access or masking policy is defined in it or attached to one of its
        // tables, and nothing has changed yet.
        if let Some(grants) = self.policy.as_ref().and_then(|p| p.grants()) {
            grants
                .drop_database_grants(database, &self.actor()?)
                .await?;
        }
        // Then the intent, before any schema, table or catalog goes.
        internal.begin_drop(database).await?;
        let again = |e: LakeSpaceError| {
            let cascade = if cascade { " CASCADE" } else { "" };
            e.with_hint(format!(
                "database {database} is being dropped: run DROP DATABASE {database}{cascade} \
                 again to finish"
            ))
        };
        let mut schemas = self
            .ctx
            .catalog(database)
            .map(|c| c.schema_names())
            .unwrap_or_default();
        schemas.sort();
        for schema in schemas {
            match hook.drop_schema(database, &schema, cascade).await {
                Ok(()) => {}
                Err(e) if e.code == ErrorCode::ObjectNotFound => {}
                Err(e) => return Err(again(e)),
            }
        }
        internal.finish_drop(database).await.map_err(again)
    }

    /// Every new database holds schema `public`, owned by the creating role
    /// (NSQL-NAME-003). A failure leaves a notice: the database is made
    /// either way, and `CREATE SCHEMA public` finishes it.
    async fn create_public_schema(&self, database: &str, role: &str) {
        let Some(hook) = self.table_ddl.clone() else {
            return;
        };
        let new = super::ddl::NewSchema {
            owner_role: Some(role.to_owned()),
            ..Default::default()
        };
        match hook
            .create_schema(database, super::schemas::PUBLIC, &new)
            .await
        {
            Ok(_) => {}
            Err(e) if e.code == ErrorCode::ObjectExists => {}
            Err(_) => self.leave_notice(format!(
                "database {database} was created without schema public;                  run CREATE SCHEMA {database}.public to add it"
            )),
        }
    }

    /// Grants the creating role what it needs to use its new database. A
    /// refusal leaves a notice: the database is made either way.
    async fn grant_creator(&self, database: &str, role: &str) {
        let Some(grants) = self.policy.as_ref().and_then(|p| p.grants()) else {
            return;
        };
        let granted = match self.actor() {
            Ok(actor) => grants.grant_database_creator(database, role, &actor).await,
            Err(e) => Err(e),
        };
        if granted.is_err() {
            self.leave_notice(format!(
                "database {database} was created, but USAGE and CREATE SCHEMA on it could not be \
                 granted to role {role}; ask an administrator to grant them"
            ));
        }
    }
}

/// A database name the catalog and lake folder can carry as written.
fn plain(name: &str) -> bool {
    let mut chars = name.chars();
    chars.next().is_some_and(|c| c.is_ascii_lowercase())
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
        && name.len() <= 63
}

#[cfg(test)]
mod tests {
    use super::plain;

    #[test]
    fn database_names_are_plain_lower_case_identifiers() {
        assert!(plain("sales"));
        assert!(plain("sales_2026"));
        assert!(!plain("Sales"));
        assert!(!plain("2026_sales"));
        assert!(!plain("sales-eu"));
        assert!(!plain(""));
        assert!(!plain(&"a".repeat(64)));
    }
}
