//! NSQL-TYPE-009: LakeSpace writes Iceberg v3 `variant` columns that Iceberg Java
//! reads back unchanged.
//!
//! A v3 table `(id long, v variant)` gets two appends through the write
//! coordinator: objects, arrays, scalars, a variant null and SQL `NULL`.
//! Iceberg Java 1.12 re-parses the metadata and reads every snapshot; its rows
//! (the variant's metadata and value bytes) equal LakeSpace's reader's, and the
//! variant null stays a value while SQL `NULL` stays null.
//!
//! Run with `cargo test -p lakespace-iceberg-write --test it -- --ignored write_variant::`.

use std::collections::HashMap;
use std::sync::Arc;

use datafusion::arrow::array::{
    Array, ArrayRef, Int64Array, RecordBatch, StringArray, StructArray,
};
use datafusion::arrow::datatypes::{DataType, Field, Schema as ArrowSchema};
use iceberg::spec::{FormatVersion, NestedField, PrimitiveType, Schema, Type, VariantType};
use iceberg::{Catalog, NamespaceIdent, TableCreation, TableIdent};
use iceberg_catalog_rest::RestCatalog;
use lakespace_iceberg::catalog;
use lakespace_iceberg_write::intent::TxnState;
use lakespace_iceberg_write::producer::Change;
use lakespace_iceberg_write::txn::Coordinator;
use lakespace_testkit::test_stack::TestStack;
use lakespace_testkit::write_support::*;
use parquet_variant_compute::json_to_variant;
use serde_json::Value;

const TABLE: &str = "variant_v3";

async fn fresh_variant_table(catalog: &RestCatalog) -> TableIdent {
    let ns = NamespaceIdent::new(WRITE_NS.into());
    if !catalog.namespace_exists(&ns).await.unwrap() {
        catalog.create_namespace(&ns, HashMap::new()).await.unwrap();
    }
    let ident = TableIdent::new(ns.clone(), TABLE.into());
    if catalog.table_exists(&ident).await.unwrap() {
        catalog.purge_table(&ident).await.unwrap();
    }
    let schema = Schema::builder()
        .with_fields(vec![
            NestedField::required(1, "id", Type::Primitive(PrimitiveType::Long)).into(),
            NestedField::optional(2, "v", Type::Variant(VariantType)).into(),
        ])
        .build()
        .unwrap();
    catalog
        .create_table(
            &ns,
            TableCreation::builder()
                .name(TABLE.into())
                .schema(schema)
                .format_version(FormatVersion::V3)
                .properties(HashMap::from([(
                    "format-version".to_string(),
                    "3".to_string(),
                )]))
                .build(),
        )
        .await
        .unwrap();
    ident
}

/// Rows `(id, v)`, `v` given as JSON text (`None` is SQL `NULL`), in the
/// variant storage a SQL plan produces.
fn rows(values: &[(i64, Option<&str>)]) -> RecordBatch {
    let json: ArrayRef = Arc::new(StringArray::from(
        values.iter().map(|(_, v)| *v).collect::<Vec<_>>(),
    ));
    let v: StructArray = json_to_variant(&json).unwrap().into();
    RecordBatch::try_new(
        Arc::new(ArrowSchema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new("v", v.data_type().clone(), true),
        ])),
        vec![
            Arc::new(Int64Array::from_iter_values(values.iter().map(|(i, _)| *i))),
            Arc::new(v),
        ],
    )
    .unwrap()
}

async fn append(c: &Coordinator, table: &str, batch: RecordBatch) {
    let mut txn = c.begin(table, "append").await.unwrap();
    let files = c
        .write_local(&txn, "append", false, vec![batch])
        .await
        .unwrap();
    let report = c
        .commit(
            &mut txn,
            Change {
                added_data: files,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(report.state, TxnState::Done);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the Polaris + MinIO test stack (LAKESPACE_ENGINE_TEST_STACK_ENV) and a JDK 17"]
async fn variant_columns_read_back_identically_in_iceberg_java() {
    let stack = TestStack::load();
    let polaris = catalog::connect(&stack.catalog_config()).await.unwrap();
    let c = coordinator(
        &stack,
        Arc::new(rest_port(&stack).await),
        intent_dir("variant"),
    );
    fresh_variant_table(&polaris).await;
    let table = format!("{WRITE_NS}.{TABLE}");

    append(
        &c,
        &table,
        rows(&[
            (1, Some(r#"{"a":1,"b":[true,null,"x"],"c":{"d":2.5}}"#)),
            (2, Some("null")),
            (3, None),
        ]),
    )
    .await;
    append(
        &c,
        &table,
        rows(&[
            (4, Some(r#""text""#)),
            (5, Some("-12345678901")),
            (6, Some("[]")),
            (7, Some(r#"{"a":{"a":{"a":[1,2,3]}}}"#)),
        ]),
    )
    .await;

    let read = lakespace_rows(&stack, &polaris, &table, None, false).await;
    assert_eq!(read.len(), 7);
    let v = |id: i64| {
        read.iter()
            .map(|r| serde_json::from_str::<Value>(r).unwrap())
            .find(|r| r["id"] == id)
            .unwrap()["v"]
            .clone()
    };
    // SQL NULL is null; a variant null is a value (header 0x00).
    assert_eq!(v(3), Value::Null);
    assert!(
        v(2).as_str().is_some_and(|s| s.ends_with(":00")),
        "{:?}",
        v(2)
    );

    let java = java_gate(&stack, &polaris, "java-readback-variant", &[&table], None).await;
    assert_eq!(java["snapshots_compared"], 2, "{java}");
}
