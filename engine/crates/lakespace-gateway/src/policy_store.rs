//! The LakeSpace policy store in PostgreSQL (POLICY_STORE.md): object
//! ownership (migration 0066) as the ownership service actor, and the
//! roles, role hierarchy and privileges (0068, 0069) and who may act as
//! which user (0070) as the policy reader.
//!
//! Every call is one transaction that follows the metadata transaction
//! protocol of `backend/app/core/metadata_db.py`:
//!
//! 1. the server's logging settings must keep statement text and parameters
//!    out of the log (as `logging_is_private` checks), or nothing is sent;
//! 2. the actor context is set for this transaction only: SERVICE principal
//!    `lakespace-object-ownership`, the only actor 0066 lets read or change
//!    ownership on the `lakespace_meta_engine` login (0080), or the policy reader
//!    that 0068 to 0070 let read the store;
//! 3. the shared deployment lock is taken and the deployment state must
//!    carry this deployment's epoch and at least the schema version that
//!    created what is read (66 for ownership, 69 for privileges, 70 for
//!    impersonation); a write is refused while the store is in maintenance.
//!
//! Granting is if-unowned and retiring is idempotent, so a call whose commit
//! outcome is unknown is never replayed here: the reconciler reads the store
//! again on its next pass and repairs from what is there.

use async_trait::async_trait;
use lakespace_policy::ownership::{Granted, OwnershipStore, Source};
use lakespace_sql::error::{ErrorCode, LakeSpaceError, Result};
use lakespace_sql::plan::policy::Actor;
use tokio::sync::Mutex;
use tokio_postgres::error::SqlState;
use tokio_postgres::{Client, Transaction};

use crate::pg_tls::VerifiedSettings;

/// The schema version that created the ownership tables and functions.
pub const OWNERSHIP_SCHEMA_VERSION: i64 = 66;
/// The schema version that created the impersonation grants.
pub const IMPERSONATION_SCHEMA_VERSION: i64 = 70;
/// The schema version that created the roles (0068) and privileges (0069).
pub const PRIVILEGES_SCHEMA_VERSION: i64 = 69;
/// The schema version that lets the policy reader read users' roles.
pub const USER_ROLES_SCHEMA_VERSION: i64 = 77;
/// The schema version that lets the gateway's login transfer ownership.
pub const TRANSFER_SCHEMA_VERSION: i64 = 71;
/// GRANT and REVOKE of privileges as the signed-in user (0078).
pub const GRANT_SCHEMA_VERSION: i64 = 78;
/// A new internal database's creator grants (0128).
pub const DATABASE_CREATOR_SCHEMA_VERSION: i64 = 128;
/// Row access and masking policies and their attachments (0079).
pub const DATA_POLICIES_SCHEMA_VERSION: i64 = 79;
/// `replace_data_policy` (0120), for `CREATE OR REPLACE` of a stored policy.
pub const REPLACE_DATA_POLICY_SCHEMA_VERSION: i64 = 120;
/// `GRANT ROLE` and `REVOKE ROLE` (`change_role_grant`) and `GRANT OWNERSHIP
/// ... DROP CURRENT GRANTS` (`transfer_ownership_dropping_grants`), 0136.
pub const SQL_ROLE_GRANTS_SCHEMA_VERSION: i64 = 136;
/// `CREATE ROLE` and `DROP ROLE` (`change_role_definition`) and the grants
/// `DROP DATABASE` removes (`drop_database_grants`), 0139.
pub const SQL_ROLES_SCHEMA_VERSION: i64 = 139;

/// The shared lock application transactions hold (`METADATA_DEPLOYMENT_LOCK`).
const DEPLOYMENT_LOCK: i64 = 0x4E4F_5641_4D45_5441;

/// The logging settings the metadata store requires (`metadata_logging.py`).
const LOGGING: &[(&str, &str)] = &[
    ("log_min_messages", "fatal"),
    ("log_error_verbosity", "terse"),
    ("log_min_error_statement", "panic"),
    ("log_statement", "none"),
    ("log_parameter_max_length", "0"),
    ("log_parameter_max_length_on_error", "0"),
    ("log_min_duration_statement", "-1"),
    ("log_min_duration_sample", "-1"),
    ("log_transaction_sample_rate", "0"),
    ("log_duration", "off"),
    ("debug_print_parse", "off"),
    ("debug_print_rewritten", "off"),
    ("debug_print_plan", "off"),
];

/// The ownership service and the policy reader, as 0066 and 0068 name them.
const OWNERSHIP_PRINCIPAL: &str = "lakespace-object-ownership";
const READER_PRINCIPAL: &str = "lakespace-policy";
const ACTIVE_ROLE: &str = "LAKESPACE_WORKER";

fn unavailable() -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::StorageUnavailable,
        "the policy store cannot be reached",
    )
}

fn mismatch() -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::StorageUnavailable,
        "the policy store does not match this deployment",
    )
}

fn pg(e: tokio_postgres::Error) -> LakeSpaceError {
    match e.code() {
        Some(c)
            if *c == SqlState::T_R_SERIALIZATION_FAILURE
                || *c == SqlState::T_R_DEADLOCK_DETECTED =>
        {
            LakeSpaceError::new(
                ErrorCode::CatalogConflict,
                "a concurrent ownership change won; try again",
            )
        }
        Some(c) if *c == SqlState::INSUFFICIENT_PRIVILEGE => LakeSpaceError::new(
            ErrorCode::PermissionDenied,
            "the policy store refused this gateway's actor",
        ),
        code => {
            // The SQLSTATE only: a message may carry values.
            log::warn!("policy store: {}", code.map_or("connection", |c| c.code()));
            unavailable()
        }
    }
}

/// Who a transaction acts as: `kind` is `SERVICE` or `USER`.
struct Acting<'a> {
    principal: &'a str,
    role: &'a str,
    kind: &'static str,
}

/// One actor's connection to the policy store, made again when it closes.
struct Store {
    settings: VerifiedSettings,
    epoch: uuid::Uuid,
    client: Mutex<Option<Client>>,
    principal: &'static str,
    schema_version: i64,
}

/// Object ownership in the policy store, as the ownership service.
pub struct PgOwnership {
    store: Store,
}

impl PgOwnership {
    /// The store at `config` (libpq `key=value` settings for the
    /// `lakespace_meta_engine` login, with `sslmode=verify-full` and
    /// `sslrootcert`, as every metadata connection) for deployment epoch
    /// `epoch`. Nothing connects until the first call.
    pub fn new(config: &str, epoch: &str) -> Result<Self> {
        Ok(PgOwnership {
            store: Store::new(config, epoch, OWNERSHIP_PRINCIPAL, OWNERSHIP_SCHEMA_VERSION)?,
        })
    }
}

/// Who may act as which user (`GRANT IMPERSONATE ON USER`), read from the
/// policy store as its reader.
pub struct PgImpersonations {
    store: Store,
}

impl PgImpersonations {
    /// The store at `config` for deployment epoch `epoch`, as for
    /// [`PgOwnership::new`]. Nothing connects until the first read.
    pub fn new(config: &str, epoch: &str) -> Result<Self> {
        Ok(PgImpersonations {
            store: Store::new(
                config,
                epoch,
                READER_PRINCIPAL,
                IMPERSONATION_SCHEMA_VERSION,
            )?,
        })
    }

    /// Every grant, as `(role, user)`, read in one transaction.
    pub async fn grants(&self) -> Result<Vec<(String, String)>> {
        self.store
            .transaction(false, |tx| {
                Box::pin(async move {
                    let rows = tx
                        .query(
                            "SELECT grantee_role, user_name \
                             FROM lakespace_meta.policy_store_impersonations()",
                            &[],
                        )
                        .await
                        .map_err(pg)?;
                    rows.iter()
                        .map(|r| {
                            Ok((
                                r.try_get(0).map_err(|_| mismatch())?,
                                r.try_get(1).map_err(|_| mismatch())?,
                            ))
                        })
                        .collect()
                })
            })
            .await
    }
}

/// The roles, role hierarchy and privileges of the policy store
/// (metadata 0068 and 0069), read as its policy reader.
pub struct PgPrivileges {
    store: Store,
}

/// One privilege as the store lists it: `scope` is `object` for a grant on
/// one engine object (`object_id` set), otherwise `account`, `database`,
/// `all` or `future`, by name.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredGrant {
    pub scope: String,
    pub object_id: Option<String>,
    pub object_kind: Option<String>,
    pub database: Option<String>,
    pub schema: Option<String>,
    pub privilege: String,
    pub role: String,
    /// Held `WITH GRANT OPTION`.
    pub grant_option: bool,
}

/// A row access or masking policy as the store holds it (0079): its
/// `CREATE` statement, with its full name.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredDataPolicy {
    pub name: String,
    pub masking: bool,
    pub definition: String,
}

/// Where a policy is attached: a table's row access policy (`column` is
/// `None`) or a column's mask, with the columns its parameters read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredAttachment {
    pub table: (String, String, String),
    pub column: Option<String>,
    pub policy: String,
    pub masking: bool,
    pub bound: Vec<String>,
}

/// What the store held at one store revision: every role with the roles it
/// inherits directly, every grant, every unlocked user with the roles
/// granted to it directly (a locked user is left out: it activates none),
/// and the row access and masking policies with where they are attached.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct StoredPrivileges {
    pub revision: i64,
    pub roles: Vec<(String, Vec<String>)>,
    pub grants: Vec<StoredGrant>,
    pub users: Vec<(String, Vec<String>)>,
    pub policies: Vec<StoredDataPolicy>,
    pub attachments: Vec<StoredAttachment>,
}

/// A name part as the engine reads it back unchanged: quoted.
fn quoted(part: &str) -> String {
    format!("\"{}\"", part.replace('"', "\"\""))
}

impl StoredPrivileges {
    /// The policies and their attachments as statements the policy engine
    /// loads ([`lakespace_policy::Governance::add_policies`]): each
    /// policy's `CREATE`, then each attachment as `ALTER TABLE`.
    pub fn policy_statements(&self) -> String {
        let mut out = String::new();
        for p in &self.policies {
            out.push_str(&p.definition);
            out.push_str(";\n");
        }
        for a in &self.attachments {
            let table = [&a.table.0, &a.table.1, &a.table.2]
                .map(|p| quoted(p))
                .join(".");
            let policy = a
                .policy
                .split('.')
                .map(quoted)
                .collect::<Vec<_>>()
                .join(".");
            match &a.column {
                None => {
                    let columns: Vec<String> = a.bound.iter().map(|c| quoted(c)).collect();
                    out.push_str(&format!(
                        "ALTER TABLE {table} ADD ROW ACCESS POLICY {policy} ON ({});\n",
                        columns.join(", ")
                    ));
                }
                Some(column) => out.push_str(&format!(
                    "ALTER TABLE {table} ALTER COLUMN {} SET MASKING POLICY {policy};\n",
                    quoted(column)
                )),
            }
        }
        out
    }
}

impl PgPrivileges {
    /// The store at `config` for deployment epoch `epoch`, as for
    /// [`PgOwnership::new`]. Nothing connects until the first read.
    pub fn new(config: &str, epoch: &str) -> Result<Self> {
        Ok(PgPrivileges {
            store: Store::new(
                config,
                epoch,
                READER_PRINCIPAL,
                DATA_POLICIES_SCHEMA_VERSION,
            )?,
        })
    }

    /// The roles, the grants and the users' roles (0077), read in one
    /// transaction. The roles and the grants each carry
    /// the store revision it was read at; a change between the two reads
    /// refuses this read, and the next one is consistent.
    pub async fn read(&self) -> Result<StoredPrivileges> {
        self.store
            .transaction(false, |tx| {
                Box::pin(async move {
                    let roles = tx
                        .query(
                            "SELECT role_name, inherits, store_revision \
                             FROM lakespace_meta.policy_store_roles()",
                            &[],
                        )
                        .await
                        .map_err(pg)?;
                    let grants = tx
                        .query(
                            "SELECT scope, object_id::text, object_kind, database_name, \
                             schema_name, privilege, grantee_role, store_revision, \
                             grant_option \
                             FROM lakespace_meta.policy_store_privileges()",
                            &[],
                        )
                        .await
                        .map_err(pg)?;
                    let users = tx
                        .query(
                            "SELECT user_name, role_name, locked \
                             FROM lakespace_meta.policy_store_user_roles()",
                            &[],
                        )
                        .await
                        .map_err(pg)?;
                    let policies = tx
                        .query(
                            "SELECT policy_name, policy_kind, definition, database_name, \
                             schema_name, table_name, column_name, bound_columns, \
                             store_revision \
                             FROM lakespace_meta.policy_store_data_policies()",
                            &[],
                        )
                        .await
                        .map_err(pg)?;
                    let mut revisions = std::collections::BTreeSet::new();
                    let mut out = StoredPrivileges::default();
                    for r in &roles {
                        out.roles.push((
                            r.try_get(0).map_err(|_| mismatch())?,
                            r.try_get(1).map_err(|_| mismatch())?,
                        ));
                        revisions.insert(r.try_get::<_, i64>(2).map_err(|_| mismatch())?);
                    }
                    for r in &grants {
                        out.grants.push(StoredGrant {
                            scope: r.try_get(0).map_err(|_| mismatch())?,
                            object_id: r.try_get(1).map_err(|_| mismatch())?,
                            object_kind: r.try_get(2).map_err(|_| mismatch())?,
                            database: r.try_get(3).map_err(|_| mismatch())?,
                            schema: r.try_get(4).map_err(|_| mismatch())?,
                            privilege: r.try_get(5).map_err(|_| mismatch())?,
                            role: r.try_get(6).map_err(|_| mismatch())?,
                            grant_option: r.try_get(8).map_err(|_| mismatch())?,
                        });
                        revisions.insert(r.try_get::<_, i64>(7).map_err(|_| mismatch())?);
                    }
                    let mut by_user: std::collections::BTreeMap<String, Vec<String>> =
                        std::collections::BTreeMap::new();
                    for r in &users {
                        let user: String = r.try_get(0).map_err(|_| mismatch())?;
                        let role: String = r.try_get(1).map_err(|_| mismatch())?;
                        let locked: bool = r.try_get(2).map_err(|_| mismatch())?;
                        if !locked {
                            by_user.entry(user).or_default().push(role);
                        }
                    }
                    out.users = by_user.into_iter().collect();
                    for r in &policies {
                        let name: String = r.try_get(0).map_err(|_| mismatch())?;
                        let kind: String = r.try_get(1).map_err(|_| mismatch())?;
                        let masking = kind == "masking";
                        revisions.insert(r.try_get::<_, i64>(8).map_err(|_| mismatch())?);
                        let database: Option<String> = r.try_get(3).map_err(|_| mismatch())?;
                        match database {
                            None => out.policies.push(StoredDataPolicy {
                                name,
                                masking,
                                definition: r.try_get(2).map_err(|_| mismatch())?,
                            }),
                            Some(database) => {
                                let column: String = r.try_get(6).map_err(|_| mismatch())?;
                                out.attachments.push(StoredAttachment {
                                    table: (
                                        database,
                                        r.try_get(4).map_err(|_| mismatch())?,
                                        r.try_get(5).map_err(|_| mismatch())?,
                                    ),
                                    column: (!column.is_empty()).then_some(column),
                                    policy: name,
                                    masking,
                                    bound: r.try_get(7).map_err(|_| mismatch())?,
                                });
                            }
                        }
                    }
                    // accountadmin always exists, so there is a revision.
                    let mut revisions = revisions.into_iter();
                    match (revisions.next(), revisions.next()) {
                        (Some(revision), None) => out.revision = revision,
                        _ => {
                            return Err(LakeSpaceError::new(
                                ErrorCode::CatalogConflict,
                                "the policy store changed while it was read; try again",
                            ));
                        }
                    }
                    Ok(out)
                })
            })
            .await
    }
}

impl Store {
    fn new(
        config: &str,
        epoch: &str,
        principal: &'static str,
        schema_version: i64,
    ) -> Result<Self> {
        let Ok(epoch) = uuid::Uuid::parse_str(epoch.trim()) else {
            return Err(LakeSpaceError::new(
                ErrorCode::Internal,
                "the policy store needs this deployment's metadata epoch (a UUID)",
            ));
        };
        Ok(Store {
            settings: VerifiedSettings::parse(config)?,
            epoch,
            client: Mutex::new(None),
            principal,
            schema_version,
        })
    }

    async fn connect(&self) -> Result<Client> {
        let (client, connection) = self
            .settings
            .config
            .connect(self.settings.tls.clone())
            .await
            .map_err(|_| unavailable())?;
        tokio::spawn(async move {
            if connection.await.is_err() {
                log::warn!("policy store connection closed");
            }
        });
        Ok(client)
    }

    /// Runs `body` as this store's actor in one checked transaction.
    async fn transaction<T, F>(&self, write: bool, body: F) -> Result<T>
    where
        F: for<'t> FnOnce(
            &'t Transaction<'t>,
        ) -> std::pin::Pin<
            Box<dyn std::future::Future<Output = Result<T>> + Send + 't>,
        >,
    {
        let actor = Acting {
            principal: self.principal,
            role: ACTIVE_ROLE,
            kind: "SERVICE",
        };
        self.acting(write, &actor, self.schema_version, body).await
    }

    /// Runs `body` as `actor` in one checked transaction, on a deployment at
    /// `schema_version` or later.
    async fn acting<T, F>(
        &self,
        write: bool,
        actor: &Acting<'_>,
        schema_version: i64,
        body: F,
    ) -> Result<T>
    where
        F: for<'t> FnOnce(
            &'t Transaction<'t>,
        ) -> std::pin::Pin<
            Box<dyn std::future::Future<Output = Result<T>> + Send + 't>,
        >,
    {
        let mut slot = self.client.lock().await;
        if slot.as_ref().is_none_or(Client::is_closed) {
            *slot = Some(self.connect().await?);
        }
        let Some(client) = slot.as_mut() else {
            return Err(unavailable());
        };
        let tx = client.transaction().await.map_err(pg)?;
        // A read sees one snapshot of the store: its statements cannot see
        // different revisions, so a change committed while it runs never
        // fails it (READ COMMITTED gives each statement its own snapshot).
        if !write {
            tx.batch_execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
                .await
                .map_err(pg)?;
        }
        if !logging_is_private(&tx).await? {
            return Err(mismatch());
        }
        tx.execute(
            "SELECT set_config('lakespace.principal', $1, true), \
             set_config('lakespace.active_role', $2, true), \
             set_config('lakespace.security_context_version', '1', true), \
             set_config('lakespace.principal_type', $3, true), \
             set_config('lakespace.session_id', '', true), \
             set_config('lakespace.request_id', '', true), \
             set_config('lakespace.service_identity', current_user, true), \
             set_config('synchronous_commit', 'on', true), \
             set_config('TimeZone', 'UTC', true), \
             set_config('statement_timeout', '5000', true), \
             set_config('lock_timeout', '2000', true), \
             set_config('idle_in_transaction_session_timeout', '10000', true)",
            &[&actor.principal, &actor.role, &actor.kind],
        )
        .await
        .map_err(pg)?;
        tx.execute(
            "SELECT pg_advisory_xact_lock_shared($1)",
            &[&DEPLOYMENT_LOCK],
        )
        .await
        .map_err(pg)?;
        let state = tx
            .query_opt(
                "SELECT schema_version, metadata_epoch::text, maintenance \
                 FROM lakespace_meta.deployment_state WHERE singleton = TRUE",
                &[],
            )
            .await
            .map_err(pg)?
            .ok_or_else(mismatch)?;
        let version: i64 = state.try_get(0).map_err(|_| mismatch())?;
        let epoch: String = state.try_get(1).map_err(|_| mismatch())?;
        let maintenance: bool = state.try_get(2).map_err(|_| mismatch())?;
        if version < schema_version || uuid::Uuid::parse_str(&epoch).ok() != Some(self.epoch) {
            return Err(mismatch());
        }
        if write && maintenance {
            return Err(LakeSpaceError::new(
                ErrorCode::StorageUnavailable,
                "the policy store is in maintenance; ownership changes wait",
            ));
        }
        let out = body(&tx).await?;
        tx.commit().await.map_err(|e| {
            if e.code().is_some() {
                pg(e)
            } else {
                LakeSpaceError::new(
                    ErrorCode::CommitOutcomeUnknown,
                    "the policy store connection closed during commit",
                )
            }
        })?;
        Ok(out)
    }
}

async fn logging_is_private(tx: &Transaction<'_>) -> Result<bool> {
    let names: Vec<&str> = LOGGING.iter().map(|(n, _)| *n).collect();
    let rows = tx
        .query(
            "SELECT name, setting, context, \
             has_parameter_privilege(current_user, name, 'SET') AS can_set, \
             current_setting('session_replication_role') = 'origin' AS origin_mode, \
             EXISTS(SELECT 1 FROM pg_catalog.pg_parameter_acl p \
               LEFT JOIN pg_catalog.pg_settings s ON lower(s.name) = lower(p.parname) WHERE \
               (coalesce(s.context, 'superuser') = 'superuser' \
                AND has_parameter_privilege(current_user, p.parname, 'SET')) \
               OR has_parameter_privilege(current_user, p.parname, 'ALTER SYSTEM')) \
               AS unsafe_parameters \
             FROM pg_catalog.pg_settings WHERE name = ANY($1)",
            &[&names],
        )
        .await
        .map_err(pg)?;
    if rows.len() != LOGGING.len() {
        return Ok(false);
    }
    for row in rows {
        let name: String = row.try_get(0).map_err(|_| mismatch())?;
        let setting: String = row.try_get(1).map_err(|_| mismatch())?;
        let context: String = row.try_get(2).map_err(|_| mismatch())?;
        let can_set: bool = row.try_get(3).map_err(|_| mismatch())?;
        let origin: bool = row.try_get(4).map_err(|_| mismatch())?;
        let unsafe_parameters: bool = row.try_get(5).map_err(|_| mismatch())?;
        let expected = LOGGING.iter().find(|(n, _)| *n == name).map(|(_, v)| *v);
        if expected != Some(setting.as_str())
            || !origin
            || unsafe_parameters
            || (context == "superuser" && can_set)
        {
            return Ok(false);
        }
    }
    Ok(true)
}

/// Object IDs that are UUIDs; the store keys by UUID, so nothing else can
/// have an owner there.
fn uuids(ids: &[String]) -> Vec<String> {
    ids.iter()
        .filter(|id| uuid::Uuid::parse_str(id).is_ok())
        .cloned()
        .collect()
}

#[async_trait]
impl OwnershipStore for PgOwnership {
    async fn grant_if_unowned(&self, object: &str, role: &str, source: Source) -> Result<Granted> {
        if uuid::Uuid::parse_str(object).is_err() {
            return Err(LakeSpaceError::new(
                ErrorCode::Internal,
                "an object ID is not a UUID",
            ));
        }
        let (object, role) = (object.to_owned(), role.to_owned());
        let outcome: String = self
            .store
            .transaction(true, move |tx| {
                Box::pin(async move {
                    tx.query_one(
                        "SELECT lakespace_meta.grant_ownership_if_unowned($1::text::uuid, $2, $3)",
                        &[&object, &role, &source.as_str()],
                    )
                    .await
                    .map_err(pg)?
                    .try_get(0)
                    .map_err(|_| mismatch())
                })
            })
            .await?;
        match outcome.as_str() {
            "granted" => Ok(Granted::Granted),
            "already_owned" => Ok(Granted::AlreadyOwned),
            _ => Err(mismatch()),
        }
    }

    async fn owners(&self, objects: &[String]) -> Result<Vec<(String, String)>> {
        let ids = uuids(objects);
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        self.store
            .transaction(false, move |tx| {
                Box::pin(async move {
                    let rows = tx
                    .query(
                        "SELECT object_id::text, owner_role FROM lakespace_meta.lakespace_object_ownership \
                         WHERE object_id = ANY($1::text[]::uuid[]) ORDER BY object_id",
                        &[&ids],
                    )
                    .await
                    .map_err(pg)?;
                    rows.iter()
                        .map(|r| {
                            Ok((
                                r.try_get(0).map_err(|_| mismatch())?,
                                r.try_get(1).map_err(|_| mismatch())?,
                            ))
                        })
                        .collect()
                })
            })
            .await
    }

    async fn owned(&self, after: Option<&str>, limit: usize) -> Result<Vec<String>> {
        let after = match after {
            Some(a) if uuid::Uuid::parse_str(a).is_err() => {
                return Err(LakeSpaceError::new(
                    ErrorCode::Internal,
                    "an object ID is not a UUID",
                ));
            }
            a => a.map(str::to_owned),
        };
        let limit = i64::try_from(limit.clamp(1, 10_000)).unwrap_or(10_000);
        self.store
            .transaction(false, move |tx| {
                Box::pin(async move {
                    let rows = tx
                        .query(
                            "SELECT object_id::text FROM lakespace_meta.lakespace_object_ownership \
                         WHERE $1::text IS NULL OR object_id > $1::text::uuid \
                         ORDER BY object_id LIMIT $2",
                            &[&after, &limit],
                        )
                        .await
                        .map_err(pg)?;
                    rows.iter()
                        .map(|r| r.try_get(0).map_err(|_| mismatch()))
                        .collect()
                })
            })
            .await
    }

    /// Retires the owners of `objects` and, in the same transaction, their
    /// privilege grants (0069 `retire_object_privileges`), so a purged
    /// object leaves nothing in the store. Needs schema version 69.
    async fn retire(&self, objects: &[String]) -> Result<Vec<String>> {
        let ids = uuids(objects);
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let acting = Acting {
            principal: OWNERSHIP_PRINCIPAL,
            role: ACTIVE_ROLE,
            kind: "SERVICE",
        };
        self.store
            .acting(true, &acting, PRIVILEGES_SCHEMA_VERSION, move |tx| {
                Box::pin(async move {
                    let rows = tx
                        .query(
                            "SELECT id::text FROM unnest(\
                         lakespace_meta.retire_ownership($1::text[]::uuid[])) AS id ORDER BY id",
                            &[&ids],
                        )
                        .await
                        .map_err(pg)?;
                    tx.execute(
                        "SELECT lakespace_meta.retire_object_privileges($1::text[]::uuid[])",
                        &[&ids],
                    )
                    .await
                    .map_err(pg)?;
                    rows.iter()
                        .map(|r| r.try_get(0).map_err(|_| mismatch()))
                        .collect()
                })
            })
            .await
    }

    async fn transfer(
        &self,
        object: &str,
        role: &str,
        actor: &Actor,
        drop_grants: bool,
    ) -> Result<()> {
        if uuid::Uuid::parse_str(object).is_err() {
            return Err(LakeSpaceError::new(
                ErrorCode::Internal,
                "an object ID is not a UUID",
            ));
        }
        let id = object.to_owned();
        // The row revision as the ownership service reads it; the transfer
        // is a compare-and-swap on it, so a change in between is a conflict.
        let revision: Option<i64> = self
            .store
            .transaction(false, move |tx| {
                Box::pin(async move {
                    tx.query_opt(
                        "SELECT revision FROM lakespace_meta.lakespace_object_ownership \
                         WHERE object_id = $1::text::uuid",
                        &[&id],
                    )
                    .await
                    .map_err(pg)?
                    .map(|r| r.try_get(0).map_err(|_| mismatch()))
                    .transpose()
                })
            })
            .await?;
        let Some(revision) = revision else {
            return Err(LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                "the object has no owner in the policy store yet",
            )
            .with_hint("the ownership reconciler grants it; try again shortly"));
        };
        let (id, role) = (object.to_owned(), role.to_owned());
        let acting = Acting {
            principal: &actor.user,
            role: &actor.role,
            kind: "USER",
        };
        // DROP CURRENT GRANTS: the transfer and the removal of the object's
        // grants are one store transaction (0136).
        let (sql, schema_version) = if drop_grants {
            (
                "SELECT lakespace_meta.transfer_ownership_dropping_grants($1::text::uuid, $2, $3)",
                SQL_ROLE_GRANTS_SCHEMA_VERSION,
            )
        } else {
            (
                "SELECT lakespace_meta.transfer_ownership($1::text::uuid, $2, $3)",
                TRANSFER_SCHEMA_VERSION,
            )
        };
        self.store
            .acting(true, &acting, schema_version, move |tx| {
                Box::pin(async move {
                    tx.execute(sql, &[&id, &role, &revision])
                        .await
                        .map_err(pg)?;
                    Ok(())
                })
            })
            .await
    }

    async fn revision(&self) -> Result<i64> {
        self.store
            .transaction(false, |tx| {
                Box::pin(async move {
                    tx.query_one(
                        "SELECT revision FROM lakespace_meta.lakespace_policy_revision",
                        &[],
                    )
                    .await
                    .map_err(pg)?
                    .try_get(0)
                    .map_err(|_| mismatch())
                })
            })
            .await
    }
}

/// Where one `GRANT` or `REVOKE` lands in the store: one object by its
/// object ID, or a grant by name.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StoreTarget {
    Object {
        id: String,
        kind: &'static str,
    },
    /// `scope` is `account`, `database`, `all` or `future`.
    Scope {
        scope: &'static str,
        database: Option<String>,
        schema: Option<String>,
        kind: Option<&'static str>,
    },
}

/// A refused policy change, as the user reads it: the SQLSTATE decides.
fn policy_refused(e: tokio_postgres::Error) -> LakeSpaceError {
    match e.code() {
        Some(c) if *c == SqlState::INSUFFICIENT_PRIVILEGE => LakeSpaceError::new(
            ErrorCode::PermissionDenied,
            "the active role cannot change row access or masking policies",
        )
        .with_hint("use an administrator role, such as ACCOUNTADMIN or SECURITYADMIN"),
        Some(c) if *c == SqlState::DUPLICATE_OBJECT => LakeSpaceError::new(
            ErrorCode::ObjectExists,
            "the policy exists, or a policy is already attached there",
        ),
        Some(c) if *c == SqlState::UNDEFINED_OBJECT => {
            LakeSpaceError::new(ErrorCode::ObjectNotFound, "the policy does not exist")
        }
        Some(c) if *c == SqlState::INVALID_FUNCTION_DEFINITION => LakeSpaceError::new(
            ErrorCode::DependentObjects,
            "the replacement reads a different number of columns than a table binds",
        )
        .with_hint("detach the policy, replace it, then attach it with the new columns"),
        Some(c) if *c == SqlState::DEPENDENT_OBJECTS_STILL_EXIST => LakeSpaceError::new(
            ErrorCode::DependentObjects,
            "the policy is attached to a table; detach it first",
        ),
        Some(c)
            if *c == SqlState::CHECK_VIOLATION || *c == SqlState::STRING_DATA_RIGHT_TRUNCATION =>
        {
            LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                "the policy store does not hold this policy or name",
            )
        }
        _ => pg(e),
    }
}

/// A refused privilege change, as the user reads it: the SQLSTATE decides,
/// never the store's message.
fn change_refused(e: tokio_postgres::Error) -> LakeSpaceError {
    match e.code() {
        Some(c) if *c == SqlState::INSUFFICIENT_PRIVILEGE => LakeSpaceError::new(
            ErrorCode::PermissionDenied,
            "the active role cannot change these privileges",
        )
        .with_hint(
            "on one object: an administrator role, its owner or a holder WITH GRANT OPTION; \
             on the account, a database, ALL or FUTURE: an administrator role",
        ),
        Some(c) if *c == SqlState::FOREIGN_KEY_VIOLATION => LakeSpaceError::new(
            ErrorCode::ObjectNotFound,
            "the role does not exist in the policy store",
        ),
        Some(c) if *c == SqlState::CHECK_VIOLATION || *c == SqlState::INVALID_PARAMETER_VALUE => {
            LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                "the policy store does not hold this privilege on this kind of object",
            )
        }
        _ => pg(e),
    }
}

impl PgPrivileges {
    /// Records one `GRANT` (`grant`) or `REVOKE` of `privileges` on
    /// `target` to or from `role`, as `actor`, in one transaction: each
    /// privilege or none. `grant_option` is `WITH GRANT OPTION` on a grant
    /// and `GRANT OPTION FOR` on a revoke. The store's functions check who
    /// may (0069, 0078), bump the store revision and audit each change.
    pub async fn change(
        &self,
        grant: bool,
        grant_option: bool,
        privileges: &[String],
        target: &StoreTarget,
        role: &str,
        actor: &Actor,
    ) -> Result<()> {
        let acting = Acting {
            principal: &actor.user,
            role: &actor.role,
            kind: "USER",
        };
        let (privileges, target, role) = (privileges.to_vec(), target.clone(), role.to_owned());
        self.store
            .acting(true, &acting, GRANT_SCHEMA_VERSION, move |tx| {
                Box::pin(async move {
                    for privilege in &privileges {
                        let done = match (&target, grant) {
                            (StoreTarget::Object { id, kind }, true) => {
                                tx.execute(
                                    "SELECT lakespace_meta.grant_object_privilege(\
                                     $1::text::uuid, $2, $3, $4, $5)",
                                    &[id, kind, privilege, &role, &grant_option],
                                )
                                .await
                            }
                            (StoreTarget::Object { id, .. }, false) => {
                                tx.execute(
                                    "SELECT lakespace_meta.revoke_object_privilege(\
                                     $1::text::uuid, $2, $3, $4)",
                                    &[id, privilege, &role, &grant_option],
                                )
                                .await
                            }
                            (
                                StoreTarget::Scope {
                                    scope,
                                    database,
                                    schema,
                                    kind,
                                },
                                grant,
                            ) => {
                                let sql = if grant {
                                    "SELECT lakespace_meta.grant_scope_privilege(\
                                     $1, $2, $3, $4, $5, $6, $7)"
                                } else {
                                    "SELECT lakespace_meta.revoke_scope_privilege(\
                                     $1, $2, $3, $4, $5, $6, $7)"
                                };
                                tx.execute(
                                    sql,
                                    &[
                                        scope,
                                        database,
                                        schema,
                                        kind,
                                        privilege,
                                        &role,
                                        &grant_option,
                                    ],
                                )
                                .await
                            }
                        };
                        done.map_err(change_refused)?;
                    }
                    Ok(())
                })
            })
            .await
    }
}

/// A refused role change, as the user reads it: the SQLSTATE decides, never
/// the store's message. `user` is a change to a user's roles.
fn role_refused(e: tokio_postgres::Error, user: bool) -> LakeSpaceError {
    match e.code() {
        Some(c) if *c == SqlState::INSUFFICIENT_PRIVILEGE => LakeSpaceError::new(
            ErrorCode::PermissionDenied,
            "the active role cannot grant or revoke this role",
        )
        .with_hint(
            "use an administrator role, such as SECURITYADMIN; only ACCOUNTADMIN grants \
             ACCOUNTADMIN or changes the roles of a user who holds it, and the roles \
             around ACCOUNTADMIN do not change in SQL",
        ),
        Some(c) if *c == SqlState::UNDEFINED_OBJECT => LakeSpaceError::new(
            ErrorCode::ObjectNotFound,
            if user {
                "the role or the user does not exist"
            } else {
                "the role does not exist"
            },
        ),
        Some(c) if *c == SqlState::CHECK_VIOLATION => LakeSpaceError::new(
            ErrorCode::FeatureUnsupported,
            "the grant makes a role cycle: the role already inherits the grantee",
        ),
        Some(c) if *c == SqlState::DEPENDENT_OBJECTS_STILL_EXIST => LakeSpaceError::new(
            ErrorCode::DependentObjects,
            "the role is the user's default role",
        )
        .with_hint("give the user another default role first"),
        _ => pg(e),
    }
}

impl PgPrivileges {
    /// `GRANT ROLE` (`change.grant`) or `REVOKE ROLE` as `actor`, in one
    /// transaction (0136). The store checks who may (an administrator role)
    /// and guards `accountadmin`; it refuses a cycle, bumps the store
    /// revision and audits the change. Revoking what was not granted, or
    /// granting what was, changes nothing.
    pub async fn change_role(
        &self,
        change: &lakespace_sql::plan::policy::RoleChange,
        actor: &Actor,
    ) -> Result<()> {
        use lakespace_sql::plan::policy::RoleGrantee;
        let acting = Acting {
            principal: &actor.user,
            role: &actor.role,
            kind: "USER",
        };
        let (kind, grantee) = match &change.grantee {
            RoleGrantee::Role(r) => ("role", r.clone()),
            RoleGrantee::User(u) => ("user", u.clone()),
        };
        let (grant, role) = (change.grant, change.role.clone());
        self.store
            .acting(true, &acting, SQL_ROLE_GRANTS_SCHEMA_VERSION, move |tx| {
                Box::pin(async move {
                    tx.execute(
                        "SELECT lakespace_meta.change_role_grant($1, $2, $3, $4)",
                        &[&grant, &role, &kind, &grantee],
                    )
                    .await
                    .map_err(|e| role_refused(e, kind == "user"))?;
                    Ok(())
                })
            })
            .await
    }

    /// `CREATE ROLE` or `DROP ROLE` as `actor`, in one transaction (0139).
    /// The store checks who may (an administrator role), never drops a
    /// built-in role, a role a user holds or one that owns objects, bumps
    /// the store revision and audits the change. Open web sessions are the
    /// app's to fence.
    pub async fn define_role(
        &self,
        change: &lakespace_sql::plan::policy::RoleDefinition,
        actor: &Actor,
    ) -> Result<lakespace_sql::plan::policy::RoleDefined> {
        use lakespace_sql::plan::policy::{RoleDefined, RoleDefinition};
        let acting = Acting {
            principal: &actor.user,
            role: &actor.role,
            kind: "USER",
        };
        let (create, role, comment) = match change {
            RoleDefinition::Create { role, comment } => (true, role.clone(), comment.clone()),
            RoleDefinition::Drop { role } => (false, role.clone(), None),
        };
        self.store
            .acting(true, &acting, SQL_ROLES_SCHEMA_VERSION, move |tx| {
                Box::pin(async move {
                    let row = tx
                        .query_one(
                            "SELECT lakespace_meta.change_role_definition($1, $2, $3)",
                            &[&create, &role, &comment],
                        )
                        .await
                        .map_err(|e| role_definition_refused(e, &role))?;
                    let outcome: String = row.try_get(0).map_err(pg)?;
                    match outcome.as_str() {
                        "created" => Ok(RoleDefined::Created),
                        "exists" => Ok(RoleDefined::Exists),
                        "dropped" => Ok(RoleDefined::Dropped),
                        "missing" => Ok(RoleDefined::Missing),
                        _ => Err(LakeSpaceError::new(
                            ErrorCode::Internal,
                            "the policy store answered a role change it does not define",
                        )),
                    }
                })
            })
            .await
    }

    /// Removes the grants by name on the internal `database` as `actor`, in
    /// one transaction (0139): an administrator role or a holder of `CREATE
    /// SCHEMA` on it may; a database with a row access or masking policy
    /// defined in it or attached to one of its tables is refused. Each
    /// removal is audited and the store revision bumped.
    pub async fn drop_database_grants(&self, database: &str, actor: &Actor) -> Result<()> {
        let acting = Acting {
            principal: &actor.user,
            role: &actor.role,
            kind: "USER",
        };
        let database = database.to_owned();
        self.store
            .acting(true, &acting, SQL_ROLES_SCHEMA_VERSION, move |tx| {
                Box::pin(async move {
                    tx.execute(
                        "SELECT lakespace_meta.drop_database_grants($1)",
                        &[&database],
                    )
                    .await
                    .map_err(database_grants_refused)?;
                    Ok(())
                })
            })
            .await
    }
}

impl PgPrivileges {
    /// Every role (comment, built in, inherited roles) and the roles `user`
    /// holds directly, read in one transaction on the policy reader, as the
    /// snapshot is (`read`).
    pub async fn listed_roles(
        &self,
        user: &str,
    ) -> Result<(Vec<lakespace_sql::plan::policy::RoleRow>, Vec<String>)> {
        let user = user.to_owned();
        self.store
            .transaction(false, move |tx| {
                Box::pin(async move {
                    let mismatch = || {
                        LakeSpaceError::new(
                            ErrorCode::Internal,
                            "the policy store's roles do not have the expected shape",
                        )
                    };
                    let roles = tx
                        .query(
                            "SELECT role_name, comment, built_in, inherits \
                             FROM lakespace_meta.policy_store_roles() ORDER BY role_name",
                            &[],
                        )
                        .await
                        .map_err(pg)?;
                    let held = tx
                        .query(
                            "SELECT role_name FROM lakespace_meta.policy_store_user_roles() \
                             WHERE user_name = $1",
                            &[&user],
                        )
                        .await
                        .map_err(pg)?;
                    let mut rows = Vec::with_capacity(roles.len());
                    for r in &roles {
                        let mut inherits: Vec<String> = r
                            .try_get::<_, Option<Vec<String>>>(3)
                            .map_err(|_| mismatch())?
                            .unwrap_or_default();
                        inherits.sort();
                        rows.push(lakespace_sql::plan::policy::RoleRow {
                            name: r.try_get(0).map_err(|_| mismatch())?,
                            comment: r.try_get(1).map_err(|_| mismatch())?,
                            built_in: r.try_get(2).map_err(|_| mismatch())?,
                            inherits,
                        });
                    }
                    let held = held
                        .iter()
                        .map(|r| r.try_get(0).map_err(|_| mismatch()))
                        .collect::<Result<Vec<String>>>()?;
                    Ok((rows, held))
                })
            })
            .await
    }
}

/// A refused `CREATE ROLE` or `DROP ROLE`, as the user reads it: the
/// SQLSTATE decides, never the store's message.
fn role_definition_refused(e: tokio_postgres::Error, role: &str) -> LakeSpaceError {
    match e.code() {
        Some(c) if *c == SqlState::INSUFFICIENT_PRIVILEGE => LakeSpaceError::new(
            ErrorCode::PermissionDenied,
            "the active role cannot create or drop roles, or the role is protected",
        )
        .with_hint(
            "use an administrator role, such as SECURITYADMIN; ACCOUNTADMIN and the \
             built-in roles are never dropped",
        ),
        Some(c) if *c == SqlState::DEPENDENT_OBJECTS_STILL_EXIST => LakeSpaceError::new(
            ErrorCode::DependentObjects,
            format!("role {role} cannot be dropped: it is still granted to a user"),
        )
        .with_hint(format!(
            "revoke it from every user who holds it first: REVOKE ROLE {role} FROM USER <user>"
        )),
        Some(c) if *c == SqlState::FOREIGN_KEY_VIOLATION => LakeSpaceError::new(
            ErrorCode::DependentObjects,
            format!("role {role} cannot be dropped: it still owns objects"),
        )
        .with_hint("transfer their ownership to another role first, with GRANT OWNERSHIP"),
        Some(c)
            if *c == SqlState::INVALID_PARAMETER_VALUE
                || *c == SqlState::CHECK_VIOLATION
                || *c == SqlState::STRING_DATA_RIGHT_TRUNCATION =>
        {
            LakeSpaceError::new(
                ErrorCode::InvalidProperty,
                "the policy store does not take this role name or comment",
            )
        }
        Some(c) if *c == SqlState::T_R_SERIALIZATION_FAILURE => LakeSpaceError::new(
            ErrorCode::CatalogConflict,
            "the role changed while it was dropped",
        )
        .with_hint("run the statement again"),
        _ => pg(e),
    }
}

/// A refused removal of a database's grants, as the user reads it.
fn database_grants_refused(e: tokio_postgres::Error) -> LakeSpaceError {
    match e.code() {
        Some(c) if *c == SqlState::INSUFFICIENT_PRIVILEGE => LakeSpaceError::new(
            ErrorCode::PermissionDenied,
            "the active role cannot remove the grants on this database",
        )
        .with_hint("use the role that created the database, or an administrator role"),
        Some(c) if *c == SqlState::DEPENDENT_OBJECTS_STILL_EXIST => LakeSpaceError::new(
            ErrorCode::DependentObjects,
            "row access or masking policies are defined in the database or attached to its tables",
        )
        .with_hint("an administrator detaches and drops those policies first"),
        _ => pg(e),
    }
}

impl PgPrivileges {
    /// Grants `role` `USAGE` and `CREATE SCHEMA` on the internal `database`
    /// it just created, as `actor` (0128). The store's function checks who
    /// may: `actor`'s active role is `role` and holds `CREATE DATABASE` on
    /// the account, and nothing is granted on `database` yet. Audited, and
    /// it bumps the store revision.
    pub async fn grant_database_creator(
        &self,
        database: &str,
        role: &str,
        actor: &Actor,
    ) -> Result<()> {
        let acting = Acting {
            principal: &actor.user,
            role: &actor.role,
            kind: "USER",
        };
        let (database, role) = (database.to_owned(), role.to_owned());
        self.store
            .acting(true, &acting, DATABASE_CREATOR_SCHEMA_VERSION, move |tx| {
                Box::pin(async move {
                    tx.execute(
                        "SELECT lakespace_meta.grant_database_creator($1, $2)",
                        &[&database, &role],
                    )
                    .await
                    .map_err(change_refused)?;
                    Ok(())
                })
            })
            .await
    }
}

impl PgPrivileges {
    /// Records one change to a row access or masking policy, or to where
    /// one is attached, as `actor`, in one transaction. The store's
    /// functions (0079, 0120) check who may (an administrator role), bump the
    /// store revision and audit the change. A missing policy on `IF EXISTS`
    /// and a policy that exists on `IF NOT EXISTS` change nothing.
    pub async fn change_policy(
        &self,
        change: &lakespace_sql::plan::policy::PolicyChange,
        actor: &Actor,
    ) -> Result<()> {
        use lakespace_sql::plan::policy::PolicyChange;
        let acting = Acting {
            principal: &actor.user,
            role: &actor.role,
            kind: "USER",
        };
        let change = change.clone();
        let kind = |masking: bool| if masking { "masking" } else { "row_access" };
        let schema_version = match &change {
            PolicyChange::Replace { .. } => REPLACE_DATA_POLICY_SCHEMA_VERSION,
            _ => DATA_POLICIES_SCHEMA_VERSION,
        };
        self.store
            .acting(true, &acting, schema_version, move |tx| {
                Box::pin(async move {
                    let outcome: String = match &change {
                        PolicyChange::Create {
                            name,
                            masking,
                            definition,
                            if_not_exists,
                        } => tx
                            .query_one(
                                "SELECT lakespace_meta.create_data_policy($1, $2, $3, $4)",
                                &[name, &kind(*masking), definition, if_not_exists],
                            )
                            .await
                            .map_err(policy_refused)?
                            .try_get(0)
                            .map_err(|_| mismatch())?,
                        PolicyChange::Replace {
                            name,
                            masking,
                            definition,
                            arity,
                        } => {
                            let arity = i32::try_from(*arity).map_err(|_| {
                                LakeSpaceError::new(
                                    ErrorCode::SyntaxError,
                                    "the policy has too many parameters",
                                )
                            })?;
                            tx.query_one(
                                "SELECT lakespace_meta.replace_data_policy($1, $2, $3, $4)",
                                &[name, &kind(*masking), definition, &arity],
                            )
                            .await
                            .map_err(policy_refused)?
                            .try_get(0)
                            .map_err(|_| mismatch())?
                        }
                        PolicyChange::Drop { name, masking, .. } => tx
                            .query_one(
                                "SELECT lakespace_meta.drop_data_policy($1, $2)",
                                &[name, &kind(*masking)],
                            )
                            .await
                            .map_err(policy_refused)?
                            .try_get(0)
                            .map_err(|_| mismatch())?,
                        PolicyChange::Attach {
                            table,
                            column,
                            name,
                            bound,
                        } => tx
                            .query_one(
                                "SELECT lakespace_meta.attach_data_policy($1, $2, $3, $4, $5, $6, $7)",
                                &[
                                    &table.database,
                                    &table.schema,
                                    &table.table,
                                    &column.clone().unwrap_or_default(),
                                    &kind(column.is_some()),
                                    name,
                                    bound,
                                ],
                            )
                            .await
                            .map_err(policy_refused)?
                            .try_get(0)
                            .map_err(|_| mismatch())?,
                        PolicyChange::Detach {
                            table,
                            column,
                            name,
                        } => tx
                            .query_one(
                                "SELECT lakespace_meta.detach_data_policy($1, $2, $3, $4, $5, $6)",
                                &[
                                    &table.database,
                                    &table.schema,
                                    &table.table,
                                    &column.clone().unwrap_or_default(),
                                    &kind(column.is_some()),
                                    name,
                                ],
                            )
                            .await
                            .map_err(policy_refused)?
                            .try_get(0)
                            .map_err(|_| mismatch())?,
                    };
                    match (&change, outcome.as_str()) {
                        (
                            PolicyChange::Drop {
                                if_exists: false, ..
                            },
                            "not_found",
                        ) => Err(LakeSpaceError::new(
                            ErrorCode::ObjectNotFound,
                            "the policy does not exist",
                        )),
                        (PolicyChange::Detach { .. }, "not_attached") => Err(LakeSpaceError::new(
                            ErrorCode::ObjectNotFound,
                            "no such policy is attached there",
                        )),
                        _ => Ok(()),
                    }
                })
            })
            .await
    }
}
