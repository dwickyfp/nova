//! The gateway process configuration (`lakespace-gateway --config <file>`).
//!
//! One JSON file, kept outside Git with the deployment's other files. It
//! names where to listen, the TLS identity, the databases and tables sessions
//! can read, and a static policy: users, the roles each may activate, each
//! role's table grants with optional row filters and column masks, and its
//! DDL privileges.
//!
//! The static policy is the W2 stand-in for the LakeSpace policy store (ADR-003
//! D1, W3). It is fail-closed like the store will be: a table no grant names
//! is refused, a policy expression that does not compile against its table
//! stops the gateway at start (or, for a table created later, refuses it), and
//! there is no setting that turns policy off.
//! Static sign-in (salted SHA-256 password hashes) is for tests; identity
//! assertions (IDENTITY_ASSERTION.md) are the product sign-in.
//!
//! The file is never printed: [`GatewayConfig`] has no `Debug`.

use std::collections::{BTreeMap, BTreeSet};
use std::net::SocketAddr;
use std::path::PathBuf;

use serde::Deserialize;

/// The whole configuration file.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GatewayConfig {
    /// The Flight SQL listen address.
    pub listen: SocketAddr,
    /// The TLS identity. Required unless `listen` is a loopback address.
    #[serde(default)]
    pub tls: Option<TlsConfig>,
    /// Where to serve `GET /metrics` (Prometheus text format). Plain HTTP
    /// without authentication, so only a loopback address is accepted.
    /// Without it, no metrics endpoint listens.
    #[serde(default)]
    pub metrics_listen: Option<SocketAddr>,
    /// How long a session lives after sign-in.
    #[serde(default = "default_ttl")]
    pub session_ttl_secs: u64,
    /// Parquet tables, by full name.
    #[serde(default)]
    pub tables: Vec<TableConfig>,
    /// Databases served from an Iceberg catalog: every table of the
    /// catalog, by `database.namespace.table`.
    #[serde(default)]
    pub databases: Vec<DatabaseConfig>,
    /// Lets `CREATE DATABASE` make databases in the deployment's own
    /// Iceberg catalog. Without it, `CREATE DATABASE` is refused.
    #[serde(default)]
    pub internal_catalog: Option<InternalCatalogConfig>,
    pub users: Vec<UserConfig>,
    #[serde(default)]
    pub roles: Vec<RoleConfig>,
    /// A LakeSpace governance script: roles, role and privilege grants, row
    /// access and masking policies. With it, the LakeSpace policy engine answers
    /// every read, role activation and DDL check, and `roles` and each
    /// user's `roles` stay empty: the grants are in the script.
    #[serde(default)]
    pub governance: Option<PathBuf>,
    /// Identity assertion public keys: `kid` to a standard-base64 Ed25519
    /// key. Without them, assertion sign-in is refused.
    #[serde(default)]
    pub assertion_keys: BTreeMap<String, String>,
    /// The LakeSpace policy store (POLICY_STORE.md): object ownership. With it,
    /// the gateway grants each new object's owner there and runs the
    /// ownership reconciler over the object catalog.
    #[serde(default)]
    pub policy_store: Option<PolicyStoreConfig>,
    /// Workload pools (M6-003). Without them every user is in a built-in
    /// `default` pool; with them, one must be named `default`.
    #[serde(default)]
    pub pools: Vec<PoolConfig>,
    /// Durable query records (M6-002): every statement is recorded in the
    /// engine database before it runs, under this gateway's instance name.
    #[serde(default)]
    pub coordinator: Option<CoordinatorConfig>,
    /// On SIGTERM, how long running statements get to finish before the
    /// rest are cancelled (0 to 3600).
    #[serde(default = "default_drain_secs")]
    pub drain_secs: u64,
    /// The largest stage file `GET @stage/path` returns, in bytes (1 to
    /// 64 MiB; 2 MiB, the app's attachment limit, unless set).
    #[serde(default = "default_stage_get_max_bytes")]
    pub stage_get_max_bytes: u64,
    /// The AI functions (`AI_COMPLETE` and the others): the app's internal
    /// AI function API that answers them, and what one statement may
    /// spend. Without it, a call is an unknown function.
    #[serde(default)]
    pub ai_functions: Option<AiFunctionsConfig>,
    /// `FORECAST` and `PREDICT`: the app's internal ML function API that
    /// answers them, and what one statement may send. Without it, both are
    /// refused.
    #[serde(default)]
    pub ml_functions: Option<MlFunctionsConfig>,
    #[serde(default)]
    pub postgres_reader: Option<PostgresReaderConfig>,
    /// A distributed cluster (`lakespace-worker` scheduler and executors)
    /// that runs eligible reads of managed Iceberg tables. Without it, every
    /// statement runs on the gateway.
    #[serde(default)]
    pub distributed: Option<DistributedConfig>,
}

/// The cluster's scheduler and the shuffle width of a distributed query.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DistributedConfig {
    /// The scheduler's gRPC address, `host:port`.
    pub scheduler: String,
    /// The configured databases whose tables the cluster reads: every
    /// worker has a storage profile for each (`lake.<database>`). Reads of
    /// any other table stay on the gateway.
    pub databases: Vec<String>,
    /// Partitions of a distributed query's shuffles (default 16).
    #[serde(default = "default_distributed_partitions")]
    pub partitions: usize,
}

fn default_distributed_partitions() -> usize {
    16
}

/// Trust roots and the gateway signing identity for private credential vending.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PostgresReaderConfig {
    pub broker_url: String,
    pub broker_ca: PathBuf,
    pub source_ca: PathBuf,
    pub tenant: String,
    pub signing_key_id: String,
    pub signing_key: SecretSource,
    /// The control-metadata database (`LAKESPACE_METADATA_DATABASE` in the
    /// app); a connection to it is never vended.
    #[serde(default = "default_metadata_database")]
    pub metadata_database: String,
}

fn default_metadata_database() -> String {
    "lakespace_control".into()
}

/// Where the AI functions are answered, and the limits of one statement
/// (grammar/ai_functions.md).
#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct AiFunctionsConfig {
    /// The app's base URL, `http://` or `https://`, on the private network.
    pub endpoint: String,
    /// Where the app's internal service token is read from at start: an
    /// environment variable or a file. It is never written in this file.
    pub token: SecretSource,
    /// Rows per request (1 to 256).
    #[serde(default = "default_ai_batch_rows")]
    pub batch_rows: usize,
    /// Requests in flight per statement (1 to 64).
    #[serde(default = "default_ai_concurrency")]
    pub concurrency: usize,
    /// How long one request may take (1 to 600 seconds).
    #[serde(default = "default_ai_timeout_secs")]
    pub timeout_secs: u64,
    /// Rows one statement may send.
    #[serde(default = "default_ai_max_rows")]
    pub max_rows: u64,
    /// Tokens one statement may spend: its cost cap.
    #[serde(default = "default_ai_max_tokens")]
    pub max_tokens: u64,
}

impl AiFunctionsConfig {
    /// The limits of one statement.
    pub fn limits(&self) -> lakespace_sql::plan::ai_functions::AiLimits {
        lakespace_sql::plan::ai_functions::AiLimits {
            batch_rows: self.batch_rows,
            concurrency: self.concurrency,
            timeout: std::time::Duration::from_secs(self.timeout_secs),
            max_rows: self.max_rows,
            max_tokens: self.max_tokens,
        }
    }
}

/// The app's internal ML function API (grammar/query.md §2.5).
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MlFunctionsConfig {
    /// The app's base URL, `http://` or `https://`, on the private network.
    pub endpoint: String,
    /// Where the app's internal service token is read from at start: an
    /// environment variable or a file. It is never written in this file.
    pub token: SecretSource,
    /// Rows per `PREDICT` request (1 to 10000).
    #[serde(default = "default_ml_batch_rows")]
    pub batch_rows: usize,
    /// Requests in flight per statement (1 to 64).
    #[serde(default = "default_ai_concurrency")]
    pub concurrency: usize,
    /// How long one request may take (1 to 600 seconds).
    #[serde(default = "default_ml_timeout_secs")]
    pub timeout_secs: u64,
    /// Rows one statement may score.
    #[serde(default = "default_ml_max_rows")]
    pub max_rows: u64,
}

impl MlFunctionsConfig {
    /// The limits of one statement.
    pub fn limits(&self) -> lakespace_sql::plan::ml_functions::MlLimits {
        lakespace_sql::plan::ml_functions::MlLimits {
            batch_rows: self.batch_rows,
            concurrency: self.concurrency,
            timeout: std::time::Duration::from_secs(self.timeout_secs),
            max_rows: self.max_rows,
        }
    }
}

fn default_ml_batch_rows() -> usize {
    1000
}

fn default_ml_timeout_secs() -> u64 {
    120
}

fn default_ml_max_rows() -> u64 {
    1_000_000
}

fn default_ai_batch_rows() -> usize {
    16
}

fn default_ai_concurrency() -> usize {
    4
}

fn default_ai_timeout_secs() -> u64 {
    60
}

fn default_ai_max_rows() -> u64 {
    10_000
}

fn default_ai_max_tokens() -> u64 {
    1_000_000
}

/// An app internal API's address and token: a plain URL, and a token kept
/// outside the configuration file.
fn check_app_api(section: &str, endpoint: &str, token: &SecretSource) -> Result<(), String> {
    if !(endpoint.starts_with("http://") || endpoint.starts_with("https://"))
        || endpoint.contains('@')
    {
        return Err(format!(
            "{section}: endpoint must be an http:// or https:// URL without user information"
        ));
    }
    if !matches!(token, SecretSource::Env(n) if !n.is_empty())
        && !matches!(token, SecretSource::File(p) if p.is_absolute())
    {
        return Err(format!(
            "{section}: token is {{\"env\": NAME}} or {{\"file\": absolute path}}"
        ));
    }
    Ok(())
}

fn default_drain_secs() -> u64 {
    30
}

fn default_stage_get_max_bytes() -> u64 {
    lakespace_sql::plan::stages::STAGE_GET_MAX_BYTES
}

/// The largest `stage_get_max_bytes` accepted.
pub const MAX_STAGE_GET_BYTES: u64 = 64 * 1024 * 1024;

/// Where and as what the gateway records its statements.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CoordinatorConfig {
    /// libpq `key=value` settings for the engine database's application
    /// login. Never printed.
    pub db: String,
    /// This gateway's instance name (one host slot): lowercase letters,
    /// digits, `_` and `-`. A start fences every live instance of it.
    pub name: String,
    /// How often the instance renews its heartbeat and checks it still
    /// holds its name (1 to 60).
    #[serde(default = "default_heartbeat_secs")]
    pub heartbeat_secs: u64,
    /// How long finished records are kept (1 to 3650 days).
    #[serde(default = "default_retain_days")]
    pub retain_days: u64,
}

impl std::fmt::Debug for CoordinatorConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CoordinatorConfig")
            .field("name", &self.name)
            .finish_non_exhaustive()
    }
}

fn default_heartbeat_secs() -> u64 {
    5
}

fn default_retain_days() -> u64 {
    7
}

/// A workload pool: how many statements of its users run at once, how many
/// wait and for how long, and the memory, spill space and time they get.
#[derive(Deserialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
pub struct PoolConfig {
    pub name: String,
    /// Statements running at once (1 to 1024).
    pub max_concurrent: u32,
    /// Statements waiting for a place, beyond which a statement is refused.
    #[serde(default)]
    pub queue_len: u32,
    /// How long a statement waits for a place before it is refused.
    #[serde(default = "default_queue_timeout_ms")]
    pub queue_timeout_ms: u64,
    /// Memory the pool's running statements share (at least 16 MiB); a
    /// statement spills or fails past it.
    pub memory_bytes: u64,
    /// Spill file space the pool's statements share; 0 disables spilling.
    #[serde(default)]
    pub spill_bytes: u64,
    /// Stops a statement still planning or producing rows after this long;
    /// 0 for no limit.
    #[serde(default)]
    pub statement_timeout_ms: u64,
}

fn default_queue_timeout_ms() -> u64 {
    30_000
}

/// The policy store in the LakeSpace metadata database, reached as the
/// ownership service.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PolicyStoreConfig {
    /// libpq `key=value` settings for the `lakespace_meta_engine` login (0080),
    /// with `sslmode=verify-full` and `sslrootcert`. Never printed.
    pub db: String,
    /// The metadata epoch this deployment activated; the store refuses
    /// every other.
    pub epoch: String,
    /// Seconds between ownership reconciler passes; the first runs at start.
    #[serde(default = "default_reconcile_secs")]
    pub reconcile_secs: u64,
}

fn default_reconcile_secs() -> u64 {
    60
}

fn default_ttl() -> u64 {
    3600
}

/// PEM files of the gateway's certificate chain and private key.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TlsConfig {
    pub cert: PathBuf,
    pub key: PathBuf,
}

/// A Parquet table sessions can read, by its three-part name.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TableConfig {
    /// `database.schema.table`, lower case.
    pub name: String,
    /// A Parquet file, or a directory of Parquet files.
    pub parquet: PathBuf,
}

/// A LakeSpace database served from one Iceberg catalog (a Polaris catalog):
/// each namespace is a schema and each table a table.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DatabaseConfig {
    /// The database name, lower case.
    pub name: String,
    pub iceberg: IcebergConfig,
}

/// How `CREATE DATABASE` makes an internal database: a Polaris catalog of
/// its own, `<catalog_prefix><database>`, at `<lake_root>/<database>`, read
/// and written by the same principals as the `template` database, which
/// gain the `catalog_roles` on it. Nothing per database is configured or
/// stored besides its name, catalog and owner role
/// (`lakespace_engine.internal_databases`).
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct InternalCatalogConfig {
    /// The configured database whose catalog address, principals, storage
    /// settings and engine database each internal database uses. It must
    /// take DDL.
    pub template: String,
    /// Polaris's management API, like
    /// `http://lakespace-polaris:8181/api/management/v1`.
    pub management_uri: String,
    /// `client_id:client_secret` of the principal that creates catalogs
    /// and grants catalog roles. Never printed.
    pub admin_credential: String,
    /// The `Polaris-Realm` header, when the server has realms.
    #[serde(default)]
    pub realm: Option<String>,
    /// The folder every internal database's tables live under, like
    /// `s3://lake/databases`; outside every configured database's lake root.
    pub lake_root: String,
    /// Prefix of each internal database's Polaris catalog name.
    #[serde(default = "default_catalog_prefix")]
    pub catalog_prefix: String,
    /// The Polaris `storageConfigInfo` of each new catalog, without
    /// `allowedLocations` (each catalog is allowed its own folder only).
    pub storage_config: serde_json::Map<String, serde_json::Value>,
    /// The catalog roles the gateway's principals hold on each new catalog.
    pub catalog_roles: Vec<CatalogRoleConfig>,
}

/// One catalog role made on each internal database's catalog and given to
/// a principal role.
#[derive(Deserialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct CatalogRoleConfig {
    pub catalog_role: String,
    pub principal_role: String,
    /// Polaris catalog privileges, like `TABLE_READ_DATA`.
    pub privileges: Vec<String>,
}

fn default_catalog_prefix() -> String {
    "lakespace_".into()
}

/// The Iceberg REST catalog (Polaris) a database is read through, as one
/// read-only principal with vended, table-scoped storage credentials. The
/// gateway holds no storage key for tables. With `ddl_credential` and
/// `engine_db`, the database also takes table DDL, which the gateway sends
/// as that writer principal after LakeSpace's own privilege check. With
/// `stage_vendor` as well, it serves the files of its stages: the one
/// storage key the gateway may hold, limited to the stages folder and the
/// external stage locations the owner approves (read-only).
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct IcebergConfig {
    pub uri: String,
    pub warehouse: String,
    /// `client_id:client_secret` of the principal. Never printed.
    pub credential: String,
    #[serde(default = "default_scope")]
    pub scope: String,
    /// The location every table lives under, like `s3://bucket/warehouse`.
    pub lake_root: String,
    /// Non-secret storage settings: `s3.region`, `s3.endpoint`,
    /// `s3.path-style-access`.
    #[serde(default)]
    pub storage: BTreeMap<String, String>,
    /// `client_id:client_secret` of the principal table DDL is sent as.
    /// Never printed.
    #[serde(default)]
    pub ddl_credential: Option<String>,
    /// The engine database (libpq `key=value` settings) that holds the
    /// tables' commit gates, so DDL never races a data commit. Never
    /// printed.
    #[serde(default)]
    pub engine_db: Option<String>,
    /// `client_id:client_secret` of the principal table maintenance runs as
    /// (compaction, snapshot expiry, orphan removal). With `engine_db`, the
    /// database takes maintenance statements and `SHOW TABLE HEALTH`. Never
    /// printed.
    #[serde(default)]
    pub maintenance_credential: Option<String>,
    /// Maintenance jobs this process runs at once for the database (0: it
    /// queues jobs but another process runs them).
    #[serde(default = "default_maintenance_workers")]
    pub maintenance_workers: u32,
    /// Issues each statement short-lived storage credentials for the one
    /// internal stage it was authorized on (`LIST`, `REMOVE`, `COPY INTO`).
    /// Without it, reading a stage's files is refused.
    #[serde(default)]
    pub stage_vendor: Option<StageVendorConfig>,
}

/// The storage user that issues stage credentials, through STS
/// `AssumeRole` with a session policy limited to one stage's folder and to
/// the access that was checked. Its own permissions should cover only
/// `<lake_root>/_stages/`, and on the internal catalog's template database
/// also `<internal lake_root>/*/_stages/`, which its internal databases use.
#[derive(Deserialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct StageVendorConfig {
    /// The STS endpoint, `http://` or `https://`.
    pub sts_endpoint: String,
    /// The S3 endpoint the credentials are used at; the database's
    /// `s3.endpoint`, else the provider's default, when unset.
    #[serde(default)]
    pub s3_endpoint: Option<String>,
    /// The storage user's access key ID (not secret).
    pub access_key_id: String,
    /// Where the storage user's secret key is read from at start: an
    /// environment variable or a file. It is never written in this file.
    pub secret_key: SecretSource,
    /// The role to assume; required by AWS STS, unused by MinIO.
    #[serde(default)]
    pub role_arn: Option<String>,
    /// How long an issued credential lives (900 to 3600 seconds).
    #[serde(default = "default_stage_credential_secs")]
    pub duration_secs: u32,
}

fn default_stage_credential_secs() -> u32 {
    900
}

/// A secret kept outside the configuration file: `{"env": NAME}` or
/// `{"file": "/absolute/path"}`.
#[derive(Debug, Clone)]
pub enum SecretSource {
    /// The name of an environment variable of the gateway process.
    Env(String),
    /// A file holding the secret (surrounding whitespace is ignored).
    File(PathBuf),
}

impl<'de> Deserialize<'de> for SecretSource {
    /// Anything else is refused without repeating what was written: a
    /// secret typed in by mistake must not reach an error message.
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let bad = || {
            serde::de::Error::custom(
                "secret_key must be {\"env\": NAME} or {\"file\": path}; \
                 the secret itself is never written in the configuration",
            )
        };
        let serde_json::Value::Object(map) = serde_json::Value::deserialize(d)? else {
            return Err(bad());
        };
        match map.iter().collect::<Vec<_>>().as_slice() {
            [(k, serde_json::Value::String(v))] if k.as_str() == "env" => {
                Ok(SecretSource::Env(v.clone()))
            }
            [(k, serde_json::Value::String(v))] if k.as_str() == "file" => {
                Ok(SecretSource::File(PathBuf::from(v)))
            }
            _ => Err(bad()),
        }
    }
}

impl SecretSource {
    /// Reads the secret. Errors name the variable or file, never a value.
    pub fn read(&self) -> Result<String, String> {
        let value = self.read_raw()?;
        Ok(value.trim().to_owned())
    }

    pub(crate) fn read_raw(&self) -> Result<zeroize::Zeroizing<String>, String> {
        let value = zeroize::Zeroizing::new(match self {
            SecretSource::Env(name) => std::env::var(name)
                .map_err(|_| format!("environment variable {name} is not set"))?,
            SecretSource::File(path) => std::fs::read_to_string(path)
                .map_err(|e| format!("{} cannot be read: {}", path.display(), e.kind()))?,
        });
        if value.trim().is_empty() {
            return Err(match self {
                SecretSource::Env(name) => format!("environment variable {name} is empty"),
                SecretSource::File(path) => format!("{} is empty", path.display()),
            });
        }
        Ok(value)
    }
}

fn default_maintenance_workers() -> u32 {
    1
}

fn default_scope() -> String {
    "PRINCIPAL_ROLE:ALL".into()
}

/// The storage settings an Iceberg source may set. Keys, secrets and
/// tokens come only from the catalog, per table.
pub const STORAGE_SETTINGS: [&str; 3] = ["s3.region", "s3.endpoint", "s3.path-style-access"];

/// A user who may sign in with a password (tests).
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UserConfig {
    pub name: String,
    /// `user` (default) or `service`. Only users sign in with a password.
    #[serde(default = "default_kind")]
    pub kind: String,
    /// A disabled principal cannot sign in at all.
    #[serde(default = "default_enabled")]
    pub enabled: bool,
    /// The purposes a service principal's assertions may name.
    #[serde(default)]
    pub purposes: Vec<String>,
    /// Password sign-in (tests): hex salt, and `SHA-256(salt || password)`
    /// in hex. Without them the principal signs in only by assertion.
    #[serde(default)]
    pub salt: Option<String>,
    #[serde(default)]
    pub password_sha256: Option<String>,
    /// The role a password session starts with; one of `roles`.
    #[serde(default)]
    pub default_role: Option<String>,
    /// The roles the principal may activate. Empty with a governance
    /// script, which grants them.
    #[serde(default)]
    pub roles: Vec<String>,
    /// The user's workload pool; `default` when unset.
    #[serde(default)]
    pub pool: Option<String>,
}

fn default_kind() -> String {
    "user".into()
}

fn default_enabled() -> bool {
    true
}

/// A role, the tables it may read and the DDL privileges it holds.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RoleConfig {
    pub name: String,
    pub grants: Vec<GrantConfig>,
    #[serde(default)]
    pub privileges: Vec<PrivilegeConfig>,
}

/// A DDL privilege: `create` on a catalog database (`database`, for
/// CREATE SCHEMA) or on a schema (`database.schema`), `drop` or
/// `ownership` on a schema or a table (`database.schema.table`), `create
/// model` on a schema the gateway serves (of a catalog database, or holding
/// a configured table), or
/// `alter`, `insert`, `update` or `delete` on a table (`INSERT` needs `insert`, and
/// `INSERT OVERWRITE` also `delete`). Table
/// maintenance needs `alter`, and `ownership` when destructive; `OPERATE`
/// is not grantable on a table.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PrivilegeConfig {
    /// Task grants have their own namespace in the policy.
    pub kind: Option<PrivilegeKind>,
    pub privilege: String,
    pub on: String,
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PrivilegeKind {
    Task,
    DynamicTable,
    /// An account-level connection, named with one part.
    Connection,
    /// A stage (`database.schema.stage`).
    Stage,
    /// A SQL function (`database.schema.function`): `usage` calls it.
    Function,
    /// A pipe (`database.schema.pipe`): `operate`, `monitor`, `ownership`.
    Pipe,
}

/// Read access to one table, with its policies as SQL expressions over the
/// table's columns.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GrantConfig {
    pub table: String,
    #[serde(default)]
    pub row_filter: Option<String>,
    /// Column name to the expression read in its place.
    #[serde(default)]
    pub masks: BTreeMap<String, String>,
}

impl GatewayConfig {
    /// Parses and checks the file's own consistency. Policy expressions are
    /// compiled later, against the tables' schemas.
    pub fn parse(text: &str) -> Result<Self, String> {
        let config: GatewayConfig =
            serde_json::from_str(text).map_err(|e| format!("the configuration is invalid: {e}"))?;
        config.check()?;
        Ok(config)
    }

    /// The internal catalog names a database that takes DDL, a plain
    /// management address, a credential pair, an S3 folder of its own and
    /// catalog roles; its storage settings leave the locations to it.
    fn check_internal_catalog(&self, internal: &InternalCatalogConfig) -> Result<(), String> {
        let refused = |why: &str| Err(format!("internal_catalog: {why}"));
        let Some(template) = self.databases.iter().find(|d| d.name == internal.template) else {
            return refused("template names no configured database");
        };
        if template.iceberg.ddl_credential.is_none() {
            return refused("the template database does not take DDL");
        }
        let url = &internal.management_uri;
        if !(url.starts_with("http://") || url.starts_with("https://")) || url.contains('@') {
            return refused("management_uri is not a plain http(s) address");
        }
        if !internal
            .admin_credential
            .split_once(':')
            .is_some_and(|(id, secret)| !id.is_empty() && !secret.is_empty())
        {
            return refused("admin_credential must be client_id:client_secret");
        }
        let root = internal.lake_root.trim_end_matches('/');
        if !root.starts_with("s3://") || root.len() <= "s3://".len() {
            return refused("lake_root must be an s3:// folder");
        }
        let inside = |a: &str, b: &str| a == b || a.starts_with(&format!("{b}/"));
        if self.databases.iter().any(|d| {
            let other = d.iceberg.lake_root.trim_end_matches('/');
            inside(root, other) || inside(other, root)
        }) {
            return refused("lake_root overlaps the lake root of a configured database");
        }
        let plain = |p: &str| {
            !p.is_empty()
                && p.chars()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
        };
        if !plain(&internal.catalog_prefix) {
            return refused("catalog_prefix uses lower-case letters, digits and underscores");
        }
        if internal.storage_config.contains_key("allowedLocations") {
            return refused(
                "storage_config sets allowedLocations; each catalog gets its own folder",
            );
        }
        if internal.catalog_roles.is_empty()
            || internal.catalog_roles.iter().any(|r| {
                r.catalog_role.is_empty() || r.principal_role.is_empty() || r.privileges.is_empty()
            })
        {
            return refused("catalog_roles must name each role and its privileges");
        }
        Ok(())
    }

    fn check(&self) -> Result<(), String> {
        if let Some(d) = &self.distributed {
            let valid = d.scheduler.rsplit_once(':').is_some_and(|(host, port)| {
                !host.is_empty()
                    && !host.contains('/')
                    && !host.contains('@')
                    && port.parse::<u16>().is_ok_and(|p| p > 0)
            });
            if !valid {
                return Err("distributed.scheduler must be host:port".into());
            }
            if !(1..=1024).contains(&d.partitions) {
                return Err("distributed.partitions must be 1 to 1024".into());
            }
            if d.databases.is_empty() {
                return Err("distributed.databases names no database".into());
            }
            if let Some(unknown) = d
                .databases
                .iter()
                .find(|n| !self.databases.iter().any(|db| &db.name == *n))
            {
                return Err(format!(
                    "distributed.databases: {unknown} is not a configured database"
                ));
            }
        }
        if self.tls.is_none() && !self.listen.ip().is_loopback() {
            return Err(format!(
                "listening on {} needs TLS; set tls, or listen on a loopback address",
                self.listen
            ));
        }
        if let Some(metrics) = self.metrics_listen
            && !metrics.ip().is_loopback()
        {
            return Err(format!(
                "metrics_listen {metrics} is not a loopback address; the metrics \
                 endpoint has no authentication, so scrape it through the host"
            ));
        }
        let mut databases = BTreeSet::new();
        for d in &self.databases {
            if d.name.is_empty() || d.name.contains('.') || !databases.insert(d.name.as_str()) {
                return Err(format!(
                    "database {:?} is empty, dotted or listed twice",
                    d.name
                ));
            }
            let i = &d.iceberg;
            if let Some(key) = i
                .storage
                .keys()
                .find(|k| !STORAGE_SETTINGS.contains(&k.as_str()))
            {
                return Err(format!(
                    "iceberg storage setting {key} is not allowed; storage credentials \
                     are vended by the catalog per table"
                ));
            }
            let pair = |c: &str| {
                c.split_once(':')
                    .is_some_and(|(id, secret)| !id.is_empty() && !secret.is_empty())
            };
            if !pair(&i.credential)
                || !i.ddl_credential.as_deref().is_none_or(pair)
                || !i.maintenance_credential.as_deref().is_none_or(pair)
            {
                return Err(format!(
                    "database {}: iceberg credentials must be client_id:client_secret",
                    d.name
                ));
            }
            if i.maintenance_credential.is_some() && i.engine_db.is_none() {
                return Err(format!(
                    "database {}: maintenance_credential needs engine_db",
                    d.name
                ));
            }
            if i.ddl_credential.is_some() && i.engine_db.is_none()
                || i.engine_db.is_some()
                    && i.ddl_credential.is_none()
                    && i.maintenance_credential.is_none()
            {
                return Err(format!(
                    "database {}: ddl_credential (or maintenance_credential) and engine_db go together",
                    d.name
                ));
            }
        }
        if let Some(internal) = &self.internal_catalog {
            self.check_internal_catalog(internal)?;
        }
        for d in &self.databases {
            let i = &d.iceberg;
            let Some(v) = &i.stage_vendor else { continue };
            let endpoint = |e: &str| {
                (e.starts_with("http://") || e.starts_with("https://")) && !e.contains('@')
            };
            if i.ddl_credential.is_none() {
                return Err(format!(
                    "database {}: stage_vendor needs ddl_credential and engine_db (stages live in the object catalog)",
                    d.name
                ));
            }
            if !i.lake_root.starts_with("s3://") {
                return Err(format!(
                    "database {}: stage_vendor needs an s3:// lake_root",
                    d.name
                ));
            }
            if !endpoint(&v.sts_endpoint) || !v.s3_endpoint.as_deref().is_none_or(endpoint) {
                return Err(format!(
                    "database {}: stage_vendor endpoints must be http:// or https:// URLs without user information",
                    d.name
                ));
            }
            if v.access_key_id.trim().is_empty() || !(900..=3600).contains(&v.duration_secs) {
                return Err(format!(
                    "database {}: stage_vendor needs an access_key_id, and duration_secs from 900 to 3600",
                    d.name
                ));
            }
            if !matches!(&v.secret_key, SecretSource::Env(n) if !n.is_empty())
                && !matches!(&v.secret_key, SecretSource::File(p) if p.is_absolute())
            {
                return Err(format!(
                    "database {}: stage_vendor secret_key is {{\"env\": NAME}} or {{\"file\": absolute path}}",
                    d.name
                ));
            }
        }
        let mut pools = BTreeSet::new();
        for p in &self.pools {
            if p.name.is_empty() || !pools.insert(p.name.as_str()) {
                return Err(format!(
                    "workload pool {:?} is empty or listed twice",
                    p.name
                ));
            }
            if !(1..=1024).contains(&p.max_concurrent)
                || p.memory_bytes < 16 << 20
                || p.queue_timeout_ms > 3_600_000
            {
                return Err(format!(
                    "workload pool {}: max_concurrent must be 1 to 1024, memory_bytes at least \
                     16 MiB and queue_timeout_ms at most an hour",
                    p.name
                ));
            }
        }
        if !self.pools.is_empty() && !pools.contains(crate::pools::DEFAULT_POOL) {
            return Err("the workload pools need one named default".into());
        }
        for u in &self.users {
            if let Some(pool) = &u.pool
                && pool != crate::pools::DEFAULT_POOL
                && !pools.contains(pool.as_str())
            {
                return Err(format!(
                    "user {}: workload pool {pool} is not configured",
                    u.name
                ));
            }
        }
        if self.stage_get_max_bytes == 0 || self.stage_get_max_bytes > MAX_STAGE_GET_BYTES {
            return Err(format!(
                "stage_get_max_bytes must be from 1 to {MAX_STAGE_GET_BYTES}"
            ));
        }
        if self.drain_secs > 3600 {
            return Err("drain_secs must be at most 3600".into());
        }
        if let Some(ai) = &self.ai_functions {
            let e = ai.endpoint.as_str();
            if !(e.starts_with("http://") || e.starts_with("https://")) || e.contains('@') {
                return Err(
                    "ai_functions: endpoint must be an http:// or https:// URL without user information"
                        .into(),
                );
            }
            if !matches!(&ai.token, SecretSource::Env(n) if !n.is_empty())
                && !matches!(&ai.token, SecretSource::File(p) if p.is_absolute())
            {
                return Err(
                    "ai_functions: token is {\"env\": NAME} or {\"file\": absolute path}".into(),
                );
            }
            ai.limits()
                .check()
                .map_err(|e| format!("ai_functions: {e}"))?;
        }
        if let Some(ml) = &self.ml_functions {
            check_app_api("ml_functions", &ml.endpoint, &ml.token)?;
            ml.limits()
                .check()
                .map_err(|e| format!("ml_functions: {e}"))?;
        }
        if self.coordinator.is_none()
            && let Some(database) = self.databases.iter().find(|d| {
                d.iceberg.ddl_credential.is_some() || d.iceberg.maintenance_credential.is_some()
            })
        {
            return Err(format!(
                "database {}: a writable native catalog requires coordinator.db and coordinator.name",
                database.name
            ));
        }
        if self
            .coordinator
            .as_ref()
            .is_some_and(|c| c.db.trim().is_empty())
        {
            return Err("coordinator.db must identify the durable engine database".into());
        }
        if let Some(c) = &self.coordinator
            && (!crate::queries::valid_name(&c.name)
                || !(1..=60).contains(&c.heartbeat_secs)
                || !(1..=3650).contains(&c.retain_days))
        {
            return Err(
                "coordinator: name must be lowercase letters, digits, _ and - (at most 64), \
                 heartbeat_secs 1 to 60 and retain_days 1 to 3650"
                    .into(),
            );
        }
        if let Some(store) = &self.policy_store {
            if uuid::Uuid::parse_str(store.epoch.trim()).is_err()
                || !(5..=86_400).contains(&store.reconcile_secs)
            {
                return Err(
                    "policy_store needs the deployment's epoch (a UUID) and reconcile_secs from 5 to 86400"
                        .into(),
                );
            }
            // One object catalog: the reconciler retires the owner of every
            // object it does not find, so it must see all of them.
            let catalogs: BTreeSet<&str> = self
                .databases
                .iter()
                .filter_map(|d| d.iceberg.engine_db.as_deref())
                .collect();
            if catalogs.len() > 1 {
                return Err(
                    "policy_store needs every database's engine_db to be the same object catalog"
                        .into(),
                );
            }
            // The store is the only source of roles' privileges and users'
            // roles (W5 R2). The configuration keeps identities: service
            // principals with their purposes and the names of the roles they
            // activate, which hold privileges only in the store.
            if self.governance.is_some() {
                return Err(
                    "policy_store and a governance script cannot both be set: roles, \
                     privileges and policies are granted in the policy store"
                        .into(),
                );
            }
            if let Some(r) = self
                .roles
                .iter()
                .find(|r| !r.grants.is_empty() || !r.privileges.is_empty())
            {
                return Err(format!(
                    "role {} has grants or privileges; with policy_store they are granted in \
                     the policy store, and a configured role only names a service's role",
                    r.name
                ));
            }
            if let Some(u) = self
                .users
                .iter()
                .find(|u| u.kind == "user" && !u.roles.is_empty())
            {
                return Err(format!(
                    "user {}'s roles are granted in the policy store; leave them empty",
                    u.name
                ));
            }
        }
        let mut tables = BTreeSet::new();
        for t in &self.tables {
            let parts: Vec<&str> = t.name.split('.').collect();
            if parts.len() != 3 || parts.iter().any(|p| p.is_empty()) {
                return Err(format!(
                    "table {} needs a three-part name: database.schema.table",
                    t.name
                ));
            }
            if databases.contains(parts[0]) {
                return Err(format!(
                    "table {} is in database {}, which an iceberg catalog serves",
                    t.name, parts[0]
                ));
            }
            if !tables.insert(t.name.as_str()) {
                return Err(format!("table {} is listed twice", t.name));
            }
        }
        // With an internal catalog, a database `CREATE DATABASE` makes
        // later is granted by name in advance like a configured one.
        let served = |d: &str| databases.contains(d) || self.internal_catalog.is_some();
        // A grant names a configured table, or any table of a catalog
        // database: tables created later are granted by name in advance.
        let known_table = |name: &str| {
            let parts: Vec<&str> = name.split('.').collect();
            tables.contains(name)
                || (parts.len() == 3 && parts.iter().all(|p| !p.is_empty()) && served(parts[0]))
        };
        if self.governance.is_some() {
            if !self.roles.is_empty() {
                return Err(
                    "roles are granted in the governance script; leave roles empty".to_owned(),
                );
            }
            if let Some(u) = self.users.iter().find(|u| !u.roles.is_empty()) {
                return Err(format!(
                    "user {}'s roles are granted in the governance script; leave them empty",
                    u.name
                ));
            }
        }
        let mut roles = BTreeSet::new();
        for r in &self.roles {
            if r.name.is_empty() || !roles.insert(r.name.as_str()) {
                return Err(format!("role {:?} is empty or listed twice", r.name));
            }
            for g in &r.grants {
                let linked_grant = self.postgres_reader.is_some()
                    && g.table.split('.').count() == 3
                    && g.table.split('.').all(|part| !part.is_empty());
                if !known_table(&g.table) && !linked_grant {
                    return Err(format!(
                        "role {} grants table {}, which is not configured",
                        r.name, g.table
                    ));
                }
            }
            for p in &r.privileges {
                let parts = p.on.split('.').count();
                let in_database = p.on.split('.').next().is_some_and(served);
                let fits = if p.kind == Some(PrivilegeKind::Connection) {
                    matches!(p.privilege.as_str(), "usage" | "ownership") && parts == 1
                } else if p.kind == Some(PrivilegeKind::Function) {
                    matches!(p.privilege.as_str(), "usage" | "ownership")
                        && parts == 3
                        && in_database
                } else if p.kind == Some(PrivilegeKind::Stage) {
                    matches!(
                        p.privilege.as_str(),
                        "usage" | "read" | "write" | "ownership"
                    ) && parts == 3
                        && in_database
                } else if p.kind.is_some() {
                    (matches!(p.privilege.as_str(), "operate" | "monitor" | "ownership")
                        || (p.kind == Some(PrivilegeKind::DynamicTable) && p.privilege == "select"))
                        && parts == 3
                        && in_database
                } else {
                    match p.privilege.as_str() {
                        "create task"
                        | "create dynamic table"
                        | "create stage"
                        | "create pipe"
                        | "create function" => parts == 2 && in_database,
                        // A model or a semantic view is stored by the LakeSpace
                        // app, not in the catalog: its schema is one the
                        // gateway serves.
                        "create model" | "create semantic view" => {
                            parts == 2
                                && (in_database
                                    || tables.iter().any(|t| {
                                        t.rsplit_once('.').is_some_and(|(s, _)| s == p.on)
                                    }))
                        }
                        "create database" | "create connection" => p.on == "account",
                        "usage" => {
                            (self.postgres_reader.is_some() || self.internal_catalog.is_some())
                                && parts == 1
                        }
                        "create" => (parts == 1 || parts == 2) && in_database,
                        "drop" | "ownership" => {
                            (parts == 2 && in_database) || (parts == 3 && known_table(&p.on))
                        }
                        "alter" | "insert" | "update" | "delete" => {
                            parts == 3 && known_table(&p.on)
                        }
                        _ => {
                            return Err(format!(
                                "role {}: privilege {} is not create, create task, create \
                                 dynamic table, create model, alter, drop, ownership, insert, \
                                 update or delete",
                                r.name, p.privilege
                            ));
                        }
                    }
                };
                if !fits || p.on.split('.').any(str::is_empty) {
                    return Err(format!(
                        "role {}: {} is held on a catalog database (create), on a \
                         schema of one (create, drop, ownership) or on a table (alter, \
                         drop, ownership, insert, delete), not on {}",
                        r.name, p.privilege, p.on
                    ));
                }
            }
        }
        let mut users = BTreeSet::new();
        for u in &self.users {
            if u.name.is_empty() || !users.insert(u.name.as_str()) {
                return Err(format!("user {:?} is empty or listed twice", u.name));
            }
            if let Some(r) = u.roles.iter().find(|r| !roles.contains(r.as_str())) {
                return Err(format!(
                    "user {} names role {r}, which is not configured",
                    u.name
                ));
            }
            if u.kind != "user" && u.kind != "service" {
                return Err(format!("user {}'s kind must be user or service", u.name));
            }
            if u.kind == "user" && !u.purposes.is_empty() {
                return Err(format!(
                    "user {} is not a service; it has no purposes",
                    u.name
                ));
            }
            match (&u.salt, &u.password_sha256, &u.default_role) {
                (None, None, None) => {}
                (Some(salt), Some(hash), Some(role)) if u.kind == "user" => {
                    // With a governance script, the build checks it there.
                    if self.governance.is_none() && !u.roles.contains(role) {
                        return Err(format!(
                            "user {}'s default role must be one of the user's roles",
                            u.name
                        ));
                    }
                    if hex(salt).is_none() || hex(hash).map(|h| h.len()) != Some(32) {
                        return Err(format!(
                            "user {} needs a hex salt and a hex SHA-256 password hash",
                            u.name
                        ));
                    }
                }
                _ => {
                    return Err(format!(
                        "user {}: password sign-in needs salt, password_sha256 and \
                         default_role together, and only for kind user",
                        u.name
                    ));
                }
            }
        }
        Ok(())
    }
}

/// Bytes of a hex string; `None` when it is not hex.
pub(crate) fn hex(s: &str) -> Option<Vec<u8>> {
    if !s.len().is_multiple_of(2) {
        return None;
    }
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(s.get(i..i + 2)?, 16).ok())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::GatewayConfig;

    fn config(listen: &str, extra: &str) -> String {
        format!(
            r#"{{
              "listen": "{listen}",
              "tables": [{{"name": "lakespace.public.t", "parquet": "/x"}}],
              "users": [{{"name": "alice", "salt": "00ff",
                          "password_sha256": "{h}",
                          "default_role": "analyst", "roles": ["analyst"]}}],
              "roles": [{{"name": "analyst", "grants": [{{"table": "lakespace.public.t"}}]}}]
              {extra}
            }}"#,
            h = "ab".repeat(32)
        )
    }

    #[test]
    fn a_consistent_file_parses() {
        let c = GatewayConfig::parse(&config("127.0.0.1:0", "")).unwrap();
        assert_eq!(c.session_ttl_secs, 3600);
    }

    #[test]
    fn inconsistent_files_are_refused() {
        // Plain text off loopback.
        let e = GatewayConfig::parse(&config("0.0.0.0:32010", ""))
            .err()
            .unwrap();
        assert!(e.contains("needs TLS"), "{e}");
        // Unknown settings, such as a switch to turn policy off, are refused.
        let e = GatewayConfig::parse(&config("127.0.0.1:0", r#", "policy": "off""#))
            .err()
            .unwrap();
        assert!(e.contains("unknown field"), "{e}");
        let c = config("127.0.0.1:0", "");
        for (from, to) in [
            ("lakespace.public.t\", \"parquet", "t\", \"parquet"),
            ("\"roles\": [\"analyst\"]", "\"roles\": [\"admin\"]"),
            (
                "\"default_role\": \"analyst\"",
                "\"default_role\": \"admin\"",
            ),
            ("\"00ff\"", "\"xyz\""),
        ] {
            assert!(
                GatewayConfig::parse(&c.replacen(from, to, 1)).is_err(),
                "{to}"
            );
        }
    }

    /// `create model` is held on a schema the gateway serves: one holding a
    /// configured table here; a table, a database or an unknown schema is
    /// refused.
    #[test]
    fn create_model_is_held_on_a_served_schema() {
        let with = |on: &str| {
            GatewayConfig::parse(&config("127.0.0.1:0", "").replacen(
                r#""grants": [{"table": "lakespace.public.t"}]"#,
                &format!(
                    r#""grants": [{{"table": "lakespace.public.t"}}],
                       "privileges": [{{"privilege": "create model", "on": "{on}"}}]"#
                ),
                1,
            ))
        };
        let c = with("lakespace.public").unwrap();
        assert_eq!(c.roles[0].privileges[0].privilege, "create model");
        for bad in [
            "lakespace",
            "lakespace.public.t",
            "lakespace.other",
            "elsewhere.public",
        ] {
            let e = with(bad).err().unwrap();
            assert!(e.contains("not on"), "{bad}: {e}");
        }
    }

    /// The AI functions need a plain URL, a token kept outside the file and
    /// limits in range; the defaults are the engine's.
    #[test]
    fn the_ai_functions_are_checked() {
        let with = |extra: &str| GatewayConfig::parse(&config("127.0.0.1:0", extra));
        assert!(with("").unwrap().ai_functions.is_none());
        let c = with(
            r#", "ai_functions": {"endpoint": "http://app:8000", "token": {"env": "LAKESPACE_TEST_AI_TOKEN"}}"#,
        )
        .unwrap();
        let ai = c.ai_functions.unwrap();
        assert_eq!(
            ai.limits(),
            lakespace_sql::plan::ai_functions::AiLimits::default()
        );
        for bad in [
            r#", "ai_functions": {"endpoint": "ftp://app", "token": {"env": "T"}}"#,
            r#", "ai_functions": {"endpoint": "http://u:p@app", "token": {"env": "T"}}"#,
            r#", "ai_functions": {"endpoint": "http://app", "token": {"file": "relative"}}"#,
            r#", "ai_functions": {"endpoint": "http://app", "token": "inline"}"#,
            r#", "ai_functions": {"endpoint": "http://app", "token": {"env": "T"}, "batch_rows": 0}"#,
            r#", "ai_functions": {"endpoint": "http://app", "token": {"env": "T"}, "timeout_secs": 601}"#,
            r#", "ai_functions": {"endpoint": "http://app", "token": {"env": "T"}, "max_tokens": 0}"#,
        ] {
            assert!(with(bad).is_err(), "{bad}");
        }
    }

    /// The ML functions need a plain URL, a token kept outside the file and
    /// limits in range; the defaults are the engine's.
    #[test]
    fn the_ml_functions_are_checked() {
        let with = |extra: &str| GatewayConfig::parse(&config("127.0.0.1:0", extra));
        assert!(with("").unwrap().ml_functions.is_none());
        let c = with(
            r#", "ml_functions": {"endpoint": "http://app:8000", "token": {"env": "LAKESPACE_TEST_ML_TOKEN"}}"#,
        )
        .unwrap();
        assert_eq!(
            c.ml_functions.unwrap().limits(),
            lakespace_sql::plan::ml_functions::MlLimits::default()
        );
        for bad in [
            r#", "ml_functions": {"endpoint": "ftp://app", "token": {"env": "T"}}"#,
            r#", "ml_functions": {"endpoint": "http://u:p@app", "token": {"env": "T"}}"#,
            r#", "ml_functions": {"endpoint": "http://app", "token": {"file": "relative"}}"#,
            r#", "ml_functions": {"endpoint": "http://app", "token": "inline"}"#,
            r#", "ml_functions": {"endpoint": "http://app", "token": {"env": "T"}, "batch_rows": 0}"#,
            r#", "ml_functions": {"endpoint": "http://app", "token": {"env": "T"}, "max_rows": 0}"#,
        ] {
            assert!(with(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn get_from_a_stage_is_capped_at_two_mebibytes_unless_set() {
        let with = |extra: &str| GatewayConfig::parse(&config("127.0.0.1:0", extra));
        assert_eq!(with("").unwrap().stage_get_max_bytes, 2 * 1024 * 1024);
        assert_eq!(
            with(r#", "stage_get_max_bytes": 1024"#)
                .unwrap()
                .stage_get_max_bytes,
            1024
        );
        for bad in [0, super::MAX_STAGE_GET_BYTES + 1] {
            assert!(
                with(&format!(r#", "stage_get_max_bytes": {bad}"#)).is_err(),
                "{bad}"
            );
        }
    }

    /// W5 R12: the blocks the production bootstrap writes
    /// (docker/lakespace-engine/bootstrap.py, with the values of
    /// deploy/production/compose.yaml) are accepted as written.
    #[test]
    fn the_production_bootstrap_settings_are_accepted() {
        let c = GatewayConfig::parse(&config(
            "127.0.0.1:0",
            r#", "ai_functions": {"endpoint": "http://lakespace-web:8000",
                  "token": {"file": "/run/secrets/gateway_internal_token"},
                  "batch_rows": 16, "concurrency": 4, "timeout_secs": 60,
                  "max_rows": 10000, "max_tokens": 1000000},
                "ml_functions": {"endpoint": "http://lakespace-web:8000",
                  "token": {"file": "/run/secrets/gateway_internal_token"},
                  "batch_rows": 1000, "concurrency": 4, "timeout_secs": 120,
                  "max_rows": 1000000},
                "pools": [{"name": "default", "max_concurrent": 16, "queue_len": 64,
                  "queue_timeout_ms": 30000, "memory_bytes": 3221225472,
                  "spill_bytes": 3221225472, "statement_timeout_ms": 0}],
                "drain_secs": 45"#,
        ))
        .unwrap();
        assert_eq!(c.drain_secs, 45);
        assert_eq!(c.pools[0].memory_bytes, 3 << 30);
        assert_eq!(c.ai_functions.unwrap().limits().max_tokens, 1_000_000);
    }

    /// The coordinator needs a plain instance name and sane intervals; the
    /// drain is at most an hour.
    #[test]
    fn the_coordinator_and_drain_are_checked() {
        let with = |extra: &str| GatewayConfig::parse(&config("127.0.0.1:0", extra));
        let c = with("").unwrap();
        assert_eq!(c.drain_secs, 30);
        assert!(c.coordinator.is_none());
        let c =
            with(r#", "coordinator": {"db": "host=db", "name": "gw-1"}, "drain_secs": 0"#).unwrap();
        let k = c.coordinator.unwrap();
        assert_eq!((k.heartbeat_secs, k.retain_days, c.drain_secs), (5, 7, 0));
        assert!(
            !format!("{k:?}").contains("host=db"),
            "settings are never printed"
        );
        for bad in [
            r#", "drain_secs": 3601"#,
            r#", "coordinator": {"db": "host=db", "name": "GW"}"#,
            r#", "coordinator": {"db": "host=db", "name": ""}"#,
            r#", "coordinator": {"db": "host=db", "name": "gw", "heartbeat_secs": 0}"#,
            r#", "coordinator": {"db": "host=db", "name": "gw", "retain_days": 0}"#,
            r#", "coordinator": {"db": "host=db", "name": "gw", "replicas": 2}"#,
        ] {
            assert!(with(bad).is_err(), "{bad}");
        }
    }

    /// Pools need a `default`, unique names and sane limits; a user's pool
    /// must exist.
    #[test]
    fn workload_pools_are_checked() {
        let pool = |name: &str, extra: &str| {
            format!(r#"{{"name": "{name}", "max_concurrent": 4, "memory_bytes": 33554432{extra}}}"#)
        };
        let file = |pools: &[String], user_pool: &str| {
            config(
                "127.0.0.1:0",
                &format!(r#", "pools": [{}]"#, pools.join(", ")),
            )
            .replacen(
                "\"roles\": [\"analyst\"]",
                &format!("\"roles\": [\"analyst\"]{user_pool}"),
                1,
            )
        };
        let good = [
            pool("default", ""),
            pool(
                "etl",
                r#", "queue_len": 2, "spill_bytes": 0, "statement_timeout_ms": 1000"#,
            ),
        ];
        let c = GatewayConfig::parse(&file(&good, r#", "pool": "etl""#)).unwrap();
        assert_eq!(c.pools[0].queue_timeout_ms, 30_000);
        assert_eq!(c.users[0].pool.as_deref(), Some("etl"));
        // Without pools, only `default` may be named.
        GatewayConfig::parse(&config("127.0.0.1:0", "")).unwrap();
        for (pools, user_pool, why) in [
            (vec![pool("etl", "")], "", "named default"),
            (
                vec![pool("default", ""), pool("default", "")],
                "",
                "listed twice",
            ),
            (
                vec![pool("default", "").replace(": 4,", ": 0,")],
                "",
                "1 to 1024",
            ),
            (
                vec![pool("default", "").replace(": 4,", ": 1025,")],
                "",
                "1 to 1024",
            ),
            (
                vec![pool("default", "").replace("33554432", "1024")],
                "",
                "16 MiB",
            ),
            (
                vec![pool("default", r#", "queue_timeout_ms": 3600001"#)],
                "",
                "an hour",
            ),
            (
                vec![pool("default", "")],
                r#", "pool": "etl""#,
                "not configured",
            ),
            (
                vec![pool("default", r#", "priority": 1"#)],
                "",
                "unknown field",
            ),
        ] {
            let e = GatewayConfig::parse(&file(&pools, user_pool))
                .err()
                .unwrap_or_else(|| panic!("{why}"));
            assert!(e.contains(why), "{why}: {e}");
        }
    }

    /// The policy store needs an epoch, a sane interval and one object
    /// catalog across databases.
    #[test]
    fn the_policy_store_needs_one_object_catalog() {
        let database = |name: &str, db: &str| {
            format!(
                r#"{{"name": "{name}", "iceberg": {{
                     "uri": "http://127.0.0.1:1/api/catalog", "warehouse": "w",
                     "credential": "id:secret", "lake_root": "s3://b/w",
                     "ddl_credential": "wid:wsecret", "engine_db": "{db}"}}}}"#
            )
        };
        let store = |extra: &str| {
            format!(
                r#""policy_store": {{"db": "host=meta sslmode=verify-full", "epoch": "0190a0b1-0000-7000-8000-000000000001"{extra}}}"#
            )
        };
        // A service principal and the name of its role; no grants here.
        let file_with = |databases: &[String], store: &str, principals: &str| {
            format!(
                r#"{{"listen": "127.0.0.1:0",
                     "coordinator": {{"db":"host=db","name":"gw"}},
                     "databases": [{}], {store}, {principals}}}"#,
                databases.join(", ")
            )
        };
        let service = r#""users": [{"name": "svc_ai_search", "kind": "service",
                                     "purposes": ["ai_search"], "roles": ["ai_search"]}],
                         "roles": [{"name": "ai_search", "grants": []}]"#;
        let file = |databases: &[String], store: &str| file_with(databases, store, service);
        let one = [database("lake", "host=db"), database("sea", "host=db")];
        let c = GatewayConfig::parse(&file(&one, &store(""))).unwrap();
        assert_eq!(c.policy_store.unwrap().reconcile_secs, 60);
        let two = [database("lake", "host=db"), database("sea", "host=other")];
        let e = GatewayConfig::parse(&file(&two, &store(""))).err().unwrap();
        assert!(e.contains("same object catalog"), "{e}");
        for bad in [
            store(r#", "reconcile_secs": 0"#),
            r#""policy_store": {"db": "host=meta", "epoch": " "}"#.to_owned(),
            store(r#", "enabled": false"#),
        ] {
            assert!(GatewayConfig::parse(&file(&one, &bad)).is_err(), "{bad}");
        }
    }

    /// A cluster names a plain `host:port` scheduler and configured
    /// databases; without one, nothing is distributed.
    #[test]
    fn a_cluster_names_its_scheduler_and_configured_databases() {
        let lake = r#"{"name": "lake", "iceberg": {
                        "uri": "http://127.0.0.1:1/api/catalog", "warehouse": "w",
                        "credential": "id:secret", "lake_root": "s3://b/warehouse"}}"#;
        let file = |distributed: &str| {
            format!(
                r#"{{"listen": "127.0.0.1:0", "users": [], "databases": [{lake}]{distributed}}}"#
            )
        };
        assert!(
            GatewayConfig::parse(&file(""))
                .unwrap()
                .distributed
                .is_none()
        );
        let c = GatewayConfig::parse(&file(
            r#", "distributed": {"scheduler": "lakespace-worker-scheduler:50050", "databases": ["lake"]}"#,
        ))
        .unwrap();
        let d = c.distributed.unwrap();
        assert_eq!(
            (d.scheduler.as_str(), d.partitions),
            ("lakespace-worker-scheduler:50050", 16)
        );
        for (bad, why) in [
            (r#"{"scheduler": "s", "databases": ["lake"]}"#, "host:port"),
            (
                r#"{"scheduler": "http://s:1", "databases": ["lake"]}"#,
                "host:port",
            ),
            (
                r#"{"scheduler": "u@s:1", "databases": ["lake"]}"#,
                "host:port",
            ),
            (
                r#"{"scheduler": "s:0", "databases": ["lake"]}"#,
                "host:port",
            ),
            (
                r#"{"scheduler": "s:1", "databases": []}"#,
                "names no database",
            ),
            (
                r#"{"scheduler": "s:1", "databases": ["other"]}"#,
                "not a configured",
            ),
            (
                r#"{"scheduler": "s:1", "databases": ["lake"], "partitions": 0}"#,
                "1 to 1024",
            ),
            (
                r#"{"scheduler": "s:1", "databases": ["lake"], "secret": "x"}"#,
                "unknown field",
            ),
        ] {
            let e = GatewayConfig::parse(&file(&format!(r#", "distributed": {bad}"#)))
                .err()
                .unwrap();
            assert!(e.contains(why), "{bad}: {e}");
        }
    }

    /// The internal catalog reuses a configured database that takes DDL and
    /// keeps its tables in a folder no configured database uses.
    #[test]
    fn the_internal_catalog_is_checked_against_its_template() {
        let lake = r#"{"name": "lake", "iceberg": {
                        "uri": "http://127.0.0.1:1/api/catalog", "warehouse": "w",
                        "credential": "id:secret", "lake_root": "s3://b/warehouse",
                        "ddl_credential": "wid:wsecret", "engine_db": "host=db"}}"#;
        let file = |internal: &str| {
            format!(
                r#"{{"listen": "127.0.0.1:0", "users": [], "databases": [{lake}],
                     "coordinator": {{"db": "host=db", "name": "gateway-1"}},
                     "internal_catalog": {internal}}}"#
            )
        };
        let internal = |change: &dyn Fn(&mut serde_json::Value)| {
            let mut v = serde_json::json!({
                "template": "lake",
                "management_uri": "http://polaris:8181/api/management/v1",
                "admin_credential": "aid:asecret",
                "lake_root": "s3://b/databases",
                "storage_config": {"storageType": "S3", "region": "us-east-1"},
                "catalog_roles": [{"catalog_role": "reader", "principal_role": "planner",
                                   "privileges": ["TABLE_READ_DATA"]}]
            });
            change(&mut v);
            file(&v.to_string())
        };
        let c = GatewayConfig::parse(&internal(&|_| {})).unwrap();
        let i = c.internal_catalog.unwrap();
        assert_eq!(i.catalog_prefix, "lakespace_");
        assert_eq!(i.realm, None);
        for (change, why) in [
            (
                Box::new(|v: &mut serde_json::Value| v["template"] = "sales".into())
                    as Box<dyn Fn(&mut serde_json::Value)>,
                "template names no configured database",
            ),
            (
                Box::new(|v: &mut serde_json::Value| {
                    v["management_uri"] = "http://u:p@polaris/api".into()
                }),
                "management_uri",
            ),
            (
                Box::new(|v: &mut serde_json::Value| v["admin_credential"] = "aid".into()),
                "admin_credential",
            ),
            (
                Box::new(|v: &mut serde_json::Value| v["lake_root"] = "s3://b/warehouse/db".into()),
                "overlaps",
            ),
            (
                Box::new(|v: &mut serde_json::Value| v["lake_root"] = "/tmp/db".into()),
                "s3:// folder",
            ),
            (
                Box::new(|v: &mut serde_json::Value| v["catalog_prefix"] = "Lake-".into()),
                "catalog_prefix",
            ),
            (
                Box::new(|v: &mut serde_json::Value| {
                    v["storage_config"]["allowedLocations"] = serde_json::json!(["s3://b"])
                }),
                "allowedLocations",
            ),
            (
                Box::new(|v: &mut serde_json::Value| v["catalog_roles"] = serde_json::json!([])),
                "catalog_roles",
            ),
        ] {
            let e = GatewayConfig::parse(&internal(&*change)).err().unwrap();
            assert!(e.contains(why), "{why}: {e}");
        }
        let read_only = file(
            &serde_json::json!({
                "template": "lake", "management_uri": "http://polaris/api/management/v1",
                "admin_credential": "aid:asecret", "lake_root": "s3://b/databases",
                "storage_config": {}, "catalog_roles": [{"catalog_role": "r",
                "principal_role": "p", "privileges": ["CATALOG_MANAGE_CONTENT"]}]
            })
            .to_string(),
        )
        .replace(
            r#""ddl_credential": "wid:wsecret", "engine_db": "host=db""#,
            r#""scope": "PRINCIPAL_ROLE:ALL""#,
        );
        let e = GatewayConfig::parse(&read_only).err().unwrap();
        assert!(e.contains("does not take DDL"), "{e}");
    }

    /// With the policy store, the store alone grants: a governance script,
    /// a configured role's grants or privileges and a user's roles are
    /// refused; a service keeps its purposes and the name of its role.
    #[test]
    fn the_policy_store_is_the_only_source_of_grants() {
        let lake = r#"{"name": "lake", "iceberg": {
                        "uri": "http://127.0.0.1:1/api/catalog", "warehouse": "w",
                        "credential": "id:secret", "lake_root": "s3://b/w",
                        "ddl_credential": "wid:wsecret", "engine_db": "host=db"}}"#;
        let file = |rest: &str| {
            format!(
                r#"{{"listen": "127.0.0.1:0",
                     "coordinator": {{"db":"host=db","name":"gw"}},
                     "databases": [{lake}],
                     "policy_store": {{"db": "host=meta sslmode=verify-full",
                                       "epoch": "0190a0b1-0000-7000-8000-000000000001"}}
                     {rest}}}"#
            )
        };
        let service = r#""users": [{"name": "svc_syntax", "kind": "service",
                                     "purposes": ["syntax_analysis"],
                                     "roles": ["syntax_analysis"]}]"#;
        GatewayConfig::parse(&file(r#", "users": []"#)).unwrap();
        GatewayConfig::parse(&file(&format!(
            r#", {service}, "roles": [{{"name": "syntax_analysis", "grants": []}}]"#
        )))
        .unwrap();
        for (rest, why) in [
            (
                r#", "users": [], "governance": "/policy/script.sql""#.to_owned(),
                "governance script cannot both be set",
            ),
            (
                format!(
                    r#", {service}, "roles": [{{"name": "syntax_analysis",
                        "grants": [{{"table": "lake.public.t"}}]}}]"#
                ),
                "role syntax_analysis has grants or privileges",
            ),
            (
                format!(
                    r#", {service}, "roles": [{{"name": "syntax_analysis", "grants": [],
                        "privileges": [{{"privilege": "create", "on": "lake"}}]}}]"#
                ),
                "role syntax_analysis has grants or privileges",
            ),
            (
                r#", "users": [{"name": "alice", "roles": ["analyst"]}],
                   "roles": [{"name": "analyst", "grants": []}]"#
                    .to_owned(),
                "user alice's roles are granted in the policy store",
            ),
        ] {
            let e = GatewayConfig::parse(&file(&rest))
                .err()
                .unwrap_or_else(|| panic!("{why}"));
            assert!(e.contains(why), "{why}: {e}");
        }
    }

    /// A catalog database with vended credentials parses; a storage key in
    /// the file, a half-configured DDL writer, a Parquet table inside a
    /// catalog database or a misplaced privilege is refused.
    #[test]
    fn iceberg_databases_take_no_storage_keys() {
        let database = |storage: &str, ddl: &str| {
            format!(
                r#", "coordinator": {{"db":"host=db","name":"gw"}}, "databases": [{{"name": "lake", "iceberg": {{
                     "uri": "http://127.0.0.1:1/api/catalog", "warehouse": "w",
                     "credential": "id:secret", "lake_root": "s3://b/w",
                     "storage": {{{storage}}}{ddl}}}}}]"#
            )
        };
        let ddl = r#", "ddl_credential": "wid:wsecret", "engine_db": "host=db password=p""#;
        let with_privileges = |c: String, privileges: &str| {
            c.replacen(
                r#""grants": [{"table": "lakespace.public.t"}]"#,
                &format!(
                    r#""grants": [{{"table": "lakespace.public.t"}}, {{"table": "lake.sales.later"}}],
                       "privileges": [{privileges}]"#
                ),
                1,
            )
        };
        let ok = with_privileges(
            config(
                "127.0.0.1:0",
                &database(
                    r#""s3.region": "us-east-1", "s3.path-style-access": "true""#,
                    ddl,
                ),
            ),
            r#"{"privilege": "create", "on": "lake.sales"},
               {"privilege": "ownership", "on": "lake.sales.later"},
               {"privilege": "create", "on": "lake"},
               {"privilege": "drop", "on": "lake.staging"},
               {"privilege": "ownership", "on": "lake.staging"}"#,
        );
        let mut without_journal: serde_json::Value = serde_json::from_str(&ok).unwrap();
        without_journal
            .as_object_mut()
            .unwrap()
            .remove("coordinator");
        let error = GatewayConfig::parse(&without_journal.to_string())
            .err()
            .unwrap();
        assert!(error.contains("coordinator.db") && error.contains("coordinator.name"));
        let iceberg = without_journal["databases"][0]["iceberg"]
            .as_object_mut()
            .unwrap();
        iceberg.remove("ddl_credential");
        iceberg.remove("engine_db");
        GatewayConfig::parse(&without_journal.to_string()).unwrap();
        let c = GatewayConfig::parse(&ok).unwrap();
        assert_eq!(c.databases[0].iceberg.scope, "PRINCIPAL_ROLE:ALL");
        assert_eq!(c.roles[0].privileges.len(), 5);
        assert_eq!(c.databases[0].iceberg.maintenance_workers, 1);

        // Maintenance: its own principal with the engine database; a role
        // maintains a table with `alter` (or `ownership`).
        let maintained = with_privileges(
            config(
                "127.0.0.1:0",
                &database(
                    "",
                    r#", "maintenance_credential": "mid:msecret", "engine_db": "host=db password=p",
                       "maintenance_workers": 0"#,
                ),
            ),
            r#"{"privilege": "alter", "on": "lake.sales.later"}"#,
        );
        let c = GatewayConfig::parse(&maintained).unwrap();
        assert_eq!(c.databases[0].iceberg.maintenance_workers, 0);
        assert_eq!(c.roles[0].privileges[0].privilege, "alter");
        for (bad, says) in [
            (
                maintained.replacen(r#", "engine_db": "host=db password=p""#, "", 1),
                "needs engine_db",
            ),
            (
                maintained.replacen("mid:msecret", "msecret", 1),
                "client_id:client_secret",
            ),
            (
                maintained.replacen(r#""on": "lake.sales.later""#, r#""on": "lake.sales""#, 1),
                "not on",
            ),
            // Ownership of a database, and CREATE in one the gateway does
            // not serve, are not held.
            (
                maintained.replacen(
                    r#"{"privilege": "alter", "on": "lake.sales.later"}"#,
                    r#"{"privilege": "ownership", "on": "lake"}"#,
                    1,
                ),
                "not on lake",
            ),
            (
                maintained.replacen(
                    r#"{"privilege": "alter", "on": "lake.sales.later"}"#,
                    r#"{"privilege": "create", "on": "elsewhere"}"#,
                    1,
                ),
                "not on elsewhere",
            ),
            // `OPERATE` is not grantable on a table (governance.md).
            (
                maintained.replacen(r#""privilege": "alter""#, r#""privilege": "operate""#, 1),
                "privilege operate is not create,",
            ),
        ] {
            let e = GatewayConfig::parse(&bad).err().unwrap();
            assert!(e.contains(says), "{e}");
            assert!(!e.contains("msecret") && !e.contains("password"), "{e}");
        }

        for (bad, says) in [
            (
                config(
                    "127.0.0.1:0",
                    &database(r#""s3.secret-access-key": "k""#, ""),
                ),
                "not allowed",
            ),
            (
                config(
                    "127.0.0.1:0",
                    &database("", r#", "ddl_credential": "wid:wsecret""#),
                ),
                "go together",
            ),
            (
                ok.replacen("wid:wsecret", "wsecret", 1),
                "client_id:client_secret",
            ),
            (
                ok.replacen("id:secret", "secret", 1),
                "client_id:client_secret",
            ),
            (
                ok.replacen(
                    r#""name": "lakespace.public.t""#,
                    r#""name": "lake.public.t""#,
                    1,
                )
                .replacen(
                    r#"{"table": "lakespace.public.t"}"#,
                    r#"{"table": "lake.public.t"}"#,
                    1,
                ),
                "an iceberg catalog serves",
            ),
            (
                ok.replacen(r#""on": "lake.sales"}"#, r#""on": "lakespace.public"}"#, 1),
                "not on",
            ),
            (
                ok.replacen(
                    r#""on": "lake.sales.later""#,
                    r#""on": "lake.sales.x.y""#,
                    1,
                ),
                "not on",
            ),
            (
                ok.replacen(r#""privilege": "create""#, r#""privilege": "all""#, 1),
                "is not create",
            ),
            (
                ok.replacen("lake.sales.later\"}]", "elsewhere.s.t\"}]", 1),
                "not configured",
            ),
        ] {
            let e = GatewayConfig::parse(&bad).err().unwrap();
            assert!(e.contains(says), "{says}: {e}");
            assert!(!e.contains("secret\"") && !e.contains("password"), "{e}");
        }
    }

    /// A stage vendor reads its secret from the environment or a file only:
    /// an inline secret does not parse, and a read error names the source,
    /// never a value.
    #[test]
    fn a_stage_vendor_secret_is_never_inline() {
        use super::SecretSource;

        let database = |vendor: &str| {
            config(
                "127.0.0.1:0",
                &format!(
                    r#", "coordinator": {{"db":"host=db","name":"gw"}}, "databases": [{{"name": "lake", "iceberg": {{
                         "uri": "http://127.0.0.1:1/api/catalog", "warehouse": "w",
                         "credential": "id:secret", "lake_root": "s3://b/w",
                         "ddl_credential": "wid:wsecret", "engine_db": "host=db password=p",
                         "stage_vendor": {{{vendor}}}}}}}]"#
                ),
            )
        };
        let ok = database(
            r#""sts_endpoint": "http://127.0.0.1:9", "access_key_id": "lakespace_stage_vendor",
               "secret_key": {"env": "LAKESPACE_TEST_STAGE_SECRET"}"#,
        );
        let c = GatewayConfig::parse(&ok).unwrap();
        let v = c.databases[0].iceberg.stage_vendor.as_ref().unwrap();
        assert_eq!(v.duration_secs, 900);
        assert!(
            matches!(&v.secret_key, SecretSource::Env(n) if n == "LAKESPACE_TEST_STAGE_SECRET")
        );
        GatewayConfig::parse(&database(
            r#""sts_endpoint": "https://sts.example", "access_key_id": "k",
               "secret_key": {"file": "/run/secrets/stage"}, "duration_secs": 3600"#,
        ))
        .unwrap();
        for (vendor, says) in [
            (
                r#""sts_endpoint": "http://127.0.0.1:9", "access_key_id": "k", "secret_key": "inline-value""#,
                "never written in the configuration",
            ),
            (
                r#""sts_endpoint": "http://127.0.0.1:9", "access_key_id": "k", "secret_key": {"value": "inline-value"}"#,
                "never written in the configuration",
            ),
            (
                r#""sts_endpoint": "http://127.0.0.1:9", "access_key_id": "k", "secret_key": {"env": "X", "file": "inline-value"}"#,
                "never written in the configuration",
            ),
            (
                r#""sts_endpoint": "http://127.0.0.1:9", "access_key_id": "k", "secret_key": {"file": "relative"}"#,
                "absolute path",
            ),
            (
                r#""sts_endpoint": "ftp://x", "access_key_id": "k", "secret_key": {"env": "X"}"#,
                "endpoints",
            ),
            (
                r#""sts_endpoint": "http://user:inline-value@x", "access_key_id": "k", "secret_key": {"env": "X"}"#,
                "endpoints",
            ),
            (
                r#""sts_endpoint": "http://x", "access_key_id": "k", "secret_key": {"env": "X"}, "duration_secs": 43200"#,
                "duration_secs",
            ),
        ] {
            let e = GatewayConfig::parse(&database(vendor)).err().unwrap();
            assert!(e.contains(says), "{says}: {e}");
            assert!(!e.contains("inline-value"), "{e}");
        }
        // Without table DDL there are no stages to serve.
        let e = GatewayConfig::parse(&ok.replace(
            r#""ddl_credential": "wid:wsecret", "engine_db": "host=db password=p","#,
            "",
        ))
        .err()
        .unwrap();
        assert!(e.contains("stage_vendor needs ddl_credential"), "{e}");

        let missing = SecretSource::Env("LAKESPACE_TEST_STAGE_SECRET_UNSET_0192".into());
        assert_eq!(
            missing.read().unwrap_err(),
            "environment variable LAKESPACE_TEST_STAGE_SECRET_UNSET_0192 is not set"
        );
        let dir = std::env::temp_dir().join(format!("stage-secret-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("secret");
        std::fs::write(&file, "  file-held-value\n").unwrap();
        assert_eq!(
            SecretSource::File(file.clone()).read().unwrap(),
            "file-held-value"
        );
        std::fs::write(&file, "\n").unwrap();
        let e = SecretSource::File(file.clone()).read().unwrap_err();
        assert!(e.ends_with("is empty"), "{e}");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
