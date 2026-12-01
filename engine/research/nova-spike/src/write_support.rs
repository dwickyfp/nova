//! Helpers for the write-spike tests against the research stack.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use datafusion::arrow::array::{Int32Array, Int64Array, RecordBatch, StringArray};
use datafusion::arrow::datatypes::{DataType, Field, Schema as ArrowSchema};
use datafusion::prelude::{SessionConfig, SessionContext};
use iceberg::spec::{FormatVersion, NestedField, PrimitiveType, Schema, Type};
use iceberg::{Catalog, NamespaceIdent, TableCreation, TableIdent};
use iceberg_catalog_rest::RestCatalog;
use nova_iceberg::{BindOptions, NovaIcebergTableProvider};
use nova_iceberg_write::intent::IntentStore;
use nova_iceberg_write::rest::{CommitPort, RestCommitPort};
use nova_iceberg_write::txn::Coordinator;

use crate::canonical;
use crate::research_stack::{LAKE_PROFILE, ResearchStack};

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

/// Drops (with purge) and recreates `writes.<name>`.
pub async fn fresh_table(catalog: &RestCatalog, name: &str, fv: FormatVersion) -> TableIdent {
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

pub async fn rest_port(stack: &ResearchStack) -> RestCommitPort {
    RestCommitPort::connect(&stack.catalog_config())
        .await
        .unwrap()
}

pub fn coordinator(
    stack: &ResearchStack,
    port: Arc<dyn CommitPort>,
    intents: PathBuf,
) -> Coordinator {
    Coordinator {
        port,
        store: IntentStore::open(intents).unwrap(),
        profiles: stack.writer_profiles(),
        profile: LAKE_PROFILE.into(),
    }
}

/// Canonical rows of the table's current snapshot, read by Nova's reader with
/// read-only keys (optionally with the v3 lineage columns).
pub async fn nova_rows(
    stack: &ResearchStack,
    catalog: &RestCatalog,
    ident: &str,
    snapshot_id: Option<i64>,
    row_lineage: bool,
) -> Vec<String> {
    let readers = stack.reader_profiles();
    let provider = NovaIcebergTableProvider::bind_from_catalog(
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
    .unwrap_or_else(|e| panic!("bind {ident}@{snapshot_id:?}: {e}"));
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
