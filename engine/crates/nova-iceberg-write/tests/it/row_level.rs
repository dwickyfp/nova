//! The row-level capability matrix (M3-006) against the catalog stack:
//! - a v2 table deletes merge-on-read with position-delete files; after an
//!   upgrade to v3 merge-on-read is refused while those files are live (a
//!   new DV would hide them from v3 readers), copy-on-write still works, and
//!   after a compaction merge-on-read writes deletion vectors;
//! - `delete` / `update` follow `write.delete.mode` / `write.update.mode`;
//!   an unknown mode is refused;
//! - a format v1 table is refused;
//! - a refusal writes nothing and leaves the table unchanged.
//!
//! Run with `cargo test -p nova-iceberg-write --test it -- --ignored row_level::`
//! after setting up `engine/catalog-stack/`.

use std::sync::Arc;

use datafusion::arrow::array::{AsArray, BooleanArray};
use datafusion::arrow::datatypes::Int64Type;
use datafusion::arrow::record_batch::RecordBatch;
use iceberg::spec::{DataContentType, DataFileFormat, FormatVersion};
use iceberg::table::Table;
use iceberg::{Catalog, NamespaceIdent, TableIdent, TableRequirement, TableUpdate};
use nova_iceberg::{StorageProfiles, catalog};
use nova_iceberg_write::actions::{self, RowPredicate, RowUpdate};
use nova_iceberg_write::intent::{IntentStore, TxnState};
use nova_iceberg_write::producer::{Change, live_files};
use nova_iceberg_write::rest::{CommitOutcome, CommitPort, RestCommitPort};
use nova_iceberg_write::row_level::UNSUPPORTED_ROW_LEVEL;
use nova_iceberg_write::txn::Coordinator;
use nova_testkit::catalog_stack::{CatalogStack, WRITER};
use nova_testkit::write_support::*;

const LAKE_WRITE: &str = "lake_write";

fn ids_where(f: impl Fn(i64) -> bool + Send + Sync + 'static) -> RowPredicate {
    Arc::new(move |b: &RecordBatch| {
        let id = b.column_by_name("id").unwrap().as_primitive::<Int64Type>();
        Ok(BooleanArray::from_iter(
            (0..b.num_rows()).map(|i| Some(f(id.value(i)))),
        ))
    })
}

async fn append(c: &Coordinator, table: &str, ids: std::ops::Range<i64>) {
    let mut txn = c.begin(table, "append").await.unwrap();
    let files = c
        .write_local(&txn, "a", false, vec![orders(ids)])
        .await
        .unwrap();
    let r = c
        .commit(
            &mut txn,
            Change {
                added_data: files,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(r.state, TxnState::Done);
}

/// Live ids of `table` through the coordinator's credential.
async fn live_ids(c: &Coordinator, ident: &TableIdent) -> Vec<i64> {
    let t = c.load(ident).await.unwrap();
    let scan = t.scan().select(["id"]).build().unwrap();
    let batches: Vec<RecordBatch> = futures::TryStreamExt::try_collect(
        scan.to_arrow(iceberg::arrow::ArrowReaderOptions::builder().build())
            .await
            .unwrap(),
    )
    .await
    .unwrap();
    let mut ids: Vec<i64> = batches
        .iter()
        .flat_map(|b| b.column(0).as_primitive::<Int64Type>().values().to_vec())
        .collect();
    ids.sort();
    ids
}

/// (position-delete files, deletion vectors) live in `t`.
async fn delete_kinds(t: &Table) -> (usize, usize) {
    let live = live_files(t).await.unwrap();
    let pos = |d: &&nova_iceberg_write::producer::LiveEntry| {
        d.file.content_type() == DataContentType::PositionDeletes
    };
    let legacy = live
        .deletes
        .iter()
        .filter(pos)
        .filter(|d| d.file.file_format() != DataFileFormat::Puffin)
        .count();
    let dvs = live
        .deletes
        .iter()
        .filter(pos)
        .filter(|d| d.file.file_format() == DataFileFormat::Puffin)
        .count();
    (legacy, dvs)
}

async fn set(port: &RestCommitPort, ident: &TableIdent, t: &Table, updates: Vec<TableUpdate>) {
    let out = port
        .commit(
            ident,
            vec![TableRequirement::UuidMatch {
                uuid: t.metadata().uuid(),
            }],
            updates,
        )
        .await
        .unwrap();
    assert!(matches!(out, CommitOutcome::Committed), "{out:?}");
}

fn prop(key: &str, value: &str) -> TableUpdate {
    TableUpdate::SetProperties {
        updates: [(key.to_string(), value.to_string())].into(),
    }
}

fn expect_refused<T: std::fmt::Debug>(r: iceberg::Result<T>, what: &str) -> String {
    let e = r.expect_err(what).to_string();
    assert!(e.contains(UNSUPPORTED_ROW_LEVEL), "{what}: {e}");
    e
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn the_row_level_matrix_is_enforced() {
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
    let port = RestCommitPort::connect(&stack.catalog_config(WRITER))
        .await
        .unwrap();
    let c = Coordinator {
        port: Arc::new(
            RestCommitPort::connect(&stack.catalog_config(WRITER))
                .await
                .unwrap(),
        ),
        store: IntentStore::postgres(&stack.engine_db_config())
            .await
            .unwrap(),
        profiles: StorageProfiles::new()
            .with_profile(LAKE_WRITE, stack.vended_profile(WRITER, None)),
        profile: LAKE_WRITE.into(),
    };
    let mut refusals = Vec::new();

    // v2: merge-on-read writes position-delete files.
    let name = format!("rowlevel_{}", uuid::Uuid::now_v7().simple());
    let ident = fresh_table(&writer, &name, FormatVersion::V2).await;
    let table = format!("{WRITE_NS}.{name}");
    append(&c, &table, 0..100).await;
    actions::delete_mor(&c, &table, ids_where(|i| i < 10))
        .await
        .unwrap();
    let t = c.load(&ident).await.unwrap();
    assert_eq!(delete_kinds(&t).await, (1, 0));

    // Upgraded to v3 with a live position-delete file: merge-on-read is
    // refused, nothing is written.
    set(
        &port,
        &ident,
        &t,
        vec![TableUpdate::UpgradeFormatVersion {
            format_version: FormatVersion::V3,
        }],
    )
    .await;
    let before = c.load(&ident).await.unwrap();
    assert_eq!(before.metadata().format_version(), FormatVersion::V3);
    refusals.push(expect_refused(
        actions::delete_mor(&c, &table, ids_where(|i| i == 50)).await,
        "v3 merge-on-read over position deletes",
    ));
    let after = c.load(&ident).await.unwrap();
    assert_eq!(
        before.metadata().current_snapshot_id(),
        after.metadata().current_snapshot_id()
    );
    assert_eq!(live_ids(&c, &ident).await, (10..100).collect::<Vec<_>>());

    // Copy-on-write still works and keeps the older deletes applied.
    actions::delete_cow(&c, &table, ids_where(|i| i == 50))
        .await
        .unwrap();
    let mut want: Vec<i64> = (10..100).filter(|i| *i != 50).collect();
    assert_eq!(live_ids(&c, &ident).await, want);

    // After compaction merge-on-read writes a deletion vector, through the
    // table's write.delete.mode.
    actions::compact(&c, &table).await.unwrap();
    let t = c.load(&ident).await.unwrap();
    assert_eq!(delete_kinds(&t).await, (0, 0));
    set(
        &port,
        &ident,
        &t,
        vec![prop("write.delete.mode", "merge-on-read")],
    )
    .await;
    actions::delete(&c, &table, ids_where(|i| i == 60))
        .await
        .unwrap();
    want.retain(|i| *i != 60);
    assert_eq!(live_ids(&c, &ident).await, want);
    let t = c.load(&ident).await.unwrap();
    assert_eq!(delete_kinds(&t).await, (0, 1));

    // write.update.mode defaults to copy-on-write: the rewritten file drops
    // its DV instead of gaining one.
    let upd: RowUpdate = Arc::new(|b: &RecordBatch| Ok(b.clone()));
    actions::update(&c, &table, ids_where(|i| i == 70), upd.clone())
        .await
        .unwrap();
    let t = c.load(&ident).await.unwrap();
    assert_eq!(delete_kinds(&t).await, (0, 0));
    assert_eq!(live_ids(&c, &ident).await, want);

    // An unknown mode is refused.
    set(
        &port,
        &ident,
        &t,
        vec![prop("write.update.mode", "row-lineage")],
    )
    .await;
    let before = c.load(&ident).await.unwrap();
    refusals.push(expect_refused(
        actions::update(&c, &table, ids_where(|i| i == 70), upd).await,
        "unknown write.update.mode",
    ));
    assert_eq!(
        c.load(&ident)
            .await
            .unwrap()
            .metadata()
            .current_snapshot_id(),
        before.metadata().current_snapshot_id()
    );

    // Format v1: refused on both paths.
    let v1 = format!("rowlevel_v1_{}", uuid::Uuid::now_v7().simple());
    fresh_table(&writer, &v1, FormatVersion::V1).await;
    let v1 = format!("{WRITE_NS}.{v1}");
    refusals.push(expect_refused(
        actions::delete_cow(&c, &v1, ids_where(|_| true)).await,
        "v1 copy-on-write",
    ));
    refusals.push(expect_refused(
        actions::delete_mor(&c, &v1, ids_where(|_| true)).await,
        "v1 merge-on-read",
    ));

    std::fs::write(
        nova_testkit::cluster::evidence_dir().join("row-level.json"),
        serde_json::to_string_pretty(&serde_json::json!({
            "gate": "M3-006: row-level capability matrix",
            "refusals": refusals,
        }))
        .unwrap(),
    )
    .unwrap();
}
