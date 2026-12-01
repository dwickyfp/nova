//! TPC-H on the research stack (R2 benchmarks).
//!
//! Data comes from `tpchgen` (a dbgen-compatible generator) and is written by
//! Nova's writer into Polaris tables on MinIO, one namespace per format
//! version (`tpch_sf<N>_v2`, `tpch_sf<N>_v3`). The delete-heavy variant is a
//! later snapshot of the same tables: two merge-on-read DELETE rounds on
//! `orders` and `lineitem` (v3 deletion vectors, v2 position-delete files).
//! The queries are DataFusion 56's TPC-H texts (`engine/research/bench/tpch/queries`).

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use datafusion::arrow::array::{AsArray, BooleanArray};
use datafusion::arrow::datatypes::{DataType, Field, Int64Type, Schema as ArrowSchema};
use datafusion::arrow::error::ArrowError;
use datafusion::arrow::record_batch::RecordBatch;
use iceberg::spec::{FormatVersion, Schema};
use iceberg::{Catalog, NamespaceIdent, TableCreation, TableIdent};
use iceberg_catalog_rest::RestCatalog;
use nova_iceberg_write::actions::{self, RowPredicate};
use nova_iceberg_write::files::{self, DataWriter, WriteOptions};
use nova_iceberg_write::producer::{Change, SpecFile};
use nova_iceberg_write::txn::{CommitReport, Coordinator};
use serde::{Deserialize, Serialize};
use tpchgen::generators::{
    CustomerGenerator, LineItemGenerator, NationGenerator, OrderGenerator, PartGenerator,
    PartSuppGenerator, RegionGenerator, SupplierGenerator,
};
use tpchgen_arrow::{
    CustomerArrow, LineItemArrow, NationArrow, OrderArrow, PartArrow, PartSuppArrow, RegionArrow,
    SupplierArrow,
};

/// Load order: small tables first.
pub const TABLES: [&str; 8] = [
    "region", "nation", "supplier", "customer", "part", "partsupp", "orders", "lineitem",
];

/// Data files roll at 128 MiB, so the large tables have enough files for
/// file-level parallelism and a rewrite holds one modest file in memory.
pub const TARGET_FILE_SIZE: usize = 128 * 1024 * 1024;

/// Delete-heavy rounds: each removes the orders whose key is `k` mod 10, and
/// their line items (20% of both tables after two rounds).
pub const DELETE_ROUNDS: [i64; 2] = [0, 5];

type Batches = Box<dyn Iterator<Item = Result<RecordBatch, ArrowError>> + Send>;

/// Rows of `part` (1-based) of `parts` of a table at scale factor `sf`.
pub fn generate(table: &str, sf: f64, part: i32, parts: i32) -> Batches {
    match table {
        "region" => Box::new(RegionArrow::new(RegionGenerator::new(sf, part, parts))),
        "nation" => Box::new(NationArrow::new(NationGenerator::new(sf, part, parts))),
        "supplier" => Box::new(SupplierArrow::new(SupplierGenerator::new(sf, part, parts))),
        "customer" => Box::new(CustomerArrow::new(CustomerGenerator::new(sf, part, parts))),
        "part" => Box::new(PartArrow::new(PartGenerator::new(sf, part, parts))),
        "partsupp" => Box::new(PartSuppArrow::new(PartSuppGenerator::new(sf, part, parts))),
        "orders" => Box::new(OrderArrow::new(OrderGenerator::new(sf, part, parts))),
        "lineitem" => Box::new(LineItemArrow::new(LineItemGenerator::new(sf, part, parts))),
        other => panic!("not a TPC-H table: {other}"),
    }
}

fn generator_schema(table: &str) -> Arc<ArrowSchema> {
    match table {
        "region" => RegionArrow::schema_ref(),
        "nation" => NationArrow::schema_ref(),
        "supplier" => SupplierArrow::schema_ref(),
        "customer" => CustomerArrow::schema_ref(),
        "part" => PartArrow::schema_ref(),
        "partsupp" => PartSuppArrow::schema_ref(),
        "orders" => OrderArrow::schema_ref(),
        "lineitem" => LineItemArrow::schema_ref(),
        other => panic!("not a TPC-H table: {other}"),
    }
}

/// The Iceberg schema: the generator's columns, with string views as strings
/// and field ids assigned in column order.
pub fn iceberg_schema(table: &str) -> iceberg::Result<Schema> {
    let fields: Vec<Field> = generator_schema(table)
        .fields()
        .iter()
        .map(|f| match f.data_type() {
            DataType::Utf8View => f.as_ref().clone().with_data_type(DataType::Utf8),
            _ => f.as_ref().clone(),
        })
        .collect();
    iceberg::arrow::arrow_schema_to_schema_auto_assign_ids(&ArrowSchema::new(fields))
}

/// Generator parts per table, so large tables load in parallel.
pub fn parts(table: &str, sf: f64) -> i32 {
    let p = match table {
        "region" | "nation" => 1,
        "lineitem" | "orders" => 8,
        _ => 4,
    };
    if sf < 1.0 { 1 } else { p }
}

pub fn namespace(sf: f64, fv: FormatVersion) -> String {
    format!("tpch_sf{}_v{}", sf_label(sf), fv as u8)
}

pub fn sf_label(sf: f64) -> String {
    format!("{sf}").replace('.', "_")
}

/// Creates the table when missing. Returns true when it already has a snapshot.
pub async fn ensure_table(
    catalog: &RestCatalog,
    ns: &str,
    table: &str,
    fv: FormatVersion,
) -> iceberg::Result<bool> {
    let nsi = NamespaceIdent::new(ns.into());
    if !catalog.namespace_exists(&nsi).await? {
        catalog.create_namespace(&nsi, HashMap::new()).await?;
    }
    let ident = TableIdent::new(nsi.clone(), table.into());
    if catalog.table_exists(&ident).await? {
        let t = catalog.load_table(&ident).await?;
        return Ok(t.metadata().current_snapshot().is_some());
    }
    catalog
        .create_table(
            &nsi,
            TableCreation::builder()
                .name(table.into())
                .schema(iceberg_schema(table)?)
                .format_version(fv)
                .properties(HashMap::from([
                    ("format-version".to_string(), (fv as u8).to_string()),
                    (
                        "write.parquet.compression-codec".to_string(),
                        "zstd".to_string(),
                    ),
                    (
                        "write.target-file-size-bytes".to_string(),
                        TARGET_FILE_SIZE.to_string(),
                    ),
                ]))
                .build(),
        )
        .await?;
    Ok(false)
}

/// Generates and appends a whole table in one Nova transaction, with one
/// writer per generator part.
pub async fn load_table(
    c: &Coordinator,
    ns: &str,
    table: &str,
    sf: f64,
) -> iceberg::Result<CommitReport> {
    let mut txn = c.begin(&format!("{ns}.{table}"), "tpch-load").await?;
    let md = txn.base.metadata().clone();
    let schema = files::write_schema(md.current_schema(), false)?;
    let opts = WriteOptions::from_table(&md)?;
    let io = c
        .file_io(&format!("{ns}.{table}"), &txn.intent.write_prefix)
        .await?;
    let n = parts(table, sf);
    let mut tasks = Vec::new();
    for part in 1..=n {
        let (io, schema, opts) = (io.clone(), schema.clone(), opts.clone());
        let prefix = txn.intent.write_prefix.clone();
        let table = table.to_string();
        tasks.push(tokio::spawn(async move {
            let mut w =
                DataWriter::with_options(&io, schema, &prefix, &format!("part-{part:02}"), &opts)
                    .await?;
            for batch in generate(&table, sf, part, n) {
                w.write(&batch.map_err(files::err)?).await?;
            }
            w.close().await
        }));
    }
    let mut added = Vec::new();
    for t in tasks {
        for file in t.await.map_err(files::err)?? {
            added.push(SpecFile {
                file,
                spec_id: md.default_partition_spec_id(),
            });
        }
    }
    c.commit(
        &mut txn,
        Change {
            added_data: added,
            ..Default::default()
        },
    )
    .await
}

fn key_mod(column: &'static str, k: i64) -> RowPredicate {
    Arc::new(move |b: &RecordBatch| {
        let keys = b
            .column_by_name(column)
            .ok_or_else(|| files::err(format!("no {column}")))?
            .as_primitive::<Int64Type>();
        Ok(BooleanArray::from_iter(
            keys.values().iter().map(|v| Some(v % 10 == k)),
        ))
    })
}

/// One delete-heavy round: merge-on-read DELETE of orders and line items whose
/// order key is `k` mod 10.
pub async fn delete_round(c: &Coordinator, ns: &str, k: i64) -> iceberg::Result<Vec<CommitReport>> {
    Ok(vec![
        actions::delete_mor(c, &format!("{ns}.orders"), key_mod("o_orderkey", k)).await?,
        actions::delete_mor(c, &format!("{ns}.lineitem"), key_mod("l_orderkey", k)).await?,
    ])
}

/// The SQL predicate equivalent to every delete round, for the reference.
pub fn kept_predicate(column: &str) -> String {
    let ks: Vec<String> = DELETE_ROUNDS.iter().map(|k| k.to_string()).collect();
    format!("{column} % 10 NOT IN ({})", ks.join(", "))
}

/// Snapshot ids of one namespace: after the load and after the delete rounds.
#[derive(Debug, Default, Clone, Serialize, Deserialize)]
pub struct Snapshots {
    pub base: BTreeMap<String, i64>,
    pub deletes: BTreeMap<String, i64>,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
pub struct Manifest {
    pub scale_factor: f64,
    /// Namespace -> snapshots.
    pub namespaces: BTreeMap<String, Snapshots>,
}

impl Manifest {
    pub fn path(sf: f64) -> PathBuf {
        crate::cluster::evidence_dir()
            .join("tpch")
            .join(format!("sf{}-manifest.json", sf_label(sf)))
    }

    pub fn load(sf: f64) -> Self {
        std::fs::read(Self::path(sf))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or(Manifest {
                scale_factor: sf,
                ..Default::default()
            })
    }

    pub fn save(&self) -> std::io::Result<()> {
        let p = Self::path(self.scale_factor);
        std::fs::create_dir_all(p.parent().unwrap())?;
        std::fs::write(p, serde_json::to_vec_pretty(self)?)
    }
}

/// The 22 queries: `(number, statements)`. Q15 creates and drops a view; the
/// timed statement is the one that returns rows.
pub fn queries(dir: &Path) -> Vec<(u32, Vec<String>)> {
    (1..=22)
        .map(|q| {
            let text = std::fs::read_to_string(dir.join(format!("q{q}.sql")))
                .unwrap_or_else(|e| panic!("q{q}: {e}"));
            let stmts = text
                .split(';')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .collect();
            (q, stmts)
        })
        .collect()
}

pub fn queries_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../bench/tpch/queries")
}
