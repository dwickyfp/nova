//! Helpers for the write tests against the Polaris + MinIO test stack.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use datafusion::arrow::array::{
    AsArray, BooleanArray, Int32Array, Int64Array, RecordBatch, StringArray,
};
use datafusion::arrow::datatypes::{DataType, Field, Int32Type, Int64Type, Schema as ArrowSchema};
use datafusion::prelude::{SessionConfig, SessionContext};
use iceberg::spec::{
    FormatVersion, NestedField, PartitionSpec, PrimitiveType, Schema, Transform, Type,
};
use iceberg::{Catalog, NamespaceIdent, TableCreation, TableIdent};
use iceberg_catalog_rest::RestCatalog;
use lakespace_iceberg::{BindOptions, LakeSpaceIcebergTableProvider};
use lakespace_iceberg_write::actions::{RowPredicate, RowUpdate};
use lakespace_iceberg_write::intent::IntentStore;
use lakespace_iceberg_write::rest::{CommitPort, RestCommitPort};
use lakespace_iceberg_write::txn::Coordinator;

use serde_json::Value;

use crate::canonical;
use crate::test_stack::{LAKE_PROFILE, TestStack};

pub const WRITE_NS: &str = "writes";

/// `orders(id long, region string, qty int)`.
pub fn orders_schema() -> Schema {
    Schema::builder()
        .with_fields(vec![
            NestedField::required(1, "id", Type::Primitive(PrimitiveType::Long)).into(),
            NestedField::optional(2, "region", Type::Primitive(PrimitiveType::String)).into(),
            NestedField::optional(3, "qty", Type::Primitive(PrimitiveType::Int)).into(),
        ])
        .build()
        .unwrap()
}

/// Rows `id in ids`, region by `id % 4`, qty `id % 100`.
pub fn orders(ids: std::ops::Range<i64>) -> RecordBatch {
    let schema = Arc::new(ArrowSchema::new(vec![
        Field::new("id", DataType::Int64, false),
        Field::new("region", DataType::Utf8, true),
        Field::new("qty", DataType::Int32, true),
    ]));
    let regions = ["north", "south", "east", "west"];
    RecordBatch::try_new(
        schema,
        vec![
            Arc::new(Int64Array::from_iter_values(ids.clone())),
            Arc::new(StringArray::from_iter_values(
                ids.clone().map(|i| regions[(i % 4) as usize]),
            )),
            Arc::new(Int32Array::from_iter_values(ids.map(|i| (i % 100) as i32))),
        ],
    )
    .unwrap()
}

/// Drops (with purge) and recreates `writes.<name>`, unpartitioned.
pub async fn fresh_table(catalog: &RestCatalog, name: &str, fv: FormatVersion) -> TableIdent {
    fresh_partitioned_table(catalog, name, fv, &[]).await
}

/// Drops (with purge) and recreates `writes.<name>`, partitioned by
/// `(source column, partition name, transform)` fields of `orders`.
pub async fn fresh_partitioned_table(
    catalog: &RestCatalog,
    name: &str,
    fv: FormatVersion,
    fields: &[(&str, &str, Transform)],
) -> TableIdent {
    let mut spec = PartitionSpec::builder(orders_schema());
    for (source, target, transform) in fields {
        spec = spec
            .add_partition_field(*source, *target, *transform)
            .unwrap();
    }
    let spec = spec.build().unwrap();
    let ns = NamespaceIdent::new(WRITE_NS.into());
    let ident = TableIdent::new(ns.clone(), name.into());
    if catalog.table_exists(&ident).await.unwrap() {
        catalog.purge_table(&ident).await.unwrap();
    }
    catalog
        .create_table(
            &ns,
            TableCreation::builder()
                .name(name.into())
                .schema(orders_schema())
                .partition_spec(spec)
                .format_version(fv)
                // The REST create request carries the version as a property.
                .properties(HashMap::from([
                    ("format-version".to_string(), (fv as u8).to_string()),
                    (
                        "write.parquet.compression-codec".to_string(),
                        "zstd".to_string(),
                    ),
                ]))
                .build(),
        )
        .await
        .unwrap();
    let created = catalog.load_table(&ident).await.unwrap();
    assert_eq!(
        created.metadata().format_version(),
        fv,
        "catalog created the wrong version"
    );
    ident
}

pub fn intent_dir(test: &str) -> PathBuf {
    let dir = crate::cluster::evidence_dir().join("intents").join(test);
    let _ = std::fs::remove_dir_all(&dir);
    dir
}

pub async fn rest_port(stack: &TestStack) -> RestCommitPort {
    RestCommitPort::connect(&stack.catalog_config())
        .await
        .unwrap()
}

pub fn coordinator(stack: &TestStack, port: Arc<dyn CommitPort>, intents: PathBuf) -> Coordinator {
    Coordinator {
        port,
        store: IntentStore::open(intents).unwrap(),
        profiles: stack.writer_profiles(),
        profile: LAKE_PROFILE.into(),
    }
}

/// Canonical rows of the table's current snapshot, read by LakeSpace's reader with
/// read-only keys (optionally with the v3 lineage columns).
pub async fn lakespace_rows(
    stack: &TestStack,
    catalog: &RestCatalog,
    ident: &str,
    snapshot_id: Option<i64>,
    row_lineage: bool,
) -> Vec<String> {
    let readers = stack.reader_profiles();
    let provider = LakeSpaceIcebergTableProvider::bind_from_catalog(
        catalog,
        &readers,
        LAKE_PROFILE,
        ident,
        &BindOptions {
            snapshot_id,
            target_partitions: 4,
            target_split_bytes: 1 << 20,
            row_lineage,
            ..BindOptions::default()
        },
    )
    .await
    .unwrap();
    let ctx =
        SessionContext::new_with_config(SessionConfig::new().with_extension(Arc::new(readers)));
    ctx.register_table("t", Arc::new(provider)).unwrap();
    canonical::rows(
        &ctx.sql("SELECT * FROM t")
            .await
            .unwrap()
            .collect()
            .await
            .unwrap(),
    )
}

/// Runs Iceberg Java's read-back and compares every snapshot with LakeSpace's reader.
///
/// Fails on any violation Iceberg Java reports (summaries, DVs, row lineage
/// ids, partition membership) and on any snapshot where the rows differ.
/// `interop` also commits a Java append on that table first. Evidence goes to
/// `<evidence dir>/<label>`.
pub async fn java_gate(
    stack: &TestStack,
    polaris: &RestCatalog,
    label: &str,
    tables: &[&str],
    interop: Option<&str>,
) -> Value {
    let engine = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let out = crate::cluster::evidence_dir().join(label);
    let _ = std::fs::remove_dir_all(&out);
    let mut cmd = std::process::Command::new(engine.join("fixtures/readback.sh"));
    cmd.arg(&out);
    if let Some(t) = interop {
        cmd.args(["--interop-append", t]);
    }
    let status = cmd
        .args(tables)
        .stdout(std::process::Stdio::null())
        .status()
        .unwrap();
    assert!(status.success(), "Iceberg Java read-back failed");
    let report: Value =
        serde_json::from_str(&std::fs::read_to_string(out.join("report.json")).unwrap()).unwrap();
    let mut compared = 0;
    for t in report["tables"].as_array().unwrap() {
        let name = t["table"].as_str().unwrap();
        assert_eq!(
            t["violations"].as_array().unwrap().len(),
            0,
            "{name}: {}",
            t["violations"]
        );
        let dir = out.join(name);
        for s in t["snapshots"].as_array().unwrap() {
            let id = s["snapshot_id"].as_i64().unwrap();
            let java = read_lines(&dir.join(s["rows_file"].as_str().unwrap()));
            let lakespace = lakespace_rows(stack, polaris, name, Some(id), false).await;
            assert_eq!(
                lakespace, java,
                "{name}@{id}: LakeSpace and Iceberg Java disagree"
            );
            if let Some(l) = s["lineage_file"].as_str() {
                let java = read_lines(&dir.join(l));
                let lakespace = lakespace_rows(stack, polaris, name, Some(id), true).await;
                assert_eq!(lakespace, java, "{name}@{id}: row lineage disagrees");
            }
            compared += 1;
        }
    }
    serde_json::json!({"snapshots_compared": compared, "report": report})
}

pub fn read_lines(p: &Path) -> Vec<String> {
    let mut v: Vec<String> = std::fs::read_to_string(p)
        .unwrap()
        .lines()
        .filter(|l| !l.is_empty())
        .map(|l| serde_json::to_string(&serde_json::from_str::<Value>(l).unwrap()).unwrap())
        .collect();
    v.sort();
    v
}

/// A row predicate on `orders` rows: `f(id, region)`.
pub fn pred(f: impl Fn(i64, &str) -> bool + Send + Sync + 'static) -> RowPredicate {
    Arc::new(move |b: &RecordBatch| {
        let id = b.column_by_name("id").unwrap().as_primitive::<Int64Type>();
        let region = b.column_by_name("region").unwrap().as_string::<i32>();
        Ok(BooleanArray::from_iter(
            (0..b.num_rows()).map(|i| Some(f(id.value(i), region.value(i)))),
        ))
    })
}

/// An `orders` update: set `region` (when given) and add `qty_add` to `qty`.
pub fn set(region: Option<&'static str>, qty_add: i32) -> RowUpdate {
    Arc::new(move |b: &RecordBatch| {
        let schema = b.schema();
        let mut cols = b.columns().to_vec();
        if let Some(r) = region {
            let i = schema.index_of("region").unwrap();
            cols[i] = Arc::new(StringArray::from_iter_values((0..b.num_rows()).map(|_| r)));
        }
        if qty_add != 0 {
            let i = schema.index_of("qty").unwrap();
            let q = cols[i].as_primitive::<Int32Type>().clone();
            cols[i] = Arc::new(Int32Array::from_iter(
                q.iter().map(|v| v.map(|v| v + qty_add)),
            ));
        }
        Ok(RecordBatch::try_new(schema, cols).unwrap())
    })
}
