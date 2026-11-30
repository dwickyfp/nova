//! Process-local storage profiles.
//!
//! A serialized plan names a storage profile; it never carries storage
//! configuration. Each process (client, scheduler, executor) resolves the name
//! against profiles it loaded itself, so credentials stay in the process that
//! owns them and never travel in a plan, a task or a log line.

use std::collections::BTreeMap;
use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use datafusion::error::{DataFusionError, Result};
use datafusion::prelude::SessionConfig;
use iceberg::io::{FileIO, FileIOBuilder, LocalFsStorageFactory};
use iceberg_storage_opendal::OpenDalStorageFactory;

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
}

impl StorageProfile {
    /// A local-filesystem profile rooted at `root`.
    pub fn local_fs(root: impl Into<PathBuf>) -> Self {
        Self {
            root: Root::Local(root.into()),
            private_props: BTreeMap::new(),
        }
    }

    /// An S3 profile for `s3://bucket/prefix`. Endpoint, region and keys are
    /// added with [`Self::with_private_prop`] (`s3.endpoint`, `s3.access-key-id`, ...).
    pub fn s3(root: impl Into<String>) -> Self {
        let root = root.into().trim_end_matches('/').to_string();
        Self {
            root: Root::S3(root),
            private_props: BTreeMap::new(),
        }
    }

    /// Adds a private storage property (for example an object-store secret).
    pub fn with_private_prop(mut self, key: impl Into<String>, value: impl Into<String>) -> Self {
        self.private_props.insert(key.into(), value.into());
        self
    }

    /// A `FileIO` with this profile's private configuration. It stays in the
    /// calling process; callers check locations with [`StorageProfiles`] first.
    pub fn file_io(&self) -> FileIO {
        let builder = match &self.root {
            Root::Local(_) => FileIOBuilder::new(Arc::new(LocalFsStorageFactory)),
            Root::S3(_) => FileIOBuilder::new(Arc::new(OpenDalStorageFactory::S3 {
                customized_credential_load: None,
            })),
        };
        builder.with_props(self.private_props.clone()).build()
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
    async fn list_prefix(&self, prefix: &str) -> Result<Vec<String>> {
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
                let get = |k: &str| self.private_props.get(k).cloned().unwrap_or_default();
                let mut b = opendal::services::S3::default()
                    .disable_config_load()
                    .bucket(bucket)
                    .root("/")
                    .region(&get("s3.region"))
                    .access_key_id(&get("s3.access-key-id"))
                    .secret_access_key(&get("s3.secret-access-key"));
                if let Some(endpoint) = self.private_props.get("s3.endpoint") {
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
        Ok(entries
            .into_iter()
            .filter(|e| e.metadata().is_file())
            .map(|e| format!("{base}{}", e.path()))
            .collect())
    }

    /// The profile root, for writers that create files under it.
    pub fn root_uri(&self) -> String {
        match &self.root {
            Root::Local(p) => format!("file:{}", p.display()),
            Root::S3(r) => r.clone(),
        }
    }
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
            .finish()
    }
}

/// The profiles one process may use, installed as a `SessionConfig` extension.
#[derive(Debug, Clone, Default)]
pub struct StorageProfiles {
    profiles: BTreeMap<String, StorageProfile>,
}

impl StorageProfiles {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_profile(mut self, name: impl Into<String>, profile: StorageProfile) -> Self {
        self.profiles.insert(name.into(), profile);
        self
    }

    /// Resolves `name` to a `FileIO`, checking that `location` is inside the
    /// profile. Unknown profiles fail closed.
    pub fn file_io_for(&self, name: &str, location: &str) -> Result<FileIO> {
        let profile = self.profile(name)?;
        profile.check_location(location)?;
        Ok(profile.file_io())
    }

    /// Checks one more location against an already resolved profile.
    pub fn check_location(&self, name: &str, location: &str) -> Result<()> {
        self.profile(name)?.check_location(location)
    }

    /// Lists every object under `prefix` (a directory of this profile), as full
    /// locations. Writers use it to find orphaned files of a transaction.
    pub async fn list_prefix(&self, name: &str, prefix: &str) -> Result<Vec<String>> {
        let profile = self.profile(name)?;
        profile.check_location(prefix)?;
        profile.list_prefix(prefix).await
    }

    /// The profile's `FileIO`, for a caller that checks each location itself
    /// (for example a writer loading table metadata from a catalog).
    pub fn profile_file_io(&self, name: &str) -> Result<FileIO> {
        Ok(self.profile(name)?.file_io())
    }

    /// The root URI of a configured profile.
    pub fn root_uri(&self, name: &str) -> Result<String> {
        Ok(self.profile(name)?.root_uri())
    }

    fn profile(&self, name: &str) -> Result<&StorageProfile> {
        self.profiles.get(name).ok_or_else(|| {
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

#[cfg(test)]
mod tests {
    use super::*;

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

    #[test]
    fn debug_output_hides_property_values() {
        let p = StorageProfile::local_fs("/x").with_private_prop("s3.secret-access-key", "hunter2");
        let shown = format!("{p:?}");
        assert!(shown.contains("s3.secret-access-key"));
        assert!(!shown.contains("hunter2"));
    }
}
