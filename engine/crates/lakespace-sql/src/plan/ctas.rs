//! `CREATE TABLE t [(columns)] ... AS query` (grammar/ddl.md §3,
//! NSQL-DDL-015).
//!
//! - **Privileges.** `CREATE` on the schema, and the role reads the query's
//!   inputs under its own row filters and masks, as any query does. The
//!   creating role owns the new table.
//! - **Columns.** Without a column list the table takes the query's column
//!   names, LakeSpace types and nullability. With one, the query returns as many
//!   columns, cast by position to the declared types; a value that does not
//!   fit fails the statement.
//! - **One step.** The session's [`TableDdl::create_table_as`] hook makes
//!   the table appear with all its rows or not at all. `IF NOT EXISTS` on
//!   an existing table runs nothing and leaves a notice.
//! - Not served yet: `OR REPLACE` with `AS query` and a query that reads a
//!   stream (`LAKESPACE_FEATURE_UNSUPPORTED`).
//!
//! [`TableDdl::create_table_as`]: super::ddl::TableDdl::create_table_as

use sqlparser::ast::ObjectName;

use crate::ast::{ParsedStatement, Statement};
use crate::error::{ErrorCode, LakeSpaceError, Result};

use super::ddl::{self, CreateAs, NewColumn};
use super::dml::InsertColumn;
use super::params::Parameters;
use super::{LakeSpaceSession, policy, types};

impl LakeSpaceSession {
    /// Runs a checked `CREATE TABLE ... AS query`.
    /// `CREATE TABLE`, with or without `AS` a query.
    pub(super) async fn run_create(
        &self,
        stmt: &ParsedStatement,
        c: &crate::ast::Create,
        params: &Parameters,
    ) -> Result<()> {
        match ddl::plan_create(c).map_err(|e| e.at(stmt.position))? {
            ddl::CreatePlan::Table(planned) => self.run_table_ddl(&c.name, planned).await,
            ddl::CreatePlan::As(create) => {
                self.create_table_as(stmt, &c.name, create, params).await
            }
        }
        .map_err(|e| e.at_if_unset(Some(stmt.position)))
    }

    pub(super) async fn create_table_as(
        &self,
        stmt: &ParsedStatement,
        name: &ObjectName,
        create: CreateAs,
        params: &Parameters,
    ) -> Result<()> {
        let reference = self.full_name(name)?;
        self.authorize(
            policy::Privilege::Create,
            &policy::Securable::Schema {
                database: reference.catalog().unwrap_or_default().to_owned(),
                schema: reference.schema().unwrap_or_default().to_owned(),
            },
        )
        .await?;
        let Some(hook) = &self.table_ddl else {
            return Err(LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                format!("the database of table {reference} does not take DDL"),
            ));
        };
        // An existing name: the query does not run.
        if self.ctx.table_provider(reference.clone()).await.is_ok() {
            if create.if_not_exists {
                self.leave_notice(format!(
                    "table {reference} already exists; nothing was created"
                ));
                return Ok(());
            }
            return Err(LakeSpaceError::new(
                ErrorCode::ObjectExists,
                format!("table {reference} already exists"),
            ));
        }
        let parsed = ParsedStatement {
            statement: Statement::Query(create.query),
            ..stmt.clone()
        };
        let (plan, consumes, access) = self.plan_consuming(&parsed, params).await?;
        if !consumes.is_empty() {
            return Err(
                ddl::unsupported("CREATE TABLE ... AS SELECT that reads a stream")
                    .with_hint("create the table, then INSERT INTO it from the stream"),
            );
        }
        let fields = self.dynamic_output_fields(&plan)?;
        let mut definition = create.definition;
        if definition.columns.is_empty() {
            for field in fields.iter() {
                let data_type = types::lakespace_type(field).ok_or_else(|| {
                    LakeSpaceError::new(
                        ErrorCode::TypeMismatch,
                        format!(
                            "the query's column {} has no type a table column can take",
                            field.name()
                        ),
                    )
                    .with_hint("CAST the column to a LakeSpace type")
                })?;
                ddl::storable(&data_type)?;
                definition.columns.push(NewColumn {
                    name: field.name().clone(),
                    data_type,
                    nullable: field.is_nullable(),
                    comment: None,
                    default: None,
                });
            }
            ddl::distinct_columns(&definition.columns)?;
            ddl::partitioned_columns(&definition)?;
        } else if definition.columns.len() != fields.len() {
            return Err(LakeSpaceError::new(
                ErrorCode::TypeMismatch,
                format!(
                    "the table declares {} columns but its query returns {}",
                    definition.columns.len(),
                    fields.len()
                ),
            ));
        }
        let target: Vec<InsertColumn> = definition
            .columns
            .iter()
            .map(|c| {
                let field = types::arrow_field(&c.name, &c.data_type);
                InsertColumn {
                    name: c.name.clone(),
                    data_type: field.data_type().clone(),
                    nullable: c.nullable,
                    has_default: false,
                    write_default: None,
                    // A VARIANT or UUID column keeps its extension type.
                    extension: field
                        .metadata()
                        .iter()
                        .filter(|(k, _)| k.starts_with("ARROW:extension:"))
                        .map(|(k, v)| (k.clone(), v.clone()))
                        .collect(),
                }
            })
            .collect();
        let slots: Vec<usize> = (0..target.len()).collect();
        let rows = self
            .shaped_rows(plan, access, &target, &slots, false)
            .await?;
        let (created, _) = hook
            .create_table_as(
                &reference,
                &ddl::NewTable {
                    owner_role: self.role.clone(),
                    ..definition
                },
                rows,
            )
            .await?;
        self.leave_created(created);
        Ok(())
    }
}
