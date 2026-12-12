//! LakeSpace databases served from Iceberg catalogs (Polaris): a database is one
//! catalog, a schema one of its namespaces, a table one of its tables.
//!
//! Reads go through one read-only catalog principal per database with
//! vended, table-scoped storage credentials (`StorageProfile::vended`); the
//! gateway holds no storage key for tables (the stage vendor's key covers
//! only internal stages, `stage_vending`). Schemas and tables are resolved from the
//! catalog when a statement names them, so a table created by any writer is
//! served without a restart. A query binds the table's current snapshot
//! when it is planned, and every node of one query reads that snapshot.
//!
//! Every table is served with its current columns. A row filter or mask
//! is compiled against the columns last seen ([`Readable`]) and bound to
//! the columns it reads by name and field ID, so a scan where one of them
//! was renamed, dropped or re-added is refused rather than read unmasked
//! (`TablePolicy::bound`).
//!
//! [`IcebergHistory`] serves `AT` and `BEFORE`; [`IcebergDdl`] serves table
//! DDL as each database's writer principal, after LakeSpace's privilege check,
//! and records each table in the engine object catalog ([`crate::objects`]):
//! owner, comment, retention and, once dropped, its last metadata file.
//!
//! The Iceberg catalog and the object catalog commit separately:
//!
//! - `CREATE TABLE` places each table at a location of its own under the
//!   lake root (`<schema>/<name>_<id>`), never the location of a dropped
//!   table of the same name, and writes the owner and comment as the table's `owner` and
//!   `comment` properties, in the same catalog commit, then records the
//!   table. If the record fails, the new table is dropped again. If that
//!   drop fails too, the table stays without a record.
//! - `DROP TABLE` marks the record dropped, with the metadata file, before
//!   the catalog drop; a refused catalog drop restores the record.
//! - `UNDROP TABLE` restores the record first, then registers the table's
//!   last metadata file in the catalog under the restored name; a refused
//!   registration marks the record dropped again. It restores only while
//!   the table's `RETENTION` lasts ([`DEFAULT_RETENTION_DAYS`] without
//!   one), only the table LakeSpace dropped (same table UUID), and never over a
//!   taken name.
//! - A table without a record (created outside LakeSpace, or left by a failed
//!   record) is recorded on its next DDL statement, from its own properties
//!   and metadata log; its owner is unknown unless the `owner` property names
//!   it. A record whose table UUID differs from the catalog's table is from
//!   an earlier table of that name and is marked dropped first.

mod dynamic;
mod functions;
mod stages;
mod transactions;
use std::any::Any;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fmt;
use std::sync::{Arc, Mutex};

use arrow::datatypes::SchemaRef;
use arrow::record_batch::RecordBatch;
use async_trait::async_trait;
use datafusion::catalog::{CatalogProvider, SchemaProvider, Session, TableProvider};
use datafusion::common::TableReference;
use datafusion::error::{DataFusionError, Result};
use datafusion::execution::SendableRecordBatchStream;
use datafusion::logical_expr::{Expr, TableProviderFilterPushDown, TableType};
use datafusion::physical_plan::ExecutionPlan;
use futures::StreamExt;
use iceberg::spec::{
    ListType, MapType, NestedField, NestedFieldRef, PartitionSpec, PrimitiveType, Schema,
    StructType, Transform, Type, VariantType,
};
use iceberg::{Catalog, ErrorKind, NamespaceIdent, TableCreation, TableIdent};
use iceberg_catalog_rest::RestCatalog;
use lakespace_iceberg::catalog::{self, RestCatalogConfig};
use lakespace_iceberg::legacy;
use lakespace_iceberg::{
    BindOptions, LakeSpaceIcebergTableProvider, StorageProfile, StorageProfiles,
};
use lakespace_iceberg_write::alter::{INVALID_ALTER, SchemaChange, alter_schema, set_properties};
use lakespace_iceberg_write::changes;
use lakespace_iceberg_write::intent::IntentStore;
use lakespace_iceberg_write::maintenance::{self as upkeep, Action, Maintenance, Submitted};
use lakespace_iceberg_write::policy::{SafetyFloors, Strategy};
use lakespace_iceberg_write::rest::RestCommitPort;
use lakespace_iceberg_write::scheduler::MaintenanceScheduler;
use lakespace_iceberg_write::txn::Coordinator;
use lakespace_iceberg_write::values::{DECLARED_TYPES, Declared, DeclaredTypes, declared_property};
use lakespace_policy::ownership::{
    CreateOwnership, OwnershipStore, PENDING_WARNING, grant_on_create,
};
use lakespace_sql::error::{ErrorCode, LakeSpaceError, Result as LakeSpaceResult};
use lakespace_sql::plan::copy::{CopyTarget, LoadedFiles};
use lakespace_sql::plan::ddl::{
    Created, NewColumn, NewSchema, NewTable, ObjectInfo, Partition, PropertyChanges, RecordKind,
    TableChange, TableDdl,
};
use lakespace_sql::plan::dml::{InsertColumn, MergeOutcome, TableWrite};
use lakespace_sql::plan::engine_error;
use lakespace_sql::plan::maintenance::{
    HealthRow, MaintenanceAction, MaintenanceOutcome, OptimizeStrategy, TableMaintenance,
};
use lakespace_sql::plan::merge::{
    BoundMerge, MatchedAction, MatchedClause, MergeBase, MergeTarget,
};
use lakespace_sql::plan::streams::{
    ConsumedStream, NewStream, StreamDefinition, StreamMode, StreamRows, StreamStatus,
};
use lakespace_sql::plan::travel::{TimeTravel, TravelPoint};
use lakespace_sql::plan::views::{NewView, ViewColumn, ViewDefinition};
use lakespace_sql::types::LakeSpaceType;

use crate::config::DatabaseConfig;
use crate::consume;
use crate::objects::{
    self as lakespace_objects, Change, Kind, NewKind, NewObject, ObjectCatalog, ObjectName,
};

/// The Iceberg table properties that carry the owner, comment and retention
/// of a table LakeSpace created, so it can be recorded again without its record.
const OWNER_PROPERTY: &str = "owner";
const COMMENT_PROPERTY: &str = "comment";
const RETENTION_PROPERTY: &str = "lakespace.retention-days";

/// The undrop window of a table without `RETENTION`.
pub const DEFAULT_RETENTION_DAYS: u64 = 1;

/// Whether some role is granted a table, by full name.
pub type Granted = Arc<dyn Fn(&str) -> bool + Send + Sync>;

/// The tables the policy grants, and the current columns of each table a
/// row filter or mask governs, as last seen, by full name.
pub struct Readable {
    /// Tables some role is granted.
    granted: Granted,
    /// Tables some role reads through a row filter or masks.
    governed: BTreeSet<String>,
    seen: Mutex<HashMap<String, SchemaRef>>,
}

impl std::fmt::Debug for Readable {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Readable")
            .field("governed", &self.governed)
            .finish_non_exhaustive()
    }
}

impl Readable {
    pub fn new(granted: BTreeSet<String>, governed: BTreeSet<String>) -> Self {
        Readable::granting(Arc::new(move |t: &str| granted.contains(t)), governed)
    }

    /// Tables answered by `granted`, for a policy that grants tables by
    /// schema as well as by name.
    pub fn granting(granted: Granted, governed: BTreeSet<String>) -> Self {
        Readable {
            granted,
            governed,
            seen: Mutex::new(HashMap::new()),
        }
    }

    /// Whether some role is granted `table`. Listings show only these, so
    /// a listing never opens a table no role may read.
    pub fn granted(&self, table: &str) -> bool {
        (self.granted)(table)
    }

    /// Whether some role reads `table` through a row filter or masks.
    pub fn governs(&self, table: &str) -> bool {
        self.governed.contains(table)
    }

    /// Records `schema` as `table`'s current columns, when it is governed.
    pub fn see(&self, table: &str, schema: &SchemaRef) {
        if self.governs(table)
            && let Ok(mut seen) = self.seen.lock()
        {
            seen.insert(table.to_owned(), schema.clone());
        }
    }

    /// The current columns of `table` as last seen, if it is governed and
    /// has been read.
    pub fn columns(&self, table: &str) -> Option<SchemaRef> {
        self.seen.lock().ok()?.get(table).cloned()
    }
}

fn lakespace(e: LakeSpaceError) -> DataFusionError {
    DataFusionError::External(Box::new(e))
}

/// A catalog error, without its text: it may name storage locations.
fn unavailable(what: &str) -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::StorageUnavailable,
        format!("the catalog could not {what}"),
    )
}

/// The writer side of a database: a catalog connection and the commit
/// coordinator, as the DDL principal.
struct Writer {
    catalog: Arc<RestCatalog>,
    coordinator: Coordinator,
    objects: Arc<ObjectCatalog>,
    /// The location every table lives under.
    lake_root: String,
    /// The policy store's object ownership: a `CREATE` grants the creating
    /// role ownership of the new object after recording it. `None` without
    /// a policy store (the static configuration grants by name).
    ownership: Option<Arc<dyn OwnershipStore>>,
}

impl Writer {
    /// Grants `role` ownership of the recorded object `object`. A failed
    /// grant does not fail the `CREATE`: it leaves the pending warning, and
    /// the reconciler grants it later from the recorded owner.
    async fn grant_on_create(&self, object: &str, role: Option<&str>) -> Created {
        let (Some(store), Some(role)) = (&self.ownership, role) else {
            return Created::default();
        };
        match grant_on_create(store.as_ref(), object, role).await {
            CreateOwnership::Granted | CreateOwnership::AlreadyOwned => Created::default(),
            CreateOwnership::Pending(_) => {
                log::warn!(
                    "object {object}: the ownership grant failed; the reconciler applies it"
                );
                Created {
                    warning: Some(PENDING_WARNING.to_owned()),
                }
            }
        }
    }
}

/// One database's catalog connection and storage profile.
/// How long a reader waits for a table being replaced, in steps.
const REPLACE_WAIT: std::time::Duration = std::time::Duration::from_millis(100);
const REPLACE_WAITS: u32 = 20;
/// How long `DROP DYNAMIC TABLE` waits for a refresh of the table that is
/// already running before it reports the conflict.
const DROP_WAITS_FOR_REFRESH: std::time::Duration = std::time::Duration::from_secs(30);

pub struct IcebergSource {
    database: String,
    catalog: Arc<RestCatalog>,
    profiles: Arc<StorageProfiles>,
    profile: String,
    readable: Arc<Readable>,
    writer: Option<Writer>,
    maintenance: Option<Arc<Maintenance>>,
}

impl fmt::Debug for IcebergSource {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("IcebergSource")
            .field("database", &self.database)
            .finish_non_exhaustive()
    }
}

/// The storage profile a database's tables are read with.
pub fn profile_name(database: &str) -> String {
    format!("lake.{database}")
}

/// The vended storage profile of a database's reader principal.
pub fn read_profile(config: &DatabaseConfig) -> StorageProfile {
    let i = &config.iceberg;
    let mut profile = StorageProfile::vended(i.lake_root.clone(), rest(config, &i.credential));
    for (k, v) in &i.storage {
        profile = profile.with_private_prop(k.clone(), v.clone());
    }
    profile
}

fn rest(config: &DatabaseConfig, credential: &str) -> RestCatalogConfig {
    let i = &config.iceberg;
    RestCatalogConfig {
        uri: i.uri.clone(),
        warehouse: i.warehouse.clone(),
        credential: credential.to_owned(),
        scope: i.scope.clone(),
    }
}

impl IcebergSource {
    /// Connects to the database's catalog, and as its writer when it takes
    /// DDL. Errors never quote a credential.
    pub async fn connect(
        config: &DatabaseConfig,
        profiles: Arc<StorageProfiles>,
        readable: Arc<Readable>,
        ownership: Option<Arc<dyn OwnershipStore>>,
    ) -> Result<Self, String> {
        let refused = || {
            format!(
                "the iceberg catalog of database {} cannot be reached or refused the credential",
                config.name
            )
        };
        let catalog = catalog::connect(&rest(config, &config.iceberg.credential))
            .await
            .map_err(|_| refused())?;
        let writer = match (&config.iceberg.ddl_credential, &config.iceberg.engine_db) {
            (Some(credential), Some(db)) => {
                let rest = rest(config, credential);
                let catalog = catalog::connect(&rest).await.map_err(|_| refused())?;
                let port = RestCommitPort::connect(&rest)
                    .await
                    .map_err(|_| refused())?;
                let store = IntentStore::postgres(db).await.map_err(|_| {
                    format!(
                        "the engine database of database {} cannot be reached",
                        config.name
                    )
                })?;
                let objects = ObjectCatalog::connect(db).await.map_err(|_| {
                    format!(
                        "the object catalog of database {} cannot be reached",
                        config.name
                    )
                })?;
                let mut profile = StorageProfile::vended(config.iceberg.lake_root.clone(), rest);
                for (k, v) in &config.iceberg.storage {
                    profile = profile.with_private_prop(k.clone(), v.clone());
                }
                let name = profile_name(&config.name);
                Some(Writer {
                    catalog,
                    objects: Arc::new(objects),
                    lake_root: config.iceberg.lake_root.clone(),
                    ownership,
                    coordinator: Coordinator {
                        port: Arc::new(port),
                        store,
                        profiles: StorageProfiles::new().with_profile(&name, profile),
                        profile: name,
                    },
                })
            }
            _ => None,
        };
        let maintenance = match (
            &config.iceberg.maintenance_credential,
            &config.iceberg.engine_db,
        ) {
            (Some(credential), Some(db)) => Some(Arc::new(
                maintenance_service(config, credential, db)
                    .await
                    .map_err(|e| e.unwrap_or_else(refused))?,
            )),
            _ => None,
        };
        Ok(IcebergSource {
            database: config.name.clone(),
            catalog,
            profiles,
            profile: profile_name(&config.name),
            readable,
            writer,
            maintenance,
        })
    }

    /// Runs a catalog listing of `what` from a synchronous DataFusion call.
    /// A listing hides, never shows: when the catalog refuses it, or the
    /// call is outside the gateway's multi-thread runtime, it lists nothing
    /// and says so on stderr, with the error's kind only (an error may name
    /// storage locations).
    fn list<T>(
        &self,
        what: &str,
        f: impl std::future::Future<Output = iceberg::Result<Vec<T>>>,
    ) -> Vec<T> {
        let handle = match tokio::runtime::Handle::try_current() {
            Ok(h) if h.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread => h,
            _ => {
                log_warn(&format!(
                    "database {}: listing {what} needs the gateway's multi-thread runtime; \
                     nothing is listed",
                    self.database
                ));
                return vec![];
            }
        };
        match tokio::task::block_in_place(|| handle.block_on(f)) {
            Ok(listed) => listed,
            Err(e) => {
                log_warn(&format!(
                    "database {}: the catalog refused listing {what} ({:?}); nothing is listed",
                    self.database,
                    e.kind()
                ));
                vec![]
            }
        }
    }

    /// Whether the record names a live table `namespace.name`.
    async fn recorded(&self, namespace: &str, name: &str) -> Result<bool> {
        let Some(writer) = &self.writer else {
            return Ok(false);
        };
        let object = writer
            .objects
            .get(&ObjectName::new(&self.database, namespace, name))
            .await
            .map_err(lakespace)?;
        Ok(object.is_some_and(|o| o.kind == lakespace_objects::Kind::Table))
    }

    /// Governance binds policies to field IDs even when the table has no readable snapshot yet.
    pub(crate) async fn policy_schema(
        &self,
        namespace: &str,
        name: &str,
    ) -> Result<Option<SchemaRef>> {
        let Some(table) = self.load(namespace, name).await? else {
            return Ok(None);
        };
        lakespace_iceberg::declared::read_schema(
            table.metadata().current_schema(),
            table.metadata().properties(),
        )
        .map(|schema| Some(Arc::new(schema)))
        .map_err(|_| lakespace(unavailable("read the policy binding schema")))
    }

    /// The table `namespace.name` as it is now; `None` if it does not exist.
    async fn open(
        self: &Arc<Self>,
        namespace: &str,
        name: &str,
    ) -> Result<Option<Arc<dyn TableProvider>>> {
        let Some(loaded) = self.load(namespace, name).await? else {
            return Ok(None);
        };
        if let Some(id) = legacy::get(
            loaded.metadata().properties(),
            lakespace_iceberg_write::producer::DYNAMIC_OBJECT,
        ) {
            return self
                .published(namespace, name, &loaded, id)
                .await
                .map(Some)
                .map_err(lakespace);
        }
        let recorded = if let Some(w) = &self.writer {
            w.objects
                .get(&ObjectName::new(&self.database, namespace, name))
                .await
                .map_err(lakespace)?
        } else {
            None
        };
        if recorded
            .as_ref()
            .is_some_and(|o| o.kind == Kind::DynamicTable)
        {
            return Err(lakespace(crate::dynamic_refresh::unverifiable()));
        }
        let location = loaded
            .metadata_location()
            .ok_or_else(|| lakespace(unavailable("give the table's metadata")))?
            .to_owned();
        let full = format!("{}.{namespace}.{name}", self.database);
        let ident = format!("{namespace}.{name}");
        let probe = self
            .bind_settled(namespace, name, location, &BindOptions::default())
            .await?;
        let schema = probe.schema();
        self.readable.see(&full, &schema);
        Ok(Some(Arc::new(IcebergTable {
            lineage: Some(match recorded {
                Some(object) if object.table_uuid.as_ref() == Some(&probe.binding().table_uuid) => {
                    crate::lineage::Endpoint::engine(&object.id)
                }
                // No record, or one that names another table than the
                // catalog now holds: the read is of the catalog's table.
                _ => crate::lineage::Endpoint::ExternalIceberg {
                    catalog: self.database.clone(),
                    table_uuid: probe.binding().table_uuid.clone(),
                },
            }),
            source: self.clone(),
            ident,
            full,
            schema,
            probe,
        })))
    }

    /// Loads the table `namespace.name` from the catalog; `None` if it does
    /// not exist. A CREATE OR REPLACE TABLE drops the old table from the
    /// catalog and then renames the new one into its name: while the record
    /// still names a live table, a reader waits for it instead of missing it.
    async fn load(&self, namespace: &str, name: &str) -> Result<Option<iceberg::table::Table>> {
        let ident = TableIdent::new(NamespaceIdent::new(namespace.to_owned()), name.to_owned());
        let mut waits = 0;
        loop {
            match self.catalog.load_table(&ident).await {
                Ok(t) => return Ok(Some(t)),
                Err(e)
                    if matches!(
                        e.kind(),
                        ErrorKind::TableNotFound | ErrorKind::NamespaceNotFound
                    ) =>
                {
                    if waits >= REPLACE_WAITS || !self.recorded(namespace, name).await? {
                        return Ok(None);
                    }
                    waits += 1;
                    tokio::time::sleep(REPLACE_WAIT).await;
                }
                Err(_) => return Err(lakespace(unavailable("load the table"))),
            }
        }
    }

    /// Binds the metadata file `location` of `namespace.name`. Credentials
    /// are vended by the table's name, so a replace between loading the
    /// location and binding it can leave them covering the new table only:
    /// when the binding fails and the name now has another metadata file,
    /// that one is bound instead.
    async fn bind_settled(
        &self,
        namespace: &str,
        name: &str,
        mut location: String,
        options: &BindOptions,
    ) -> Result<LakeSpaceIcebergTableProvider> {
        let ident = format!("{namespace}.{name}");
        let mut tries = 0;
        loop {
            let failed = match self.bind_at(&ident, &location, options).await {
                Ok(bound) => return Ok(bound),
                Err(e) => e,
            };
            if tries >= REPLACE_WAITS {
                return Err(failed);
            }
            tries += 1;
            match self.load(namespace, name).await? {
                Some(t)
                    if legacy::contains(
                        t.metadata().properties(),
                        lakespace_iceberg_write::producer::DYNAMIC_OBJECT,
                    ) =>
                {
                    return Err(lakespace(crate::dynamic_refresh::unverifiable()));
                }
                Some(t) if t.metadata_location().is_some_and(|l| l != location) => {
                    location = t.metadata_location().unwrap_or_default().to_owned();
                }
                _ => return Err(failed),
            }
        }
    }

    /// Binds the current metadata file of `ident` (`namespace.table`) for a
    /// scan.
    async fn bind_current(
        &self,
        ident: &str,
        options: &BindOptions,
    ) -> Result<LakeSpaceIcebergTableProvider> {
        let Some((namespace, name)) = ident.split_once('.') else {
            return self.bind(ident, options).await;
        };
        let loaded = self.load(namespace, name).await?.ok_or_else(|| {
            lakespace(LakeSpaceError::new(
                ErrorCode::ObjectNotFound,
                format!("table {}.{ident} no longer exists", self.database),
            ))
        })?;
        if legacy::contains(
            loaded.metadata().properties(),
            lakespace_iceberg_write::producer::DYNAMIC_OBJECT,
        ) {
            return Err(lakespace(crate::dynamic_refresh::unverifiable()));
        }
        let location = loaded
            .metadata_location()
            .ok_or_else(|| lakespace(unavailable("give the table's metadata")))?
            .to_owned();
        self.bind_settled(namespace, name, location, options).await
    }

    async fn bind_at(
        &self,
        ident: &str,
        location: &str,
        options: &BindOptions,
    ) -> Result<LakeSpaceIcebergTableProvider> {
        LakeSpaceIcebergTableProvider::bind(&self.profiles, &self.profile, ident, location, options)
            .await
    }

    async fn bind(
        &self,
        ident: &str,
        options: &BindOptions,
    ) -> Result<LakeSpaceIcebergTableProvider> {
        LakeSpaceIcebergTableProvider::bind_from_catalog(
            self.catalog.as_ref(),
            &self.profiles,
            &self.profile,
            ident,
            options,
        )
        .await
    }
}

/// A database: its schemas are the catalog's namespaces.
#[derive(Debug)]
pub struct IcebergDatabase(pub Arc<IcebergSource>);

impl CatalogProvider for IcebergDatabase {
    /// The catalog's top-level namespaces.
    fn schema_names(&self) -> Vec<String> {
        let mut names: Vec<String> = self
            .0
            .list("its schemas", self.0.catalog.list_namespaces(None))
            .into_iter()
            .filter_map(|n| match n.as_ref().as_slice() {
                [one] => Some(one.clone()),
                _ => None,
            })
            .collect();
        names.sort();
        names
    }

    fn schema(&self, name: &str) -> Option<Arc<dyn SchemaProvider>> {
        Some(Arc::new(IcebergSchema {
            source: self.0.clone(),
            namespace: name.to_owned(),
        }))
    }
}

/// A schema: its tables are the namespace's tables.
#[derive(Debug)]
struct IcebergSchema {
    source: Arc<IcebergSource>,
    namespace: String,
}

#[async_trait]
impl SchemaProvider for IcebergSchema {
    /// The namespace's tables that some role is granted.
    fn table_names(&self) -> Vec<String> {
        let ns = NamespaceIdent::new(self.namespace.clone());
        let prefix = format!("{}.{}.", self.source.database, self.namespace);
        let mut names: Vec<String> = self
            .source
            .list(
                &format!("the tables of {}", self.namespace),
                self.source.catalog.list_tables(&ns),
            )
            .into_iter()
            .map(|t| t.name().to_owned())
            .filter(|n| self.source.readable.granted(&format!("{prefix}{n}")))
            .collect();
        names.sort();
        names
    }

    async fn table(&self, name: &str) -> Result<Option<Arc<dyn TableProvider>>> {
        self.source.open(&self.namespace, name).await
    }

    fn table_exist(&self, name: &str) -> bool {
        let ns = NamespaceIdent::new(self.namespace.clone());
        self.source
            .list(
                &format!("the tables of {}", self.namespace),
                self.source.catalog.list_tables(&ns),
            )
            .iter()
            .any(|t| t.name() == name)
    }
}

/// One Iceberg table as a statement found it; each scan binds its current
/// snapshot.
pub struct IcebergTable {
    pub(crate) lineage: Option<crate::lineage::Endpoint>,
    source: Arc<IcebergSource>,
    /// `namespace.table`.
    ident: String,
    /// `database.namespace.table`.
    full: String,
    /// The columns when the statement was planned.
    schema: SchemaRef,
    /// Answers filter pushdown, which depends only on the columns.
    probe: LakeSpaceIcebergTableProvider,
}

/// Freezes a scan to the binding just authorized and read for this statement.
pub(crate) fn pin_for_result(
    provider: Arc<dyn TableProvider>,
    partitions: usize,
) -> Option<Arc<dyn TableProvider>> {
    pin_iceberg_provider(provider, partitions)
        .map(|table| Arc::new(table) as Arc<dyn TableProvider>)
}

pub(crate) fn pin_iceberg_provider(
    provider: Arc<dyn TableProvider>,
    partitions: usize,
) -> Option<LakeSpaceIcebergTableProvider> {
    let pinned = if let Some(t) = provider.downcast_ref::<IcebergTable>() {
        &t.probe
    } else {
        provider.downcast_ref::<LakeSpaceIcebergTableProvider>()?
    };
    let mut binding = pinned.binding().clone();
    binding.target_partitions = u32::try_from(partitions).ok()?;
    Some(LakeSpaceIcebergTableProvider::from_binding(
        binding,
        pinned.schema(),
    ))
}

impl fmt::Debug for IcebergTable {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("IcebergTable")
            .field("table", &self.full)
            .finish_non_exhaustive()
    }
}

#[async_trait]
impl TableProvider for IcebergTable {
    fn schema(&self) -> SchemaRef {
        self.schema.clone()
    }

    fn table_type(&self) -> TableType {
        TableType::Base
    }

    async fn scan(
        &self,
        state: &dyn Session,
        projection: Option<&[usize]>,
        filters: &[Expr],
        limit: Option<usize>,
    ) -> Result<Arc<dyn ExecutionPlan>> {
        let options = BindOptions {
            target_partitions: state.config().target_partitions() as u32,
            ..BindOptions::default()
        };
        let current = self.source.bind_current(&self.ident, &options).await?;
        if current.schema() != self.schema {
            return Err(lakespace(
                LakeSpaceError::new(
                    ErrorCode::CatalogConflict,
                    format!("table {} changed while the query was planned", self.full),
                )
                .with_hint("run the query again"),
            ));
        }
        current.scan(state, projection, filters, limit).await
    }

    fn supports_filters_pushdown(
        &self,
        filters: &[&Expr],
    ) -> Result<Vec<TableProviderFilterPushDown>> {
        self.probe.supports_filters_pushdown(filters)
    }
}

/// Time travel on Iceberg tables (`AT`, `BEFORE`; grammar/query.md §2.1).
///
/// A point resolves against the table's own metadata: a snapshot ID must
/// still be in it, and an instant picks the last snapshot-log entry at or
/// before it (strictly before it for `BEFORE`). `BEFORE (SNAPSHOT => n)`
/// reads `n`'s parent. A point the metadata no longer holds is
/// `LAKESPACE_SNAPSHOT_EXPIRED`: a newer snapshot is never read instead. Other
/// tables have no history.
#[derive(Debug, Default)]
pub struct IcebergHistory;

#[async_trait]
impl TimeTravel for IcebergHistory {
    async fn at(
        &self,
        table: &TableReference,
        provider: Arc<dyn TableProvider>,
        point: TravelPoint,
        before: bool,
    ) -> LakeSpaceResult<Arc<dyn TableProvider>> {
        let any: &dyn Any = provider.as_ref();
        let Some(iceberg) = any.downcast_ref::<IcebergTable>() else {
            return Err(LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                format!("table {table} has no history to travel in"),
            ));
        };
        if let Some(id) = &iceberg.lineage {
            crate::lineage::read(id.clone());
        }
        iceberg.at(point, before, None).await
    }

    async fn changes(
        &self,
        table: &TableReference,
        provider: Arc<dyn TableProvider>,
        start: TravelPoint,
        end: Option<TravelPoint>,
        append_only: bool,
    ) -> LakeSpaceResult<Arc<dyn TableProvider>> {
        let any: &dyn Any = provider.as_ref();
        let Some(iceberg) = any.downcast_ref::<IcebergTable>() else {
            return Err(LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                format!("table {table} has no changes to read"),
            ));
        };
        if let Some(id) = &iceberg.lineage {
            crate::lineage::read(id.clone());
        }
        iceberg.changes(start, end, append_only).await
    }
}

pub(crate) fn recorded_table(provider: &dyn TableProvider) -> LakeSpaceResult<&IcebergTable> {
    provider.downcast_ref::<IcebergTable>().ok_or_else(expired)
}

fn expired() -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::SnapshotExpired,
        "the table no longer holds that point in its history",
    )
    .with_hint("travel to a later point, within the table's retention")
}

/// The snapshot current at `point` (with `before`, the one before it).
fn snapshot_at(
    md: &iceberg::spec::TableMetadata,
    point: TravelPoint,
    before: bool,
) -> LakeSpaceResult<i64> {
    let snapshot = match point {
        TravelPoint::Snapshot(id) => {
            let s = md.snapshot_by_id(id).ok_or_else(expired)?;
            if before {
                s.parent_snapshot_id().ok_or_else(expired)?
            } else {
                id
            }
        }
        TravelPoint::Instant(ms) => md
            .history()
            .iter()
            .filter(|e| {
                if before {
                    e.timestamp_ms() < ms
                } else {
                    e.timestamp_ms() <= ms
                }
            })
            .max_by_key(|e| e.timestamp_ms())
            .map(|e| e.snapshot_id)
            .ok_or_else(expired)?,
    };
    if md.snapshot_by_id(snapshot).is_none() {
        return Err(expired());
    }
    Ok(snapshot)
}

impl IcebergTable {
    pub(crate) fn schema_id(&self) -> i32 {
        self.probe.binding().schema_id
    }

    pub(crate) fn table_uuid(&self) -> &str {
        &self.probe.binding().table_uuid
    }

    pub(crate) async fn at_recorded(
        &self,
        snapshot: &crate::query_history::Snapshot,
        before: bool,
    ) -> LakeSpaceResult<Arc<dyn TableProvider>> {
        self.at(
            TravelPoint::Snapshot(snapshot.id),
            before,
            Some((self.table_uuid(), snapshot.transaction.as_deref())),
        )
        .await
    }

    /// The changes after the snapshot current at `start` through the one
    /// current at `end` (default: the current snapshot), read from the
    /// table's change records as a stream reads them (grammar/query.md
    /// §2.1). Commits before change tracking began have no records, so a
    /// range over them fails rather than miss a change.
    async fn changes(
        &self,
        start: TravelPoint,
        end: Option<TravelPoint>,
        append_only: bool,
    ) -> LakeSpaceResult<Arc<dyn TableProvider>> {
        let ident = TableIdent::from_strs(self.ident.split('.'))
            .map_err(|_| LakeSpaceError::new(ErrorCode::ObjectNotFound, "no such table"))?;
        let table = self.source.load_for_read(&ident).await?;
        let md = table.metadata();
        if legacy::contains(
            md.properties(),
            lakespace_iceberg_write::producer::DYNAMIC_OBJECT,
        ) {
            return Err(crate::dynamic_refresh::unverifiable());
        }
        if !changes::tracked(md) {
            return Err(LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                format!("table {} does not track its changes", self.full),
            )
            .with_hint("create a stream on the table; CHANGES reads the changes made after that"));
        }
        let from = snapshot_at(md, start, false)?;
        let to = match end {
            Some(point) => snapshot_at(md, point, false)?,
            None => md.current_snapshot_id().ok_or_else(expired)?,
        };
        let sequence = |id: i64| md.snapshot_by_id(id).map(|s| s.sequence_number());
        if sequence(to) < sequence(from) {
            return Err(LakeSpaceError::new(
                ErrorCode::SyntaxError,
                "the END point of CHANGES is before its AT point",
            )
            .with_hint("give END a point at or after AT"));
        }
        let mode = if append_only {
            changes::ChangeMode::AppendOnly
        } else {
            changes::ChangeMode::All
        };
        let events = changes::read_changes(&table, Some(from), Some(to), mode)
            .await
            .map_err(|e| changes_failed(&self.full, &e))?;
        let schema = events.schema();
        let rows = datafusion::datasource::MemTable::try_new(schema, vec![vec![events]])
            .map_err(engine_error)?;
        Ok(Arc::new(rows))
    }

    /// The table as of `point`, pinned to that snapshot.
    async fn at(
        &self,
        point: TravelPoint,
        before: bool,
        proof: Option<(&str, Option<&str>)>,
    ) -> LakeSpaceResult<Arc<dyn TableProvider>> {
        let ident = TableIdent::from_strs(self.ident.split('.'))
            .map_err(|_| LakeSpaceError::new(ErrorCode::ObjectNotFound, "no such table"))?;
        let loaded = self
            .source
            .catalog
            .load_table(&ident)
            .await
            // The catalog's error may name storage locations: not quoted.
            .map_err(|_| {
                LakeSpaceError::new(
                    ErrorCode::StorageUnavailable,
                    "the table's history cannot be read from the catalog",
                )
            })?;
        let md = loaded.metadata();
        if legacy::contains(
            md.properties(),
            lakespace_iceberg_write::producer::DYNAMIC_OBJECT,
        ) {
            return Err(crate::dynamic_refresh::unverifiable());
        }
        if let Some((table_uuid, transaction)) = proof {
            if md.uuid().to_string() != table_uuid {
                return Err(expired());
            }
            if let Some(txn) = transaction {
                let TravelPoint::Snapshot(id) = point else {
                    return Err(expired());
                };
                let snapshot = md.snapshot_by_id(id).ok_or_else(expired)?;
                if legacy::get(
                    &snapshot.summary().additional_properties,
                    lakespace_iceberg_write::producer::TXN_PROPERTY,
                )
                .map(String::as_str)
                    != Some(txn)
                {
                    return Err(expired());
                }
            }
        }
        let snapshot = snapshot_at(md, point, before)?;
        let location = loaded.metadata_location().ok_or_else(|| {
            LakeSpaceError::new(ErrorCode::StorageUnavailable, "no table metadata")
        })?;
        let bound = self
            .source
            .bind_at(
                &self.ident,
                location,
                &BindOptions {
                    snapshot_id: Some(snapshot),
                    ..BindOptions::default()
                },
            )
            .await
            .map_err(engine_error)?;
        Ok(Arc::new(bound))
    }
}

/// The served Iceberg databases: those configured, and the internal
/// databases made while the process runs ([`crate::internal_databases`]).
/// A source lives until the process ends, so a lookup hands out a reference
/// that outlives the lock; only a dropped internal database stops being
/// served ([`Sources::remove`]), and its source stays allocated.
#[derive(Clone, Default)]
pub struct Sources(Arc<std::sync::RwLock<BTreeMap<String, &'static Arc<IcebergSource>>>>);

impl fmt::Debug for Sources {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_list()
            .entries(self.iter().map(|(name, _)| name))
            .finish()
    }
}

impl Sources {
    pub fn new(sources: BTreeMap<String, Arc<IcebergSource>>) -> Self {
        let served = Self::default();
        for (name, source) in sources {
            served.insert(name, source);
        }
        served
    }

    /// Serves `source` as `name` from now on. `false`, and nothing changes,
    /// when a database of that name is served already.
    pub fn insert(&self, name: String, source: Arc<IcebergSource>) -> bool {
        let mut served = self.0.write().unwrap_or_else(|e| e.into_inner());
        if served.contains_key(&name) {
            return false;
        }
        served.insert(name, Box::leak(Box::new(source)));
        true
    }

    /// Stops serving `name` (a dropped internal database): a new statement
    /// no longer finds it, and a database made later under the name is
    /// served from a source of its own. A statement that holds the source
    /// already keeps it. `false` when `name` was not served.
    pub fn remove(&self, name: &str) -> bool {
        let mut served = self.0.write().unwrap_or_else(|e| e.into_inner());
        served.remove(name).is_some()
    }

    pub fn get(&self, name: &str) -> Option<&'static Arc<IcebergSource>> {
        self.0
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .get(name)
            .copied()
    }

    /// The databases served now, in name order.
    pub fn iter(&self) -> std::vec::IntoIter<(String, &'static Arc<IcebergSource>)> {
        self.0
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .map(|(name, source)| (name.clone(), *source))
            .collect::<Vec<_>>()
            .into_iter()
    }

    pub fn values(&self) -> impl Iterator<Item = &'static Arc<IcebergSource>> {
        self.iter().map(|(_, source)| source)
    }

    pub fn is_empty(&self) -> bool {
        self.0.read().unwrap_or_else(|e| e.into_inner()).is_empty()
    }
}

/// Table DDL on catalog databases, as each database's writer principal.
/// LakeSpace has authorized the statement; the writer principal bounds what
/// the gateway can touch in the catalog.
#[derive(Debug)]
pub struct IcebergDdl {
    sources: Sources,
}

impl IcebergDdl {
    pub fn new(sources: BTreeMap<String, Arc<IcebergSource>>) -> Self {
        Self::serving(Sources::new(sources))
    }

    /// DDL on the databases `sources` serves, now and as it grows.
    pub fn serving(sources: Sources) -> Self {
        IcebergDdl { sources }
    }

    async fn bound_task(
        &self,
        task: &TableReference,
        id: &str,
    ) -> LakeSpaceResult<lakespace_objects::Object> {
        let (writer, _) = self.writer(task)?;
        writer
            .objects
            .get(&object_name(task))
            .await?
            .filter(|o| matches!(o.kind, Kind::Task | Kind::Pipe) && o.id == id)
            .ok_or_else(|| {
                LakeSpaceError::new(ErrorCode::ObjectNotFound, format!("{task} does not exist"))
            })
    }

    pub(crate) fn task_catalogs(&self) -> Vec<(String, Arc<ObjectCatalog>)> {
        self.sources
            .iter()
            .filter_map(|(name, source)| {
                source
                    .writer
                    .as_ref()
                    .map(|w| (name.clone(), w.objects.clone()))
            })
            .collect()
    }

    fn database_writer(&self, database: &str) -> LakeSpaceResult<&Writer> {
        self.sources
            .get(database)
            .and_then(|s| s.writer.as_ref())
            .ok_or_else(|| {
                LakeSpaceError::new(
                    ErrorCode::FeatureUnsupported,
                    format!("database {database} does not take DDL"),
                )
            })
    }

    fn writer(&self, table: &TableReference) -> LakeSpaceResult<(&Writer, TableIdent)> {
        let (Some(database), Some(schema)) = (table.catalog(), table.schema()) else {
            return Err(LakeSpaceError::new(
                ErrorCode::SyntaxError,
                "a table needs a database and schema",
            ));
        };
        let writer = self
            .sources
            .get(database)
            .and_then(|s| s.writer.as_ref())
            .ok_or_else(|| {
                LakeSpaceError::new(
                    ErrorCode::FeatureUnsupported,
                    format!("database {database} does not take DDL"),
                )
            })?;
        Ok((
            writer,
            TableIdent::new(
                NamespaceIdent::new(schema.to_owned()),
                table.table().to_owned(),
            ),
        ))
    }
}

/// After the catalog refused part of a `DROP SCHEMA`, restores the records
/// of what it still holds: the schema, the tables it did not drop (`gone`
/// lists those it did) and the views whose sources are all live again.
async fn restore_after_schema_drop(
    writer: &Writer,
    dropped: &[lakespace_objects::Object],
    gone: &[String],
) {
    let warn = |o: &lakespace_objects::Object| {
        log::warn!(
            "{:?} {}: the catalog refused the drop and the record could not be restored",
            o.kind,
            o.name
        );
    };
    for o in dropped.iter().filter(|o| o.kind != Kind::View) {
        if o.kind == Kind::Table && gone.contains(&o.id) {
            continue;
        }
        if writer
            .objects
            .undrop(&o.id, o.revision, None)
            .await
            .is_err()
        {
            warn(o);
        }
    }
    // Views read views: restore until no more can be.
    let mut views: Vec<&lakespace_objects::Object> =
        dropped.iter().filter(|o| o.kind == Kind::View).collect();
    loop {
        let mut left = vec![];
        for v in views.iter().copied() {
            let live = match writer.objects.sources(&v.id).await {
                Ok(s) => s.iter().all(|s| s.dropped_at.is_none()),
                Err(_) => false,
            };
            if live {
                if writer
                    .objects
                    .undrop(&v.id, v.revision, None)
                    .await
                    .is_err()
                {
                    warn(v);
                }
            } else {
                left.push(v);
            }
        }
        if left.len() == views.len() {
            break;
        }
        views = left;
    }
}

/// Jobs each database's maintenance pool leases at once.
const MAINTENANCE_MAX_RUNNING: i32 = 2;
/// How long an idle maintenance worker waits before looking for jobs again.
const MAINTENANCE_POLL: std::time::Duration = std::time::Duration::from_secs(5);

/// The maintenance service of one database, as its maintenance principal.
/// `Err(None)` when the catalog refuses; `Err(Some(_))` for the engine
/// database. Errors never quote a credential.
async fn maintenance_service(
    config: &DatabaseConfig,
    credential: &str,
    db: &str,
) -> std::result::Result<Maintenance, Option<String>> {
    let engine_db = || {
        Some(format!(
            "the engine database of database {} cannot be reached",
            config.name
        ))
    };
    let rest = rest(config, credential);
    let port = Arc::new(RestCommitPort::connect(&rest).await.map_err(|_| None)?);
    let store = IntentStore::postgres(db).await.map_err(|_| engine_db())?;
    let scheduler = MaintenanceScheduler::connect(db)
        .await
        .map_err(|_| engine_db())?;
    let pool = format!("gateway.{}", config.name);
    scheduler
        .set_pool(&pool, MAINTENANCE_MAX_RUNNING)
        .await
        .map_err(|_| engine_db())?;
    let mut profile = StorageProfile::vended(config.iceberg.lake_root.clone(), rest);
    for (k, v) in &config.iceberg.storage {
        profile = profile.with_private_prop(k.clone(), v.clone());
    }
    let name = profile_name(&config.name);
    Ok(Maintenance {
        pins: store.snapshot_pins().map_err(|_| engine_db())?,
        coordinator: Coordinator {
            port: port.clone(),
            store,
            profiles: StorageProfiles::new().with_profile(&name, profile),
            profile: name,
        },
        policies: port,
        floors: SafetyFloors::default(),
        scheduler: Arc::new(scheduler),
        pool,
        streams: Some(Arc::new(
            ObjectCatalog::connect(db).await.map_err(|_| engine_db())?,
        )),
    })
}

/// Serves table maintenance and `SHOW TABLE HEALTH` for the catalog
/// databases with a maintenance principal, after LakeSpace's `OPERATE` check.
/// Jobs go to each database's durable queue; [`IcebergMaintenance::run_workers`]
/// runs them in this process.
#[derive(Debug)]
pub struct IcebergMaintenance {
    sources: Sources,
}

impl IcebergMaintenance {
    /// `None` when no served database has a maintenance principal. A
    /// database `sources` serves later takes maintenance when it has one.
    pub fn new(sources: &Sources) -> Option<Self> {
        sources
            .values()
            .any(|s| s.maintenance.is_some())
            .then(|| IcebergMaintenance {
                sources: sources.clone(),
            })
    }

    /// The service of the table's database, the table's engine name
    /// (`schema.table`) and its identifier.
    fn service(
        &self,
        table: &TableReference,
    ) -> LakeSpaceResult<(&'static Maintenance, String, TableIdent)> {
        let (Some(database), Some(schema)) = (table.catalog(), table.schema()) else {
            return Err(LakeSpaceError::new(
                ErrorCode::SyntaxError,
                "a table needs a database and schema",
            ));
        };
        let m = self
            .sources
            .get(database)
            .and_then(|s| s.maintenance.as_deref())
            .ok_or_else(|| {
                LakeSpaceError::new(
                    ErrorCode::FeatureUnsupported,
                    format!("database {database} does not take maintenance"),
                )
            })?;
        Ok((
            m,
            format!("{schema}.{}", table.table()),
            TableIdent::new(
                NamespaceIdent::new(schema.to_owned()),
                table.table().to_owned(),
            ),
        ))
    }

    /// Runs `per_database` workers for each database until the process
    /// ends. A worker leases ready jobs one at a time and waits a moment
    /// when there are none.
    pub fn run_workers(&self, per_database: impl Fn(&str) -> u32) {
        for (database, source) in self.sources.iter() {
            let Some(m) = &source.maintenance else {
                continue;
            };
            for i in 0..per_database(&database) {
                let (m, owner) = (
                    m.clone(),
                    format!(
                        "lakespace-gateway-{}-{database}-{i}",
                        uuid::Uuid::now_v7().simple()
                    ),
                );
                tokio::spawn(async move {
                    loop {
                        if let Err(e) = upkeep::drain(&m, &owner).await {
                            log_warn(&format!("maintenance worker {owner}: {e}"));
                        }
                        tokio::time::sleep(MAINTENANCE_POLL).await;
                    }
                });
            }
        }
    }
}

fn log_warn(msg: &str) {
    eprintln!("lakespace-gateway: {msg}");
}

fn action(a: &MaintenanceAction) -> Action {
    match a {
        MaintenanceAction::Optimize {
            strategy,
            target_file_size,
        } => Action::Optimize {
            strategy: strategy.map(|s| match s {
                OptimizeStrategy::BinPack => Strategy::BinPack,
                OptimizeStrategy::Sort => Strategy::Sort,
            }),
            target_file_size: *target_file_size,
        },
        MaintenanceAction::ExpireSnapshots {
            older_than,
            retain_last,
        } => Action::ExpireSnapshots {
            older_than: *older_than,
            retain_last: retain_last.map(|n| usize::try_from(n).unwrap_or(usize::MAX)),
        },
        MaintenanceAction::RemoveOrphanFiles { older_than } => Action::RemoveOrphanFiles {
            older_than: *older_than,
        },
        MaintenanceAction::RewriteManifests => Action::RewriteManifests,
    }
}

fn maintenance_failed(table: &TableReference, what: &str) -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::Internal,
        format!("table {table}: {what} failed; try again"),
    )
}

#[async_trait]
impl TableMaintenance for IcebergMaintenance {
    async fn maintain(
        &self,
        table: &TableReference,
        a: &MaintenanceAction,
        dry_run: bool,
    ) -> LakeSpaceResult<MaintenanceOutcome> {
        let (m, name, ident) = self.service(table)?;
        // A job for a table that does not exist is refused, not queued.
        if let Err(e) = m.coordinator.load(&ident).await {
            return Err(match e.kind() {
                ErrorKind::TableNotFound | ErrorKind::NamespaceNotFound => not_found(table),
                _ => maintenance_failed(table, "reading the table"),
            });
        }
        let submitted = m.submit(&name, &action(a), dry_run).await.map_err(|e| {
            if e.kind() == ErrorKind::DataInvalid {
                LakeSpaceError::new(ErrorCode::InvalidProperty, format!("table {table}: {e}"))
            } else {
                maintenance_failed(table, "maintenance")
            }
        })?;
        Ok(match submitted {
            Submitted::Job { job_id, duplicate } => MaintenanceOutcome {
                status: if duplicate {
                    "ALREADY_QUEUED"
                } else {
                    "QUEUED"
                }
                .into(),
                job_id: Some(job_id),
                detail: None,
            },
            Submitted::DryRun { report, .. } => MaintenanceOutcome {
                status: "DRY_RUN".into(),
                job_id: None,
                detail: Some(report.to_string()),
            },
            Submitted::Skipped { reason } => MaintenanceOutcome {
                status: "SKIPPED".into(),
                job_id: None,
                detail: Some(reason),
            },
        })
    }

    async fn table_health(&self, tables: &[TableReference]) -> LakeSpaceResult<Vec<HealthRow>> {
        let mut rows = Vec::new();
        for table in tables {
            let Ok((m, name, _)) = self.service(table) else {
                continue;
            };
            match m.health(&name).await {
                Ok((h, _)) => rows.push(HealthRow {
                    table: table.clone(),
                    snapshot_count: h.snapshot_count as i64,
                    data_file_count: h.data_file_count as i64,
                    small_file_ratio: h.small_file_ratio,
                    delete_vector_ratio: h.delete_vector_ratio,
                    oldest_snapshot_at_ms: h.oldest_snapshot_at_ms,
                    last_optimize_at_ms: h.last_optimize_at_ms,
                    recommended_action: h.recommended_action,
                }),
                // A table that cannot be measured now is left out, not
                // reported with made-up numbers.
                Err(e) => log_warn(&format!("health of {table} not collected: {}", e.kind())),
            }
        }
        Ok(rows)
    }

    async fn partition_columns(&self, table: &TableReference) -> LakeSpaceResult<Vec<String>> {
        let (m, _, ident) = self.service(table)?;
        let loaded = m
            .coordinator
            .load(&ident)
            .await
            .map_err(|e| match e.kind() {
                ErrorKind::TableNotFound | ErrorKind::NamespaceNotFound => not_found(table),
                _ => maintenance_failed(table, "reading the table"),
            })?;
        let metadata = loaded.metadata();
        let schema = metadata.current_schema();
        let mut columns: Vec<String> = metadata
            .default_partition_spec()
            .fields()
            .iter()
            .filter_map(|f| schema.field_by_id(f.source_id).map(|c| c.name.clone()))
            .collect();
        columns.sort();
        columns.dedup();
        Ok(columns)
    }
}

fn not_found(table: &TableReference) -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::ObjectNotFound,
        format!("table {table} does not exist"),
    )
}

fn object_name(table: &TableReference) -> ObjectName {
    ObjectName::new(
        table.catalog().unwrap_or_default(),
        table.schema().unwrap_or_default(),
        table.table(),
    )
}

/// When a table was created, as far as its metadata says: the oldest
/// metadata file it still logs, or its last update.
fn created_at(metadata: &iceberg::spec::TableMetadata) -> std::time::SystemTime {
    let ms = metadata
        .metadata_log()
        .iter()
        .map(|l| l.timestamp_ms)
        .min()
        .unwrap_or(metadata.last_updated_ms())
        .max(0);
    std::time::UNIX_EPOCH + std::time::Duration::from_millis(ms as u64)
}

/// The table's record in the object catalog, made from the catalog's
/// table when it has none. `None` when the catalog has no such table.
async fn record(
    writer: &Writer,
    table: &TableReference,
    ident: &TableIdent,
) -> LakeSpaceResult<lakespace_objects::Object> {
    let loaded = match writer.catalog.load_table(ident).await {
        Ok(t) => t,
        Err(e)
            if matches!(
                e.kind(),
                ErrorKind::TableNotFound | ErrorKind::NamespaceNotFound
            ) =>
        {
            return Err(not_found(table));
        }
        Err(_) => return Err(unavailable("load the table")),
    };
    let metadata = loaded.metadata();
    if legacy::contains(
        metadata.properties(),
        lakespace_iceberg_write::producer::DYNAMIC_OBJECT,
    ) {
        return Err(LakeSpaceError::new(
            ErrorCode::FeatureUnsupported,
            "dynamic tables are read-only for table DML and DDL",
        ));
    }
    let uuid = metadata.uuid().to_string();
    let name = object_name(table);
    for _ in 0..2 {
        match writer.objects.get(&name).await? {
            Some(o) if o.table_uuid.as_deref() == Some(uuid.as_str()) => return Ok(o),
            // A view or stream holds the name: the table is not LakeSpace's to
            // record under it.
            Some(o) if o.kind != Kind::Table => {
                return Err(LakeSpaceError::new(
                    ErrorCode::ObjectExists,
                    format!("{table} is a {} of the same name", o.kind.as_str()),
                ));
            }
            // The catalog still serves the table a CREATE OR REPLACE is
            // replacing: the record already names the new one.
            Some(_)
                if writer
                    .objects
                    .dropped(&name)
                    .await?
                    .first()
                    .is_some_and(|d| d.table_uuid.as_deref() == Some(uuid.as_str())) =>
            {
                return Err(LakeSpaceError::new(
                    ErrorCode::CatalogConflict,
                    format!("table {table} is being replaced"),
                )
                .with_hint("run the statement again"));
            }
            // An earlier table of the same name, dropped outside LakeSpace.
            Some(stale) => {
                writer
                    .objects
                    .drop_object(&stale.id, stale.revision, false, None)
                    .await?;
            }
            None => {}
        }
        let props = metadata.properties();
        let adopted = NewObject {
            name: name.clone(),
            kind: NewKind::Table {
                table_uuid: uuid.clone(),
            },
            owner_role: props.get(OWNER_PROPERTY).filter(|o| !o.is_empty()).cloned(),
            comment: props.get(COMMENT_PROPERTY).cloned(),
            retention_days: legacy::get(props, RETENTION_PROPERTY)
                .and_then(|d| d.parse::<i32>().ok())
                .filter(|d| *d >= 0),
            created_at: Some(created_at(metadata)),
        };
        match writer.objects.create(&adopted).await {
            Ok(o) => return Ok(o),
            // Another statement recorded it meanwhile; read that record.
            Err(e) if e.code == ErrorCode::ObjectExists => continue,
            Err(e) => return Err(e),
        }
    }
    Err(LakeSpaceError::new(
        ErrorCode::CatalogConflict,
        format!("table {table} changed while it was being recorded"),
    ))
}

fn retention(days: Option<u32>) -> Option<i32> {
    days.and_then(|d| i32::try_from(d).ok())
}

/// Records the declared type of field `id` when Iceberg stores `t` in a
/// wider type: `SMALLINT` as `int`, `VARCHAR(n)` as `string`. The writer
/// enforces it on every write ([`lakespace_iceberg_write::values`]).
fn declare(t: &LakeSpaceType, id: i32, declared: &mut DeclaredTypes) -> LakeSpaceResult<()> {
    if let Some(ty) = declared_type(t)? {
        declared.insert(id, ty);
    }
    Ok(())
}

fn declared_type(t: &LakeSpaceType) -> LakeSpaceResult<Option<Declared>> {
    match t {
        LakeSpaceType::SmallInt => Ok(Some(Declared::SmallInt)),
        LakeSpaceType::Varchar(Some(n)) => {
            let n = u32::try_from(*n).map_err(|_| {
                LakeSpaceError::new(
                    ErrorCode::FeatureUnsupported,
                    format!("VARCHAR({n}) is longer than a column holds"),
                )
                .with_hint("use VARCHAR without a length")
            })?;
            Ok(Some(Declared::Varchar(n)))
        }
        _ => Ok(None),
    }
}

/// The Iceberg type of a LakeSpace type; nested fields get ids from `next`, and
/// their declared types go to `declared`.
fn iceberg_type(
    t: &LakeSpaceType,
    next: &mut i32,
    declared: &mut DeclaredTypes,
) -> LakeSpaceResult<Type> {
    let mut id = || {
        *next += 1;
        *next
    };
    Ok(Type::Primitive(match t {
        LakeSpaceType::Boolean => PrimitiveType::Boolean,
        // Iceberg has no 16-bit integer; the declared type keeps the range.
        LakeSpaceType::SmallInt | LakeSpaceType::Int => PrimitiveType::Int,
        LakeSpaceType::BigInt => PrimitiveType::Long,
        LakeSpaceType::Decimal { precision, scale } => PrimitiveType::Decimal {
            precision: u32::from(*precision),
            scale: u32::from(*scale),
        },
        LakeSpaceType::Real => PrimitiveType::Float,
        LakeSpaceType::Double => PrimitiveType::Double,
        LakeSpaceType::Varchar(_) => PrimitiveType::String,
        LakeSpaceType::Binary => PrimitiveType::Binary,
        LakeSpaceType::Date => PrimitiveType::Date,
        LakeSpaceType::Time => PrimitiveType::Time,
        LakeSpaceType::Timestamp { nanos: false } => PrimitiveType::Timestamp,
        LakeSpaceType::Timestamp { nanos: true } => PrimitiveType::TimestampNs,
        LakeSpaceType::TimestampTz { nanos: false } => PrimitiveType::Timestamptz,
        LakeSpaceType::TimestampTz { nanos: true } => PrimitiveType::TimestamptzNs,
        LakeSpaceType::Uuid => PrimitiveType::Uuid,
        LakeSpaceType::Array(item) => {
            let element = id();
            declare(item, element, declared)?;
            let ty = iceberg_type(item, next, declared)?;
            return Ok(Type::List(ListType::new(
                NestedField::list_element(element, ty, false).into(),
            )));
        }
        LakeSpaceType::Map(k, v) => {
            let (key, value) = (id(), id());
            declare(k, key, declared)?;
            declare(v, value, declared)?;
            let kt = iceberg_type(k, next, declared)?;
            let vt = iceberg_type(v, next, declared)?;
            return Ok(Type::Map(MapType::new(
                NestedField::map_key_element(key, kt).into(),
                NestedField::map_value_element(value, vt, false).into(),
            )));
        }
        LakeSpaceType::Struct(fields) => {
            let ids: Vec<i32> = fields.iter().map(|_| id()).collect();
            let mut out: Vec<NestedFieldRef> = vec![];
            for (f, fid) in fields.iter().zip(ids) {
                declare(&f.data_type, fid, declared)?;
                let ty = iceberg_type(&f.data_type, next, declared)?;
                out.push(NestedField::optional(fid, f.name.value.clone(), ty).into());
            }
            return Ok(Type::Struct(StructType::new(out)));
        }
        // Stored unshredded (`lakespace_iceberg_write::parquet_files`).
        LakeSpaceType::Variant => return Ok(Type::Variant(VariantType)),
        LakeSpaceType::Geometry | LakeSpaceType::Geography => {
            return Err(LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                format!("a {t} column in a table is not served yet"),
            ));
        }
    }))
}

/// The Iceberg schema `CREATE TABLE` gives `columns`: top-level fields take
/// IDs 1..n in order and nested fields follow. The table migration verifier
/// (`lakespace-migrate`) checks a migrated table against it.
pub fn iceberg_schema(columns: &[NewColumn]) -> LakeSpaceResult<Schema> {
    iceberg_schema_declared(columns).map(|(schema, _)| schema)
}

/// [`iceberg_schema`] with the declared types of its fields, which
/// `CREATE TABLE` keeps in the table property
/// [`lakespace_iceberg_write::values::DECLARED_TYPES`].
pub fn iceberg_schema_declared(columns: &[NewColumn]) -> LakeSpaceResult<(Schema, DeclaredTypes)> {
    // Top-level fields take ids 1..n; nested fields follow.
    let mut next = columns.len() as i32;
    let mut declared = DeclaredTypes::new();
    let mut fields: Vec<NestedFieldRef> = vec![];
    for (i, c) in columns.iter().enumerate() {
        let id = i as i32 + 1;
        declare(&c.data_type, id, &mut declared)?;
        let ty = iceberg_type(&c.data_type, &mut next, &mut declared)?;
        let mut f = NestedField::new(id, c.name.clone(), ty, !c.nullable);
        if let Some(doc) = &c.comment {
            f = f.with_doc(doc);
        }
        fields.push(f.into());
    }
    let schema = Schema::builder().with_fields(fields).build().map_err(|_| {
        LakeSpaceError::new(ErrorCode::SyntaxError, "the table's columns are not valid")
    })?;
    Ok((schema, declared))
}

fn partition_spec(schema: &Schema, partition_by: &[Partition]) -> LakeSpaceResult<PartitionSpec> {
    let mut spec = PartitionSpec::builder(schema.clone());
    for p in partition_by {
        let (column, suffix, transform) = match p {
            Partition::Identity(c) => (c, String::new(), Transform::Identity),
            Partition::Year(c) => (c, "_year".into(), Transform::Year),
            Partition::Month(c) => (c, "_month".into(), Transform::Month),
            Partition::Day(c) => (c, "_day".into(), Transform::Day),
            Partition::Hour(c) => (c, "_hour".into(), Transform::Hour),
            Partition::Bucket(n, c) => (c, "_bucket".into(), Transform::Bucket(*n)),
            Partition::Truncate(w, c) => (c, "_trunc".into(), Transform::Truncate(*w)),
        };
        spec = spec
            .add_partition_field(column, format!("{column}{suffix}"), transform)
            .map_err(|_| {
                LakeSpaceError::new(
                    ErrorCode::TypeMismatch,
                    format!("column {column} cannot be partitioned that way"),
                )
                .with_hint("each transform takes the column types the table format allows")
            })?;
    }
    spec.build().map_err(|_| {
        LakeSpaceError::new(
            ErrorCode::PropertyConflict,
            "the partition transforms conflict",
        )
    })
}

/// The primitive Iceberg type an added or retyped column takes.
fn primitive(t: &LakeSpaceType) -> LakeSpaceResult<PrimitiveType> {
    match iceberg_type(t, &mut 0, &mut DeclaredTypes::new())? {
        Type::Primitive(p) => Ok(p),
        _ => Err(LakeSpaceError::new(
            ErrorCode::FeatureUnsupported,
            "adding a nested column is not served yet",
        )),
    }
}

/// The column `column`'s default `value` (already of the column's type) as
/// an Iceberg literal of `ty`.
fn literal(
    column: &str,
    value: &datafusion::common::ScalarValue,
    ty: &PrimitiveType,
) -> LakeSpaceResult<iceberg::spec::Literal> {
    use datafusion::common::ScalarValue as V;
    use iceberg::spec::{Literal, PrimitiveLiteral};
    let literal = match (value, ty) {
        (V::Boolean(Some(b)), _) => Literal::bool(*b),
        (V::Int32(Some(n)), _) => Literal::int(*n),
        (V::Int64(Some(n)), _) => Literal::long(*n),
        (V::Float32(Some(n)), _) => Literal::float(*n),
        (V::Float64(Some(n)), _) => Literal::double(*n),
        (V::Decimal128(Some(n), _, _), _) => Literal::decimal(*n),
        (V::Utf8(Some(t)) | V::LargeUtf8(Some(t)) | V::Utf8View(Some(t)), _) => Literal::string(t),
        (V::Binary(Some(b)) | V::LargeBinary(Some(b)) | V::BinaryView(Some(b)), _) => {
            Literal::binary(b.iter().copied())
        }
        (V::Date32(Some(d)), _) => Literal::date(*d),
        (V::Time64Microsecond(Some(t)), _) => Literal::time(*t),
        (V::TimestampMicrosecond(Some(t), _), PrimitiveType::Timestamptz) => {
            Literal::timestamptz(*t)
        }
        (V::TimestampMicrosecond(Some(t), _), _) => Literal::timestamp(*t),
        (V::TimestampNanosecond(Some(t), _), _) => Literal::Primitive(PrimitiveLiteral::Long(*t)),
        _ => {
            return Err(LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                format!("a DEFAULT for column {column} of type {ty} is not served yet"),
            ));
        }
    };
    Ok(literal)
}

/// A column's Iceberg write default as a value of its Arrow type `to`, the
/// inverse of [`literal`]; `None` for a default it cannot give as a value.
fn default_value(
    value: &iceberg::spec::Literal,
    to: &arrow::datatypes::DataType,
) -> Option<datafusion::common::ScalarValue> {
    use arrow::datatypes::DataType as T;
    use datafusion::common::ScalarValue as V;
    use iceberg::spec::PrimitiveLiteral as P;
    let value = match (value.as_primitive_literal()?, to) {
        (P::Boolean(b), _) => V::Boolean(Some(b)),
        (P::Int(n), T::Date32) => V::Date32(Some(n)),
        (P::Int(n), _) => V::Int32(Some(n)),
        (P::Long(n), T::Time64(arrow::datatypes::TimeUnit::Microsecond)) => {
            V::Time64Microsecond(Some(n))
        }
        (P::Long(n), T::Timestamp(arrow::datatypes::TimeUnit::Microsecond, zone)) => {
            V::TimestampMicrosecond(Some(n), zone.clone())
        }
        (P::Long(n), T::Timestamp(arrow::datatypes::TimeUnit::Nanosecond, zone)) => {
            V::TimestampNanosecond(Some(n), zone.clone())
        }
        (P::Long(n), _) => V::Int64(Some(n)),
        (P::Float(n), _) => V::Float32(Some(n.0)),
        (P::Double(n), _) => V::Float64(Some(n.0)),
        (P::Int128(n), T::Decimal128(p, s)) => V::Decimal128(Some(n), *p, *s),
        (P::String(t), _) => V::Utf8(Some(t)),
        (P::Binary(b), _) => V::Binary(Some(b)),
        _ => return None,
    };
    // The value must take the column's type exactly (for example a SMALLINT
    // stored as an Iceberg int).
    value.cast_to(to).ok()
}

/// A new table `definition` named `name` in `ident`'s namespace, at a
/// location of its own under the lake root named after `ident`: a table
/// created under the name of a dropped one never shares its files, so the
/// dropped table stays restorable and no sweep of the new one reaches them.
/// `schema` with the informational primary key `key` as its identifier
/// fields. The planner has checked that each column exists, is `NOT NULL`
/// and has a key type.
fn keyed(schema: Schema, key: &[String]) -> LakeSpaceResult<Schema> {
    if key.is_empty() {
        return Ok(schema);
    }
    let ids = key
        .iter()
        .map(|name| {
            schema.field_by_name(name).map(|f| f.id).ok_or_else(|| {
                LakeSpaceError::new(
                    ErrorCode::ColumnNotFound,
                    format!("the table has no column {name} for its primary key"),
                )
            })
        })
        .collect::<LakeSpaceResult<Vec<_>>>()?;
    schema
        .into_builder()
        .with_identifier_field_ids(ids)
        .build()
        .map_err(|_| {
            LakeSpaceError::new(
                ErrorCode::TypeMismatch,
                "the primary key's columns cannot be the table's identifier fields",
            )
        })
}

fn creation(
    writer: &Writer,
    ident: &TableIdent,
    name: &str,
    definition: &NewTable,
) -> LakeSpaceResult<TableCreation> {
    let (schema, declared) = iceberg_schema_declared(&definition.columns)?;
    let schema = keyed(schema, &definition.primary_key)?;
    let spec = partition_spec(&schema, &definition.partition_by)?;
    let mut properties = vec![("format-version".to_owned(), "3".to_owned())];
    if let Some(declared) = declared_property(&declared) {
        properties.push((DECLARED_TYPES.to_owned(), declared));
    }
    if let Some(owner) = &definition.owner_role {
        properties.push((OWNER_PROPERTY.to_owned(), owner.clone()));
    }
    if let Some(comment) = &definition.comment {
        properties.push((COMMENT_PROPERTY.to_owned(), comment.clone()));
    }
    if let Some(days) = definition.retention_days {
        properties.push((RETENTION_PROPERTY.to_owned(), days.to_string()));
    }
    let location = format!(
        "{}/{}/{}_{}",
        writer.lake_root.trim_end_matches('/'),
        ident.namespace().join("/"),
        ident.name(),
        uuid::Uuid::now_v7().simple()
    );
    Ok(TableCreation::builder()
        .name(name.to_owned())
        .location(location)
        .schema(schema)
        .partition_spec(spec)
        .properties(properties)
        .build())
}

/// Records the table `ident` the catalog just created with `uuid` as
/// `table`, and grants it to its owner. When the record fails the table is
/// dropped again and the statement fails as a whole.
async fn record_created(
    writer: &Writer,
    table: &TableReference,
    ident: &TableIdent,
    uuid: &str,
    definition: &NewTable,
    object_id: uuid::Uuid,
) -> LakeSpaceResult<Created> {
    let new = NewObject {
        name: object_name(table),
        kind: NewKind::Table {
            table_uuid: uuid.to_owned(),
        },
        owner_role: definition.owner_role.clone(),
        comment: definition.comment.clone(),
        retention_days: retention(definition.retention_days),
        created_at: None,
    };
    let recorded = match writer.objects.create_with_id(&new, object_id).await {
        // A record left by an earlier table of this name, which the catalog
        // no longer has: retire it and record again.
        Err(e) if e.code == ErrorCode::ObjectExists => match writer.objects.get(&new.name).await {
            Ok(Some(stale)) if stale.kind == Kind::Table => match writer
                .objects
                .drop_object(&stale.id, stale.revision, false, None)
                .await
            {
                Ok(_) => writer.objects.create_with_id(&new, object_id).await,
                Err(e) => Err(e),
            },
            Ok(Some(_)) => Err(e),
            Ok(None) => writer.objects.create_with_id(&new, object_id).await,
            Err(e) => Err(e),
        },
        other => other,
    };
    let recorded = match recorded {
        Ok(recorded) => recorded,
        Err(e) => {
            if writer.catalog.drop_table(ident).await.is_err() {
                log::warn!(
                    "table {table} was created but not recorded, and could not be dropped again; its next DDL statement records it"
                );
            }
            return Err(e);
        }
    };
    Ok(writer
        .grant_on_create(&recorded.id, definition.owner_role.as_deref())
        .await)
}

/// Writes `rows` into the new table `staged` in one commit, and returns how
/// many rows it wrote; no rows commit nothing.
async fn fill(
    writer: &Writer,
    table: &TableReference,
    staged: &TableIdent,
    rows: SendableRecordBatchStream,
) -> LakeSpaceResult<u64> {
    let c = &writer.coordinator;
    let name = format!("{}.{}", staged.namespace().join("."), staged.name());
    let mut txn = c
        .begin(&name, "append")
        .await
        .map_err(|e| write_failed(&e))?;
    let (files, count) = write_rows(c, &mut txn, rows).await?;
    if count == 0 {
        let _ = c.abort(&mut txn, "the query returned no rows").await;
        return Ok(0);
    }
    let change = lakespace_iceberg_write::producer::Change {
        added_data: files,
        ..Default::default()
    };
    let report = c
        .commit(&mut txn, change)
        .await
        .map_err(|e| write_failed(&e))?;
    committed(table, report).map(|()| count)
}

/// `LAKESPACE_OBJECT_EXISTS` when another kind of object holds `table`'s name.
async fn not_reserved(writer: &Writer, table: &TableReference) -> LakeSpaceResult<()> {
    if writer
        .objects
        .get(&object_name(table))
        .await?
        .is_some_and(|o| o.kind != Kind::Table)
    {
        return Err(LakeSpaceError::new(
            ErrorCode::ObjectExists,
            format!("{table} is reserved by another object"),
        ));
    }
    Ok(())
}

/// The client error of a catalog `create_table` of `table` that failed.
fn create_failed(table: &TableReference, e: &iceberg::Error) -> LakeSpaceError {
    match e.kind() {
        ErrorKind::TableAlreadyExists => LakeSpaceError::new(
            ErrorCode::ObjectExists,
            format!("table {table} already exists"),
        ),
        ErrorKind::NamespaceNotFound => LakeSpaceError::new(
            ErrorCode::ObjectNotFound,
            format!(
                "schema {}.{} does not exist",
                table.catalog().unwrap_or_default(),
                table.schema().unwrap_or_default()
            ),
        ),
        _ => unavailable("create the table"),
    }
}

#[async_trait]
impl TableDdl for IcebergDdl {
    async fn dynamic_status(
        &self,
        database: &str,
        name: Option<&TableReference>,
    ) -> LakeSpaceResult<Vec<lakespace_sql::plan::dynamic::DynamicStatus>> {
        match self.sources.get(database).and_then(|s| s.writer.as_ref()) {
            Some(w) => {
                w.objects
                    .dynamic_status(database, name.map(object_name).as_ref())
                    .await
            }
            None => Ok(vec![]),
        }
    }

    async fn change_dynamic(
        &self,
        name: &TableReference,
        id: &str,
        change: lakespace_sql::plan::dynamic::DynamicChange,
        actor: &str,
        revision: &str,
    ) -> LakeSpaceResult<()> {
        use lakespace_sql::plan::dynamic::DynamicChange;
        let (writer, ident) = self.writer(name)?;
        let o = writer
            .objects
            .get(&object_name(name))
            .await?
            .filter(|o| o.id == id && o.kind == Kind::DynamicTable)
            .ok_or_else(|| not_found(name))?;
        match change {
            DynamicChange::Refresh => {
                writer
                    .objects
                    .request_refresh(&o, Some(actor), "manual", revision)
                    .await?;
            }
            DynamicChange::Suspend(pause) => writer.objects.suspend_dynamic(&o, pause).await?,
            DynamicChange::Drop => {
                // A refresh that is already running finishes first: the
                // drop waits for it, for at most DROP_WAITS_FOR_REFRESH,
                // rather than refusing a statement that follows a REFRESH.
                let deadline = tokio::time::Instant::now() + DROP_WAITS_FOR_REFRESH;
                let uuid = loop {
                    match writer.objects.reserve_dynamic_drop(&o).await {
                        Err(e)
                            if crate::objects::is_refreshing(&e)
                                && tokio::time::Instant::now() < deadline =>
                        {
                            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                        }
                        reserved => break reserved?,
                    }
                };
                match writer.catalog.load_table(&ident).await {
                    Ok(t)
                        if legacy::get(
                            t.metadata().properties(),
                            lakespace_iceberg_write::producer::DYNAMIC_OBJECT,
                        ) == Some(&o.id)
                            && uuid
                                .as_ref()
                                .is_none_or(|u| *u == t.metadata().uuid().to_string()) =>
                    {
                        writer
                            .catalog
                            .drop_table(&ident)
                            .await
                            .map_err(|_| unavailable("drop the verified dynamic table"))?;
                    }
                    // A conflicting external table may already own a name the
                    // reservation never attached. Only retire the reservation.
                    Ok(_) if uuid.is_none() => {}
                    Ok(_) => return Err(crate::dynamic_refresh::unverifiable()),
                    Err(e)
                        if matches!(
                            e.kind(),
                            ErrorKind::TableNotFound | ErrorKind::NamespaceNotFound
                        ) => {}
                    Err(_) => {
                        return Err(unavailable("verify the dynamic table before dropping it"));
                    }
                }
                writer
                    .objects
                    .drop_object(&o.id, o.revision, false, None)
                    .await?;
            }
        }
        Ok(())
    }
    async fn create_dynamic(
        &self,
        target: &TableReference,
        session: &lakespace_sql::plan::LakeSpaceSession,
        new: lakespace_sql::plan::dynamic::DynamicDefinition,
        if_absent: bool,
    ) -> LakeSpaceResult<()> {
        self.reserve_dynamic(target, session, new, if_absent).await
    }

    async fn create_table(
        &self,
        table: &TableReference,
        definition: &NewTable,
    ) -> LakeSpaceResult<Created> {
        let (writer, ident) = self.writer(table)?;
        not_reserved(writer, table).await?;
        let creation = creation(writer, &ident, ident.name(), definition)?;
        let object_id = crate::lineage::new_target("create_table").await?;
        match writer
            .catalog
            .create_table(ident.namespace(), creation)
            .await
        {
            Ok(created) => {
                record_created(
                    writer,
                    table,
                    &ident,
                    &created.metadata().uuid().to_string(),
                    definition,
                    object_id,
                )
                .await
            }
            Err(e) => Err(create_failed(table, &e)),
        }
    }

    async fn create_table_as(
        &self,
        table: &TableReference,
        definition: &NewTable,
        rows: SendableRecordBatchStream,
    ) -> LakeSpaceResult<(Created, u64)> {
        let (writer, ident) = self.writer(table)?;
        not_reserved(writer, table).await?;
        // The table is made and filled under a name of its own, and takes
        // its name only once it holds every row: under the name there is
        // the whole table or none.
        let staged = TableIdent::new(
            ident.namespace().clone(),
            format!(
                "{}_lakespace_creating_{}",
                ident.name(),
                uuid::Uuid::now_v7().simple()
            ),
        );
        let uuid = writer
            .catalog
            .create_table(
                ident.namespace(),
                creation(writer, &ident, staged.name(), definition)?,
            )
            .await
            .map_err(|e| create_failed(table, &e))?
            .metadata()
            .uuid()
            .to_string();
        let drop_staged = || async {
            if writer.catalog.drop_table(&staged).await.is_err() {
                log::warn!("table {table}: a table being created could not be removed");
            }
        };
        let filled = fill(writer, table, &staged, rows).await;
        let count = match filled {
            Ok(count) => count,
            Err(e) => {
                drop_staged().await;
                // The staged table is gone with whatever it held: the
                // statement created nothing, whatever its write's outcome.
                return Err(if e.code == ErrorCode::CommitOutcomeUnknown {
                    LakeSpaceError::new(
                        ErrorCode::CatalogConflict,
                        format!("table {table} was not created"),
                    )
                    .with_hint("run the statement again")
                } else {
                    e
                });
            }
        };
        let object_id = match crate::lineage::new_target("create_table_as_select").await {
            Ok(id) => id,
            Err(e) => {
                drop_staged().await;
                return Err(e);
            }
        };
        if let Err(e) = writer.catalog.rename_table(&staged, &ident).await {
            drop_staged().await;
            return Err(create_failed(table, &e));
        }
        let created = record_created(writer, table, &ident, &uuid, definition, object_id).await?;
        Ok((created, count))
    }

    async fn replace_table(
        &self,
        table: &TableReference,
        definition: &NewTable,
    ) -> LakeSpaceResult<Created> {
        let (writer, ident) = self.writer(table)?;
        let old = record(writer, table, &ident).await?;
        let old_location = match writer.catalog.load_table(&ident).await {
            Ok(t) => t
                .metadata_location()
                .map(str::to_owned)
                .ok_or_else(|| unavailable("give the table's metadata"))?,
            Err(_) => return Err(unavailable("load the table")),
        };
        // The new table is made under a name of its own first, then takes the
        // table's name once the record says it holds it.
        let staged = TableIdent::new(
            ident.namespace().clone(),
            format!(
                "{}_lakespace_replacing_{}",
                ident.name(),
                uuid::Uuid::now_v7().simple()
            ),
        );
        let created = writer
            .catalog
            .create_table(
                ident.namespace(),
                creation(writer, &ident, staged.name(), definition)?,
            )
            .await
            .map_err(|_| unavailable("create the table"))?;
        let new = NewObject {
            name: object_name(table),
            kind: NewKind::Table {
                table_uuid: created.metadata().uuid().to_string(),
            },
            owner_role: definition.owner_role.clone(),
            comment: definition.comment.clone(),
            retention_days: retention(definition.retention_days),
            created_at: None,
        };
        let drop_staged = || async {
            if writer.catalog.drop_table(&staged).await.is_err() {
                log::warn!("table {table}: a staged replacement could not be removed");
            }
        };
        // The record first: from here the name belongs to the new table and
        // the old one is dropped, with its metadata file for UNDROP.
        let object_id = match crate::lineage::new_target("replace_table").await {
            Ok(id) => id,
            Err(e) => {
                drop_staged().await;
                return Err(e);
            }
        };
        let (dropped, recorded) = match writer
            .objects
            .replace_table_with_id(&old.id, old.revision, Some(&old_location), &new, object_id)
            .await
        {
            Ok(pair) => pair,
            Err(e) => {
                drop_staged().await;
                return Err(e);
            }
        };
        let undo_record = || async {
            let undone = match writer
                .objects
                .drop_object(&recorded.id, recorded.revision, false, None)
                .await
            {
                Ok(_) => writer
                    .objects
                    .undrop(&dropped.id, dropped.revision, None)
                    .await
                    .map(|_| ()),
                Err(e) => Err(e),
            };
            if undone.is_err() {
                log::warn!(
                    "table {table}: the replace failed and its record could not be restored"
                );
            }
        };
        if writer.catalog.drop_table(&ident).await.is_err() {
            undo_record().await;
            drop_staged().await;
            return Err(unavailable("replace the table"));
        }
        if writer.catalog.rename_table(&staged, &ident).await.is_ok() {
            // The new table is a new object: its owner is granted like a
            // CREATE's. The old table's owner stays with its tombstone.
            return Ok(writer
                .grant_on_create(&recorded.id, definition.owner_role.as_deref())
                .await);
        }
        // Put the old table back under its name, then its record.
        if writer
            .catalog
            .register_table(&ident, old_location.clone())
            .await
            .is_ok()
        {
            undo_record().await;
            drop_staged().await;
        } else {
            log::warn!(
                "table {table}: the replace failed after the old table was dropped; \
                 restore it with UNDROP TABLE"
            );
        }
        Err(unavailable("replace the table"))
    }

    async fn alter_table(
        &self,
        table: &TableReference,
        change: &TableChange,
    ) -> LakeSpaceResult<()> {
        let (writer, ident) = self.writer(table)?;
        if let TableChange::SetProperties(PropertyChanges {
            comment,
            retention_days,
        }) = change
        {
            let current = record(writer, table, &ident).await?;
            let change = Change {
                comment: comment.clone(),
                retention_days: retention_days.map(retention),
                ..Change::default()
            };
            writer
                .objects
                .update(&current.id, current.revision, &change)
                .await?;
            return Ok(());
        }
        match writer.catalog.table_exists(&ident).await {
            Ok(true) => {}
            Ok(false) => return Err(not_found(table)),
            Err(_) => return Err(unavailable("load the table")),
        }
        let change = match change {
            TableChange::AddColumn(c) => {
                let ty = primitive(&c.data_type)?;
                let default = c
                    .default
                    .as_ref()
                    .map(|v| literal(&c.name, v, &ty))
                    .transpose()?;
                SchemaChange::AddColumn {
                    name: c.name.clone(),
                    ty,
                    doc: c.comment.clone(),
                    default,
                    declared: declared_type(&c.data_type)?,
                }
            }
            TableChange::DropColumn(name) => SchemaChange::DropColumn { name: name.clone() },
            TableChange::RenameColumn { from, to } => SchemaChange::RenameColumn {
                from: from.clone(),
                to: to.clone(),
            },
            TableChange::SetDataType { column, to } => SchemaChange::WidenColumn {
                name: column.clone(),
                to: primitive(to)?,
                declared: declared_type(to)?,
            },
            TableChange::DropNotNull(name) => SchemaChange::MakeOptional { name: name.clone() },
            TableChange::SetProperties(_) => unreachable!("handled above"),
        };
        let name = format!("{}.{}", ident.namespace().join("."), ident.name());
        alter_schema(&writer.coordinator, &name, &[change])
            .await
            .map(|_| ())
            .map_err(|e| {
                let text = e.to_string();
                match text.split_once(INVALID_ALTER) {
                    Some((_, why)) => {
                        let why = why.trim_start_matches(':').trim().to_owned();
                        let code = if why.starts_with("no column") {
                            ErrorCode::ColumnNotFound
                        } else if why.ends_with("already exists") {
                            ErrorCode::AmbiguousName
                        } else {
                            ErrorCode::FeatureUnsupported
                        };
                        LakeSpaceError::new(
                            code,
                            format!("table {table}: {}", why.replace('\'', "")),
                        )
                    }
                    None => unavailable("change the table"),
                }
            })
    }

    async fn drop_table(&self, table: &TableReference, cascade: bool) -> LakeSpaceResult<()> {
        let (writer, ident) = self.writer(table)?;
        let current = record(writer, table, &ident).await?;
        let location = match writer.catalog.load_table(&ident).await {
            Ok(t) => t.metadata_location().map(str::to_owned),
            Err(_) => return Err(unavailable("load the table")),
        };
        // The record keeps the last metadata file, for UNDROP, before the
        // catalog forgets the table. The files stay for the retention window.
        let dropped = writer
            .objects
            .drop_object(&current.id, current.revision, cascade, location.as_deref())
            .await?;
        // The table and, with CASCADE, the views dropped with it.
        let restore = || async {
            for o in &dropped {
                if writer
                    .objects
                    .undrop(&o.id, o.revision, None)
                    .await
                    .is_err()
                {
                    log::warn!(
                        "table {table}: the catalog refused the drop and the record of {} could not be restored",
                        o.name
                    );
                }
            }
        };
        match writer.catalog.drop_table(&ident).await {
            Ok(()) => Ok(()),
            Err(e)
                if matches!(
                    e.kind(),
                    ErrorKind::TableNotFound | ErrorKind::NamespaceNotFound
                ) =>
            {
                // Dropped meanwhile by another writer; the record stays dropped.
                Err(not_found(table))
            }
            Err(_) => {
                restore().await;
                Err(unavailable("drop the table"))
            }
        }
    }

    async fn undrop_table(
        &self,
        table: &TableReference,
        target: &TableReference,
    ) -> LakeSpaceResult<()> {
        let (writer, _) = self.writer(table)?;
        let (_, target_ident) = self.writer(target)?;
        let gone = || {
            LakeSpaceError::new(
                ErrorCode::ObjectNotFound,
                format!("no dropped table {table} can be restored"),
            )
            .with_hint("a table can be restored only within its RETENTION after DROP TABLE")
        };
        let Some(last) = writer
            .objects
            .dropped(&object_name(table))
            .await?
            .into_iter()
            .find(|o| o.kind == Kind::Table)
        else {
            return Err(gone());
        };
        let (Some(dropped_at), Some(location), Some(uuid)) = (
            last.dropped_at,
            last.metadata_location.clone(),
            last.table_uuid.clone(),
        ) else {
            return Err(gone());
        };
        // A table without its own RETENTION keeps its schema's.
        let retention = match last.retention_days {
            Some(d) => Some(d),
            None => match (table.catalog(), table.schema()) {
                (Some(d), Some(s)) => writer
                    .objects
                    .schema(d, s)
                    .await?
                    .and_then(|s| s.retention_days),
                _ => None,
            },
        };
        let days = retention.map_or(DEFAULT_RETENTION_DAYS, |d| d.max(0) as u64);
        let until = dropped_at + std::time::Duration::from_secs(days * 86_400);
        if std::time::SystemTime::now() >= until {
            return Err(gone());
        }
        let taken = || {
            LakeSpaceError::new(
                ErrorCode::ObjectExists,
                format!("table {target} already exists"),
            )
            .with_hint("restore it under another name with UNDROP TABLE ... RENAME TO")
        };
        match writer.catalog.table_exists(&target_ident).await {
            Ok(false) => {}
            Ok(true) => return Err(taken()),
            Err(_) => return Err(unavailable("load the table")),
        }
        // The record first: it holds the name, so a concurrent CREATE of it
        // fails on the record rather than racing the registration.
        let rename = (target.table() != table.table()).then_some(target.table());
        let restored = match writer.objects.undrop(&last.id, last.revision, rename).await {
            Err(e) if e.code == ErrorCode::ObjectExists => return Err(taken()),
            other => other?,
        };
        let redrop = || async {
            if writer
                .objects
                .drop_object(&restored.id, restored.revision, false, Some(&location))
                .await
                .is_err()
            {
                log::warn!(
                    "table {target}: the catalog refused the restore and its record could not be marked dropped again"
                );
            }
        };
        match writer
            .catalog
            .register_table(&target_ident, location.clone())
            .await
        {
            Ok(t) if t.metadata().uuid().to_string() == uuid => Ok(()),
            Ok(_) => {
                // Not the table that was dropped: take it out again.
                let _ = writer.catalog.drop_table(&target_ident).await;
                redrop().await;
                Err(gone())
            }
            Err(e) => {
                redrop().await;
                Err(match e.kind() {
                    ErrorKind::TableAlreadyExists => taken(),
                    _ => unavailable("restore the table"),
                })
            }
        }
    }

    async fn object_ids(&self, objects: &[TableReference]) -> LakeSpaceResult<Vec<String>> {
        let mut ids = vec![];
        for o in objects {
            let (writer, ident) = self.writer(o)?;
            match writer.objects.get(&object_name(o)).await? {
                Some(v) if v.kind == Kind::View => ids.push(v.id),
                _ => ids.push(record(writer, o, &ident).await?.id),
            }
        }
        Ok(ids)
    }

    async fn create_view(&self, view: &TableReference, new: &NewView) -> LakeSpaceResult<()> {
        let (writer, ident) = self.writer(view)?;
        // A table of the same name, recorded or not, holds the name.
        match writer.catalog.table_exists(&ident).await {
            Ok(false) => {}
            Ok(true) => {
                return Err(LakeSpaceError::new(
                    ErrorCode::ObjectExists,
                    format!("{view} already exists"),
                ));
            }
            Err(_) => return Err(unavailable("load the table")),
        }
        let columns = serde_json::Value::Array(
            new.columns
                .iter()
                .map(|c| serde_json::json!({"name": c.name, "type": c.data_type}))
                .collect(),
        );
        for source_id in &new.sources {
            crate::lineage::read(crate::lineage::Endpoint::engine(source_id));
        }
        let object_id = crate::lineage::new_target("create_view").await?;
        let recorded = writer
            .objects
            .create_with_id(
                &NewObject {
                    name: object_name(view),
                    kind: NewKind::View {
                        definition: new.definition.clone(),
                        columns,
                        sources: new.sources.clone(),
                    },
                    owner_role: new.owner_role.clone(),
                    comment: new.comment.clone(),
                    retention_days: None,
                    created_at: None,
                },
                object_id,
            )
            .await?;
        // As for a table: the creating role owns the view at once, so it can
        // see and read it. A failed grant leaves it to the reconciler.
        writer
            .grant_on_create(&recorded.id, recorded.owner_role.as_deref())
            .await;
        Ok(())
    }

    async fn replace_view(&self, view: &TableReference, new: &NewView) -> LakeSpaceResult<()> {
        let (writer, _) = self.writer(view)?;
        let current = writer
            .objects
            .get(&object_name(view))
            .await?
            .filter(|o| o.kind == Kind::View)
            .ok_or_else(|| {
                LakeSpaceError::new(
                    ErrorCode::ObjectNotFound,
                    format!("view {view} does not exist"),
                )
            })?;
        let columns = serde_json::Value::Array(
            new.columns
                .iter()
                .map(|c| serde_json::json!({"name": c.name, "type": c.data_type}))
                .collect(),
        );
        for id in &new.sources {
            crate::lineage::read(crate::lineage::Endpoint::engine(id));
        }
        crate::lineage::bind(&current.id, "create_view").await?;
        writer
            .objects
            .replace_view(
                &current.id,
                current.revision,
                &new.definition,
                &columns,
                &new.sources,
                new.comment.as_deref(),
            )
            .await
            .map(|_| ())
    }

    async fn view(&self, name: &TableReference) -> LakeSpaceResult<Option<ViewDefinition>> {
        let (Some(database), Some(_)) = (name.catalog(), name.schema()) else {
            return Ok(None);
        };
        let Some(writer) = self.sources.get(database).and_then(|s| s.writer.as_ref()) else {
            return Ok(None);
        };
        let Some(v) = writer.objects.get(&object_name(name)).await? else {
            return Ok(None);
        };
        if v.kind != Kind::View {
            return Ok(None);
        }
        crate::lineage::read(crate::lineage::Endpoint::engine(&v.id));
        let columns = v
            .columns
            .as_ref()
            .and_then(|c| c.as_array())
            .map(|cs| {
                cs.iter()
                    .filter_map(|c| {
                        Some(ViewColumn {
                            name: c.get("name")?.as_str()?.to_owned(),
                            data_type: c.get("type")?.as_str()?.to_owned(),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        let sources = writer
            .objects
            .sources(&v.id)
            .await?
            .into_iter()
            .filter(|s| s.dropped_at.is_none())
            .map(|s| {
                let n = s.name;
                (s.id, TableReference::full(n.database, n.schema, n.name))
            })
            .collect();
        Ok(Some(ViewDefinition {
            id: v.id,
            definition: v.definition.unwrap_or_default(),
            columns,
            sources,
            invalid_reason: v.invalid_reason,
        }))
    }

    async fn drop_view(&self, view: &TableReference, cascade: bool) -> LakeSpaceResult<()> {
        let (writer, _) = self.writer(view)?;
        match writer.objects.get(&object_name(view)).await? {
            Some(v) if v.kind == Kind::View => writer
                .objects
                .drop_object(&v.id, v.revision, cascade, None)
                .await
                .map(|_| ()),
            _ => Err(LakeSpaceError::new(
                ErrorCode::ObjectNotFound,
                format!("view {view} does not exist"),
            )),
        }
    }

    async fn invalidate_view(&self, id: &str, reason: &str) -> LakeSpaceResult<()> {
        for source in self.sources.values() {
            let Some(writer) = &source.writer else {
                continue;
            };
            if let Some(v) = writer.objects.by_id(id).await?
                && v.kind == Kind::View
                && v.invalid_reason.is_none()
            {
                let change = Change {
                    invalid_reason: Some(Some(reason.to_owned())),
                    ..Change::default()
                };
                writer.objects.update(&v.id, v.revision, &change).await?;
                return Ok(());
            }
        }
        Ok(())
    }

    async fn create_schema(
        &self,
        database: &str,
        schema: &str,
        new: &NewSchema,
    ) -> LakeSpaceResult<Created> {
        let writer = self.database_writer(database)?;
        let ns = NamespaceIdent::new(schema.to_owned());
        let exists = || {
            LakeSpaceError::new(
                ErrorCode::ObjectExists,
                format!("schema {database}.{schema} already exists"),
            )
        };
        match writer.catalog.namespace_exists(&ns).await {
            Ok(false) => {}
            Ok(true) => {
                // The namespace is in the catalog (made outside LakeSpace, or
                // by another database on the same catalog) but this database
                // has no record of it: record it, with no owner, so a grant on
                // the schema names an object.
                if writer.objects.schema(database, schema).await?.is_none() {
                    let record = NewObject {
                        name: lakespace_objects::ObjectName::new(database, schema, schema),
                        kind: NewKind::Schema,
                        owner_role: None,
                        comment: None,
                        retention_days: None,
                        created_at: None,
                    };
                    match writer.objects.create(&record).await {
                        Ok(_) => {}
                        // Recorded at the same time by another statement.
                        Err(e) if e.code == ErrorCode::ObjectExists => {}
                        Err(e) => return Err(e),
                    }
                }
                return Err(exists());
            }
            Err(_) => return Err(unavailable("read the schema")),
        }
        let mut properties = HashMap::new();
        if let Some(owner) = &new.owner_role {
            properties.insert(OWNER_PROPERTY.to_owned(), owner.clone());
        }
        if let Some(comment) = &new.comment {
            properties.insert(COMMENT_PROPERTY.to_owned(), comment.clone());
        }
        if let Some(days) = new.retention_days {
            properties.insert(RETENTION_PROPERTY.to_owned(), days.to_string());
        }
        match writer.catalog.create_namespace(&ns, properties).await {
            Ok(_) => {}
            Err(e) if e.kind() == ErrorKind::NamespaceAlreadyExists => return Err(exists()),
            Err(_) => return Err(unavailable("create the schema")),
        }
        let record = NewObject {
            name: lakespace_objects::ObjectName::new(database, schema, schema),
            kind: NewKind::Schema,
            owner_role: new.owner_role.clone(),
            comment: new.comment.clone(),
            retention_days: new.retention_days.map(|d| d as i32),
            created_at: None,
        };
        let recorded = match writer.objects.create(&record).await {
            // A record left by a schema dropped outside LakeSpace: retire it.
            Err(e) if e.code == ErrorCode::ObjectExists => {
                match writer.objects.schema(database, schema).await {
                    Ok(Some(stale)) => {
                        match writer
                            .objects
                            .drop_schema(
                                database,
                                schema,
                                Some((&stale.id, stale.revision)),
                                false,
                                &HashMap::new(),
                            )
                            .await
                        {
                            Ok(_) => writer.objects.create(&record).await,
                            Err(e) => Err(e),
                        }
                    }
                    Ok(None) => Err(e),
                    Err(e) => Err(e),
                }
            }
            other => other,
        };
        let recorded = match recorded {
            Ok(recorded) => recorded,
            Err(e) => {
                // The schema is not kept without its record.
                if writer.catalog.drop_namespace(&ns).await.is_err() {
                    log::warn!(
                        "schema {database}.{schema}: it could not be recorded and could not be removed"
                    );
                }
                return Err(e);
            }
        };
        Ok(writer
            .grant_on_create(&recorded.id, new.owner_role.as_deref())
            .await)
    }

    async fn drop_schema(
        &self,
        database: &str,
        schema: &str,
        cascade: bool,
    ) -> LakeSpaceResult<()> {
        let writer = self.database_writer(database)?;
        let ns = NamespaceIdent::new(schema.to_owned());
        let missing = || {
            LakeSpaceError::new(
                ErrorCode::ObjectNotFound,
                format!("schema {database}.{schema} does not exist"),
            )
        };
        match writer.catalog.namespace_exists(&ns).await {
            Ok(true) => {}
            Ok(false) => return Err(missing()),
            Err(_) => return Err(unavailable("read the schema")),
        }
        let idents = match writer.catalog.list_tables(&ns).await {
            Ok(t) => t,
            Err(e) if e.kind() == ErrorKind::NamespaceNotFound => return Err(missing()),
            Err(_) => return Err(unavailable("list the schema's tables")),
        };
        // Every table, recorded (adopted when LakeSpace did not make it), with
        // its last metadata file for UNDROP.
        let mut locations = HashMap::new();
        let mut tables = vec![];
        for ident in idents {
            let table = TableReference::full(database, schema, ident.name());
            let current = record(writer, &table, &ident).await?;
            let location = match writer.catalog.load_table(&ident).await {
                Ok(t) => t.metadata_location().map(str::to_owned),
                Err(_) => return Err(unavailable("load the table")),
            };
            locations.insert(current.id.clone(), location);
            tables.push((current.id, ident));
        }
        let record_of = writer.objects.schema(database, schema).await?;
        let dropped = writer
            .objects
            .drop_schema(
                database,
                schema,
                record_of.as_ref().map(|r| (r.id.as_str(), r.revision)),
                cascade,
                &locations,
            )
            .await?;
        // Then the catalog: each table (its files stay for the retention
        // window), then the namespace. What the catalog refuses keeps its
        // record.
        let mut gone: Vec<String> = vec![];
        let mut failed = false;
        for (id, ident) in &tables {
            match writer.catalog.drop_table(ident).await {
                Ok(()) => gone.push(id.clone()),
                Err(e) if e.kind() == ErrorKind::TableNotFound => gone.push(id.clone()),
                Err(_) => {
                    failed = true;
                    break;
                }
            }
        }
        if !failed && writer.catalog.drop_namespace(&ns).await.is_ok() {
            return Ok(());
        }
        restore_after_schema_drop(writer, &dropped, &gone).await;
        Err(unavailable("drop the schema"))
    }

    async fn database_contents(&self, database: &str) -> LakeSpaceResult<Vec<String>> {
        let writer = self.database_writer(database)?;
        // Every live record but the schemas', of every kind.
        let mut held: std::collections::BTreeSet<String> = writer
            .objects
            .list(database, None)
            .await?
            .into_iter()
            .filter(|o| o.kind != Kind::Schema)
            .map(|o| o.name.to_string())
            .collect();
        // And the tables the catalog holds without a record.
        let namespaces = writer
            .catalog
            .list_namespaces(None)
            .await
            .map_err(|_| unavailable("list the database's schemas"))?;
        for ns in namespaces {
            let tables = match writer.catalog.list_tables(&ns).await {
                Ok(t) => t,
                Err(e) if e.kind() == ErrorKind::NamespaceNotFound => continue,
                Err(_) => return Err(unavailable("list the schema's tables")),
            };
            for ident in tables {
                held.insert(format!(
                    "{database}.{}.{}",
                    ident.namespace().join("."),
                    ident.name()
                ));
            }
        }
        Ok(held.into_iter().collect())
    }

    async fn objects(&self, database: &str) -> LakeSpaceResult<Vec<ObjectInfo>> {
        let Some(writer) = self.sources.get(database).and_then(|s| s.writer.as_ref()) else {
            return Ok(vec![]);
        };
        Ok(writer
            .objects
            .list(database, None)
            .await?
            .into_iter()
            .filter_map(|o| {
                let kind = match o.kind {
                    Kind::Table => RecordKind::Table,
                    Kind::View => RecordKind::View,
                    Kind::Schema => RecordKind::Schema,
                    Kind::Stream => RecordKind::Stream,
                    Kind::Task => RecordKind::Task,
                    Kind::DynamicTable => RecordKind::DynamicTable,
                    // Listed by SHOW STAGES, SHOW PIPES and SHOW USER
                    // FUNCTIONS, never as a table.
                    Kind::Stage | Kind::Pipe | Kind::Function => return None,
                };
                Some(ObjectInfo {
                    kind,
                    schema: o.name.schema,
                    name: o.name.name,
                    owner_role: o.owner_role,
                    created_at: Some(o.created_at),
                    comment: o.comment,
                })
            })
            .collect())
    }

    async fn create_stream(
        &self,
        stream: &TableReference,
        new: &NewStream,
        replace: bool,
    ) -> LakeSpaceResult<()> {
        let (writer, _) = self.writer(stream)?;
        let (_, source_ident) = self.writer(&new.source)?;
        let source_table = format!(
            "{}.{}",
            source_ident.namespace().join("."),
            source_ident.name()
        );
        let loaded = match writer.catalog.load_table(&source_ident).await {
            Ok(t) => t,
            Err(e)
                if matches!(
                    e.kind(),
                    ErrorKind::TableNotFound | ErrorKind::NamespaceNotFound
                ) =>
            {
                return Err(not_found(&new.source));
            }
            Err(_) => return Err(unavailable("load the table")),
        };
        // From now on every LakeSpace commit to the source publishes its
        // changes. The property is set under the table's commit gate, so
        // no commit that started without it lands after it.
        let loaded = if changes::tracked(loaded.metadata()) {
            loaded
        } else {
            set_properties(
                &writer.coordinator,
                &source_table,
                &BTreeMap::from([(changes::CHANGE_TRACKING.to_owned(), "true".to_owned())]),
            )
            .await
            .map_err(|_| unavailable("turn on change tracking of the source table"))?;
            writer
                .catalog
                .load_table(&source_ident)
                .await
                .map_err(|_| unavailable("load the table"))?
        };
        let md = loaded.metadata();
        let offset = match new.at {
            Some(point) => Some(snapshot_at(md, point, false)?),
            None => md.current_snapshot_id(),
        };
        let source = record(writer, &new.source, &source_ident).await?;
        let object = NewObject {
            name: object_name(stream),
            kind: NewKind::Stream(lakespace_objects::NewStream {
                source_id: source.id.clone(),
                source_table_uuid: md.uuid().to_string(),
                mode: match new.mode {
                    StreamMode::All => lakespace_objects::StreamMode::All,
                    StreamMode::AppendOnly => lakespace_objects::StreamMode::AppendOnly,
                },
                initial_rows: new.initial_rows,
                offset_snapshot_id: offset,
            }),
            owner_role: new.owner_role.clone(),
            comment: new.comment.clone(),
            retention_days: None,
            created_at: None,
        };
        let existing = match writer.objects.get(&object_name(stream)).await? {
            Some(o) if o.kind == Kind::Stream && replace => Some(o),
            Some(_) => {
                return Err(LakeSpaceError::new(
                    ErrorCode::ObjectExists,
                    format!("{stream} already exists"),
                ));
            }
            None => None,
        };
        // A table of the same name, recorded or not, holds the name.
        let (_, ident) = self.writer(stream)?;
        if writer.catalog.table_exists(&ident).await.unwrap_or(false) {
            return Err(LakeSpaceError::new(
                ErrorCode::ObjectExists,
                format!("{stream} already exists"),
            ));
        }
        let created = match existing {
            Some(old) => {
                writer
                    .objects
                    .replace_stream(&old.id, old.revision, &object)
                    .await?
            }
            None => writer.objects.create(&object).await?,
        };
        // A concurrent expiry may have removed the starting snapshot before
        // the offset protected it: then the stream is never created stale.
        if let Some(offset) = offset {
            let held = writer
                .catalog
                .load_table(&source_ident)
                .await
                .map(|t| t.metadata().snapshot_by_id(offset).is_some())
                .unwrap_or(true);
            if !held {
                let _ = writer
                    .objects
                    .drop_object(&created.id, created.revision, false, None)
                    .await;
                return Err(LakeSpaceError::new(
                    ErrorCode::SnapshotExpired,
                    format!("the starting snapshot of stream {stream} expired meanwhile"),
                )
                .with_hint("create the stream at a later point"));
            }
        }
        // The creating role owns the stream in the policy store, as with
        // every other object; a replaced stream keeps its owner.
        writer
            .grant_on_create(&created.id, created.owner_role.as_deref())
            .await;
        Ok(())
    }

    async fn create_task(
        &self,
        task: &TableReference,
        new: &lakespace_sql::plan::tasks::NewTask,
        replace: Option<&str>,
    ) -> LakeSpaceResult<()> {
        let (writer, ident) = self.writer(task)?;
        if !writer
            .catalog
            .namespace_exists(ident.namespace())
            .await
            .map_err(|_| unavailable("read the schema"))?
        {
            return Err(not_found(task));
        }
        if writer
            .catalog
            .table_exists(&ident)
            .await
            .map_err(|_| unavailable("check the task name"))?
        {
            return Err(LakeSpaceError::new(
                ErrorCode::ObjectExists,
                format!("{task} already exists"),
            ));
        }
        let object = NewObject {
            name: object_name(task),
            kind: NewKind::Task(Box::new(new.clone())),
            owner_role: Some(new.run_role.clone()),
            comment: new.comment.clone(),
            retention_days: None,
            created_at: None,
        };
        let recorded = match replace {
            Some(id) => {
                let old = self.bound_task(task, id).await?;
                writer.objects.replace_task(&old, new).await?
            }
            None => writer.objects.create(&object).await?,
        };
        writer
            .grant_on_create(&recorded.id, recorded.owner_role.as_deref())
            .await;
        Ok(())
    }

    async fn task_status(
        &self,
        database: &str,
        task: Option<&TableReference>,
        kind: lakespace_sql::plan::tasks::TaskKind,
    ) -> LakeSpaceResult<Vec<lakespace_sql::plan::tasks::TaskStatus>> {
        match self.sources.get(database).and_then(|s| s.writer.as_ref()) {
            Some(w) => {
                w.objects
                    .task_status(database, task.map(object_name).as_ref(), kind)
                    .await
            }
            None => Ok(vec![]),
        }
    }

    async fn task_runs(
        &self,
        database: &str,
        tasks: &[String],
        kind: lakespace_sql::plan::tasks::TaskKind,
        limit: usize,
    ) -> LakeSpaceResult<Vec<lakespace_sql::plan::tasks::TaskRun>> {
        match self.sources.get(database).and_then(|s| s.writer.as_ref()) {
            Some(w) => w.objects.task_runs(database, tasks, kind, limit).await,
            None => Ok(vec![]),
        }
    }

    async fn loads(
        &self,
        database: &str,
        scope: lakespace_sql::plan::loads::LoadScope<'_>,
        limit: usize,
    ) -> LakeSpaceResult<Vec<lakespace_sql::plan::loads::LoadRecord>> {
        match self.sources.get(database).and_then(|s| s.writer.as_ref()) {
            Some(w) => w.objects.loads(database, scope, limit).await,
            None => Ok(vec![]),
        }
    }

    async fn alter_task(
        &self,
        task: &TableReference,
        id: &str,
        change: &lakespace_sql::plan::tasks::TaskChange,
    ) -> LakeSpaceResult<()> {
        let (writer, _) = self.writer(task)?;
        writer
            .objects
            .alter_task(&self.bound_task(task, id).await?, change)
            .await
    }

    async fn drop_task(&self, task: &TableReference, id: &str) -> LakeSpaceResult<()> {
        let (writer, _) = self.writer(task)?;
        writer
            .objects
            .drop_task(&self.bound_task(task, id).await?)
            .await
    }

    async fn execute_task(
        &self,
        task: &TableReference,
        id: &str,
        request: &lakespace_sql::plan::tasks::ManualRun,
    ) -> LakeSpaceResult<String> {
        let (writer, _) = self.writer(task)?;
        writer
            .objects
            .execute_task(&self.bound_task(task, id).await?, request)
            .await
    }

    async fn stream(&self, name: &TableReference) -> LakeSpaceResult<Option<StreamDefinition>> {
        let (Some(database), Some(_)) = (name.catalog(), name.schema()) else {
            return Ok(None);
        };
        let Some(writer) = self.sources.get(database).and_then(|s| s.writer.as_ref()) else {
            return Ok(None);
        };
        let Some(o) = writer.objects.get(&object_name(name)).await? else {
            return Ok(None);
        };
        if o.kind != Kind::Stream {
            return Ok(None);
        }
        let Some(s) = writer.objects.stream(&o.id).await? else {
            return Ok(None);
        };
        Ok(Some(definition(writer, name.clone(), &s).await?))
    }

    async fn stream_rows(&self, stream: &StreamDefinition) -> LakeSpaceResult<StreamRows> {
        let Some(source) = &stream.source else {
            return Err(stream_stale(&stream.name, "its source table was dropped"));
        };
        let database = source.catalog().unwrap_or_default();
        let reader = self
            .sources
            .get(database)
            .ok_or_else(|| not_found(source))?;
        let Some(writer) = reader.writer.as_ref() else {
            return Err(not_found(source));
        };
        let record = writer
            .objects
            .stream(&stream.id)
            .await?
            .ok_or_else(|| stream_stale(&stream.name, "it was dropped"))?;
        let (_, ident) = self.writer(source)?;
        let table = reader.load_for_read(&ident).await?;
        if table.metadata().uuid().to_string() != record.source_table_uuid {
            return Err(stream_stale(
                &stream.name,
                "its source table was replaced by another table",
            ));
        }
        let mode = match stream.mode {
            StreamMode::All => changes::ChangeMode::All,
            StreamMode::AppendOnly => changes::ChangeMode::AppendOnly,
        };
        // The range is fixed here: a consuming statement moves the offset
        // to `through`, whatever commits after this read.
        let through = table.metadata().current_snapshot_id().or(stream.offset);
        let events = changes::read_changes(&table, stream.offset, through, mode)
            .await
            .map_err(|e| change_error(&stream.name, &e))?;
        let mut batches = vec![];
        if stream.initial_rows
            && let Some(offset) = stream.offset
        {
            batches.extend(
                reader
                    .initial_rows(&table, &ident, offset, &events.schema())
                    .await?,
            );
        }
        let schema = events.schema();
        batches.push(events);
        let table = datafusion::datasource::MemTable::try_new(schema, vec![batches])
            .map_err(engine_error)?;
        Ok(StreamRows {
            rows: Arc::new(table),
            through,
        })
    }

    async fn stream_status(
        &self,
        database: &str,
        name: Option<&TableReference>,
    ) -> LakeSpaceResult<Vec<StreamStatus>> {
        let Some(reader) = self.sources.get(database) else {
            return Ok(vec![]);
        };
        let Some(writer) = reader.writer.as_ref() else {
            return Ok(vec![]);
        };
        let streams = match name {
            Some(n) => match writer.objects.get(&object_name(n)).await? {
                Some(o) if o.kind == Kind::Stream => {
                    writer.objects.stream(&o.id).await?.into_iter().collect()
                }
                _ => vec![],
            },
            None => writer.objects.streams_of(database).await?,
        };
        let mut out = vec![];
        for s in streams {
            let o = &s.object;
            let full = TableReference::full(
                o.name.database.as_str(),
                o.name.schema.as_str(),
                o.name.name.as_str(),
            );
            let def = definition(writer, full.clone(), &s).await?;
            let mut status = StreamStatus {
                name: full,
                source: def.source.clone(),
                mode: def.mode,
                initial_rows: def.initial_rows,
                offset: def.offset,
                state: "ACTIVE".into(),
                reason: None,
                current_snapshot: None,
                pending_commits: None,
                owner_role: o.owner_role.clone(),
                created_at: Some(o.created_at),
                comment: o.comment.clone(),
            };
            match &def.source {
                None => {
                    status.state = "BROKEN_SOURCE".into();
                    status.reason = Some("the source table was dropped".into());
                }
                Some(source) => {
                    let (_, ident) = self.writer(source)?;
                    match writer.catalog.load_table(&ident).await {
                        Ok(t) if t.metadata().uuid().to_string() == s.source_table_uuid => {
                            let md = t.metadata();
                            status.current_snapshot = md.current_snapshot_id();
                            match changes::pending_commits(md, def.offset) {
                                Ok(n) => status.pending_commits = Some(n as i64),
                                Err(e) => {
                                    let text = e.to_string();
                                    status.state = if text.contains(changes::STREAM_STALE) {
                                        "STALE".into()
                                    } else {
                                        "BROKEN_SOURCE".into()
                                    };
                                    status.reason = Some(event_reason(&text));
                                }
                            }
                        }
                        Ok(_) => {
                            status.state = "BROKEN_SOURCE".into();
                            status.reason =
                                Some("the source table was replaced by another table".into());
                        }
                        Err(_) => return Err(unavailable("load the table")),
                    }
                }
            }
            out.push(status);
        }
        Ok(out)
    }

    async fn drop_stream(&self, stream: &TableReference) -> LakeSpaceResult<()> {
        let (writer, _) = self.writer(stream)?;
        match writer.objects.get(&object_name(stream)).await? {
            Some(o) if o.kind == Kind::Stream => writer
                .objects
                .drop_object(&o.id, o.revision, false, None)
                .await
                .map(|_| ()),
            _ => Err(LakeSpaceError::new(
                ErrorCode::ObjectNotFound,
                format!("stream {stream} does not exist"),
            )),
        }
    }

    async fn comment_stream(
        &self,
        stream: &TableReference,
        comment: Option<String>,
    ) -> LakeSpaceResult<()> {
        let (writer, _) = self.writer(stream)?;
        match writer.objects.get(&object_name(stream)).await? {
            Some(o) if o.kind == Kind::Stream => writer
                .objects
                .update(
                    &o.id,
                    o.revision,
                    &Change {
                        comment: Some(comment),
                        ..Change::default()
                    },
                )
                .await
                .map(|_| ()),
            _ => Err(LakeSpaceError::new(
                ErrorCode::ObjectNotFound,
                format!("stream {stream} does not exist"),
            )),
        }
    }
}

fn stream_stale(stream: &TableReference, why: &str) -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::StreamStale,
        format!("stream {stream} is stale: {why}"),
    )
    .with_hint("create the stream again; it is never reset silently")
}

/// The part of a change-reader error after its marker: what is missing, in
/// snapshot terms, never a storage location.
fn event_reason(text: &str) -> String {
    for marker in [changes::STREAM_STALE, changes::BROKEN_SOURCE] {
        if let Some((_, rest)) = text.split_once(&format!("{marker}: ")) {
            return rest
                .split(" s3://")
                .next()
                .unwrap_or(rest)
                .trim()
                .to_owned();
        }
    }
    "its change history cannot be read".to_owned()
}

/// A change-reader error as LakeSpace reports it: `LAKESPACE_STREAM_STALE` when the
/// history is gone or cannot be verified, unavailable otherwise.
fn change_error(stream: &TableReference, e: &iceberg::Error) -> LakeSpaceError {
    let text = e.to_string();
    if text.contains(changes::STREAM_STALE) {
        stream_stale(
            stream,
            &format!("history after its offset expired ({})", event_reason(&text)),
        )
    } else if text.contains(changes::BROKEN_SOURCE) {
        stream_stale(
            stream,
            &format!(
                "its source's changes cannot be verified ({})",
                event_reason(&text)
            ),
        )
    } else {
        unavailable("read the stream's changes")
    }
}

/// A change range the table's history cannot serve: expired history is
/// `LAKESPACE_SNAPSHOT_EXPIRED`; changes it cannot verify (commits before change
/// tracking, or another engine's rewrite) are refused, never skipped.
fn changes_failed(table: &str, e: &iceberg::Error) -> LakeSpaceError {
    let text = e.to_string();
    if text.contains(changes::STREAM_STALE) {
        LakeSpaceError::new(
            ErrorCode::SnapshotExpired,
            format!(
                "the history of table {table} in that range expired ({})",
                event_reason(&text)
            ),
        )
        .with_hint("read changes from a later point, within the table's retention")
    } else if text.contains(changes::BROKEN_SOURCE) {
        LakeSpaceError::new(
            ErrorCode::FeatureUnsupported,
            format!(
                "the changes of table {table} in that range cannot be verified ({})",
                event_reason(&text)
            ),
        )
        .with_hint("read changes from a point after change tracking began")
    } else {
        unavailable("read the table's changes")
    }
}

/// What reading the stream `s` needs: its source's current name while the
/// source is the live table it was created on.
async fn definition(
    writer: &Writer,
    name: TableReference,
    s: &lakespace_objects::Stream,
) -> LakeSpaceResult<StreamDefinition> {
    let source = match &s.source_id {
        Some(id) => writer.objects.by_id(id).await?.filter(|o| {
            o.dropped_at.is_none()
                && o.kind == Kind::Table
                && o.table_uuid.as_deref() == Some(s.source_table_uuid.as_str())
        }),
        None => None,
    }
    .map(|o| TableReference::full(o.name.database, o.name.schema, o.name.name));
    Ok(StreamDefinition {
        id: s.object.id.clone(),
        name,
        source,
        mode: match s.mode {
            lakespace_objects::StreamMode::All => StreamMode::All,
            lakespace_objects::StreamMode::AppendOnly => StreamMode::AppendOnly,
        },
        initial_rows: s.initial_rows,
        offset: s.offset_snapshot_id,
        revision: s.revision,
    })
}

impl IcebergSource {
    /// The table `ident` as the reader principal reads it.
    async fn load_for_read(&self, ident: &TableIdent) -> LakeSpaceResult<iceberg::table::Table> {
        let loaded = match self.catalog.load_table(ident).await {
            Ok(t) => t,
            Err(e)
                if matches!(
                    e.kind(),
                    ErrorKind::TableNotFound | ErrorKind::NamespaceNotFound
                ) =>
            {
                return Err(LakeSpaceError::new(
                    ErrorCode::ObjectNotFound,
                    format!("table {ident} does not exist"),
                ));
            }
            Err(_) => return Err(unavailable("load the table")),
        };
        let io = self
            .profiles
            .table_io(&self.profile, &ident.to_string())
            .await
            .map_err(|_| unavailable("read the table"))?;
        let location = loaded
            .metadata_location()
            .ok_or_else(|| unavailable("give the table's metadata"))?
            .to_owned();
        iceberg::table::Table::builder()
            .identifier(ident.clone())
            .metadata(loaded.metadata_ref())
            .metadata_location(location)
            .file_io(io)
            .runtime(iceberg::Runtime::try_current().map_err(|_| unavailable("read the table"))?)
            .build()
            .map_err(|_| unavailable("read the table"))
    }

    /// The rows of snapshot `offset`, under the table's current schema, as
    /// insert events of `events`' shape: what `INITIAL_ROWS = TRUE` returns
    /// first.
    async fn initial_rows(
        &self,
        table: &iceberg::table::Table,
        ident: &TableIdent,
        offset: i64,
        events: &arrow::datatypes::SchemaRef,
    ) -> LakeSpaceResult<Vec<RecordBatch>> {
        use arrow::array::{ArrayRef, BooleanArray, Int64Array, StringArray, new_null_array};
        let md = table.metadata();
        let sequence = md
            .snapshot_by_id(offset)
            .map(|s| s.sequence_number())
            .ok_or_else(|| {
                stream_stale(
                    &TableReference::bare(ident.to_string()),
                    "its starting snapshot expired",
                )
            })?;
        let location = table
            .metadata_location()
            .ok_or_else(|| unavailable("give the table's metadata"))?;
        let v3 = md.format_version() >= iceberg::spec::FormatVersion::V3;
        let provider = self
            .bind_at(
                &ident.to_string(),
                location,
                &BindOptions {
                    snapshot_id: Some(offset),
                    schema: lakespace_iceberg::planner::ReadSchema::Current,
                    row_lineage: v3,
                    ..BindOptions::default()
                },
            )
            .await
            .map_err(engine_error)?;
        // The read resolves storage through this source's profiles.
        let ctx = datafusion::prelude::SessionContext::new_with_config(
            datafusion::prelude::SessionConfig::new().with_extension(self.profiles.clone()),
        );
        let rows = ctx
            .read_table(Arc::new(provider))
            .map_err(engine_error)?
            .collect()
            .await
            .map_err(engine_error)?;
        let table_fields = events.fields().len() - 4;
        let mut out = vec![];
        for b in rows {
            let n = b.num_rows();
            let mut cols: Vec<ArrayRef> = events.fields()[..table_fields]
                .iter()
                .map(|f| {
                    b.column_by_name(f.name())
                        .cloned()
                        .unwrap_or_else(|| new_null_array(f.data_type(), n))
                })
                .collect();
            cols.push(Arc::new(StringArray::from(vec![changes::INSERT; n])));
            cols.push(Arc::new(BooleanArray::from(vec![false; n])));
            cols.push(match b.column_by_name("_row_id") {
                Some(c) => arrow::compute::cast(c, &arrow::datatypes::DataType::Int64)
                    .map_err(|e| engine_error(e.into()))?,
                None => Arc::new(Int64Array::new_null(n)),
            });
            cols.push(Arc::new(Int64Array::from(vec![sequence; n])));
            out.push(
                RecordBatch::try_new(events.clone(), cols).map_err(|e| engine_error(e.into()))?,
            );
        }
        Ok(out)
    }
}

/// Rows an `INSERT` buffers before it writes them as data files.
const INSERT_BUFFER_BYTES: usize = 64 << 20;

/// A failed write: a value its column's type refuses is a constraint
/// violation; a commit whose outcome is unknown says so; a conflict the
/// coordinator could not resolve is retryable; anything else is the store
/// being unavailable. Never quotes paths, store details or values.
pub fn write_failed(e: &iceberg::Error) -> LakeSpaceError {
    use lakespace_iceberg_write::values::{INVALID_VALUE, Refusal, refusal};
    if let Some((why, rule)) = refusal(e.message()) {
        // Names the column and the rule, never the value.
        let code = match why {
            Refusal::DuplicateKey => ErrorCode::ConstraintViolation,
            Refusal::OutOfRange => ErrorCode::NumericOutOfRange,
            Refusal::TooLong => ErrorCode::ValueTooLong,
        };
        return LakeSpaceError::new(code, rule);
    }
    let text = e.to_string();
    if text.contains(INVALID_VALUE) {
        return LakeSpaceError::new(
            ErrorCode::ConstraintViolation,
            "a value does not fit its column's type",
        );
    }
    if text.contains(lakespace_iceberg_write::txn::OUTCOME_UNKNOWN) {
        return LakeSpaceError::new(
            ErrorCode::CommitOutcomeUnknown,
            "the original write target is unavailable for reconciliation",
        );
    }
    if text.contains(lakespace_iceberg_write::producer::CONFLICT)
        || text.contains(lakespace_iceberg_write::scheduler::RETRYABLE)
        || text.contains("conflict")
    {
        return LakeSpaceError::new(
            ErrorCode::CatalogConflict,
            "another commit changed the table while the statement wrote it",
        )
        .with_hint("run the statement again");
    }
    unavailable("write the table")
}

impl IcebergDdl {
    async fn write_target(&self, table: &TableReference) -> LakeSpaceResult<Option<MergeTarget>> {
        Ok(self.bound_target(table).await?.map(|(target, _)| target))
    }

    async fn bind_write_lineage(
        &self,
        table: &TableReference,
        uuid: Option<&str>,
        kind: &str,
    ) -> LakeSpaceResult<String> {
        let (writer, ident) = self.writer(table)?;
        let object = record(writer, table, &ident).await?;
        if uuid.is_some() && object.table_uuid.as_deref() != uuid {
            return Err(LakeSpaceError::new(
                ErrorCode::SerializationConflict,
                "the lineage target was replaced",
            ));
        }
        crate::lineage::bind(&object.id, kind).await?;
        object.table_uuid.ok_or_else(|| not_found(table))
    }

    /// The write target of `table` and the table version it was read at.
    async fn bound_target(
        &self,
        table: &TableReference,
    ) -> LakeSpaceResult<Option<(MergeTarget, iceberg::table::Table)>> {
        let (writer, ident) = self.writer(table).map_err(|e| {
            if e.code == ErrorCode::FeatureUnsupported {
                LakeSpaceError::new(
                    ErrorCode::FeatureUnsupported,
                    format!("the database of {table} does not take writes"),
                )
            } else {
                e
            }
        })?;
        let record = match record(writer, table, &ident).await {
            Ok(record) if record.kind == Kind::Table => record,
            Ok(_) => {
                return Err(LakeSpaceError::new(
                    ErrorCode::FeatureUnsupported,
                    format!("{table} is not a writable table"),
                ));
            }
            Err(e) if e.code == ErrorCode::ObjectNotFound => return Ok(None),
            // A view or stream holds the name.
            Err(e) if e.code == ErrorCode::ObjectExists => {
                return Err(LakeSpaceError::new(
                    ErrorCode::FeatureUnsupported,
                    format!("{table} is not a writable table"),
                ));
            }
            Err(e) => return Err(e),
        };
        let loaded = writer
            .coordinator
            .load(&ident)
            .await
            .map_err(|_| unavailable("load the table"))?;
        let schema = loaded.metadata().current_schema();
        let arrow = iceberg::arrow::schema_to_arrow_schema(schema)
            .map_err(|_| unavailable("read the table's columns"))?;
        let md = loaded.metadata();
        let uuid = md.uuid().to_string();
        if record.table_uuid.as_deref() != Some(uuid.as_str()) {
            return Err(LakeSpaceError::new(
                ErrorCode::SerializationConflict,
                "the target was replaced while binding the write",
            ));
        }
        let target = MergeTarget {
            base: MergeBase {
                table_uuid: uuid,
                schema_id: md.current_schema_id(),
                snapshot_id: md
                    .snapshot_for_ref(iceberg::spec::MAIN_BRANCH)
                    .map(|s| s.snapshot_id()),
            },
            columns: schema
                .as_struct()
                .fields()
                .iter()
                .zip(arrow.fields())
                .map(|(f, a)| InsertColumn {
                    name: f.name.clone(),
                    data_type: a.data_type().clone(),
                    nullable: !f.required,
                    has_default: f.write_default.is_some(),
                    write_default: f
                        .write_default
                        .as_ref()
                        .and_then(|d| default_value(d, a.data_type())),
                    extension: a
                        .metadata()
                        .iter()
                        .filter(|(k, _)| k.starts_with("ARROW:extension:"))
                        .map(|(k, v)| (k.clone(), v.clone()))
                        .collect(),
                })
                .collect(),
        };
        Ok(Some((target, loaded)))
    }
}

fn verified_write(
    report: Option<lakespace_iceberg_write::txn::CommitReport>,
    table_uuid: &str,
    txn_id: &str,
) -> Option<MergeOutcome> {
    use lakespace_iceberg_write::intent::TxnState;
    let report = report?;
    if report.table_uuid.as_deref() != Some(table_uuid) || report.txn_id != txn_id {
        return None;
    }
    match (report.state, report.snapshot_id) {
        (TxnState::Done, Some(snapshot_id)) => Some(MergeOutcome::Committed {
            table_uuid: table_uuid.into(),
            snapshot_id,
            txn_id: report.txn_id,
        }),
        (TxnState::Aborted, _) => Some(MergeOutcome::Aborted),
        _ => None,
    }
}

#[async_trait]
impl TableWrite for IcebergDdl {
    async fn record_load(
        &self,
        database: &str,
        load: &lakespace_sql::plan::loads::LoadRecord,
    ) -> LakeSpaceResult<()> {
        match self.sources.get(database).and_then(|s| s.writer.as_ref()) {
            Some(w) => w.objects.record_load(database, load).await,
            None => Ok(()),
        }
    }

    fn transactional_append(
        &self,
    ) -> Option<&dyn lakespace_sql::plan::transactions::TransactionalAppend> {
        Some(self)
    }

    async fn copy_target(&self, table: &TableReference) -> LakeSpaceResult<Option<CopyTarget>> {
        let Some((target, loaded)) = self.bound_target(table).await? else {
            return Ok(None);
        };
        let history = lakespace_iceberg_write::loads::history(loaded.metadata());
        Ok(Some(CopyTarget {
            base: target.base,
            columns: target.columns,
            loaded: history.loaded,
            complete: history.complete,
            since: history.since.and_then(|ms| {
                u64::try_from(ms)
                    .ok()
                    .map(|ms| std::time::UNIX_EPOCH + std::time::Duration::from_millis(ms))
            }),
        }))
    }

    async fn copy(
        &self,
        table: &TableReference,
        base: &MergeBase,
        rows: SendableRecordBatchStream,
        files: &LoadedFiles,
    ) -> LakeSpaceResult<u64> {
        let (writer, ident) = self.writer(table)?;
        let c = &writer.coordinator;
        let name = format!("{}.{}", ident.namespace().join("."), ident.name());
        let mut txn = c
            .begin(&name, "append")
            .await
            .map_err(|e| write_failed(&e))?;
        let (data, count) = write_rows(c, &mut txn, rows).await?;
        let keys = files.keys();
        if count == 0 || keys.is_empty() {
            // No rows: nothing to commit, and nothing recorded as loaded.
            let _ = c.abort(&mut txn, "the COPY loaded no rows").await;
            return Ok(0);
        }
        if let Err(error) = self
            .bind_write_lineage(table, Some(&base.table_uuid), "copy")
            .await
        {
            c.abort(&mut txn, "COPY lineage could not be bound")
                .await
                .map_err(|e| write_failed(&e))?;
            return Err(error);
        }
        let (key, value) = lakespace_iceberg_write::loads::marker(&keys);
        let change = lakespace_iceberg_write::producer::Change {
            added_data: data,
            // Only on the version whose load history was checked: a file
            // loaded by a concurrent COPY is never loaded twice.
            write_base: Some(lakespace_iceberg_write::producer::WriteBase {
                table_uuid: base.table_uuid.clone(),
                schema_id: base.schema_id,
                snapshot_id: base.snapshot_id,
            }),
            summary: BTreeMap::from([(key, value)]),
            ..Default::default()
        };
        let report = c.commit(&mut txn, change).await.map_err(|e| {
            if e.message()
                .starts_with(lakespace_iceberg_write::producer::CONFLICT)
            {
                LakeSpaceError::new(
                    ErrorCode::SerializationConflict,
                    format!("{table} changed while the COPY read its files"),
                )
                .with_hint("run the COPY again; it skips the files that loaded")
            } else {
                write_failed(&e)
            }
        })?;
        committed(table, report).map(|()| count)
    }

    async fn insert_target(
        &self,
        table: &TableReference,
    ) -> LakeSpaceResult<Option<Vec<InsertColumn>>> {
        Ok(self.write_target(table).await?.map(|t| t.columns))
    }

    async fn observed_merge(
        &self,
        catalog: &str,
        table_uuid: &str,
        txn_id: &str,
    ) -> LakeSpaceResult<Option<MergeOutcome>> {
        let report = self
            .database_writer(catalog)?
            .coordinator
            .observe_merge(table_uuid, txn_id)
            .await
            .map_err(|_| unavailable("verify the original MERGE intent"))?;
        Ok(verified_write(report, table_uuid, txn_id))
    }

    async fn observed_write(
        &self,
        catalog: &str,
        table_uuid: &str,
        txn_id: &str,
    ) -> LakeSpaceResult<Option<lakespace_sql::plan::dml::VerifiedWrite>> {
        use lakespace_sql::plan::dml::VerifiedWrite;
        let writer = self.database_writer(catalog)?;
        let report = writer
            .coordinator
            .observe_append(table_uuid, txn_id)
            .await
            .map_err(|_| unavailable("verify the original append intent"))?;
        if let Some(proof) = verified_write(report, table_uuid, txn_id) {
            consume::finish_verified(
                &writer.objects,
                txn_id,
                matches!(proof, MergeOutcome::Committed { .. }),
            )
            .await?;
            return Ok(Some(VerifiedWrite::Append(proof)));
        }
        if let Some(proof) = self.observed_merge(catalog, table_uuid, txn_id).await? {
            return Ok(Some(VerifiedWrite::Merge(proof)));
        }
        let report = writer
            .coordinator
            .observe_row_change(table_uuid, txn_id)
            .await
            .map_err(|_| unavailable("verify the original UPDATE or DELETE intent"))?;
        Ok(verified_write(report, table_uuid, txn_id).map(VerifiedWrite::RowChange))
    }

    async fn merge_target(&self, table: &TableReference) -> LakeSpaceResult<Option<MergeTarget>> {
        self.write_target(table).await
    }

    async fn merge(&self, table: &TableReference, request: BoundMerge) -> LakeSpaceResult<u64> {
        use lakespace_iceberg_write::merge::{self, Merge, WhenMatched};
        use lakespace_iceberg_write::producer::{CONFLICT, WriteBase};
        self.bind_write_lineage(table, Some(&request.base.table_uuid), "merge")
            .await?;
        let (writer, ident) = self.writer(table)?;
        let name = format!("{}.{}", ident.namespace().join("."), ident.name());
        let base = WriteBase {
            table_uuid: request.base.table_uuid,
            schema_id: request.base.schema_id,
            snapshot_id: request.base.snapshot_id,
        };
        let receipt = crate::merge_receipt::Receipt::current(
            table.catalog().unwrap_or_default(),
            &base.table_uuid,
        )?;
        let failed = RowFailure::default();
        let kept = |apply: lakespace_sql::plan::merge::MergeApply| -> merge::MergeUpdate {
            let failed = failed.clone();
            Arc::new(move |target, source| apply(target, source).map_err(|e| failed.keep(e)))
        };
        let when_matched = request.matched.map(|action| match action {
            MatchedAction::Delete => WhenMatched::Delete,
            MatchedAction::Update(update) => WhenMatched::Update(kept(update.apply)),
            MatchedAction::Clauses { choose, clauses } => {
                let failed = failed.clone();
                WhenMatched::Clauses {
                    choose: Arc::new(move |target, source| {
                        choose(target, source).map_err(|e| failed.keep(e))
                    }),
                    clauses: clauses
                        .into_iter()
                        .map(|clause| match clause {
                            MatchedClause::Delete => merge::MatchedClause::Delete,
                            MatchedClause::Update(update) => {
                                merge::MatchedClause::Update(kept(update.apply))
                            }
                        })
                        .collect(),
                }
            }
        });
        use lakespace_iceberg_write::row_level::{RowLevelMode, RowLevelOp, mode_for};
        let loaded = writer
            .coordinator
            .load(&ident)
            .await
            .map_err(|_| unavailable("load the MERGE target"))?;
        let mode = mode_for(loaded.metadata(), RowLevelOp::Merge).map_err(|_| {
            LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                "the target uses an unsupported MERGE mode",
            )
        })?;
        let operation = Merge {
            on: request.keys,
            source: request.source,
            when_matched,
            insert_not_matched: request.insert,
            insert_where: request.insert_where,
            merge_on_read: mode == RowLevelMode::MergeOnRead,
        };
        let result = match &receipt {
            Some(r) => {
                merge::merge_recorded(&writer.coordinator, &name, base, operation, r.clone()).await
            }
            None => merge::merge_at(&writer.coordinator, &name, base, operation).await,
        };
        if let (Err(_), Some(e)) = (&result, failed.take()) {
            return Err(e);
        }
        match result {
            Ok((report, count)) => {
                committed(table, report)?;
                if let Some(r) = receipt {
                    r.confirmed();
                }
                Ok(count)
            }
            Err(e) if e.message() == lakespace_iceberg_write::actions::NO_ROWS_MATCHED => Ok(0),
            Err(e) if e.message().starts_with(merge::MERGE_CARDINALITY) => {
                Err(LakeSpaceError::new(
                    ErrorCode::DmlNondeterministic,
                    "a target row matched multiple source rows",
                ))
            }
            Err(e) if e.message().starts_with(CONFLICT) => Err(LakeSpaceError::new(
                ErrorCode::SerializationConflict,
                "the MERGE target changed since binding",
            )),
            Err(e) if e.message().starts_with(merge::OUTCOME_UNKNOWN) => {
                let mut error = LakeSpaceError::new(
                    ErrorCode::CommitOutcomeUnknown,
                    "the MERGE commit could not be confirmed",
                )
                .with_commit_outcome(lakespace_sql::error::CommitOutcome::Unknown);
                if let Some((_, txn)) = e.message().split_once(": ")
                    && let Ok(id) = uuid::Uuid::parse_str(txn)
                {
                    error = error.with_hint(format!(
                        "verify writer transaction {id} before submitting another statement"
                    ));
                }
                Err(error)
            }
            Err(e) if e.kind() == ErrorKind::FeatureUnsupported => Err(LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                "the table does not support this MERGE",
            )),
            Err(e)
                if e.message()
                    .ends_with("is declared as non-nullable but contains null values") =>
            {
                Err(LakeSpaceError::new(
                    ErrorCode::ConstraintViolation,
                    "a MERGE action gave a NOT NULL column a NULL value",
                ))
            }
            Err(e) => Err(write_failed(&e)),
        }
    }

    async fn change_rows(
        &self,
        table: &TableReference,
        change: lakespace_sql::plan::row_change::BoundRowChange,
    ) -> LakeSpaceResult<u64> {
        use lakespace_iceberg_write::actions::{
            NO_ROWS_MATCHED, PinnedRowChange, RowPredicate, RowUpdate, change_rows_at,
        };
        use lakespace_iceberg_write::producer::WriteBase;
        self.bind_write_lineage(
            table,
            Some(&change.base.table_uuid),
            if change.assign.is_some() {
                "update"
            } else {
                "delete"
            },
        )
        .await?;
        let (writer, ident) = self.writer(table)?;
        let name = format!("{}.{}", ident.namespace().join("."), ident.name());
        let kind = if change.assign.is_some() {
            "UPDATE"
        } else {
            "DELETE"
        };
        let base = WriteBase {
            table_uuid: change.base.table_uuid,
            schema_id: change.base.schema_id,
            snapshot_id: change.base.snapshot_id,
        };
        let receipt = crate::merge_receipt::Receipt::for_operation(
            table.catalog().unwrap_or_default(),
            &base.table_uuid,
            if change.assign.is_some() {
                "update"
            } else {
                "delete"
            },
        )?;
        let failed = RowFailure::default();
        let pred: RowPredicate = {
            let (matches, failed) = (change.matches, failed.clone());
            Arc::new(move |b| matches(b).map_err(|e| failed.keep(e)))
        };
        let update: Option<RowUpdate> = change.assign.map(|assign| {
            let failed = failed.clone();
            Arc::new(move |b: &arrow::record_batch::RecordBatch| {
                assign(b).map_err(|e| failed.keep(e))
            }) as RowUpdate
        });
        let observer = receipt
            .clone()
            .map(|r| r as Arc<dyn lakespace_iceberg_write::merge::BeforeMergeCommit>);
        let result = change_rows_at(
            &writer.coordinator,
            &name,
            base,
            PinnedRowChange { pred, update },
            observer,
        )
        .await;
        if let (Err(_), Some(e)) = (&result, failed.take()) {
            return Err(e);
        }
        match result {
            Ok((report, count)) => {
                committed(table, report)?;
                if let Some(r) = receipt {
                    r.confirmed();
                }
                Ok(count)
            }
            Err(e) if e.message() == NO_ROWS_MATCHED => Ok(0),
            Err(e) => Err(row_write_error(kind, &e)),
        }
    }

    async fn insert(
        &self,
        table: &TableReference,
        overwrite: bool,
        rows: SendableRecordBatchStream,
        consumes: &[ConsumedStream],
    ) -> LakeSpaceResult<u64> {
        let bound_uuid = self.bind_write_lineage(table, None, "insert").await?;
        let (writer, ident) = self.writer(table)?;
        let c = &writer.coordinator;
        let name = format!("{}.{}", ident.namespace().join("."), ident.name());
        if overwrite {
            if !consumes.is_empty() {
                return Err(LakeSpaceError::new(
                    ErrorCode::FeatureUnsupported,
                    "INSERT OVERWRITE that reads a stream is not served yet",
                ));
            }
            // The overwrite replaces every live file in one commit. Its new
            // rows stream into rolling data files as they arrive; the commit
            // follows the end of the input. A failed input aborts the
            // transaction and is reported as itself.
            use std::sync::atomic::{AtomicU64, Ordering};
            let count = Arc::new(AtomicU64::new(0));
            let input_failure: Arc<std::sync::Mutex<Option<DataFusionError>>> = Arc::default();
            let batches = {
                let (count, input_failure) = (count.clone(), input_failure.clone());
                rows.map(move |b| match b {
                    Ok(b) => {
                        count.fetch_add(b.num_rows() as u64, Ordering::Relaxed);
                        Ok(b)
                    }
                    Err(e) => {
                        if let Ok(mut slot) = input_failure.lock() {
                            slot.get_or_insert(e);
                        }
                        Err(iceberg::Error::new(
                            iceberg::ErrorKind::Unexpected,
                            "the INSERT OVERWRITE input failed",
                        ))
                    }
                })
            };
            let report = lakespace_iceberg_write::actions::insert_overwrite_stream(
                c,
                &name,
                batches,
                Some(&bound_uuid),
            )
            .await;
            let input_failed = input_failure.lock().ok().and_then(|mut s| s.take());
            if let (Err(_), Some(e)) = (&report, input_failed) {
                return Err(engine_error(e));
            }
            let report = report.map_err(|e| write_failed(&e))?;
            return committed(table, report).map(|()| count.load(Ordering::Relaxed));
        }
        // The stream ranges the rows come from, claimed before any row is
        // written (`consume`).
        let claimed = if consumes.is_empty() {
            vec![]
        } else {
            let sink = c
                .load(&ident)
                .await
                .map_err(|_| unavailable("load the table"))?;
            claim_consumed(writer, table, &sink.metadata().uuid().to_string(), consumes).await?
        };
        let mut txn = match c.begin(&name, "append").await {
            Ok(txn) => txn,
            Err(e) => {
                consume::release(&writer.objects, &claimed).await;
                return Err(write_failed(&e));
            }
        };
        if txn.base.metadata().uuid().to_string() != bound_uuid {
            consume::release(&writer.objects, &claimed).await;
            c.abort(&mut txn, "lineage target changed before write")
                .await
                .map_err(|e| write_failed(&e))?;
            return Err(LakeSpaceError::new(
                ErrorCode::SerializationConflict,
                "the lineage target was replaced",
            ));
        }
        record_consumption(writer, &mut txn, &claimed).await?;
        let (files, count) = match write_rows(c, &mut txn, rows).await {
            Ok(written) => written,
            Err(e) => {
                consume::release(&writer.objects, &claimed).await;
                return Err(e);
            }
        };
        if count == 0 {
            // Nothing to add: no snapshot. A consumed range is consumed all
            // the same.
            let _ = c.abort(&mut txn, "the INSERT added no rows").await;
            if !claimed.is_empty() {
                consume::complete_empty(&writer.objects, &claimed).await?;
            }
            return Ok(0);
        }
        let mut change = lakespace_iceberg_write::producer::Change {
            added_data: files,
            ..Default::default()
        };
        if !claimed.is_empty() {
            let (key, value) = consume::marker(&claimed);
            change.summary.insert(key, value);
        }
        let txn_id = txn.intent.txn_id.clone();
        let report = c.commit(&mut txn, change).await;
        if !claimed.is_empty() {
            let state = match &report {
                Ok(r) => r.state,
                Err(_) => c
                    .store
                    .get(&txn_id)
                    .await
                    .map(|i| i.state)
                    .unwrap_or(lakespace_iceberg_write::intent::TxnState::Unknown),
            };
            consume::settle(&writer.objects, &claimed, state).await;
        }
        let report = report.map_err(|e| write_failed(&e))?;
        committed(table, report).map(|()| count)
    }
}

/// The first error of a row expression during a pinned row-level write,
/// reported as itself rather than as a writer failure.
#[derive(Clone, Default)]
pub(crate) struct RowFailure(Arc<std::sync::Mutex<Option<LakeSpaceError>>>);

impl RowFailure {
    pub(crate) fn keep(&self, e: LakeSpaceError) -> iceberg::Error {
        let mut slot = self
            .0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        slot.get_or_insert(e);
        iceberg::Error::new(ErrorKind::DataInvalid, "a row expression failed")
    }

    pub(crate) fn take(&self) -> Option<LakeSpaceError> {
        self.0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take()
    }
}

/// The client error of a failed pinned row-level write (`kind` names the
/// statement).
pub(crate) fn row_write_error(kind: &str, e: &iceberg::Error) -> LakeSpaceError {
    use lakespace_iceberg_write::producer::CONFLICT;
    if e.message().starts_with(CONFLICT) {
        return LakeSpaceError::new(
            ErrorCode::SerializationConflict,
            format!("the {kind} target changed since binding"),
        )
        .with_hint("retry the whole statement or transaction");
    }
    if e.message()
        .starts_with(lakespace_iceberg_write::merge::OUTCOME_UNKNOWN)
    {
        let mut error = LakeSpaceError::new(
            ErrorCode::CommitOutcomeUnknown,
            format!("the {kind} commit could not be confirmed"),
        )
        .with_commit_outcome(lakespace_sql::error::CommitOutcome::Unknown);
        if let Some((_, txn)) = e.message().split_once(": ")
            && let Ok(id) = uuid::Uuid::parse_str(txn)
        {
            error = error.with_hint(format!(
                "verify writer transaction {id} before submitting another statement"
            ));
        }
        return error;
    }
    if e.kind() == ErrorKind::FeatureUnsupported {
        return LakeSpaceError::new(
            ErrorCode::FeatureUnsupported,
            format!("the table does not support this {kind}"),
        );
    }
    write_failed(e)
}

async fn record_consumption(
    writer: &Writer,
    txn: &mut lakespace_iceberg_write::txn::Txn,
    claimed: &[lakespace_objects::StreamBatch],
) -> LakeSpaceResult<()> {
    if !claimed.is_empty() {
        let ids: Vec<String> = claimed.iter().map(|b| b.batch_id.clone()).collect();
        match writer
            .objects
            .record_sink_txn(&ids, &txn.intent.txn_id)
            .await
        {
            Ok(true) => {}
            // A later statement released the claim after its lease ran
            // out: this write must not commit.
            Ok(false) => {
                let _ = writer
                    .coordinator
                    .abort(txn, "the stream batch was released")
                    .await;
                return Err(LakeSpaceError::new(
                    ErrorCode::CatalogConflict,
                    "the stream was released to another statement",
                )
                .with_hint("run the statement again"));
            }
            Err(e) => {
                let _ = writer
                    .coordinator
                    .abort(txn, "the stream batch was not recorded")
                    .await;
                consume::release(&writer.objects, claimed).await;
                return Err(e);
            }
        }
    }
    Ok(())
}

/// Claims the stream ranges an `INSERT` into `table` consumes. The streams
/// and the sink must be in one database, whose object catalog holds both.
async fn claim_consumed(
    writer: &Writer,
    table: &TableReference,
    sink_uuid: &str,
    consumes: &[ConsumedStream],
) -> LakeSpaceResult<Vec<lakespace_objects::StreamBatch>> {
    if let Some(other) = consumes
        .iter()
        .find(|s| s.stream.name.catalog() != table.catalog())
    {
        return Err(LakeSpaceError::new(
            ErrorCode::FeatureUnsupported,
            format!(
                "an INSERT into {table} that consumes stream {} of another database is not served yet",
                other.stream.name
            ),
        ));
    }
    let claims: Vec<lakespace_objects::BatchClaim> = consumes
        .iter()
        .map(|s| lakespace_objects::BatchClaim {
            stream_id: s.stream.id.clone(),
            revision: s.stream.revision,
            start: s.stream.offset,
            end: s.through,
        })
        .collect();
    consume::claim(
        &writer.objects,
        &writer.coordinator,
        &claims,
        sink_uuid,
        consume::BATCH_LEASE,
    )
    .await
}

/// Writes `rows` under `txn` in chunks of about [`INSERT_BUFFER_BYTES`];
/// returns the files and the row count. A failed write or a failed row
/// aborts `txn`: nothing is committed.
async fn write_rows(
    c: &lakespace_iceberg_write::txn::Coordinator,
    txn: &mut lakespace_iceberg_write::txn::Txn,
    mut rows: SendableRecordBatchStream,
) -> LakeSpaceResult<(Vec<lakespace_iceberg_write::producer::SpecFile>, u64)> {
    let mut files = vec![];
    let mut buffered = vec![];
    let (mut bytes, mut count, mut part) = (0usize, 0u64, 0usize);
    loop {
        let next = rows.next().await;
        let flush = match &next {
            Some(Ok(_)) => bytes >= INSERT_BUFFER_BYTES,
            _ => true,
        };
        if flush && !buffered.is_empty() {
            let written = c
                .write_local(
                    txn,
                    &format!("insert{part}"),
                    false,
                    std::mem::take(&mut buffered),
                )
                .await;
            match written {
                Ok(f) => files.extend(f),
                Err(e) => {
                    let _ = c.abort(txn, "the INSERT could not write its rows").await;
                    return Err(write_failed(&e));
                }
            }
            part += 1;
            bytes = 0;
        }
        match next {
            Some(Ok(b)) => {
                if b.num_rows() > 0 {
                    count += b.num_rows() as u64;
                    bytes += b.get_array_memory_size();
                    buffered.push(b);
                }
            }
            Some(Err(e)) => {
                // The statement failed while its rows streamed: nothing is
                // committed.
                let _ = c.abort(txn, "the INSERT failed before its commit").await;
                return Err(engine_error(e));
            }
            None => break,
        }
    }
    Ok((files, count))
}

/// Whether a commit report shows the write on the table.
fn committed(
    table: &TableReference,
    report: lakespace_iceberg_write::txn::CommitReport,
) -> LakeSpaceResult<()> {
    use lakespace_iceberg_write::intent::TxnState;
    match report.state {
        TxnState::Done | TxnState::Committed => {
            if let (Some(uuid), Some(id)) = (report.table_uuid, report.snapshot_id) {
                crate::query_history::wrote(uuid, id, report.txn_id);
            }
            Ok(())
        }
        TxnState::Unknown | TxnState::Committing => Err(LakeSpaceError::new(
            ErrorCode::CommitOutcomeUnknown,
            format!("whether the write to {table} committed is not known yet"),
        )
        .with_commit_outcome(lakespace_sql::error::CommitOutcome::Unknown)
        .with_hint("check the table before running the statement again")),
        TxnState::Aborted | TxnState::Open => Err(LakeSpaceError::new(
            ErrorCode::CatalogConflict,
            format!("the write to {table} did not commit"),
        )
        .with_hint("run the statement again")),
    }
}
