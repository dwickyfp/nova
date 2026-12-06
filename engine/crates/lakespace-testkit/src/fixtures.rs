//! The Iceberg Java fixture manifest written by `engine/fixtures/generate.sh`.

use std::path::{Path, PathBuf};

use serde::Deserialize;

#[derive(Debug, Clone, Deserialize)]
pub struct Manifest {
    pub writer: String,
    /// Catalog namespace of the tables ("nova" locally, "fixtures" in Polaris).
    #[serde(default = "default_namespace")]
    pub namespace: String,
    pub table_property_canary: String,
    pub tables: Vec<FixtureTable>,
    #[serde(skip)]
    pub root: PathBuf,
}

#[derive(Debug, Clone, Deserialize)]
pub struct FixtureTable {
    pub table: String,
    pub format_version: u8,
    pub metadata_location: String,
    pub snapshots: Vec<FixtureSnapshot>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct FixtureSnapshot {
    pub label: String,
    pub snapshot_id: i64,
    pub schema_id: i32,
    pub format_version: u8,
    pub rows: usize,
    pub data_files: usize,
    pub delete_refs: usize,
    pub dv_refs: usize,
    pub expected: String,
    /// Row lineage reference (v3 tables only).
    pub lineage: Option<String>,
}

fn default_namespace() -> String {
    "nova".into()
}

impl Manifest {
    /// Loads `$LAKESPACE_ENGINE_FIXTURES/fixtures.json` (default `engine/target/fixtures`).
    pub fn load() -> Manifest {
        Self::load_from("LAKESPACE_ENGINE_FIXTURES", "fixtures")
    }

    /// The same tables written into the test stack's Polaris catalog
    /// (`$LAKESPACE_ENGINE_POLARIS_FIXTURES`, default `engine/target/fixtures-polaris`).
    pub fn load_polaris() -> Manifest {
        Self::load_from("LAKESPACE_ENGINE_POLARIS_FIXTURES", "fixtures-polaris")
    }

    fn load_from(var: &str, default_dir: &str) -> Manifest {
        crate::refuse_renamed_engine_env([]);
        let root = std::env::var_os(var).map(PathBuf::from).unwrap_or_else(|| {
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../target")
                .join(default_dir)
        });
        let root = root.canonicalize().unwrap_or_else(|_| {
            panic!(
                "fixtures not found at {}; run engine/fixtures/generate.sh first",
                root.display()
            )
        });
        let text = std::fs::read_to_string(root.join("fixtures.json")).expect("fixtures.json");
        let mut m: Manifest = serde_json::from_str(&text).expect("valid fixtures.json");
        m.root = root;
        m
    }

    pub fn warehouse(&self) -> PathBuf {
        self.root.join("warehouse")
    }

    pub fn table(&self, name: &str) -> &FixtureTable {
        self.tables
            .iter()
            .find(|t| t.table == name)
            .unwrap_or_else(|| panic!("no fixture {name}"))
    }

    /// Reference rows (Iceberg Java generic reader) for one snapshot.
    pub fn expected_rows(&self, snapshot: &FixtureSnapshot) -> Vec<String> {
        self.reference(&snapshot.expected)
    }

    /// Canonical sorted rows of one reference file under the fixture root.
    pub fn reference(&self, relative: &str) -> Vec<String> {
        let text = std::fs::read_to_string(self.root.join(relative)).expect("expected rows");
        let mut rows: Vec<String> = text
            .lines()
            .filter(|l| !l.is_empty())
            .map(|l| {
                let v: serde_json::Value = serde_json::from_str(l).expect("expected row is JSON");
                serde_json::to_string(&v).expect("serializes")
            })
            .collect();
        rows.sort();
        rows
    }

    /// Replaces the machine-specific fixture root in a path, for reports.
    pub fn redact(&self, path: &str) -> String {
        let root = self.root.to_string_lossy();
        path.replace(&format!("file:{root}"), "<fixtures>")
            .replace(root.as_ref(), "<fixtures>")
    }
}
