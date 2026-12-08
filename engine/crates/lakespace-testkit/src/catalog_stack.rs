//! Access to the production-shaped catalog stack (`engine/catalog-stack/`):
//! Polaris on PostgreSQL with credential vending, one principal per engine
//! function.
//!
//! Settings and secrets come from the stack's gitignored `.env` and
//! `principals.env` (directory `LAKESPACE_ENGINE_CATALOG_STACK_DIR`, default
//! `engine/catalog-stack/`). They are read into this process and never
//! printed. Tests that need the stack are `#[ignore]`d; run them after
//! `init-env.sh`, `docker compose up -d --wait` and `bootstrap.sh`.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

use lakespace_iceberg::StorageProfile;
use lakespace_iceberg::catalog::RestCatalogConfig;

/// Engine principals created by `bootstrap.sh`.
pub const PLANNER: &str = "lakespace_planner";
pub const EXECUTOR: &str = "lakespace_executor";
pub const WRITER: &str = "lakespace_writer";
pub const MAINTENANCE: &str = "lakespace_maintenance";

pub struct CatalogStack {
    env: HashMap<String, String>,
}

impl CatalogStack {
    pub fn dir() -> PathBuf {
        std::env::var_os("LAKESPACE_ENGINE_CATALOG_STACK_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| Path::new(env!("CARGO_MANIFEST_DIR")).join("../../catalog-stack"))
    }

    /// Loads the stack's settings and principal credentials; panics with a
    /// setup hint when they are missing.
    pub fn load() -> Self {
        crate::refuse_renamed_engine_env([]);
        let dir = Self::dir();
        let mut env = HashMap::new();
        for file in [".env", "principals.env"] {
            let text = std::fs::read_to_string(dir.join(file)).unwrap_or_else(|_| {
                panic!(
                    "catalog stack not set up: run init-env.sh, docker compose up and \
                     bootstrap.sh in engine/catalog-stack (or set LAKESPACE_ENGINE_CATALOG_STACK_DIR)"
                )
            });
            env.extend(
                text.lines()
                    .filter_map(|l| l.split_once('='))
                    .map(|(k, v)| (k.trim().to_string(), v.trim().to_string())),
            );
        }
        crate::refuse_renamed_engine_env(env.keys().map(String::as_str));
        // A branch whose migrations are not on main runs against its own
        // copy of the engine database, never the shared one.
        if let Ok(db) = std::env::var("LAKESPACE_ENGINE_DB_NAME") {
            env.insert("LAKESPACE_ENGINE_DB_NAME".into(), db);
        }
        Self { env }
    }

    /// The engine database's name: `lakespace_engine`, or `LAKESPACE_ENGINE_DB_NAME`
    /// from the process environment.
    pub fn engine_db_name(&self) -> String {
        self.env
            .get("LAKESPACE_ENGINE_DB_NAME")
            .cloned()
            .unwrap_or_else(|| "lakespace_engine".into())
    }

    fn get(&self, key: &str) -> String {
        self.env
            .get(key)
            .cloned()
            .unwrap_or_else(|| panic!("{key} missing from the catalog stack env files"))
    }

    /// Root of every table the catalog manages (its allowed location).
    pub fn lake_root(&self) -> String {
        format!("s3://{}/warehouse", self.get("LAKE_BUCKET"))
    }

    /// The Polaris realm (`LAKESPACE_POLARIS_REALM`).
    pub fn realm(&self) -> String {
        self.get("LAKESPACE_POLARIS_REALM")
    }

    /// The lake bucket.
    pub fn bucket(&self) -> String {
        self.get("LAKE_BUCKET")
    }

    /// Polaris's management API.
    pub fn management_uri(&self) -> String {
        format!(
            "{}/api/management/v1",
            self.get("LAKESPACE_CATALOG_POLARIS_URI")
                .trim_end_matches("/api/catalog")
        )
    }

    /// `client_id:client_secret` of Polaris's root principal, which creates
    /// catalogs (`bootstrap.sh` signs in with it too). Never print it.
    pub fn root_credential(&self) -> String {
        format!("root:{}", self.get("POLARIS_ROOT_SECRET"))
    }

    /// The `storageConfigInfo` `bootstrap.sh` gives the stack's catalog,
    /// without its allowed locations.
    pub fn storage_config(&self) -> serde_json::Value {
        serde_json::json!({
            "storageType": "S3",
            "endpoint": self.s3_endpoint(),
            "endpointInternal": "http://object-store:9000",
            "stsEndpoint": "http://object-store:9000",
            "stsUnavailable": false,
            "pathStyleAccess": true,
            "roleArn": "arn:aws:iam::000000000000:role/lakespace-lake",
            "kmsUnavailable": true,
            "region": "us-east-1"
        })
    }

    /// The lake's S3 endpoint, which also answers STS.
    pub fn s3_endpoint(&self) -> String {
        self.get("LAKESPACE_CATALOG_S3_ENDPOINT")
    }

    /// The access key ID of the storage user that issues stage credentials
    /// (`minio-init.sh`); its permissions cover the lake's `_stages/` only.
    pub fn stage_vendor_access_key(&self) -> String {
        self.get("LAKESPACE_STAGE_VENDOR_ACCESS_KEY")
    }

    /// That user's secret key. Never print it.
    pub fn stage_vendor_secret(&self) -> String {
        self.get("LAKESPACE_STAGE_VENDOR_SECRET_KEY")
    }

    /// The lake bucket's own storage user (Polaris's), for a test that
    /// places files outside the lake root as a producer would. Never print
    /// the secret.
    pub fn lake_storage_key(&self) -> (String, String) {
        (
            self.get("POLARIS_S3_ACCESS_KEY"),
            self.get("POLARIS_S3_SECRET_KEY"),
        )
    }

    /// The catalog as one engine principal (`lakespace_planner`, ...).
    pub fn catalog_config(&self, principal: &str) -> RestCatalogConfig {
        let key = principal.to_uppercase();
        RestCatalogConfig {
            uri: self.get("LAKESPACE_CATALOG_POLARIS_URI"),
            warehouse: self.get("LAKESPACE_CATALOG_NAME"),
            credential: format!(
                "{}:{}",
                self.get(&format!("{key}_CLIENT_ID")),
                self.get(&format!("{key}_CLIENT_SECRET"))
            ),
            scope: "PRINCIPAL_ROLE:ALL".into(),
        }
    }

    /// A vended storage profile for the lake as `principal`: no storage key,
    /// only non-secret settings. `refresh_before` overrides the reload margin.
    pub fn vended_profile(
        &self,
        principal: &str,
        refresh_before: Option<Duration>,
    ) -> StorageProfile {
        let p = StorageProfile::vended(self.lake_root(), self.catalog_config(principal))
            .with_private_prop("s3.region", "us-east-1")
            .with_private_prop("s3.path-style-access", "true");
        match refresh_before {
            Some(m) => p.with_refresh_before(m),
            None => p,
        }
    }

    /// The engine database ([`Self::engine_db_name`]) as its data-only login, as a
    /// libpq-style configuration string. Holds a password: never print it.
    pub fn engine_db_config(&self) -> String {
        format!(
            "host={} port={} dbname={} user=lakespace_engine_app password={}",
            self.get("LAKESPACE_ENGINE_DB_HOST"),
            self.get("LAKESPACE_ENGINE_DB_PORT"),
            self.engine_db_name(),
            self.get("LAKESPACE_ENGINE_DB_APP_PASSWORD")
        )
    }

    /// The engine database as the owner of its schema, which applies
    /// migrations. Tests use it only to build and remove a scratch schema.
    /// Holds a password: never print it.
    pub fn engine_db_owner_config(&self) -> String {
        format!(
            "host={} port={} dbname={} user=lakespace_engine_owner password={}",
            self.get("LAKESPACE_ENGINE_DB_HOST"),
            self.get("LAKESPACE_ENGINE_DB_PORT"),
            self.engine_db_name(),
            self.get("LAKESPACE_ENGINE_DB_OWNER_PASSWORD")
        )
    }

    /// Every secret of the stack (passwords, keys, principal secrets), for
    /// leak scans. Never print these.
    pub fn secrets(&self) -> Vec<(String, String)> {
        self.env
            .iter()
            .filter(|(k, _)| {
                k.contains("SECRET")
                    || k.contains("PASSWORD")
                    || k.ends_with("_KEY")
                    || k.ends_with("_CLIENT_ID")
            })
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect()
    }
}
