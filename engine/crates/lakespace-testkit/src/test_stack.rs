//! Access to the Polaris + MinIO test stack.
//!
//! The stack's settings come from an env file (`LAKESPACE_ENGINE_TEST_STACK_ENV`,
//! default `engine/test-stack/.env`). Until the official test stack lands,
//! point the variable at an equivalent local stack (see the engine README).
//!
//! Secrets are read from the stack's gitignored `.env` into this process and
//! are never printed. Tests that need the stack are `#[ignore]`d and run with
//! `cargo test -- --ignored` after `docker compose up` and `bootstrap.sh`.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use lakespace_iceberg::catalog::RestCatalogConfig;
use lakespace_iceberg::{StorageProfile, StorageProfiles};

/// Storage profile name for the test bucket.
pub const LAKE_PROFILE: &str = "lake";
/// Connection settings the env file may override; the defaults are the
/// official stack's (`engine/test-stack/`).
const DEFAULTS: [(&str, &str); 4] = [
    ("LAKESPACE_TEST_S3_ENDPOINT", "http://127.0.0.1:29110"),
    (
        "LAKESPACE_TEST_POLARIS_URI",
        "http://127.0.0.1:28191/api/catalog",
    ),
    ("LAKESPACE_TEST_CATALOG", "nova_test"),
    ("LAKESPACE_TEST_BUCKET", "nova-test"),
];

pub struct TestStack {
    env: HashMap<String, String>,
}

impl TestStack {
    pub fn env_file() -> PathBuf {
        std::env::var_os("LAKESPACE_ENGINE_TEST_STACK_ENV")
            .map(PathBuf::from)
            .unwrap_or_else(|| Path::new(env!("CARGO_MANIFEST_DIR")).join("../../test-stack/.env"))
    }

    /// Loads the stack's secrets; panics with a setup hint when missing.
    pub fn load() -> Self {
        crate::refuse_renamed_engine_env([]);
        let path = Self::env_file();
        let text = std::fs::read_to_string(&path).unwrap_or_else(|_| {
            panic!("Polaris/MinIO test stack not configured: set LAKESPACE_ENGINE_TEST_STACK_ENV to its env file")
        });
        let env = text
            .lines()
            .filter_map(|l| l.split_once('='))
            .map(|(k, v)| (k.trim().to_string(), v.trim().to_string()))
            .collect::<HashMap<_, _>>();
        crate::refuse_renamed_engine_env(env.keys().map(String::as_str));
        Self { env }
    }

    fn get(&self, key: &str) -> String {
        self.env
            .get(key)
            .cloned()
            .or_else(|| {
                DEFAULTS
                    .iter()
                    .find(|(k, _)| *k == key)
                    .map(|(_, v)| v.to_string())
            })
            .unwrap_or_else(|| panic!("{key} missing from the test stack env file"))
    }

    /// The bucket every test table lives in.
    pub fn bucket(&self) -> String {
        self.get("LAKESPACE_TEST_BUCKET")
    }

    /// Root of every table the test catalog manages.
    pub fn lake_root(&self) -> String {
        format!("s3://{}/warehouse", self.bucket())
    }

    /// The Polaris catalog, as the bootstrap principal.
    pub fn catalog_config(&self) -> RestCatalogConfig {
        RestCatalogConfig {
            uri: self.get("LAKESPACE_TEST_POLARIS_URI"),
            warehouse: self.get("LAKESPACE_TEST_CATALOG"),
            credential: format!("root:{}", self.get("POLARIS_ROOT_SECRET")),
            scope: "PRINCIPAL_ROLE:ALL".into(),
        }
    }

    fn profile(&self, access: &str, secret: &str) -> StorageProfiles {
        StorageProfiles::new().with_profile(
            LAKE_PROFILE,
            StorageProfile::s3(self.lake_root())
                .with_private_prop("s3.endpoint", self.get("LAKESPACE_TEST_S3_ENDPOINT"))
                .with_private_prop("s3.region", "us-east-1")
                .with_private_prop("s3.path-style-access", "true")
                .with_private_prop("s3.access-key-id", self.get(access))
                .with_private_prop("s3.secret-access-key", self.get(secret)),
        )
    }

    /// Read-only keys, used by the client, scheduler and executors for scans.
    pub fn reader_profiles(&self) -> StorageProfiles {
        self.profile("EXECUTOR_S3_ACCESS_KEY", "EXECUTOR_S3_SECRET_KEY")
    }

    /// Read-write keys, used only by writers.
    pub fn writer_profiles(&self) -> StorageProfiles {
        self.profile("WRITER_S3_ACCESS_KEY", "WRITER_S3_SECRET_KEY")
    }

    /// Every secret of the stack, for leak scans. Never print these.
    pub fn secrets(&self) -> Vec<(String, String)> {
        self.env
            .iter()
            .filter(|(k, _)| k.contains("SECRET") || k.contains("PASSWORD"))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect()
    }
}
