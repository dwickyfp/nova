//! Local fixtures: an export directory and Iceberg tables in a local
//! warehouse, created through iceberg-rust's in-memory catalog with the
//! schema the gateway's `CREATE TABLE` gives.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use datafusion::arrow::record_batch::RecordBatch;
use datafusion::parquet::arrow::ArrowWriter;
use iceberg::io::LocalFsStorageFactory;
use iceberg::memory::{MEMORY_CATALOG_WAREHOUSE, MemoryCatalogBuilder};
use iceberg::spec::FormatVersion;
use iceberg::transaction::{ApplyTransactionAction, Transaction};
use iceberg::{Catalog, CatalogBuilder, NamespaceIdent, TableCreation};
use lakespace_iceberg_write::files::{self, WriteOptions};
use lakespace_sql::plan::ddl::NewColumn;
use serde_json::json;

/// One export table to write.
pub(crate) struct ExportSpec<'a> {
    pub(crate) table: &'a str,
    pub(crate) ddl: &'a str,
    /// Rows the source counted.
    pub(crate) rows: u64,
    /// One Parquet file per entry.
    pub(crate) files: Vec<Vec<RecordBatch>>,
}

/// Writes `dir/manifest.json`, the definitions and the Parquet files of
/// database `sales`.
pub(crate) fn write_export(dir: &Path, tables: &[ExportSpec]) {
    let mut listed = vec![];
    for t in tables {
        let base = dir.join("sales");
        std::fs::create_dir_all(base.join(t.table)).unwrap();
        std::fs::write(base.join(format!("{}.sql", t.table)), t.ddl).unwrap();
        let mut names = vec![];
        for (i, batches) in t.files.iter().enumerate() {
            let rel = format!("sales/{}/{i}.parquet", t.table);
            let file = std::fs::File::create(dir.join(&rel)).unwrap();
            let mut w = ArrowWriter::try_new(file, batches[0].schema(), None).unwrap();
            for b in batches {
                w.write(b).unwrap();
            }
            w.close().unwrap();
            names.push(rel);
        }
        listed.push(json!({
            "database": "sales",
            "table": t.table,
            "rows": t.rows,
            "ddl": format!("sales/{}.sql", t.table),
            "files": names,
        }));
    }
    let manifest = json!({"format": "lakespace-starrocks-export/1", "tables": listed});
    std::fs::write(dir.join("manifest.json"), manifest.to_string()).unwrap();
}

/// A local warehouse under `root`.
pub(crate) struct Warehouse {
    pub(crate) root: PathBuf,
    catalog: iceberg::MemoryCatalog,
}

impl Warehouse {
    pub(crate) async fn new(root: &Path) -> Warehouse {
        let root = root.canonicalize().unwrap();
        let catalog = MemoryCatalogBuilder::default()
            .with_storage_factory(Arc::new(LocalFsStorageFactory))
            .load(
                "local",
                HashMap::from([(
                    MEMORY_CATALOG_WAREHOUSE.to_string(),
                    format!("file://{}", root.display()),
                )]),
            )
            .await
            .unwrap();
        catalog
            .create_namespace(&NamespaceIdent::new("sales".into()), HashMap::new())
            .await
            .unwrap();
        Warehouse { root, catalog }
    }

    /// Creates `sales.<name>` with the gateway's schema for `columns`, and
    /// its declared types when `declare` holds.
    async fn create(
        &self,
        name: &str,
        columns: &[NewColumn],
        version: FormatVersion,
        declare: bool,
    ) -> iceberg::table::Table {
        let (schema, declared) =
            lakespace_gateway::iceberg_source::iceberg_schema_declared(columns).unwrap();
        let properties = lakespace_iceberg_write::values::declared_property(&declared)
            .filter(|_| declare)
            .map(|d| {
                (
                    lakespace_iceberg_write::values::DECLARED_TYPES.to_string(),
                    d,
                )
            });
        let creation = TableCreation::builder()
            .name(name.into())
            .schema(schema)
            .format_version(version)
            .properties(properties)
            .build();
        self.catalog
            .create_table(&NamespaceIdent::new("sales".into()), creation)
            .await
            .unwrap()
    }

    /// Creates `sales.<name>` without rows, as `CREATE TABLE` does, and
    /// returns its metadata location.
    pub(crate) async fn empty(
        &self,
        name: &str,
        columns: &[NewColumn],
        version: FormatVersion,
    ) -> String {
        let table = self.create(name, columns, version, true).await;
        table.metadata_location().unwrap().to_owned()
    }

    /// Creates `sales.<name>`, appends `batches` in one snapshot, and
    /// returns its metadata location.
    pub(crate) async fn table(
        &self,
        name: &str,
        columns: &[NewColumn],
        version: FormatVersion,
        batches: Vec<RecordBatch>,
    ) -> String {
        self.table_declaring(name, columns, version, batches, true)
            .await
    }

    /// [`Self::table`], declaring `SMALLINT` and `VARCHAR(n)` columns only
    /// when `declare` holds.
    pub(crate) async fn table_declaring(
        &self,
        name: &str,
        columns: &[NewColumn],
        version: FormatVersion,
        batches: Vec<RecordBatch>,
        declare: bool,
    ) -> String {
        let table = self.create(name, columns, version, declare).await;
        let schema = table.metadata().current_schema().clone();
        let target = files::arrow_schema(&schema).unwrap();
        let batches: Vec<RecordBatch> = batches
            .iter()
            .map(|b| files::conform(b, &target).unwrap())
            .collect();
        let data = files::write_data_files(
            table.file_io(),
            schema,
            table.metadata().default_partition_spec().clone(),
            &format!("{}/data", table.metadata().location()),
            "part",
            &WriteOptions::default(),
            batches,
        )
        .await
        .unwrap();
        let tx = Transaction::new(&table);
        let tx = tx.fast_append().add_data_files(data).apply(tx).unwrap();
        let table = tx.commit(&self.catalog).await.unwrap();
        table.metadata_location().unwrap().to_owned()
    }
}
