//! The static policy and sign-in of a configured gateway (see [`config`]).
//!
//! [`build`] opens the configured tables once, compiles each grant's row
//! filter and masks against its table's schema, and returns the
//! [`Authenticator`] and the [`SessionFactory`] the Flight SQL service runs
//! with. Every session reads the same tables under the same policy.
//!
//! [`config`]: crate::config

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::sync::Arc;

use async_trait::async_trait;
use datafusion::catalog::{CatalogProvider, SchemaProvider, TableProvider};
use datafusion::catalog::{MemoryCatalogProvider, MemorySchemaProvider};
use datafusion::common::{DFSchema, TableReference};
use datafusion::datasource::file_format::parquet::ParquetFormat;
use datafusion::datasource::listing::{
    ListingOptions, ListingTable, ListingTableConfig, ListingTableUrl,
};
use datafusion::execution::SessionStateBuilder;
use datafusion::prelude::SessionContext;
use nova_sql::error::{ErrorCode, NovaError, Result as NovaResult};
use nova_sql::plan::NovaSession;
use nova_sql::plan::policy::{PolicyProvider, TablePolicy};
use sha2::{Digest, Sha256};

use crate::assertion::{Kind, PrincipalRecord, PrincipalStore};
use crate::auth::{Authenticator, Principal};
use crate::config::{GatewayConfig, hex};
use crate::iceberg_source::{IcebergHistory, IcebergSource, IcebergTable};
use crate::sessions::SessionFactory;

/// Role name to full table name to the compiled policy.
type Grants = BTreeMap<String, BTreeMap<String, TablePolicy>>;

/// The configured grants. A table a role has no grant on is refused.
pub struct StaticPolicy {
    grants: Grants,
    principals: BTreeMap<String, PrincipalRecord>,
    activations: BTreeMap<String, BTreeSet<String>>,
    revision: String,
}

impl fmt::Debug for StaticPolicy {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("StaticPolicy")
            .field("revision", &self.revision)
            .finish_non_exhaustive()
    }
}

impl PolicyProvider for StaticPolicy {
    fn table_policy(&self, table: &TableReference, role: &str) -> NovaResult<TablePolicy> {
        self.grants
            .get(role)
            .and_then(|tables| tables.get(&table.to_string()))
            .cloned()
            .ok_or_else(|| {
                NovaError::new(
                    ErrorCode::PermissionDenied,
                    format!("role {role} cannot read table {table}"),
                )
                .with_hint("use a role that is granted the table")
            })
    }

    fn may_activate(&self, user: &str, role: &str) -> NovaResult<bool> {
        Ok(self
            .activations
            .get(user)
            .is_some_and(|roles| roles.contains(role)))
    }

    fn revision(&self) -> NovaResult<String> {
        Ok(self.revision.clone())
    }
}

impl PrincipalStore for StaticPolicy {
    fn principal(&self, name: &str) -> Option<PrincipalRecord> {
        self.principals.get(name).cloned()
    }
}

/// A configured user's stored password.
struct Credential {
    salt: Vec<u8>,
    hash: Vec<u8>,
    default_role: String,
}

/// Password sign-in against the configured users (tests).
pub struct StaticUsers {
    users: BTreeMap<String, Credential>,
}

#[async_trait]
impl Authenticator for StaticUsers {
    async fn authenticate(&self, user: &str, password: &str) -> Option<Principal> {
        let c = self.users.get(user)?;
        let mut h = Sha256::new();
        h.update(&c.salt);
        h.update(password.as_bytes());
        let digest = h.finalize();
        // Compare every byte, so the time taken does not tell how much of
        // the hash matched.
        let diff = digest
            .iter()
            .zip(&c.hash)
            .fold(0u8, |acc, (a, b)| acc | (a ^ b));
        (diff == 0 && c.hash.len() == digest.len()).then(|| Principal {
            user: user.to_owned(),
            role: c.default_role.clone(),
        })
    }
}

/// What a configured gateway runs with.
pub struct Built {
    pub auth: Arc<dyn Authenticator>,
    pub factory: Arc<SessionFactory>,
    pub policy: Arc<StaticPolicy>,
}

/// Opens the tables and compiles the policy. Any table that cannot be read
/// and any policy expression that does not compile fails the start.
pub async fn build(config: &GatewayConfig, text: &str) -> Result<Built, String> {
    let probe = SessionContext::new();
    let iceberg = match &config.iceberg {
        Some(c) => Some(Arc::new(IcebergSource::connect(c).await?)),
        None => None,
    };
    let mut tables: BTreeMap<String, Arc<dyn TableProvider>> = BTreeMap::new();
    for t in &config.tables {
        let opened: datafusion::error::Result<Arc<dyn TableProvider>> =
            match (&t.parquet, &t.iceberg, &iceberg) {
                (Some(path), _, _) => parquet_table(&probe, &path.to_string_lossy()).await,
                (None, Some(ident), Some(source)) => IcebergTable::open(source.clone(), ident)
                    .await
                    .map(|t| Arc::new(t) as Arc<dyn TableProvider>),
                _ => Err(datafusion::error::DataFusionError::Plan("no source".into())),
            };
        // The error is not quoted: it may name storage locations.
        let table = opened.map_err(|_| format!("table {} cannot be opened", t.name))?;
        tables.insert(t.name.clone(), table);
    }
    let profiles = iceberg.as_ref().map(|s| s.profiles.clone());

    let mut grants: Grants = BTreeMap::new();
    for r in &config.roles {
        let mut by_table = BTreeMap::new();
        for g in &r.grants {
            let schema = DFSchema::try_from(tables[&g.table].schema().as_ref().clone())
                .map_err(|_| format!("table {} has no usable schema", g.table))?;
            let compile = |what: &str, sql: &str| {
                probe.parse_sql_expr(sql, &schema).map_err(|_| {
                    format!(
                        "the {what} of role {} on table {} does not compile",
                        r.name, g.table
                    )
                })
            };
            let row_filter = match &g.row_filter {
                Some(sql) => Some(compile("row filter", sql)?),
                None => None,
            };
            let mut column_masks = vec![];
            for (column, sql) in &g.masks {
                if schema.field_with_unqualified_name(column).is_err() {
                    return Err(format!(
                        "role {} masks column {column}, which table {} does not have",
                        r.name, g.table
                    ));
                }
                column_masks.push((column.clone(), compile("mask", sql)?));
            }
            by_table.insert(
                g.table.clone(),
                TablePolicy {
                    row_filter,
                    column_masks,
                },
            );
        }
        grants.insert(r.name.clone(), by_table);
    }

    // A disabled principal activates nothing.
    let activations = config
        .users
        .iter()
        .filter(|u| u.enabled)
        .map(|u| (u.name.clone(), u.roles.iter().cloned().collect()))
        .collect();
    let principals = config
        .users
        .iter()
        .map(|u| {
            (
                u.name.clone(),
                PrincipalRecord {
                    enabled: u.enabled,
                    kind: if u.kind == "service" {
                        Kind::Service
                    } else {
                        Kind::User
                    },
                    purposes: u.purposes.clone(),
                },
            )
        })
        .collect();
    // The revision changes with any change to the file.
    let revision = format!("{:x}", Sha256::digest(text.as_bytes()))[..16].to_owned();
    let policy = Arc::new(StaticPolicy {
        grants,
        principals,
        activations,
        revision,
    });

    // Password sign-in only for enabled users that have a password.
    let users = config
        .users
        .iter()
        .filter(|u| u.enabled)
        .filter_map(|u| {
            Some((
                u.name.clone(),
                Credential {
                    salt: hex(u.salt.as_deref()?)?,
                    hash: hex(u.password_sha256.as_deref()?)?,
                    default_role: u.default_role.clone()?,
                },
            ))
        })
        .collect();

    let session_policy = policy.clone();
    let factory: Arc<SessionFactory> = Arc::new(move |_: &Principal| {
        let mut session = NovaSession::new();
        let ctx = session.context();
        for (name, table) in &tables {
            let parts: Vec<&str> = name.split('.').collect();
            let catalog = ctx.catalog(parts[0]).unwrap_or_else(|| {
                let c: Arc<dyn CatalogProvider> = Arc::new(MemoryCatalogProvider::new());
                ctx.register_catalog(parts[0], c.clone());
                c
            });
            let schema = catalog.schema(parts[1]).unwrap_or_else(|| {
                let s: Arc<dyn SchemaProvider> = Arc::new(MemorySchemaProvider::new());
                // A memory catalog accepts any schema.
                let _ = catalog.register_schema(parts[1], s.clone());
                s
            });
            let _ = schema.register_table(parts[2].to_owned(), table.clone());
        }
        if let Some(profiles) = &profiles {
            // Iceberg scans find their storage profile in the session config.
            let profiles = profiles.clone();
            let installed = session.with_state(|state| {
                let config = state.config().clone().with_extension(profiles);
                Ok(SessionStateBuilder::new_from_existing(state)
                    .with_config(config)
                    .build())
            });
            if installed.is_err() {
                // Without profiles Iceberg scans refuse to read: fail closed.
                eprintln!("nova-gateway: storage profiles could not be installed in a session");
            }
        }
        session.set_time_travel(Arc::new(IcebergHistory));
        session.set_policy_provider(session_policy.clone());
        session
    });

    Ok(Built {
        auth: Arc::new(StaticUsers { users }),
        factory,
        policy,
    })
}

async fn parquet_table(
    ctx: &SessionContext,
    path: &str,
) -> datafusion::error::Result<Arc<dyn TableProvider>> {
    let url = ListingTableUrl::parse(path)?;
    let options =
        ListingOptions::new(Arc::new(ParquetFormat::default())).with_file_extension(".parquet");
    let schema = options.infer_schema(&ctx.state(), &url).await?;
    let config = ListingTableConfig::new(url)
        .with_listing_options(options)
        .with_schema(schema);
    Ok(Arc::new(ListingTable::try_new(config)?))
}
