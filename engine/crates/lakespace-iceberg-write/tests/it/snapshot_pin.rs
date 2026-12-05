//! ICE-002: a bound scan reads its pinned snapshot while other writers commit.
//!
//! Against the production-shaped catalog stack, with vended credentials only.
//! A scan bound before two concurrent appends (one committed while a
//! distributed scan of the same binding is running) still returns exactly the
//! pinned snapshot's rows; a new binding sees every commit; binding an older
//! snapshot by id reads that snapshot (time travel by id).
//!
//! Run with `cargo test -p lakespace-iceberg-write --test it -- --ignored snapshot_pin::`
//! after setting up `engine/catalog-stack/`.

use std::sync::Arc;

use datafusion::arrow::array::{Array, Int64Array};
use datafusion::prelude::SessionContext;
use iceberg::spec::FormatVersion;
use iceberg::{Catalog, NamespaceIdent};
use lakespace_iceberg::{BindOptions, LakeSpaceIcebergTableProvider, StorageProfiles, catalog};
use lakespace_iceberg_write::intent::{IntentStore, TxnState};
use lakespace_iceberg_write::producer::Change;
use lakespace_iceberg_write::rest::RestCommitPort;
use lakespace_iceberg_write::txn::Coordinator;
use lakespace_testkit::catalog_stack::{CatalogStack, EXECUTOR, PLANNER, WRITER};
use lakespace_testkit::cluster;
use lakespace_testkit::write_support::*;

const LAKE: &str = "lake";
const LAKE_WRITE: &str = "lake_write";

fn options(snapshot_id: Option<i64>) -> BindOptions {
    BindOptions {
        snapshot_id,
        target_partitions: 6,
        target_split_bytes: 1,
        row_lineage: false,
        ..BindOptions::default()
    }
}

async fn totals(ctx: &SessionContext, table: &str) -> (i64, i64) {
    let out = ctx
        .sql(&format!("SELECT count(*), sum(id) FROM {table}"))
        .await
        .unwrap()
        .collect()
        .await
        .unwrap();
    let col = |i: usize| {
        out[0]
            .column(i)
            .as_any()
            .downcast_ref::<Int64Array>()
            .unwrap()
            .value(0)
    };
    (col(0), col(1))
}

/// Count and id sum of ids `0..end` (every append continues the ids).
fn expect(end: i64) -> (i64, i64) {
    (end, end * (end - 1) / 2)
}

async fn append(c: &Coordinator, table: &str, ids: std::ops::Range<i64>) -> i64 {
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
    r.snapshot_id.unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn a_bound_scan_keeps_its_snapshot_while_writers_commit() {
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
    let c = Arc::new(Coordinator {
        port: Arc::new(
            RestCommitPort::connect(&stack.catalog_config(WRITER))
                .await
                .unwrap(),
        ),
        store: IntentStore::open(intent_dir("snapshot-pin")).unwrap(),
        profiles: StorageProfiles::new()
            .with_profile(LAKE_WRITE, stack.vended_profile(WRITER, None)),
        profile: LAKE_WRITE.into(),
    });
    let name = format!("pin_{}", uuid::Uuid::now_v7().simple());
    fresh_table(&writer, &name, FormatVersion::V3).await;
    let table = format!("{WRITE_NS}.{name}");
    let first = append(&c, &table, 0..30_000).await;

    let planner = StorageProfiles::new().with_profile(LAKE, stack.vended_profile(PLANNER, None));
    let ctx = cluster::start_in_process_roles(
        planner.clone(),
        StorageProfiles::new().with_profile(LAKE, stack.vended_profile(PLANNER, None)),
        |_| StorageProfiles::new().with_profile(LAKE, stack.vended_profile(EXECUTOR, None)),
        3,
        2,
        &cluster::evidence_dir().join("snapshot-pin.evidence.jsonl"),
        None,
    )
    .await
    .unwrap();
    let planner_catalog = catalog::connect(&stack.catalog_config(PLANNER))
        .await
        .unwrap();
    let bind = |snapshot: Option<i64>| {
        let (planner_catalog, planner, table) =
            (planner_catalog.clone(), planner.clone(), table.clone());
        async move {
            LakeSpaceIcebergTableProvider::bind_from_catalog(
                planner_catalog.as_ref(),
                &planner,
                LAKE,
                &table,
                &options(snapshot),
            )
            .await
            .unwrap()
        }
    };

    // Bound at `first`; a writer commits before the scan runs.
    let pinned = bind(None).await;
    assert_eq!(pinned.binding().snapshot_id, first);
    ctx.register_table("pinned", Arc::new(pinned)).unwrap();
    let second = append(&c, &table, 30_000..40_000).await;
    assert_eq!(totals(&ctx, "pinned").await, expect(30_000));

    // A writer commits while distributed scans of the same binding run.
    let writer_task = {
        let (c, table) = (c.clone(), table.clone());
        tokio::spawn(async move { append(&c, &table, 40_000..45_000).await })
    };
    let mut during = Vec::new();
    while !writer_task.is_finished() {
        during.push(totals(&ctx, "pinned").await);
    }
    let third = writer_task.await.unwrap();
    during.push(totals(&ctx, "pinned").await);
    assert!(
        during.iter().all(|t| *t == expect(30_000)),
        "pinned scan changed: {during:?}"
    );

    // A new binding sees every commit; an older snapshot binds by id.
    ctx.register_table("latest", Arc::new(bind(None).await))
        .unwrap();
    assert_eq!(totals(&ctx, "latest").await, expect(45_000));
    ctx.register_table("at_second", Arc::new(bind(Some(second)).await))
        .unwrap();
    assert_eq!(totals(&ctx, "at_second").await, expect(40_000));

    std::fs::write(
        cluster::evidence_dir().join("snapshot-pin.json"),
        serde_json::to_string_pretty(&serde_json::json!({
            "gate": "ICE-002: bound scan reads its pinned snapshot while writers commit",
            "snapshots": [first, second, third],
            "scans_during_concurrent_commit": during.len(),
            "pinned_rows_stable": true,
            "time_travel_by_id": true,
        }))
        .unwrap(),
    )
    .unwrap();
}
