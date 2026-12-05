//! Writes resolve their input columns against the current schema, against
//! the catalog stack.
//!
//! After `region` is renamed to `area`, a batch that still says `region`
//! fails with `LAKESPACE_UNKNOWN_COLUMN` naming it, instead of writing NULL into
//! `area`, and the table is unchanged; a batch that says `area` writes, and
//! a batch that leaves out the nullable `qty` writes NULLs into it.
//!
//! Run with `cargo test -p lakespace-iceberg-write --test it -- --ignored write_columns::`
//! after setting up `engine/catalog-stack/`.

use std::collections::HashMap;
use std::sync::Arc;

use datafusion::arrow::array::{Array, AsArray, Int64Array, RecordBatch, StringArray};
use datafusion::arrow::datatypes::{DataType, Field, Int64Type, Schema as ArrowSchema};
use iceberg::spec::FormatVersion;
use iceberg::{Catalog, NamespaceIdent, TableCreation, TableIdent};
use lakespace_iceberg::{StorageProfiles, catalog};
use lakespace_iceberg_write::alter::{SchemaChange, alter_schema};
use lakespace_iceberg_write::files::UNKNOWN_COLUMN;
use lakespace_iceberg_write::intent::{IntentStore, TxnState};
use lakespace_iceberg_write::producer::Change;
use lakespace_iceberg_write::rest::RestCommitPort;
use lakespace_iceberg_write::txn::Coordinator;
use lakespace_testkit::catalog_stack::{CatalogStack, WRITER};
use lakespace_testkit::write_support::*;

const LAKE: &str = "lake";

fn batch(names: &[&str], ids: std::ops::Range<i64>) -> RecordBatch {
    let mut fields = vec![Field::new("id", DataType::Int64, false)];
    let mut cols: Vec<Arc<dyn datafusion::arrow::array::Array>> =
        vec![Arc::new(Int64Array::from_iter_values(ids.clone()))];
    for n in names {
        fields.push(Field::new(*n, DataType::Utf8, true));
        cols.push(Arc::new(StringArray::from_iter_values(
            ids.clone().map(|i| format!("r{i}")),
        )));
    }
    RecordBatch::try_new(Arc::new(ArrowSchema::new(fields)), cols).unwrap()
}

async fn append(c: &Coordinator, table: &str, b: RecordBatch) -> iceberg::Result<()> {
    let mut txn = c.begin(table, "append").await?;
    let files = match c.write_local(&txn, "a", false, vec![b]).await {
        Ok(f) => f,
        Err(e) => {
            c.abort(&mut txn, &e.to_string()).await?;
            return Err(e);
        }
    };
    let r = c
        .commit(
            &mut txn,
            Change {
                added_data: files,
                ..Default::default()
            },
        )
        .await?;
    assert_eq!(r.state, TxnState::Done);
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn writes_refuse_unknown_columns() {
    let stack = CatalogStack::load();
    let writer = catalog::connect(&stack.catalog_config(WRITER))
        .await
        .unwrap();
    let ns = NamespaceIdent::new(WRITE_NS.into());
    if !writer.namespace_exists(&ns).await.unwrap() {
        writer
            .create_namespace(&ns, Default::default())
            .await
            .unwrap();
    }
    let name = format!("columns_{}", uuid::Uuid::now_v7().simple());
    writer
        .create_table(
            &ns,
            TableCreation::builder()
                .name(name.clone())
                .schema(orders_schema())
                .format_version(FormatVersion::V3)
                .properties(HashMap::from([(
                    "format-version".to_string(),
                    "3".to_string(),
                )]))
                .build(),
        )
        .await
        .unwrap();
    let table = format!("{WRITE_NS}.{name}");
    let ident = TableIdent::new(ns, name);
    let c = Coordinator {
        port: Arc::new(
            RestCommitPort::connect(&stack.catalog_config(WRITER))
                .await
                .unwrap(),
        ),
        store: IntentStore::postgres(&stack.engine_db_config())
            .await
            .unwrap(),
        profiles: StorageProfiles::new().with_profile(LAKE, stack.vended_profile(WRITER, None)),
        profile: LAKE.into(),
    };

    append(&c, &table, orders(0..10)).await.unwrap();
    alter_schema(
        &c,
        &table,
        &[SchemaChange::RenameColumn {
            from: "region".into(),
            to: "area".into(),
        }],
    )
    .await
    .unwrap();
    let before = c
        .load(&ident)
        .await
        .unwrap()
        .metadata()
        .current_snapshot_id();

    // The old name: refused, nothing committed.
    let e = append(&c, &table, batch(&["region"], 10..20))
        .await
        .unwrap_err()
        .to_string();
    assert!(e.contains(UNKNOWN_COLUMN) && e.contains("'region'"), "{e}");
    assert_eq!(
        c.load(&ident)
            .await
            .unwrap()
            .metadata()
            .current_snapshot_id(),
        before
    );

    // The new name writes; the missing nullable qty is NULL.
    append(&c, &table, batch(&["area"], 10..20)).await.unwrap();
    let t = c.load(&ident).await.unwrap();
    let batches: Vec<RecordBatch> = futures::TryStreamExt::try_collect(
        t.scan()
            .select(["id", "area", "qty"])
            .build()
            .unwrap()
            .to_arrow(iceberg::arrow::ArrowReaderOptions::builder().build())
            .await
            .unwrap(),
    )
    .await
    .unwrap();
    let mut new_rows = 0;
    for b in &batches {
        let ids = b.column(0).as_primitive::<Int64Type>();
        let area = b.column(1).as_string::<i32>();
        let qty = b.column(2);
        for i in 0..b.num_rows() {
            if ids.value(i) >= 10 {
                new_rows += 1;
                assert_eq!(area.value(i), format!("r{}", ids.value(i)));
                assert!(qty.is_null(i));
            } else {
                assert!(!area.is_null(i), "renamed column keeps its old values");
            }
        }
    }
    assert_eq!(new_rows, 10);
}
