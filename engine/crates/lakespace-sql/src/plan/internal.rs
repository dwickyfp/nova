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
//! database exists. Dropping one is refused for now.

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
