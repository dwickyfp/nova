//! Access to the research stack (`engine/research/research-stack`): Polaris and MinIO.
//!
//! Secrets are read from the stack's gitignored `.env` into this process and
//! are never printed. Tests that need the stack are `#[ignore]`d and run with
//! `cargo test -- --ignored` after `docker compose up` and `bootstrap.sh`.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use nova_iceberg::catalog::RestCatalogConfig;
use nova_iceberg::{StorageProfile, StorageProfiles};

/// Storage profile name for the research bucket.
pub const LAKE_PROFILE: &str = "lake";
/// Root of every table the research catalog manages.
pub const LAKE_ROOT: &str = "s3://nova-research/warehouse";
/// The research bucket.
pub const LAKE_BUCKET: &str = "nova-research";
const S3_ENDPOINT: &str = "http://127.0.0.1:29100";
const POLARIS_URI: &str = "http://127.0.0.1:28181/api/catalog";

pub struct ResearchStack {
    env: HashMap<String, String>,
}

impl ResearchStack {
    pub fn env_file() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../research-stack/.env")
    }

    /// Environment for the product's Iceberg Java programs (`engine/fixtures/`
    /// `generate.sh --polaris`, `readback.sh`), which default to the test
    /// stack: the research stack's `.env` and its catalog, Polaris and MinIO.
    pub fn java_env() -> [(&'static str, String); 4] {
        [
            (
                "NOVA_ENGINE_TEST_STACK_ENV",
                Self::env_file().to_string_lossy().into_owned(),
            ),
            ("NOVA_TEST_CATALOG", "nova_research".into()),
            ("NOVA_TEST_POLARIS_URI", POLARIS_URI.into()),
            ("NOVA_TEST_S3_ENDPOINT", S3_ENDPOINT.into()),
        ]
    }

    /// Loads the stack's secrets; panics with a setup hint when missing.
    pub fn load() -> Self {
        let path = Self::env_file();
        let text = std::fs::read_to_string(&path).unwrap_or_else(|_| {
            panic!("research stack not configured: run engine/research/research-stack/init-env.sh, docker compose up -d and bootstrap.sh")
        });
        let env = text
            .lines()
            .filter_map(|l| l.split_once('='))
            .map(|(k, v)| (k.trim().to_string(), v.trim().to_string()))
            .collect();
        Self { env }
    }

    fn get(&self, key: &str) -> String {
        self.env
            .get(key)
            .cloned()
            .unwrap_or_else(|| panic!("{key} missing from the research stack .env"))
    }

    /// The Polaris catalog, as the bootstrap principal.
    pub fn catalog_config(&self) -> RestCatalogConfig {
        RestCatalogConfig {
            uri: POLARIS_URI.into(),
            warehouse: "nova_research".into(),
            credential: format!("root:{}", self.get("POLARIS_ROOT_SECRET")),
            scope: "PRINCIPAL_ROLE:ALL".into(),
        }
    }

    fn profile(&self, access: &str, secret: &str) -> StorageProfiles {
        StorageProfiles::new().with_profile(
            LAKE_PROFILE,
            StorageProfile::s3(LAKE_ROOT)
                .with_private_prop("s3.endpoint", S3_ENDPOINT)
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

    /// An object store on the research bucket with the read-only keys, for the
    /// plain-Parquet reference reader. The keys stay in this process.
    pub fn reader_object_store(&self) -> object_store::Result<object_store::aws::AmazonS3> {
        object_store::aws::AmazonS3Builder::new()
            .with_bucket_name(LAKE_BUCKET)
            .with_endpoint(S3_ENDPOINT)
            .with_region("us-east-1")
            .with_allow_http(true)
            .with_virtual_hosted_style_request(false)
            .with_access_key_id(self.get("EXECUTOR_S3_ACCESS_KEY"))
            .with_secret_access_key(self.get("EXECUTOR_S3_SECRET_KEY"))
            .build()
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
