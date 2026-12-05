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
//! Run with `cargo test -p lakespace-iceberg-write --test it -- --ignored row_level::`
//! after setting up `engine/catalog-stack/`.

use std::sync::Arc;

use datafusion::arrow::array::{AsArray, BooleanArray};
use datafusion::arrow::datatypes::Int64Type;
use datafusion::arrow::record_batch::RecordBatch;
use iceberg::spec::{DataContentType, DataFileFormat, FormatVersion};
use iceberg::table::Table;
use iceberg::{Catalog, NamespaceIdent, TableIdent, TableRequirement, TableUpdate};
use lakespace_iceberg::{StorageProfiles, catalog};
use lakespace_iceberg_write::actions::{self, RowPredicate, RowUpdate};
use lakespace_iceberg_write::intent::{IntentStore, TxnState};
use lakespace_iceberg_write::producer::{Change, live_files};
use lakespace_iceberg_write::rest::{CommitOutcome, CommitPort, RestCommitPort};
use lakespace_iceberg_write::row_level::UNSUPPORTED_ROW_LEVEL;
use lakespace_iceberg_write::txn::Coordinator;
use lakespace_testkit::catalog_stack::{CatalogStack, WRITER};
use lakespace_testkit::write_support::*;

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
    let pos = |d: &&lakespace_iceberg_write::producer::LiveEntry| {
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
        lakespace_testkit::cluster::evidence_dir().join("row-level.json"),
        serde_json::to_string_pretty(&serde_json::json!({
            "gate": "M3-006: row-level capability matrix",
            "refusals": refusals,
        }))
        .unwrap(),
    )
    .unwrap();
}

/// Live (id, qty) pairs of `table`.
async fn live_qty(c: &Coordinator, ident: &TableIdent) -> Vec<(i64, i32)> {
    use datafusion::arrow::datatypes::Int32Type;
    let t = c.load(ident).await.unwrap();
    let scan = t.scan().select(["id", "qty"]).build().unwrap();
    let batches: Vec<RecordBatch> = futures::TryStreamExt::try_collect(
        scan.to_arrow(iceberg::arrow::ArrowReaderOptions::builder().build())
            .await
            .unwrap(),
    )
    .await
    .unwrap();
    let mut rows: Vec<(i64, i32)> = batches
        .iter()
        .flat_map(|b| {
            let id = b.column(0).as_primitive::<Int64Type>().clone();
            let qty = b.column(1).as_primitive::<Int32Type>().clone();
            (0..b.num_rows())
                .map(|i| (id.value(i), qty.value(i)))
                .collect::<Vec<_>>()
        })
        .collect();
    rows.sort();
    rows
}

/// A transaction's staged changes commit as one snapshot in both modes: the
/// matched rows it deletes go, the ones it keeps get their new versions,
/// and its inserted rows are added. A stale base commits nothing.
#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn a_pinned_rewrite_deletes_updates_and_appends_in_one_snapshot() {
    use lakespace_iceberg_write::actions::{PinnedRewrite, RowRewrite, rewrite_rows_at};
    use lakespace_iceberg_write::producer::WriteBase;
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
    // Deletes ids 0 and 1 of the matched ids below `cut`, adds 100 to the
    // others' qty.
    let rewrite = |low: i64| -> RowRewrite {
        let bump = lakespace_testkit::write_support::set(None, 100);
        Arc::new(move |b: &RecordBatch| {
            let id = b.column_by_name("id").unwrap().as_primitive::<Int64Type>();
            let kept = BooleanArray::from_iter((0..b.num_rows()).map(|i| Some(id.value(i) >= low)));
            let survivors = datafusion::arrow::compute::filter_record_batch(b, &kept).unwrap();
            Ok((kept, bump(&survivors)?))
        })
    };
    for (mode, low) in [("copy-on-write", 0), ("merge-on-read", 20)] {
        let name = format!("rewrite_{}", uuid::Uuid::now_v7().simple());
        let ident = fresh_table(&writer, &name, FormatVersion::V3).await;
        let table = format!("{WRITE_NS}.{name}");
        append(&c, &table, low..low + 10).await;
        let t = c.load(&ident).await.unwrap();
        set(
            &port,
            &ident,
            &t,
            vec![
                prop("write.update.mode", mode),
                prop("write.delete.mode", mode),
            ],
        )
        .await;
        let t = c.load(&ident).await.unwrap();
        let base = WriteBase::from_table(&t);
        let change = || PinnedRewrite {
            pred: ids_where(move |i| i < low + 4),
            rewrite: rewrite(low + 2),
            appended: vec![orders(low + 100..low + 102)],
            updates: true,
        };
        let report = rewrite_rows_at(&c, &table, base.clone(), change(), None)
            .await
            .unwrap();
        assert_eq!(report.state, TxnState::Done, "{mode}");
        let after = c.load(&ident).await.unwrap();
        assert_eq!(
            after
                .metadata()
                .current_snapshot()
                .unwrap()
                .parent_snapshot_id(),
            t.metadata().current_snapshot_id(),
            "{mode}: one snapshot"
        );
        let mut want: Vec<(i64, i32)> = (low + 2..low + 10)
            .map(|i| (i, (i % 100) as i32 + if i < low + 4 { 100 } else { 0 }))
            .collect();
        want.extend((low + 100..low + 102).map(|i| (i, (i % 100) as i32)));
        want.sort();
        assert_eq!(live_qty(&c, &ident).await, want, "{mode}");
        // The same change against the version it no longer is.
        let stale = rewrite_rows_at(&c, &table, base, change(), None).await;
        assert!(
            stale
                .expect_err("a stale base")
                .to_string()
                .contains(lakespace_iceberg_write::producer::CONFLICT),
            "{mode}"
        );
        assert_eq!(live_qty(&c, &ident).await, want, "{mode}");
    }
}
