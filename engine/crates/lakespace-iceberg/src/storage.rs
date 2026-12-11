//! Process-local storage profiles.
//!
//! A serialized plan names a storage profile; it never carries storage
//! configuration. Each process (client, scheduler, executor) resolves the name
//! against profiles it loaded itself, so credentials stay in the process that
//! owns them and never travel in a plan, a task or a log line.
//!
//! A vended profile holds no storage key at all. The process authenticates to
//! the catalog as its own principal and loads each table's short-lived,
//! table-scoped storage credentials itself (ADR-003, M1 addendum Q2). They are
//! cached per table until shortly before they expire, and only for files
//! under the table location they were vended for: a table made again under
//! the same name gets credentials of its own.

use std::collections::{BTreeMap, HashMap};
use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use datafusion::error::{DataFusionError, Result};
use datafusion::prelude::SessionConfig;
use iceberg::io::{FileIO, FileIOBuilder, LocalFsStorageFactory};
use iceberg::{Catalog, TableIdent};
use iceberg_catalog_rest::RestCatalog;
use iceberg_storage_opendal::OpenDalStorageFactory;
use tokio::sync::{Mutex, OnceCell};

use crate::catalog::{self, RestCatalogConfig};
use crate::planner::ice;

/// Storage properties a vended credential may set. Anything else the catalog
/// returns (or the catalog client's own configuration) stays out of the `FileIO`.
const VENDED_KEYS: [&str; 4] = [
    "s3.access-key-id",
    "s3.secret-access-key",
    "s3.session-token",
    "s3.session-token-expires-at-ms",
];
/// Non-secret settings taken from the catalog's response unless the profile sets them.
const VENDED_SETTINGS: [&str; 4] = [
    "s3.endpoint",
    "s3.region",
    "client.region",
    "s3.path-style-access",
];
const EXPIRES_AT: &str = "s3.session-token-expires-at-ms";
/// Default margin before expiry at which a cached credential is reloaded.
pub const DEFAULT_REFRESH_BEFORE: Duration = Duration::from_secs(300);

/// Where a profile's files live.
#[derive(Clone, Debug)]
enum Root {
    /// A local directory.
    Local(PathBuf),
    /// An object store prefix such as `s3://bucket/warehouse`.
    S3(String),
}

/// One storage location a process may read, with its private configuration.
#[derive(Clone)]
pub struct StorageProfile {
    /// Every file a plan asks this process to open must sit under this root.
    root: Root,
    /// Storage properties handed to `FileIO`. These may hold credentials and are
    /// never serialized, printed or copied into a plan.
    private_props: BTreeMap<String, String>,
    /// Set for a profile whose credentials are vended per table by the catalog.
    vending: Option<Arc<Vending>>,
    /// Reload a cached vended credential this long before it expires.
    refresh_before: Duration,
}

/// Per-table credential vending through the REST catalog, as this process's
/// own principal.
struct Vending {
    config: RestCatalogConfig,
    catalog: OnceCell<Arc<RestCatalog>>,
    /// One slot per table. The map lock is held only to find a slot; a
    /// slot's lock is held across its catalog round trip, so loads of
    /// different tables run at the same time and concurrent misses on one
    /// table make one load.
    cache: std::sync::Mutex<HashMap<String, Arc<Mutex<Option<Vended>>>>>,
    loads: AtomicU64,
}

#[derive(Clone)]
struct Vended {
    /// The table's storage properties: its vended key plus settings.
    props: BTreeMap<String, String>,
    file_io: FileIO,
    expires_at_ms: u64,
    /// When it was loaded: a caller that waited for this load takes it.
    loaded_at: std::time::Instant,
    /// The table's location when it was vended: the credential covers only
    /// files under it. A table made again under the same name has a new one.
    location: String,
}

impl StorageProfile {
    /// A local-filesystem profile rooted at `root`.
    pub fn local_fs(root: impl Into<PathBuf>) -> Self {
        Self {
            root: Root::Local(root.into()),
            private_props: BTreeMap::new(),
            vending: None,
            refresh_before: DEFAULT_REFRESH_BEFORE,
        }
    }

    /// An S3 profile for `s3://bucket/prefix`. Endpoint, region and keys are
    /// added with [`Self::with_private_prop`] (`s3.endpoint`, `s3.access-key-id`, ...).
    pub fn s3(root: impl Into<String>) -> Self {
        let root = root.into().trim_end_matches('/').to_string();
        Self {
            root: Root::S3(root),
            private_props: BTreeMap::new(),
            vending: None,
            refresh_before: DEFAULT_REFRESH_BEFORE,
        }
    }

    /// An S3 profile for `s3://bucket/prefix` without a storage key: each table's
    /// credentials are loaded from the catalog with `catalog` (this process's
    /// principal), scoped to that table and cached until shortly before they
    /// expire. Non-secret settings (`s3.endpoint`, `s3.region`,
    /// `s3.path-style-access`) may be set with [`Self::with_private_prop`] and
    /// override the catalog's; a storage key may not.
    pub fn vended(root: impl Into<String>, catalog: RestCatalogConfig) -> Self {
        let mut p = Self::s3(root);
        p.vending = Some(Arc::new(Vending {
            config: catalog,
            catalog: OnceCell::new(),
            cache: std::sync::Mutex::new(HashMap::new()),
            loads: AtomicU64::new(0),
        }));
        p
    }

    /// Sets how long before expiry a cached vended credential is reloaded.
    pub fn with_refresh_before(mut self, margin: Duration) -> Self {
        self.refresh_before = margin;
        self
    }

    /// Adds a private storage property (for example an object-store secret).
    pub fn with_private_prop(mut self, key: impl Into<String>, value: impl Into<String>) -> Self {
        self.private_props.insert(key.into(), value.into());
        self
    }

    /// A `FileIO` with this profile's private configuration. It stays in the
    /// calling process; callers check locations with [`StorageProfiles`] first.
    pub fn file_io(&self) -> Result<FileIO> {
        if self.vending.is_some() {
            return Err(DataFusionError::Plan(
                "this storage profile has no storage key; its credentials are vended per table"
                    .into(),
            ));
        }
        Ok(self.build_file_io(self.private_props.clone()))
    }

    fn build_file_io(&self, props: impl IntoIterator<Item = (String, String)>) -> FileIO {
        let builder = match &self.root {
            Root::Local(_) => FileIOBuilder::new(Arc::new(LocalFsStorageFactory)),
            Root::S3(_) => FileIOBuilder::new(Arc::new(OpenDalStorageFactory::S3 {
                customized_credential_load: None,
            })),
        };
        builder.with_props(props).build()
    }

    /// The `FileIO` for one table: this profile's own for a keyed profile, or
    /// the table's vended credentials for a vended one, to read `file` when
    /// it is known.
    async fn table_file_io(&self, table: &str, file: Option<&str>) -> Result<FileIO> {
        match &self.vending {
            None => self.file_io(),
            Some(v) => Ok(self.load_vended(v, table, file).await?.file_io),
        }
    }

    /// The table's vended credential, from the cache unless it expires within
    /// the refresh margin or `file` is not under the location it was vended
    /// for (the name now holds another table).
    async fn load_vended(&self, v: &Vending, table: &str, file: Option<&str>) -> Result<Vended> {
        if VENDED_KEYS
            .iter()
            .any(|k| self.private_props.contains_key(*k))
        {
            return Err(DataFusionError::Plan(
                "a vended storage profile must not hold a storage key".into(),
            ));
        }
        let arrived = std::time::Instant::now();
        let slot = {
            let mut slots = v.cache.lock().map_err(|_| {
                DataFusionError::Internal("vended credential cache poisoned".into())
            })?;
            slots.entry(table.to_string()).or_default().clone()
        };
        let mut cache = slot.lock().await;
        let margin = self.refresh_before.as_millis() as u64;
        // Fresh, or loaded by another caller while this one waited for it.
        if let Some(c) = cache.as_ref()
            && (c.expires_at_ms > now_ms().saturating_add(margin) || c.loaded_at >= arrived)
            && c.expires_at_ms > now_ms()
            && file.is_none_or(|f| under(f, &c.location))
        {
            return Ok(c.clone());
        }
        let ident = TableIdent::from_strs(table.split('.'))
            .map_err(|e| DataFusionError::Plan(format!("invalid table name '{table}': {e}")))?;
        let catalog = v
            .catalog
            .get_or_try_init(|| catalog::connect_vending(&v.config))
            .await?;
        let loaded = catalog.load_table(&ident).await.map_err(ice)?;
        v.loads.fetch_add(1, Ordering::Relaxed);
        let location = loaded.metadata().location().to_string();
        self.check_location(&location)?;
        let config = loaded.file_io().config();
        // The most specific credential covering the table, else the response config.
        let creds = config
            .storage_credentials()
            .iter()
            .filter(|c| under(&location, c.prefix()))
            .max_by_key(|c| c.prefix().len())
            .map(|c| c.config())
            .unwrap_or(config.props());
        let mut props: BTreeMap<String, String> = BTreeMap::new();
        for k in VENDED_SETTINGS {
            if let Some(val) = config.props().get(k).or_else(|| creds.get(k)) {
                props.insert(k.to_string(), val.clone());
            }
        }
        for k in VENDED_KEYS {
            if let Some(val) = creds.get(k) {
                props.insert(k.to_string(), val.clone());
            }
        }
        if !props.contains_key("s3.session-token") {
            return Err(DataFusionError::Plan(format!(
                "the catalog vended no session credential for {table}"
            )));
        }
        let expires_at_ms = props
            .get(EXPIRES_AT)
            .and_then(|e| e.parse::<u64>().ok())
            .ok_or_else(|| {
                DataFusionError::Plan(format!(
                    "the catalog's credential for {table} has no expiry; refusing to cache it"
                ))
            })?;
        // The profile's own non-secret settings win (for example a reachable endpoint).
        props.extend(self.private_props.clone());
        let vended = Vended {
            file_io: self.build_file_io(props.clone()),
            props,
            expires_at_ms,
            loaded_at: std::time::Instant::now(),
            location,
        };
        *cache = Some(vended.clone());
        Ok(vended)
    }

    /// Fails unless `location` resolves under this profile's root. Plans are
    /// untrusted input on an executor; a tampered plan must not read other files.
    fn check_location(&self, location: &str) -> Result<()> {
        match &self.root {
            Root::Local(root) => {
                let path = local_path(location)?;
                if path
                    .components()
                    .any(|c| matches!(c, std::path::Component::ParentDir))
                    || !path.starts_with(root)
                {
                    return Err(denied(location));
                }
            }
            Root::S3(root) => {
                let Some(rest) = location.strip_prefix(root.as_str()) else {
                    return Err(denied(location));
                };
                // The root must end at a path segment, and no segment may climb.
                if !rest.starts_with('/')
                    || rest
                        .split('/')
                        .skip(1)
                        .any(|seg| seg.is_empty() || seg == "." || seg == "..")
                {
                    return Err(denied(location));
                }
            }
        }
        Ok(())
    }

    /// Lists the objects under `prefix`; see [`StorageProfiles::list_prefix`].
    /// `props` are the profile's own, or a table's vended ones.
    async fn list_prefix(
        &self,
        prefix: &str,
        props: &BTreeMap<String, String>,
    ) -> Result<Vec<String>> {
        Ok(self
            .list_objects(prefix, props)
            .await?
            .into_iter()
            .map(|o| o.location)
            .collect())
    }

    /// Lists the objects under `prefix` with their size and age. An entry the
    /// listing returns without a modification time is looked up; if it still
    /// has none, `last_modified_ms` is `None`.
    async fn list_objects(
        &self,
        prefix: &str,
        props: &BTreeMap<String, String>,
    ) -> Result<Vec<ObjectInfo>> {
        let dir = format!("{}/", prefix.trim_end_matches('/'));
        let (op, rel, base) = match &self.root {
            Root::Local(_) => {
                let path = local_path(&dir)?;
                let op = opendal::Operator::new(opendal::services::Fs::default().root("/"))
                    .map_err(list_error)?;
                let rel = path.to_string_lossy().trim_start_matches('/').to_string();
                (op, format!("{rel}/"), "file:/".to_string())
            }
            Root::S3(root) => {
                let rest = root.strip_prefix("s3://").ok_or_else(|| denied(prefix))?;
                let bucket = rest.split('/').next().unwrap_or_default();
                let rel = dir
                    .strip_prefix(&format!("s3://{bucket}/"))
                    .ok_or_else(|| denied(prefix))?
                    .to_string();
                let get = |k: &str| props.get(k).cloned().unwrap_or_default();
                let mut b = opendal::services::S3::default()
                    .disable_config_load()
                    .bucket(bucket)
                    .root("/")
                    .region(&get("s3.region"))
                    .access_key_id(&get("s3.access-key-id"))
                    .secret_access_key(&get("s3.secret-access-key"));
                if let Some(token) = props.get("s3.session-token") {
                    b = b.session_token(token);
                }
                if let Some(endpoint) = props.get("s3.endpoint") {
                    b = b.endpoint(endpoint);
                }
                let op = opendal::Operator::new(b).map_err(list_error)?;
                (op, rel, format!("s3://{bucket}/"))
            }
        };
        let entries = match op.list_with(&rel).recursive(true).await {
            Ok(e) => e,
            Err(e) if e.kind() == opendal::ErrorKind::NotFound => Vec::new(),
            Err(e) => return Err(list_error(e)),
        };
        let mut out = Vec::new();
        for e in entries.into_iter().filter(|e| e.metadata().is_file()) {
            let mut size = e.metadata().content_length();
            let mut modified = e.metadata().last_modified();
            if modified.is_none() {
                let m = op.stat(e.path()).await.map_err(list_error)?;
                size = m.content_length();
                modified = m.last_modified();
            }
            out.push(ObjectInfo {
                location: format!("{base}{}", e.path()),
                size,
                last_modified_ms: modified.map(|t| t.into_inner().as_millisecond()),
            });
        }
        Ok(out)
    }

    /// The profile root, for writers that create files under it.
    pub fn root_uri(&self) -> String {
        match &self.root {
            Root::Local(p) => format!("file:{}", p.display()),
            Root::S3(r) => r.clone(),
        }
    }
}

/// One listed object.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ObjectInfo {
    /// Full location, in the profile's scheme.
    pub location: String,
    pub size: u64,
    /// Last modification, epoch ms; `None` if the store reports none.
    pub last_modified_ms: Option<i64>,
}

impl fmt::Debug for StorageProfile {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // Property values are deliberately omitted.
        f.debug_struct("StorageProfile")
            .field("root", &self.root)
            .field(
                "private_prop_keys",
                &self.private_props.keys().collect::<Vec<_>>(),
            )
            .field("vended", &self.vending.as_ref().map(|v| &v.config))
            .finish()
    }
}

/// Profiles a process adds while it runs (a database made after it
/// started), shared by every `StorageProfiles` it was installed in.
pub type AddedProfiles = Arc<std::sync::RwLock<BTreeMap<String, StorageProfile>>>;

/// The profiles one process may use, installed as a `SessionConfig` extension.
#[derive(Debug, Clone, Default)]
pub struct StorageProfiles {
    profiles: BTreeMap<String, StorageProfile>,
    /// Profiles added after the process started; a configured profile of
    /// the same name wins.
    added: Option<AddedProfiles>,
}

impl StorageProfiles {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_profile(mut self, name: impl Into<String>, profile: StorageProfile) -> Self {
        self.profiles.insert(name.into(), profile);
        self
    }

    /// Also resolves the profiles added to `added` later.
    pub fn with_added(mut self, added: AddedProfiles) -> Self {
        self.added = Some(added);
        self
    }

    /// Resolves `name` to a `FileIO`, checking that `location` is inside the
    /// profile. Unknown profiles fail closed.
    /// Fails for a vended profile; use [`Self::table_file_io`].
    pub fn file_io_for(&self, name: &str, location: &str) -> Result<FileIO> {
        let profile = self.profile(name)?;
        profile.check_location(location)?;
        profile.file_io()
    }

    /// Resolves `name` to a `FileIO` for `table` (`namespace.name`), checking
    /// that `location` is inside the profile. A vended profile loads (or reuses
    /// until near expiry) the table's own credentials as this process's
    /// principal; a keyed profile returns its `FileIO`.
    pub async fn table_file_io(&self, name: &str, table: &str, location: &str) -> Result<FileIO> {
        let profile = self.profile(name)?;
        profile.check_location(location)?;
        profile.table_file_io(table, Some(location)).await
    }

    /// How many tables hold a cached vended credential in profile `name`.
    pub fn vended_cached(&self, name: &str) -> Result<usize> {
        let profile = self.profile(name)?;
        Ok(profile
            .vending
            .as_ref()
            .and_then(|v| {
                let slots = v.cache.lock().ok()?;
                Some(
                    slots
                        .values()
                        .filter(|s| s.try_lock().is_ok_and(|c| c.is_some()))
                        .count(),
                )
            })
            .unwrap_or(0))
    }

    /// True when any cached vended key, secret or session token of these
    /// profiles occurs in `bytes`. For leak checks: the values never leave.
    pub fn contains_vended_secret(&self, bytes: &[u8]) -> bool {
        self.profiles
            .values()
            .filter_map(|p| p.vending.as_ref())
            .any(|v| {
                let Ok(slots) = v.cache.lock() else {
                    return false;
                };
                let cached: Vec<Vended> = slots
                    .values()
                    .filter_map(|s| s.try_lock().ok().and_then(|c| c.clone()))
                    .collect();
                cached.iter().any(|c| {
                    VENDED_KEYS[..3]
                        .iter()
                        .filter_map(|k| c.props.get(*k))
                        .any(|s| {
                            let n = s.as_bytes();
                            !n.is_empty() && bytes.windows(n.len()).any(|w| w == n)
                        })
                })
            })
    }

    /// The `FileIO` for `table` before its location is known (for example to
    /// load its metadata). A vended profile checks the table's location against
    /// the root when it loads the credential; a keyed profile's caller checks it.
    pub async fn table_io(&self, name: &str, table: &str) -> Result<FileIO> {
        self.profile(name)?.table_file_io(table, None).await
    }

    /// How many times this process loaded vended credentials for profile `name`
    /// (0 for a keyed profile).
    pub fn vended_loads(&self, name: &str) -> Result<u64> {
        Ok(self
            .profile(name)?
            .vending
            .as_ref()
            .map_or(0, |v| v.loads.load(Ordering::Relaxed)))
    }

    /// Checks one more location against an already resolved profile.
    pub fn check_location(&self, name: &str, location: &str) -> Result<()> {
        self.profile(name)?.check_location(location)
    }

    /// Lists every object under `prefix` (a directory of this profile), as full
    /// locations. Writers use it to find orphaned files of a transaction.
    /// Fails for a vended profile; use [`Self::table_list_prefix`].
    pub async fn list_prefix(&self, name: &str, prefix: &str) -> Result<Vec<String>> {
        let profile = self.profile(name)?;
        profile.check_location(prefix)?;
        if profile.vending.is_some() {
            return Err(DataFusionError::Plan(
                "this storage profile is vended per table; list through the table".into(),
            ));
        }
        profile.list_prefix(prefix, &profile.private_props).await
    }

    /// Lists every object under `prefix` (a directory of `table`), with the
    /// table's vended credential for a vended profile.
    pub async fn table_list_prefix(
        &self,
        name: &str,
        table: &str,
        prefix: &str,
    ) -> Result<Vec<String>> {
        let profile = self.profile(name)?;
        profile.check_location(prefix)?;
        match &profile.vending {
            None => profile.list_prefix(prefix, &profile.private_props).await,
            Some(v) => {
                let vended = profile.load_vended(v, table, Some(prefix)).await?;
                profile.list_prefix(prefix, &vended.props).await
            }
        }
    }

    /// Lists every object under `prefix` (a directory of `table`) with its
    /// size and modification time, with the table's vended credential for a
    /// vended profile. Maintenance uses it to find unreferenced files.
    pub async fn table_list_objects(
        &self,
        name: &str,
        table: &str,
        prefix: &str,
    ) -> Result<Vec<ObjectInfo>> {
        let profile = self.profile(name)?;
        profile.check_location(prefix)?;
        match &profile.vending {
            None => profile.list_objects(prefix, &profile.private_props).await,
            Some(v) => {
                let vended = profile.load_vended(v, table, Some(prefix)).await?;
                profile.list_objects(prefix, &vended.props).await
            }
        }
    }

    /// The profile's `FileIO`, for a caller that checks each location itself
    /// (for example a writer loading table metadata from a catalog).
    pub fn profile_file_io(&self, name: &str) -> Result<FileIO> {
        self.profile(name)?.file_io()
    }

    /// The root URI of a configured profile.
    pub fn root_uri(&self, name: &str) -> Result<String> {
        Ok(self.profile(name)?.root_uri())
    }

    fn profile(&self, name: &str) -> Result<StorageProfile> {
        if let Some(profile) = self.profiles.get(name) {
            return Ok(profile.clone());
        }
        self.added
            .as_ref()
            .and_then(|added| added.read().ok()?.get(name).cloned())
            .ok_or_else(|| {
                DataFusionError::Plan(format!(
                    "storage profile '{name}' is not configured in this process"
                ))
            })
    }

    /// Reads the profiles a process installed in its session configuration.
    pub fn from_config(config: &SessionConfig) -> Result<Arc<StorageProfiles>> {
        config.get_extension::<StorageProfiles>().ok_or_else(|| {
            DataFusionError::Plan(
                "no storage profiles are configured in this process; refusing to read".into(),
            )
        })
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

fn local_path(location: &str) -> Result<PathBuf> {
    let rest = location
        .strip_prefix("file://")
        .or_else(|| location.strip_prefix("file:"))
        .unwrap_or(location);
    let path = Path::new(rest);
    if !path.is_absolute() {
        return Err(denied(location));
    }
    Ok(path.to_path_buf())
}

fn list_error(e: opendal::Error) -> DataFusionError {
    // opendal errors name the operation and path, never the configured keys.
    DataFusionError::External(Box::new(e))
}

fn denied(location: &str) -> DataFusionError {
    DataFusionError::Plan(format!(
        "location '{location}' is outside the storage profile; refusing to read"
    ))
}

/// Whether `location` is `prefix` or inside it, by whole path segments: a
/// credential for `.../orders` does not cover `.../orders_2/...`.
fn under(location: &str, prefix: &str) -> bool {
    let prefix = prefix.trim_end_matches('/');
    location
        .strip_prefix(prefix)
        .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_credential_prefix_covers_whole_path_segments_only() {
        let t = "s3://lake/warehouse/sales/orders";
        assert!(super::under(t, "s3://lake/warehouse/sales/orders"));
        assert!(super::under(t, "s3://lake/warehouse/sales/orders/"));
        assert!(super::under(t, "s3://lake/warehouse/sales"));
        assert!(super::under(&format!("{t}/data/a.parquet"), t));
        for other in [
            "s3://lake/warehouse/sales/orders_0192/data/a.parquet",
            "s3://lake/warehouse/sales/orders2",
            "s3://lake/warehouse/sales/order",
        ] {
            assert!(!super::under(other, t), "{other}");
        }
        assert!(!super::under(t, "s3://lake/warehouse/sales/ord"));
    }

    use super::*;

    #[test]
    fn profiles_added_later_resolve_in_every_copy() {
        let added = AddedProfiles::default();
        let profiles = StorageProfiles::new()
            .with_profile("wh", StorageProfile::local_fs("/data/wh"))
            .with_added(added.clone());
        let copy = profiles.clone();
        assert!(copy.check_location("sales", "file:/data/sales/t").is_err());
        added
            .write()
            .unwrap()
            .insert("sales".into(), StorageProfile::local_fs("/data/sales"));
        assert!(copy.check_location("sales", "file:/data/sales/t").is_ok());
        assert!(copy.check_location("sales", "file:/data/wh/t").is_err());
        assert!(profiles.check_location("wh", "file:/data/wh/t").is_ok());
    }

    #[test]
    fn locations_outside_the_root_are_refused() {
        let profiles = StorageProfiles::new().with_profile(
            "wh",
            StorageProfile::local_fs("/data/wh").with_private_prop("k", "v"),
        );
        assert!(
            profiles
                .check_location("wh", "file:/data/wh/t/a.parquet")
                .is_ok()
        );
        assert!(
            profiles
                .check_location("wh", "file:///data/wh/t/a.parquet")
                .is_ok()
        );
        assert!(
            profiles
                .check_location("wh", "/data/wh/t/a.parquet")
                .is_ok()
        );
        assert!(
            profiles
                .check_location("wh", "file:/data/other/a.parquet")
                .is_err()
        );
        assert!(
            profiles
                .check_location("wh", "file:/data/wh/../etc/passwd")
                .is_err()
        );
        assert!(profiles.check_location("wh", "relative/a.parquet").is_err());
        assert!(
            profiles
                .check_location("missing", "file:/data/wh/a")
                .is_err()
        );
    }

    #[test]
    fn s3_locations_outside_the_prefix_are_refused() {
        let profiles =
            StorageProfiles::new().with_profile("s3", StorageProfile::s3("s3://bucket/warehouse/"));
        let ok = |l: &str| profiles.check_location("s3", l).is_ok();
        assert!(ok("s3://bucket/warehouse/ns/t/data/a.parquet"));
        assert!(!ok("s3://bucket/warehouse-other/a.parquet"));
        assert!(!ok("s3://bucket/warehouse/ns/../../etc/a"));
        assert!(!ok("s3://bucket/warehouse//a"));
        assert!(!ok("s3://other/warehouse/a"));
        assert!(!ok("s3a://bucket/warehouse/a"));
    }

    #[tokio::test]
    async fn vended_profiles_never_use_a_static_key() {
        let catalog = RestCatalogConfig {
            uri: "http://127.0.0.1:9/api/catalog".into(),
            warehouse: "lakespace".into(),
            credential: "id:secret-value".into(),
            scope: "PRINCIPAL_ROLE:ALL".into(),
        };
        let profiles = StorageProfiles::new()
            .with_profile("v", StorageProfile::vended("s3://lake/wh", catalog.clone()))
            .with_profile(
                "keyed",
                StorageProfile::vended("s3://lake/wh", catalog)
                    .with_private_prop("s3.secret-access-key", "static"),
            );
        let loc = "s3://lake/wh/ns/t/metadata/v1.json";
        assert!(profiles.file_io_for("v", loc).is_err());
        assert!(profiles.profile_file_io("v").is_err());
        assert!(profiles.list_prefix("v", "s3://lake/wh/ns").await.is_err());
        // A static key in a vended profile fails before any catalog call.
        let e = profiles
            .table_file_io("keyed", "ns.t", loc)
            .await
            .unwrap_err();
        assert!(e.to_string().contains("must not hold a storage key"), "{e}");
        // Locations are still bounded by the root.
        assert!(
            profiles
                .table_file_io("v", "ns.t", "s3://lake/other/x")
                .await
                .is_err()
        );
        let shown = format!("{profiles:?}");
        assert!(
            !shown.contains("secret-value") && !shown.contains("static"),
            "{shown}"
        );
    }

    #[test]
    fn debug_output_hides_property_values() {
        let p = StorageProfile::local_fs("/x").with_private_prop("s3.secret-access-key", "hunter2");
        let shown = format!("{p:?}");
        assert!(shown.contains("s3.secret-access-key"));
        assert!(!shown.contains("hunter2"));
    }
}
