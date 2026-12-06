//! The migrated tables: LakeSpace Iceberg tables, read with LakeSpace's own
//! delete-aware scan (`lakespace-iceberg`), so deletion vectors and schema
//! evolution apply exactly as in a query.
//!
//! The targets file names where the tables are and which export table each
//! one holds:
//!
//! ```json
//! {
//!   "catalog": { "name": "lake", "iceberg": { "uri": "...", "warehouse": "...",
//!                "credential": "...", "lake_root": "s3://..." } },
//!   "tables": [
//!     { "source": "sales.orders", "table": "sales.orders",
//!       "snapshot_id": 123, "accept": ["unique_key"] }
//!   ]
//! }
//! ```
//!
//! `catalog` is a gateway database setting (`DatabaseConfig`): the tool reads
//! through the catalog as that read-only principal with vended, table-scoped
//! credentials and resolves each table's current metadata. For a local
//! warehouse, `local_root` replaces `catalog` and each table names its
//! `metadata_location`. `snapshot_id` pins the snapshot to verify (the
//! current one otherwise). `accept` lists owner decisions for the table
//! (see [`crate::mapping::ACCEPTABLE`]). Credentials never reach a report.
//!
//! `loaded_files` lists the files a pipe of the app already loaded into the
//! source table (W5 R8, Migrated pipes): each by its gateway stage's object
//! ID, its path in the stage, its size and its ETag, as checked in object
//! storage. `load` records their keys (`lakespace.copy.loaded-files`) in the
//! import commit, so the migrated pipe's `COPY INTO` does not load them
//! again; `verify` requires them at the verified snapshot.

use std::collections::BTreeSet;
use std::path::PathBuf;
use std::sync::Arc;

use datafusion::arrow::datatypes::{DataType, Field, Fields, Schema as ArrowSchema};
use datafusion::prelude::{SessionConfig, SessionContext};
use futures::StreamExt;
use iceberg::spec::{FormatVersion, TableMetadata};
use lakespace_gateway::config::DatabaseConfig;
use lakespace_iceberg::catalog::RestCatalogConfig;
use lakespace_iceberg::planner::{self, BindOptions};
use lakespace_iceberg::{LakeSpaceIcebergTableProvider, StorageProfile, StorageProfiles};
use lakespace_sql::plan::copy::file_key;
use lakespace_sql::plan::ddl::NewColumn;
use lakespace_sql::plan::stages::StagedFile;
use serde::Deserialize;

use crate::digest::{ColumnError, Digester, TableDigest};
use crate::mapping::Finding;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TargetsFile {
    #[serde(default)]
    pub catalog: Option<DatabaseConfig>,
    #[serde(default)]
    pub local_root: Option<PathBuf>,
    pub tables: Vec<TargetTable>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TargetTable {
    /// The export table, `database.table`.
    pub source: String,
    /// The Iceberg table, `namespace.table`.
    pub table: String,
    #[serde(default)]
    pub metadata_location: Option<String>,
    #[serde(default)]
    pub snapshot_id: Option<i64>,
    #[serde(default)]
    pub accept: Vec<String>,
    #[serde(default)]
    pub loaded_files: Vec<LoadedFile>,
}

/// A file already loaded into the source table, as a `COPY INTO` of the
/// gateway names it.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LoadedFile {
    /// The object ID of the gateway stage the migrated pipe reads.
    pub stage: String,
    /// The path below the stage's location, without a leading `/`.
    pub path: String,
    pub size: u64,
    /// The object store's ETag, exactly as a stage listing reports it.
    pub etag: String,
}

impl TargetTable {
    /// The load-history keys of [`TargetTable::loaded_files`]. A file
    /// without its stage, path or ETag is refused: its key would not match
    /// the one `COPY INTO` computes, and the file would load again.
    pub fn loaded_keys(&self) -> Result<BTreeSet<String>, String> {
        let mut keys = BTreeSet::new();
        for f in &self.loaded_files {
            let refuse =
                |why: &str| Err(format!("{}: loaded file {:?} {why}", self.source, f.path));
            if f.stage.trim().is_empty() {
                return refuse("names no stage");
            }
            if f.path.is_empty() || f.path.starts_with('/') {
                return refuse("needs its path below the stage, without a leading /");
            }
            if f.etag.is_empty() {
                return refuse("needs its ETag");
            }
            let staged = StagedFile {
                path: f.path.clone(),
                size: f.size,
                last_modified: None,
                etag: Some(f.etag.clone()),
            };
            keys.insert(file_key(&f.stage, &staged));
        }
        Ok(keys)
    }
}

const PROFILE: &str = "migrate";

/// Where the migrated tables are read from.
pub struct Targets {
    profiles: Arc<StorageProfiles>,
    catalog: Option<Arc<dyn iceberg::Catalog>>,
}

/// What reading one target found.
pub struct TargetRead {
    pub snapshot_id: Option<i64>,
    /// Differences in the table itself (format version, schema, values).
    pub mismatches: Vec<Finding>,
    /// The digest, when the table was read to the end.
    pub digest: Option<TableDigest>,
    /// The load-history keys of the read snapshot and its ancestors.
    pub loaded: BTreeSet<String>,
}

impl Targets {
    /// Connects to the catalog, or opens the local warehouse. Exactly one of
    /// them must be set.
    pub async fn open(file: &TargetsFile) -> Result<Targets, String> {
        match (&file.catalog, &file.local_root) {
            (Some(db), None) => {
                let i = &db.iceberg;
                let rest = RestCatalogConfig {
                    uri: i.uri.clone(),
                    warehouse: i.warehouse.clone(),
                    credential: i.credential.clone(),
                    scope: i.scope.clone(),
                };
                let catalog = lakespace_iceberg::catalog::connect_vending(&rest)
                    .await
                    .map_err(|e| format!("catalog {}: {e}", db.name))?;
                let profile = lakespace_gateway::iceberg_source::read_profile(db);
                Ok(Targets {
                    profiles: Arc::new(StorageProfiles::new().with_profile(PROFILE, profile)),
                    catalog: Some(catalog),
                })
            }
            (None, Some(root)) => {
                if !root.is_absolute() {
                    return Err("local_root must be an absolute path".into());
                }
                Ok(Targets {
                    profiles: Arc::new(
                        StorageProfiles::new()
                            .with_profile(PROFILE, StorageProfile::local_fs(root.clone())),
                    ),
                    catalog: None,
                })
            }
            _ => Err("the targets file needs exactly one of catalog and local_root".into()),
        }
    }

    /// The metadata file `t` is read from.
    async fn metadata_location(&self, t: &TargetTable) -> Result<String, String> {
        match (&self.catalog, &t.metadata_location) {
            (Some(c), None) => {
                lakespace_iceberg::catalog::current_metadata_location(c.as_ref(), &t.table)
                    .await
                    .map_err(|e| format!("table {}: {e}", t.table))
            }
            (None, Some(location)) => Ok(location.clone()),
            (Some(_), Some(_)) => Err(format!(
                "table {}: metadata_location is for a local warehouse; the catalog names the current one",
                t.table
            )),
            (None, None) => Err(format!(
                "table {}: a local warehouse needs its metadata_location",
                t.table
            )),
        }
    }

    /// Reads `t` and digests `columns` of it. The table must be format
    /// version 3 with exactly the schema `CREATE TABLE` gives the columns.
    pub async fn read(&self, t: &TargetTable, columns: &[NewColumn]) -> Result<TargetRead, String> {
        let location = self.metadata_location(t).await?;
        let table = planner::load_table(&self.profiles, PROFILE, &location, &t.table)
            .await
            .map_err(|e| format!("table {}: {e}", t.table))?;
        let mut out = TargetRead {
            snapshot_id: None,
            mismatches: vec![],
            digest: None,
            loaded: BTreeSet::new(),
        };
        let metadata = table.metadata();
        if let Some(f) = format_finding(metadata) {
            out.mismatches.push(f);
            return Ok(out);
        }
        let options = BindOptions {
            snapshot_id: t.snapshot_id,
            ..Default::default()
        };
        let provider = LakeSpaceIcebergTableProvider::bind(
            &self.profiles,
            PROFILE,
            &t.table,
            &location,
            &options,
        )
        .await
        .map_err(|e| format!("table {}: {e}", t.table))?;
        let binding = provider.binding();
        out.snapshot_id = metadata
            .snapshot_by_id(binding.snapshot_id)
            .map(|s| s.snapshot_id());
        out.loaded = lakespace_iceberg_write::loads::history_at(metadata, out.snapshot_id).loaded;
        let schema = metadata
            .schema_by_id(binding.schema_id)
            .ok_or_else(|| format!("table {}: the snapshot's schema is missing", t.table))?;
        if let Some(f) = shape_finding(&t.table, metadata, schema, columns)? {
            out.mismatches.push(f);
            return Ok(out);
        }
        let ctx = SessionContext::new_with_config(
            SessionConfig::new().with_extension(self.profiles.clone()),
        );
        let mut rows = ctx
            .read_table(Arc::new(provider))
            .map_err(|e| format!("table {}: {e}", t.table))?
            .execute_stream()
            .await
            .map_err(|e| format!("table {}: {e}", t.table))?;
        let mut digester = Digester::new(columns)?;
        let mut failed = vec![false; columns.len()];
        while let Some(batch) = rows.next().await {
            let batch = batch.map_err(|e| format!("table {}: {e}", t.table))?;
            let mut conformed = vec![];
            for (i, c) in columns.iter().enumerate() {
                let array = batch.column_by_name(&c.name).ok_or_else(|| {
                    format!("table {}: column {} is not in the read", t.table, c.name)
                })?;
                match digester.conform(i, array) {
                    Ok(a) => conformed.push(a),
                    Err(e) => {
                        if !failed[i] {
                            failed[i] = true;
                            out.mismatches.push(column_finding(&c.name, "target", &e));
                        }
                    }
                }
            }
            if conformed.len() == columns.len() {
                digester.update(&conformed)?;
            }
        }
        if failed.iter().all(|f| !f) {
            out.digest = Some(digester.finish());
        }
        Ok(out)
    }
}

fn format_finding(metadata: &TableMetadata) -> Option<Finding> {
    (metadata.format_version() != FormatVersion::V3).then(|| Finding {
        column: None,
        code: "target_format_version",
        detail: format!(
            "the table is Iceberg format {}, not 3",
            metadata.format_version()
        ),
    })
}

/// Why `schema` of table `name` cannot hold `columns`: a format other than
/// 3, or another schema than `CREATE TABLE` gives the columns (names, types,
/// including the declared `SMALLINT` and `VARCHAR(n)`, and `NOT NULL`).
pub fn shape_finding(
    name: &str,
    metadata: &TableMetadata,
    schema: &iceberg::spec::Schema,
    columns: &[NewColumn],
) -> Result<Option<Finding>, String> {
    if let Some(f) = format_finding(metadata) {
        return Ok(Some(f));
    }
    let (expected, declared) = lakespace_gateway::iceberg_source::iceberg_schema_declared(columns)
        .map_err(|e| format!("table {name}: {}", e.message))?;
    // SMALLINT and VARCHAR(n) are declared in a table property; a table
    // without the same declarations would accept values the column refuses.
    let same_declared = lakespace_iceberg_write::values::declared_types(metadata.properties())
        .is_ok_and(|d| d == declared);
    let shape = |s: &iceberg::spec::Schema| {
        iceberg::arrow::schema_to_arrow_schema(s)
            .map(|a| plain_schema(&a))
            .map_err(|e| format!("table {name}: {e}"))
    };
    Ok(
        (shape(schema)? != shape(&expected)? || !same_declared).then(|| Finding {
            column: None,
            code: "target_schema",
            detail: "the table's columns differ from the mapped columns (names, types or NOT NULL)"
                .into(),
        }),
    )
}

/// The finding for a column whose values cannot be compared. `side` is
/// `export` or `target`.
pub fn column_finding(column: &str, side: &str, e: &ColumnError) -> Finding {
    let (code, detail) = match e {
        ColumnError::Incompatible { found } => (
            "column_type",
            format!("the {side} holds {found}, which is not the mapped kind of type"),
        ),
        ColumnError::Inexact => (
            "inexact_value",
            format!("a {side} value does not convert exactly to the mapped type"),
        ),
        ColumnError::NullInNotNull => (
            "null_in_not_null",
            format!("the {side} holds NULL in a NOT NULL column"),
        ),
    };
    Finding {
        column: Some(column.to_owned()),
        code,
        detail,
    }
}

/// `schema` without field metadata (Iceberg field IDs), for comparing shapes.
fn plain_schema(schema: &ArrowSchema) -> Vec<Field> {
    schema.fields().iter().map(|f| plain_field(f)).collect()
}

fn plain_field(f: &Field) -> Field {
    Field::new(f.name(), plain_type(f.data_type()), f.is_nullable())
}

fn plain_type(t: &DataType) -> DataType {
    match t {
        DataType::List(f) => DataType::List(Arc::new(plain_field(f))),
        DataType::LargeList(f) => DataType::LargeList(Arc::new(plain_field(f))),
        DataType::Map(f, sorted) => DataType::Map(Arc::new(plain_field(f)), *sorted),
        DataType::Struct(fields) => DataType::Struct(Fields::from(
            fields.iter().map(|f| plain_field(f)).collect::<Vec<_>>(),
        )),
        t => t.clone(),
    }
}
