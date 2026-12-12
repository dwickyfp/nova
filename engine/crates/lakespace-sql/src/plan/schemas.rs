//! Schemas (grammar/ddl.md §2): `CREATE SCHEMA` with `CREATE` on its
//! database, and `DROP SCHEMA` with `DROP` (or `OWNERSHIP`) on the schema,
//! through the session's table DDL hook. `DROP` is `RESTRICT` unless
//! `CASCADE` is written. Schema `public` is dropped only with its database.
//!
//! `CREATE DATABASE d` makes an internal database ([`super::internal`]);
//! `CREATE DATABASE d FROM CONNECTION c` links one ([`super::linked`]).
//! `DROP DATABASE` drops a linked database, or an internal one
//! ([`super::internal`]); a database the deployment configures stays.

use crate::ast::{Create, CreateBody, Drop, DropBehavior, ObjectKind};
use crate::error::{ErrorCode, LakeSpaceError, Result};

use super::{LakeSpaceSession, ddl, parts, policy};

/// The schema every database holds.
pub const PUBLIC: &str = "public";

impl LakeSpaceSession {
    /// `database.schema` from a schema name as written: one part names a
    /// schema of the current database.
    pub(super) fn schema_name(
        &self,
        name: &sqlparser::ast::ObjectName,
    ) -> Result<(String, String)> {
        let (database, _) = self.current();
        match parts(name).as_slice() {
            [s] => Ok((database, s.clone())),
            [d, s] => Ok((d.clone(), s.clone())),
            _ => Err(LakeSpaceError::new(
                ErrorCode::SyntaxError,
                "a schema name has at most two parts",
            )),
        }
    }

    /// `CREATE SCHEMA [IF NOT EXISTS] s [COMMENT = '...'] [RETENTION = n DAYS]`.
    pub(crate) async fn create_schema(&self, c: &Create) -> Result<()> {
        let properties = match &c.body {
            CreateBody::Database {
                from_connection: Some(connection),
                properties,
            } => {
                if !properties.is_empty() || c.or_replace {
                    return Err(LakeSpaceError::new(
                        ErrorCode::FeatureUnsupported,
                        "properties and OR REPLACE are not supported on a linked database",
                    ));
                }
                return self.create_link(c, connection).await;
            }
            CreateBody::Database { properties, .. } => {
                if !properties.is_empty() {
                    return Err(LakeSpaceError::new(
                        ErrorCode::FeatureUnsupported,
                        "CREATE DATABASE takes no properties yet",
                    ));
                }
                return self.create_internal(c).await;
            }
            CreateBody::Schema { clone: Some(_), .. } => {
                return Err(LakeSpaceError::new(
                    ErrorCode::FeatureUnsupported,
                    "CREATE SCHEMA ... CLONE is not served yet",
                ));
            }
            CreateBody::Schema { properties, .. } => properties,
            _ => return Err(LakeSpaceError::new(ErrorCode::Internal, "not a schema")),
        };
        if c.or_replace {
            return Err(LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                "CREATE OR REPLACE SCHEMA is not served yet",
            )
            .with_hint("drop the schema first, or use IF NOT EXISTS"));
        }
        let (database, schema) = self.schema_name(&c.name)?;
        self.authorize(
            policy::Privilege::Create,
            &policy::Securable::Database(database.clone()),
        )
        .await?;
        let new = ddl::NewSchema {
            owner_role: self.role.clone(),
            ..ddl::schema_properties(properties)?
        };
        let Some(hook) = self.table_ddl.clone() else {
            return Err(LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                format!("database {database} does not take DDL"),
            ));
        };
        match hook.create_schema(&database, &schema, &new).await {
            Err(e) if e.code == ErrorCode::ObjectExists && c.if_not_exists => {
                self.leave_notice(format!(
                    "schema {database}.{schema} already exists; nothing was created"
                ));
                Ok(())
            }
            other => other.map(|created| self.leave_created(created)),
        }
    }

    /// `DROP SCHEMA [IF EXISTS] s [RESTRICT | CASCADE]`.
    pub(crate) async fn drop_schema(&self, d: &Drop) -> Result<()> {
        if d.kind == ObjectKind::Database {
            let name = parts(&d.name);
            if let ([database], Some(catalog)) = (name.as_slice(), &self.linked_catalog)
                && let Some(link) = catalog.get(database).await?
            {
                let role = self.role().ok_or_else(|| {
                    LakeSpaceError::new(ErrorCode::PermissionDenied, "missing active role")
                })?;
                if role != link.owner {
                    return Err(LakeSpaceError::new(
                        ErrorCode::PermissionDenied,
                        "only the linked database owner may drop it",
                    ));
                }
                return catalog.drop_link(database, &link.connection.id, role).await;
            }
            let [database] = name.as_slice() else {
                return Err(LakeSpaceError::new(
                    ErrorCode::SyntaxError,
                    "a database has a one-part name",
                ));
            };
            self.attach_internal_databases();
            if let Some(internal) = &self.internal_databases
                && internal.is_internal(database)
            {
                let cascade = d.behavior == Some(DropBehavior::Cascade);
                return self.drop_internal(database, cascade).await;
            }
            if self.ctx.catalog(database).is_some() {
                return Err(LakeSpaceError::new(
                    ErrorCode::FeatureUnsupported,
                    format!("database {database} is configured by the deployment and is not dropped in SQL"),
                )
                .with_hint(
                    "DROP DATABASE drops a database made with CREATE DATABASE or linked with \
                     CREATE DATABASE ... FROM CONNECTION",
                ));
            }
            if d.if_exists {
                self.leave_notice(format!(
                    "database {database} does not exist; nothing was dropped"
                ));
                return Ok(());
            }
            return Err(LakeSpaceError::new(
                ErrorCode::ObjectNotFound,
                format!("database {database} does not exist"),
            ));
        }
        let (database, schema) = self.schema_name(&d.name)?;
        let named = datafusion::common::TableReference::full(database.clone(), schema.clone(), "");
        if !self
            .authorize_drop(
                policy::Privilege::Drop,
                &policy::Securable::Schema {
                    database: database.clone(),
                    schema: schema.clone(),
                },
                d.if_exists,
                self.object_exists(super::ddl::RecordKind::Schema, &named),
            )
            .await?
        {
            self.leave_notice(format!(
                "schema {database}.{schema} does not exist; nothing was dropped"
            ));
            return Ok(());
        }
        if schema == PUBLIC {
            return Err(LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                format!("schema {database}.{PUBLIC} is dropped only with its database"),
            )
            .with_hint("drop the tables and views in it instead"));
        }
        let Some(hook) = self.table_ddl.clone() else {
            return Err(LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                format!("database {database} does not take DDL"),
            ));
        };
        let cascade = d.behavior == Some(DropBehavior::Cascade);
        match hook.drop_schema(&database, &schema, cascade).await {
            Err(e) if e.code == ErrorCode::ObjectNotFound && d.if_exists => {
                self.leave_notice(format!(
                    "schema {database}.{schema} does not exist; nothing was dropped"
                ));
                Ok(())
            }
            other => other,
        }
    }
}
