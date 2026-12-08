//! The tables a session's active role may read, for catalog listings
//! (Flight SQL `GetCatalogs`, `GetDbSchemas`, `GetTables`).
//!
//! A listing shows what a read would allow and nothing more: a table is
//! listed when the policy provider grants the active role a policy on it,
//! with the schema a `SELECT *` of it would return under that policy.
//! As for a read, a table the provider refuses is still listed when the
//! policy store names the active role its owner or grants it `SELECT`
//! (`policy::owned_reads`).
//! A table the provider refuses (`LAKESPACE_PERMISSION_DENIED`) is left out;
//! any other provider error, or a provider without an active role, fails
//! the whole listing. A database or schema is listed only when it holds a
//! listed table.
//!
//! Each table's owner, creation time and comment come from the session's
//! table DDL hook ([`TableDdl::objects`](super::ddl::TableDdl::objects)),
//! once per database; a table it has no record of has none.

use std::collections::HashMap;
use std::time::SystemTime;

use arrow::datatypes::SchemaRef;
use datafusion::catalog::TableProvider;
use datafusion::common::TableReference;
use datafusion::datasource::provider_as_source;
use datafusion::logical_expr::{LogicalPlanBuilder, TableType};

use crate::error::{ErrorCode, LakeSpaceError, Result};

use super::{LakeSpaceSession, engine_error, policy};

/// A table the active role may read.
#[derive(Debug, Clone)]
pub struct ListedTable {
    pub database: String,
    pub schema: String,
    pub name: String,
    /// `TABLE` or `VIEW`.
    pub table_type: &'static str,
    /// The columns a read returns under the role's policy.
    pub columns: SchemaRef,
    /// The role that created the table, when LakeSpace recorded it.
    pub owner_role: Option<String>,
    pub created_at: Option<SystemTime>,
    pub comment: Option<String>,
    /// What the object catalog records about the table's schema.
    pub schema_record: Option<super::ddl::ObjectInfo>,
}

type DescribeListing =
    fn(Option<&dyn TableProvider>, Option<&super::views::ViewDefinition>, &SchemaRef) -> SchemaRef;

impl LakeSpaceSession {
    /// The tables the active role may read, in name order.
    pub async fn readable_tables(&self) -> Result<Vec<ListedTable>> {
        self.readable_tables_with_schema(|_, _, schema| schema.clone())
            .await
    }

    /// Derive listing metadata from the same provider whose schema the active role sees.
    pub async fn readable_tables_with_schema(
        &self,
        describe: DescribeListing,
    ) -> Result<Vec<ListedTable>> {
        self.check_stream_trigger_listing()?;
        let role = match (&self.policy, &self.role) {
            (Some(_), None) => {
                return Err(LakeSpaceError::new(
                    ErrorCode::PermissionDenied,
                    "the session has no active role",
                )
                .with_hint("USE ROLE <role> first"));
            }
            (_, role) => role.clone(),
        };
        let mut out = vec![];
        let mut databases = match &self.sandbox_database {
            Some(database) => vec![database.clone()],
            None => self.ctx.catalog_names(),
        };
        databases.sort();
        // The per-statement catalogs (`lakespace$...`) hold no user tables.
        databases.retain(|d| !d.starts_with("lakespace$"));
        for database in databases {
            let Some(catalog) = self.ctx.catalog(&database) else {
                continue;
            };
            let mut recorded: HashMap<(String, String), super::ddl::ObjectInfo> = HashMap::new();
            let mut schemas_recorded: HashMap<String, super::ddl::ObjectInfo> = HashMap::new();
            if let Some(hook) = &self.table_ddl {
                for info in hook.objects(&database).await? {
                    if info.kind == super::ddl::RecordKind::Schema {
                        schemas_recorded.insert(info.schema.clone(), info);
                    } else {
                        recorded.insert((info.schema.clone(), info.name.clone()), info);
                    }
                }
            }
            let first = out.len();
            let mut schemas = catalog.schema_names();
            schemas.sort();
            for schema_name in schemas {
                let Some(schema) = catalog.schema(&schema_name) else {
                    continue;
                };
                let mut tables = schema.table_names();
                tables.sort();
                for name in tables {
                    let Some(table) = schema.table(&name).await.map_err(engine_error)? else {
                        continue;
                    };
                    let reference = TableReference::full(
                        database.as_str(),
                        schema_name.as_str(),
                        name.as_str(),
                    );
                    let table_type = match table.table_type() {
                        TableType::View => "VIEW",
                        TableType::Base | TableType::Temporary => "TABLE",
                    };
                    let plan = LogicalPlanBuilder::scan(
                        reference.clone(),
                        provider_as_source(table.clone()),
                        None,
                    )
                    .and_then(|b| b.build())
                    .map_err(engine_error)?;
                    let plan = match (&self.policy, &role) {
                        (Some(provider), Some(role)) => {
                            // As a read decides (`govern`): a table the
                            // provider refuses is still listed when the
                            // policy store names the role its owner, or
                            // grants it SELECT with USAGE on the way.
                            let reads = policy::owned_reads(
                                &plan,
                                provider.as_ref(),
                                role,
                                (&database, &schema_name),
                            )
                            .await?;
                            match policy::apply(
                                plan,
                                &reads,
                                role,
                                (&database, &schema_name),
                                self.time_zone().as_deref().unwrap_or("UTC"),
                            ) {
                                Ok(plan) => plan,
                                Err(e) if e.code == ErrorCode::PermissionDenied => continue,
                                Err(e) => return Err(e),
                            }
                        }
                        _ => plan,
                    };
                    let info = recorded.remove(&(schema_name.clone(), name.clone()));
                    out.push(ListedTable {
                        database: database.clone(),
                        schema: schema_name.clone(),
                        name,
                        table_type,
                        columns: describe(Some(table.as_ref()), None, plan.schema().inner()),
                        owner_role: info.as_ref().and_then(|i| i.owner_role.clone()),
                        created_at: info.as_ref().and_then(|i| i.created_at),
                        comment: info.and_then(|i| i.comment),
                        schema_record: schemas_recorded.get(&schema_name).cloned(),
                    });
                }
            }
            // Recorded views, which the catalog does not hold: listed when
            // the role may read them, with the columns a read returns.
            let mut views: Vec<_> = recorded
                .into_values()
                .filter(|i| i.kind == super::ddl::RecordKind::View)
                .collect();
            views.sort_by(|a, b| (&a.schema, &a.name).cmp(&(&b.schema, &b.name)));
            for info in views {
                let reference = TableReference::full(
                    database.as_str(),
                    info.schema.as_str(),
                    info.name.as_str(),
                );
                let Some(hook) = &self.table_ddl else { break };
                let Some(view) = hook.view(&reference).await? else {
                    continue;
                };
                let columns = match self.view_columns(&reference, &view).await {
                    Ok(c) => c,
                    Err(e) if e.code == ErrorCode::PermissionDenied => continue,
                    // An invalid view stays visible, without columns.
                    Err(_) => std::sync::Arc::new(arrow::datatypes::Schema::empty()),
                };
                out.push(ListedTable {
                    database: database.clone(),
                    schema_record: schemas_recorded.get(&info.schema).cloned(),
                    schema: info.schema,
                    name: info.name,
                    table_type: "VIEW",
                    columns: describe(None, Some(&view), &columns),
                    owner_role: info.owner_role,
                    created_at: info.created_at,
                    comment: info.comment,
                });
            }
            out[first..].sort_by(|a, b| (&a.schema, &a.name).cmp(&(&b.schema, &b.name)));
        }
        Ok(out)
    }
}
