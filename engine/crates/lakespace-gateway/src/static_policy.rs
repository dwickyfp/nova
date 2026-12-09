//! The static policy and sign-in of a configured gateway (see [`config`]).
//!
//! [`build`] opens the configured Parquet tables and connects to each
//! catalog database, and returns the [`Authenticator`] and the
//! [`SessionFactory`] the Flight SQL service runs with. Every session reads
//! the same databases under the same policy.
//!
//! A grant's row filter and masks are SQL over the table's columns. They are
//! compiled when the table is first seen: at start for Parquet tables and
//! catalog tables that exist then (a policy that does not compile stops the
//! start), otherwise on the first read, where one that does not compile
//! refuses the table. A compiled policy is bound to the columns it reads by
//! name and Iceberg field ID (`TablePolicy::bound`): the table keeps its
//! current columns, a scan where a bound column was renamed, dropped or
//! re-added is refused, and `ALTER TABLE` refuses to rename, drop or retype
//! a column a grant's policy reads.
//!
//! [`config`]: crate::config

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fmt;
use std::sync::{Arc, Mutex};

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
use lakespace_iceberg::StorageProfiles;
use lakespace_policy::{Governance, LakeSpacePolicy};
use lakespace_sql::error::{ErrorCode, LakeSpaceError, Result as LakeSpaceResult};
use lakespace_sql::plan::LakeSpaceSession;
use lakespace_sql::plan::policy::{BoundColumn, PolicyProvider, Privilege, Securable, TablePolicy};
use sha2::{Digest, Sha256};

use crate::assertion::{Kind, PrincipalRecord, PrincipalStore};
use crate::auth::{Authenticator, Principal};
use crate::config::{GatewayConfig, PrivilegeKind, hex};
use crate::iceberg_source::{
    IcebergDatabase, IcebergDdl, IcebergHistory, IcebergMaintenance, IcebergSource, Readable,
    Sources, profile_name, read_profile,
};
use crate::sessions::SessionFactory;

/// A grant as configured: SQL over the table's columns.
#[derive(Clone, Default)]
struct Grant {
    row_filter: Option<String>,
    masks: Vec<(String, String)>,
}

impl Grant {
    fn is_plain(&self) -> bool {
        self.row_filter.is_none() && self.masks.is_empty()
    }
}

/// The configured grants and privileges. A table a role has no grant on is
/// refused, and so is every DDL privilege the role is not given.
pub struct StaticPolicy {
    /// Role name to full table name to the grant.
    grants: BTreeMap<String, BTreeMap<String, Grant>>,
    /// Compiled policies, by role and table.
    compiled: Mutex<HashMap<(String, String), TablePolicy>>,
    readable: Arc<Readable>,
    probe: SessionContext,
    /// Role name to (privilege, `database.schema` or full table name).
    privileges: BTreeMap<String, BTreeSet<(Option<PrivilegeKind>, Privilege, String)>>,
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

fn cannot_apply(table: &str) -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::PermissionDenied,
        format!("the access policy for table {table} cannot be applied"),
    )
}

impl StaticPolicy {
    /// Compiles `role`'s grant on `table` against the table's current
    /// columns, bound to the columns it reads. The error names the role, the
    /// table and what failed.
    fn compile(&self, role: &str, table: &str, grant: &Grant) -> Result<TablePolicy, String> {
        let columns = self
            .readable
            .columns(table)
            .ok_or_else(|| format!("table {table} has not been seen"))?;
        let schema = DFSchema::try_from(columns.as_ref().clone())
            .map_err(|_| format!("table {table} has no usable schema"))?;
        let compile = |what: &str, sql: &str| {
            self.probe
                .parse_sql_expr(sql, &schema)
                .map_err(|_| format!("the {what} of role {role} on table {table} does not compile"))
        };
        let row_filter = match &grant.row_filter {
            Some(sql) => Some(compile("row filter", sql)?),
            None => None,
        };
        let mut column_masks = vec![];
        for (column, sql) in &grant.masks {
            if schema.field_with_unqualified_name(column).is_err() {
                return Err(format!(
                    "role {role} masks column {column}, which table {table} does not have"
                ));
            }
            column_masks.push((column.clone(), compile("mask", sql)?));
        }
        let mut read: BTreeSet<String> = column_masks.iter().map(|(c, _)| c.clone()).collect();
        for e in row_filter.iter().chain(column_masks.iter().map(|(_, e)| e)) {
            read.extend(e.column_refs().into_iter().map(|c| c.name.clone()));
        }
        let bound = read
            .iter()
            .map(|c| {
                columns
                    .field_with_name(c)
                    .map(BoundColumn::of)
                    .map_err(|_| format!("table {table} has no column {c}"))
            })
            .collect::<Result<_, String>>()?;
        Ok(TablePolicy {
            row_filter,
            column_masks,
            bound,
        })
    }
}

/// Every word of `sql` as a name would resolve (unquoted ones lowercased):
/// a superset of the columns it reads.
fn words(sql: &str) -> Vec<String> {
    use datafusion::sql::sqlparser::dialect::GenericDialect;
    use datafusion::sql::sqlparser::tokenizer::{Token, Tokenizer};
    Tokenizer::new(&GenericDialect {}, sql)
        .tokenize()
        .map(|tokens| {
            tokens
                .into_iter()
                .filter_map(|t| match t {
                    Token::Word(w) if w.quote_style.is_some() => Some(w.value),
                    Token::Word(w) => Some(w.value.to_lowercase()),
                    _ => None,
                })
                .collect()
        })
        .unwrap_or_default()
}

impl PolicyProvider for StaticPolicy {
    fn table_policy(&self, table: &TableReference, role: &str) -> LakeSpaceResult<TablePolicy> {
        let name = table.to_string();
        let grant = self
            .grants
            .get(role)
            .and_then(|tables| tables.get(&name))
            .ok_or_else(|| {
                LakeSpaceError::new(
                    ErrorCode::PermissionDenied,
                    format!("role {role} cannot read table {table}"),
                )
                .with_hint("use a role that is granted the table")
            })?;
        if grant.is_plain() {
            return Ok(TablePolicy::default());
        }
        let key = (role.to_owned(), name.clone());
        if let Some(p) = self.compiled.lock().ok().and_then(|c| c.get(&key).cloned()) {
            return Ok(p);
        }
        // Fail closed: a policy that does not fit the table refuses it.
        let compiled = self
            .compile(role, &name, grant)
            .map_err(|_| cannot_apply(&name))?;
        if let Ok(mut c) = self.compiled.lock() {
            c.insert(key, compiled.clone());
        }
        Ok(compiled)
    }

    fn dynamic_table_policy(
        &self,
        table: &TableReference,
        role: &str,
    ) -> LakeSpaceResult<TablePolicy> {
        if !self.may(
            role,
            Privilege::Select,
            &Securable::DynamicTable(table.clone()),
        )? {
            return Err(cannot_apply(&table.to_string()));
        }
        if self
            .grants
            .get(role)
            .is_some_and(|tables| tables.contains_key(&table.to_string()))
        {
            return self.table_policy(table, role);
        }
        Ok(TablePolicy::default())
    }

    fn may_activate(&self, user: &str, role: &str) -> LakeSpaceResult<bool> {
        Ok(self
            .activations
            .get(user)
            .is_some_and(|roles| roles.contains(role)))
    }

    fn sandbox_roles(&self, role: &str, database: &str) -> LakeSpaceResult<Option<Vec<String>>> {
        let in_database = |name: &str| name.split_once('.').is_some_and(|(db, _)| db == database);
        let confined =
            !role.eq_ignore_ascii_case("accountadmin")
                && self
                    .grants
                    .get(role)
                    .into_iter()
                    .flat_map(|tables| tables.keys())
                    .all(|t| in_database(t))
                && self.privileges.get(role).into_iter().flatten().all(
                    |(kind, privilege, object)| {
                        *kind != Some(PrivilegeKind::Connection)
                            && *privilege != Privilege::CreateConnection
                            && object != "account"
                            && (object == database || in_database(object))
                    },
                );
        Ok(confined.then(|| vec![role.to_owned()]))
    }

    fn revision(&self) -> LakeSpaceResult<String> {
        Ok(self.revision.clone())
    }

    /// Every column any role's row filter or masks on `table` read or
    /// replace, as compiled against the table's current columns; a grant
    /// not compiled yet is compiled now.
    fn bound_columns(&self, table: &TableReference) -> LakeSpaceResult<Vec<String>> {
        let name = table.to_string();
        let mut columns = BTreeSet::new();
        for (role, by_table) in &self.grants {
            let Some(grant) = by_table.get(&name).filter(|g| !g.is_plain()) else {
                continue;
            };
            // A grant that no longer compiles (its table is refused on read)
            // guards every name its SQL mentions.
            match self.table_policy(table, role) {
                Ok(p) => columns.extend(p.bound.into_iter().map(|b| b.name)),
                Err(_) => {
                    columns.extend(grant.masks.iter().map(|(c, _)| c.clone()));
                    for sql in grant
                        .row_filter
                        .iter()
                        .chain(grant.masks.iter().map(|(_, e)| e))
                    {
                        columns.extend(words(sql));
                    }
                }
            }
        }
        Ok(columns.into_iter().collect())
    }

    fn may(&self, role: &str, privilege: Privilege, object: &Securable) -> LakeSpaceResult<bool> {
        let on = match object {
            Securable::Database(database) => database.clone(),
            Securable::Schema { database, schema } => format!("{database}.{schema}"),
            Securable::Table(t)
            | Securable::Task(t)
            | Securable::Pipe(t)
            | Securable::DynamicTable(t)
            | Securable::Stage(t)
            | Securable::Function(t) => t.to_string(),
            Securable::Account => "account".to_owned(),
            Securable::Connection(c) => c.clone(),
        };
        let kind = match object {
            Securable::Task(_) => Some(PrivilegeKind::Task),
            Securable::Pipe(_) => Some(PrivilegeKind::Pipe),
            Securable::DynamicTable(_) => Some(PrivilegeKind::DynamicTable),
            Securable::Connection(_) => Some(PrivilegeKind::Connection),
            Securable::Stage(_) => Some(PrivilegeKind::Stage),
            Securable::Function(_) => Some(PrivilegeKind::Function),
            _ => None,
        };
        Ok(self
            .privileges
            .get(role)
            .is_some_and(|p| p.contains(&(kind, privilege, on))))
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
    pub(crate) refresh: Option<Arc<IcebergDdl>>,
    pub task_catalogs: Vec<(String, Arc<crate::objects::ObjectCatalog>)>,
    pub factory: Arc<SessionFactory>,
    /// The static policy, or the LakeSpace policy engine with a governance script.
    pub policy: Arc<dyn PolicyProvider>,
    /// The configured principals: kind, purposes and whether enabled.
    pub principals: Arc<dyn PrincipalStore>,
    /// The policy store's object ownership, with `policy_store`; `None`
    /// without a policy database.
    pub ownership: Option<Arc<dyn lakespace_policy::ownership::OwnershipStore>>,
    /// The policy store's impersonation grants as last read (never loaded
    /// without a policy store), and the task that reads them again.
    pub impersonations: Arc<crate::impersonation::Snapshot>,
    pub impersonation_refresh: Option<tokio::task::JoinHandle<()>>,
    /// The task that reads the policy store's privileges again, with a
    /// policy store and an object catalog.
    pub grants_refresh: Option<tokio::task::JoinHandle<()>>,
}

/// Opens the Parquet tables, connects to the catalog databases and
/// compiles every policy whose table exists. A table that cannot be read,
/// a catalog that cannot be reached and a policy expression that does not
/// compile fail the start.
/// The live schema of a configured table or of an Iceberg table, for the
/// policy store's policies.
struct GatewaySchemas {
    sources: Sources,
    tables: BTreeMap<String, datafusion::arrow::datatypes::SchemaRef>,
}

#[async_trait]
impl crate::store_grants::PolicySchemas for GatewaySchemas {
    async fn schema(
        &self,
        table: &lakespace_policy::TableName,
    ) -> LakeSpaceResult<Option<datafusion::arrow::datatypes::SchemaRef>> {
        let (database, schema, name) = table;
        match self.sources.get(database) {
            Some(source) => source.policy_schema(schema, name).await.map_err(|_| {
                // Not quoted: the error may name storage locations.
                LakeSpaceError::new(
                    ErrorCode::StorageUnavailable,
                    format!("table {database}.{schema}.{name} cannot be opened"),
                )
            }),
            None => Ok(self
                .tables
                .get(&format!("{database}.{schema}.{name}"))
                .cloned()),
        }
    }
}

pub async fn build(config: &GatewayConfig, text: &str) -> Result<Built, String> {
    let probe = SessionContext::new();
    let mut grants: BTreeMap<String, BTreeMap<String, Grant>> = BTreeMap::new();
    let mut granted = BTreeSet::new();
    let mut governed = BTreeSet::new();
    let mut privileges: BTreeMap<String, BTreeSet<(Option<PrivilegeKind>, Privilege, String)>> =
        BTreeMap::new();
    for r in &config.roles {
        let mut by_table = BTreeMap::new();
        for g in &r.grants {
            let grant = Grant {
                row_filter: g.row_filter.clone(),
                masks: g
                    .masks
                    .iter()
                    .map(|(c, e)| (c.clone(), e.clone()))
                    .collect(),
            };
            granted.insert(g.table.clone());
            if !grant.is_plain() {
                governed.insert(g.table.clone());
            }
            by_table.insert(g.table.clone(), grant);
        }
        grants.insert(r.name.clone(), by_table);
        let held = r
            .privileges
            .iter()
            .map(|p| {
                if p.kind == Some(PrivilegeKind::DynamicTable) && p.privilege == "select" {
                    granted.insert(p.on.clone());
                }
                let privilege = match p.privilege.as_str() {
                    "create" => Privilege::Create,
                    "create task" => Privilege::CreateTask,
                    "select" => Privilege::Select,
                    "create dynamic table" => Privilege::CreateDynamicTable,
                    "create model" => Privilege::CreateModel,
                    "create semantic view" => Privilege::CreateSemanticView,
                    "alter" => Privilege::Alter,
                    "drop" => Privilege::Drop,
                    "operate" => Privilege::Operate,
                    "monitor" => Privilege::Monitor,
                    "insert" => Privilege::Insert,
                    "update" => Privilege::Update,
                    "delete" => Privilege::Delete,
                    "usage" => Privilege::Usage,
                    "create database" => Privilege::CreateDatabase,
                    "create connection" => Privilege::CreateConnection,
                    "create stage" => Privilege::CreateStage,
                    "create function" => Privilege::CreateFunction,
                    "create pipe" => Privilege::CreatePipe,
                    "read" => Privilege::Read,
                    "write" => Privilege::Write,
                    _ => Privilege::Ownership,
                };
                (p.kind, privilege, p.on.clone())
            })
            .collect();
        privileges.insert(r.name.clone(), held);
    }
    let governance = match &config.governance {
        Some(path) => {
            let script = std::fs::read_to_string(path)
                .map_err(|_| "the governance script cannot be read".to_owned())?;
            Some(
                Governance::load(&script)
                    .map_err(|e| format!("the governance script does not load: {}", e.message))?,
            )
        }
        None => None,
    };
    let readable = Arc::new(match &governance {
        // With the policy store, the configuration grants nothing (W5 R2):
        // grants are keyed by live object IDs in the store, so a listing
        // opens every table and the session's policy, answered by the
        // store, keeps what the active role may read.
        None if config.policy_store.is_some() => {
            Readable::granting(Arc::new(|_: &str| true), governed)
        }
        // Listings open only tables some role of the script may read.
        Some(g) => {
            let governed = g
                .governed_tables()
                .into_iter()
                .map(|(d, s, t)| format!("{d}.{s}.{t}"))
                .collect();
            let readable = g.clone();
            Readable::granting(
                Arc::new(
                    move |table: &str| match table.split('.').collect::<Vec<_>>()[..] {
                        [d, s, t] => readable.readable_by_any_role(&(d.into(), s.into(), t.into())),
                        _ => false,
                    },
                ),
                governed,
            )
        }
        None => Readable::new(granted, governed),
    });

    let mut tables: BTreeMap<String, Arc<dyn TableProvider>> = BTreeMap::new();
    for t in &config.tables {
        // The error is not quoted: it may name storage locations.
        let table = parquet_table(&probe, &t.parquet.to_string_lossy())
            .await
            .map_err(|_| format!("table {} cannot be opened", t.name))?;
        readable.see(&t.name, &table.schema());
        tables.insert(t.name.clone(), table);
    }

    // Internal databases made while the process runs add their profiles here.
    let added = lakespace_iceberg::AddedProfiles::default();
    let mut profiles = StorageProfiles::new().with_added(added.clone());
    for d in &config.databases {
        profiles = profiles.with_profile(profile_name(&d.name), read_profile(d));
    }
    let profiles = Arc::new(profiles);
    let ownership = crate::ownership::open(config)?;
    let mut sources: BTreeMap<String, Arc<IcebergSource>> = BTreeMap::new();
    for d in &config.databases {
        let source = Arc::new(
            IcebergSource::connect(d, profiles.clone(), readable.clone(), ownership.clone())
                .await?,
        );
        sources.insert(d.name.clone(), source);
    }
    let mut bindings = governance
        .as_ref()
        .map(Governance::governed_tables)
        .unwrap_or_default();
    for name in grants
        .values()
        .flat_map(|g| g.keys())
        .filter(|name| readable.governs(name))
    {
        if let [d, s, t] = name.split('.').collect::<Vec<_>>().as_slice() {
            bindings.insert(((*d).to_owned(), (*s).to_owned(), (*t).to_owned()));
        }
    }
    let mut policy_schemas = BTreeMap::new();
    for (db, schema, table) in bindings {
        let name = format!("{db}.{schema}.{table}");
        let columns = if let Some(source) = sources.get(&db) {
            source
                .policy_schema(&schema, &table)
                .await
                .map_err(|_| format!("table {name} cannot be opened"))?
        } else {
            readable.columns(&name)
        };
        if let Some(columns) = columns {
            readable.see(&name, &columns);
            policy_schemas.insert((db, schema, table), columns);
        }
    }

    // The served databases, and the internal databases `CREATE DATABASE`
    // adds to them.
    let sources = Sources::new(sources);
    let internal = crate::internal_databases::InternalCatalog::open(
        config,
        sources.clone(),
        added,
        profiles.clone(),
        readable.clone(),
        ownership.clone(),
    )
    .await?;
    if let Some(internal) = &internal {
        // Serves what other gateways make; it runs until the process ends.
        drop(internal.spawn_refresh());
    }
    // What the policy store's row access and masking policies compile
    // against: each table's live schema.
    let store_schemas: Arc<dyn crate::store_grants::PolicySchemas> = Arc::new(GatewaySchemas {
        sources: sources.clone(),
        tables: tables
            .iter()
            .map(|(name, table)| (name.clone(), table.schema()))
            .collect(),
    });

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
        compiled: Mutex::new(HashMap::new()),
        readable: readable.clone(),
        probe,
        privileges,
        principals,
        activations,
        revision,
    });
    for (role, by_table) in &policy.grants {
        for (table, grant) in by_table {
            if !grant.is_plain() && readable.columns(table).is_some() {
                policy.compile(role, table, grant)?;
            }
        }
    }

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

    let ddl = (!sources.is_empty()).then(|| Arc::new(IcebergDdl::serving(sources.clone())));
    let refresh = ddl.clone();
    let task_catalogs = ddl.as_ref().map(|d| d.task_catalogs()).unwrap_or_default();
    let maintenance = IcebergMaintenance::new(&sources).map(Arc::new);
    if let Some(m) = &maintenance {
        let workers: BTreeMap<String, u32> = config
            .databases
            .iter()
            .map(|d| (d.name.clone(), d.iceberg.maintenance_workers))
            .collect();
        m.run_workers(|database| workers.get(database).copied().unwrap_or(0));
    }
    // The account's connections live in the coordinator's engine database.
    let connections = match &config.coordinator {
        Some(c) => Some(Arc::new(
            crate::source_connections::SourceConnections::connect(&c.db)
                .await
                .map_err(|_| "the connection catalog cannot be reached".to_owned())?
                .with_broker(
                    config
                        .postgres_reader
                        .as_ref()
                        .map(crate::postgres_broker::Broker::new)
                        .transpose()?,
                ),
        )),
        None => None,
    };
    let stage_get_max_bytes = config.stage_get_max_bytes;
    // Stage files are served with credentials issued per authorized stage.
    let stage_storage: Option<Arc<dyn lakespace_sql::plan::stages::StageStorage>> =
        crate::stage_vending::StageVendor::open(config)?
            .map(|v| v as Arc<dyn lakespace_sql::plan::stages::StageStorage>);
    // AI functions are answered by the app's internal API, under the caller.
    let ai_functions = match &config.ai_functions {
        Some(c) => Some((
            Arc::new(crate::ai_functions::AppAiProvider::open(c)?)
                as Arc<dyn lakespace_sql::plan::ai_functions::AiProvider>,
            c.limits(),
        )),
        None => None,
    };
    // FORECAST and PREDICT are answered by the app's internal ML API.
    let ml_functions = match &config.ml_functions {
        Some(c) => Some((
            Arc::new(crate::ml_functions::AppMlProvider::open(c)?)
                as Arc<dyn lakespace_sql::plan::ml_functions::MlProvider>,
            c.limits(),
        )),
        None => None,
    };
    let open: Arc<dyn Fn() -> LakeSpaceSession + Send + Sync> = Arc::new(move || {
        let mut session = LakeSpaceSession::new();
        if let Some((provider, limits)) = &ai_functions {
            session.set_ai_functions(provider.clone(), *limits);
        }
        if let Some((provider, limits)) = &ml_functions {
            session.set_ml_functions(provider.clone(), *limits);
        }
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
        for (name, source) in sources.iter() {
            ctx.register_catalog(name, Arc::new(IcebergDatabase(Arc::clone(source))));
        }
        if !sources.is_empty() {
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
                eprintln!(
                    "lakespace-gateway: storage profiles could not be installed in a session"
                );
            }
        }
        session.set_time_travel(Arc::new(IcebergHistory));
        if let Some(ddl) = &ddl {
            session.set_table_ddl(ddl.clone());
            session.set_table_write(ddl.clone());
        }
        if let Some(m) = &maintenance {
            session.set_table_maintenance(m.clone());
        }
        if let Some(c) = &connections {
            session.set_connections(c.clone());
            session.set_linked_catalog(c.clone());
        }
        if let Some(ddl) = &ddl {
            session.set_stages(ddl.clone());
            session.set_functions(ddl.clone());
        }
        if let Some(storage) = &stage_storage {
            session.set_stage_storage(storage.clone());
        }
        if let Some(internal) = &internal {
            session.set_internal_databases(internal.clone());
        }
        session.set_stage_get_max_bytes(stage_get_max_bytes);
        session
    });

    let provider: Arc<dyn PolicyProvider> = match governance {
        Some(g) => {
            let compiled = LakeSpacePolicy::compile_schemas(g, &policy_schemas)
                .await
                .map_err(|e| format!("the governance policies do not compile: {}", e.message))?;
            for u in config.users.iter().filter(|u| u.enabled) {
                if let Some(role) = &u.default_role
                    && !compiled.may_activate(&u.name, role).unwrap_or(false)
                {
                    return Err(format!(
                        "user {}'s default role {role} is not granted to it in the governance script",
                        u.name
                    ));
                }
            }
            Arc::new(compiled)
        }
        None => policy.clone(),
    };
    // With the policy store, an object's owner there holds OWNERSHIP on it,
    // and its grants hold, besides what the policy grants.
    let ownership = crate::ownership::open(config)?;
    let (impersonations, impersonation_refresh) = crate::impersonation::start(config)?;
    let backed = match &ownership {
        Some(store) => {
            crate::ownership::with_store_owners(
                provider,
                store.clone(),
                impersonations.clone(),
                config,
                store_schemas,
            )
            .await?
        }
        None => crate::ownership::StoreBacked {
            provider,
            grants: None,
            refresh: None,
        },
    };
    let (provider, grants_refresh) = (backed.provider, backed.refresh);
    // With the policy store, the user store's unlocked users are principals
    // too (W5 R2); a configured principal is answered as configured.
    let principals: Arc<dyn PrincipalStore> = match backed.grants {
        Some(store) => Arc::new(crate::store_grants::StorePrincipals {
            configured: policy.clone(),
            store,
        }),
        None => policy.clone(),
    };
    let session_policy = provider.clone();
    let factory: Arc<SessionFactory> = Arc::new(move |_: &Principal| {
        let mut session = open();
        session.set_policy_provider(session_policy.clone());
        session
    });

    Ok(Built {
        task_catalogs,
        refresh,
        auth: Arc::new(StaticUsers { users }),
        factory,
        policy: provider,
        principals,
        ownership,
        impersonations,
        impersonation_refresh,
        grants_refresh,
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
