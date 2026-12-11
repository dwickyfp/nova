//! INSERT OVERWRITE from a stream: the rows are written to rolling files as
//! they arrive and published in one commit after the input ends.
//!
//! Every case reads the table back through LakeSpace's reader and counts the
//! snapshots: a large multi-batch input, an empty input, an input that fails
//! part way (no snapshot, rows unchanged), a target replaced since binding, a
//! lost commit response (one snapshot, never two) and an append that lands
//! while the overwrite's input still streams.
//!
//! Run with `cargo test -p lakespace-iceberg-write --test it -- --ignored overwrite_stream::`.
//!
//! `overwrite_peak_rss` runs one overwrite of the same rows held whole (the
//! gateway before this change) or streamed, for a peak RSS measured from
//! outside the process (see the test).

use std::sync::Arc;

use futures::{StreamExt, stream};
use iceberg::spec::FormatVersion;
use iceberg::{Catalog, TableIdent};
use iceberg_catalog_rest::RestCatalog;
use lakespace_iceberg::catalog;
use lakespace_iceberg_write::actions;
use lakespace_iceberg_write::intent::TxnState;
use lakespace_iceberg_write::producer::Change;
use lakespace_iceberg_write::rest::{Fault, FaultyPort};
use lakespace_iceberg_write::txn::Coordinator;
use lakespace_testkit::test_stack::TestStack;
use lakespace_testkit::write_support::*;

async fn snapshots(polaris: &RestCatalog, ident: &TableIdent) -> usize {
    polaris
        .load_table(ident)
        .await
        .unwrap()
        .metadata()
        .snapshots()
        .count()
}

async fn ids(stack: &TestStack, polaris: &RestCatalog, table: &str) -> Vec<i64> {
    let mut ids: Vec<i64> = lakespace_rows(stack, polaris, table, None, false)
        .await
        .iter()
        .map(|r| {
            serde_json::from_str::<serde_json::Value>(r).unwrap()["id"]
                .as_i64()
                .unwrap()
        })
        .collect();
    ids.sort_unstable();
    ids
}

async fn append(c: &Coordinator, table: &str, rows: std::ops::Range<i64>) {
    let mut txn = c.begin(table, "append").await.unwrap();
    let files = c
        .write_local(&txn, "local", false, vec![orders(rows)])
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

/// `batches` batches of `size` rows from `start`, produced lazily.
fn lazy(
    start: i64,
    batches: i64,
    size: i64,
) -> impl futures::Stream<Item = iceberg::Result<datafusion::arrow::record_batch::RecordBatch>> + Send
{
    stream::iter(0..batches).map(move |b| {
        let from = start + b * size;
        Ok(orders(from..from + size))
    })
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the Polaris + object store test stack (LAKESPACE_ENGINE_TEST_STACK_ENV)"]
async fn overwrite_streams_and_commits_once() {
    let stack = TestStack::load();
    let polaris = catalog::connect(&stack.catalog_config()).await.unwrap();
    let name = "overwrite_stream_v3";
    let ident = fresh_table(&polaris, name, FormatVersion::V3).await;
    let table = format!("{WRITE_NS}.{name}");
    let port = Arc::new(FaultyPort::new(rest_port(&stack).await));
    let c = coordinator(&stack, port.clone(), intent_dir("overwrite-stream"));
    let uuid = c.load(&ident).await.unwrap().metadata().uuid().to_string();
    append(&c, &table, 0..1000).await;

    // A large input in many batches, with batch sizes at the edges (1 row).
    let input = lazy(10_000, 200, 5_000).chain(lazy(2_000_000, 3, 1));
    let before = snapshots(&polaris, &ident).await;
    let r = actions::insert_overwrite_stream(&c, &table, input, Some(&uuid))
        .await
        .unwrap();
    assert_eq!(r.state, TxnState::Done);
    assert_eq!(snapshots(&polaris, &ident).await, before + 1);
    let expected: Vec<i64> = (10_000..10_000 + 200 * 5_000)
        .chain(2_000_000..2_000_003)
        .collect();
    assert_eq!(ids(&stack, &polaris, &table).await, expected);
    let current = polaris.load_table(&ident).await.unwrap();
    assert_eq!(
        current
            .metadata()
            .current_snapshot()
            .unwrap()
            .summary()
            .operation
            .as_str(),
        "overwrite"
    );

    // An input that fails part way: no snapshot, the rows stay as they were.
    let failing = lazy(5_000_000, 20, 1_000).chain(stream::once(async {
        Err(iceberg::Error::new(
            iceberg::ErrorKind::Unexpected,
            "the input failed",
        ))
    }));
    let before = snapshots(&polaris, &ident).await;
    let failed = actions::insert_overwrite_stream(&c, &table, failing, Some(&uuid)).await;
    assert!(failed.is_err());
    assert_eq!(snapshots(&polaris, &ident).await, before);
    assert_eq!(ids(&stack, &polaris, &table).await, expected);

    // A target replaced since the gateway bound it: refused before a row is written.
    let refused =
        actions::insert_overwrite_stream(&c, &table, lazy(0, 1, 10), Some("not-this-table")).await;
    assert!(
        refused
            .unwrap_err()
            .to_string()
            .contains("overwrite target was replaced")
    );
    assert_eq!(snapshots(&polaris, &ident).await, before);

    // The commit lands but its response is lost: reconciled, one snapshot.
    port.script([Some(Fault::LoseResponse)]);
    let r = actions::insert_overwrite_stream(&c, &table, lazy(7_000, 4, 250), Some(&uuid))
        .await
        .unwrap();
    assert_eq!(r.state, TxnState::Done);
    assert_eq!(r.attempts.len(), 1, "a landed commit must not be re-sent");
    assert_eq!(snapshots(&polaris, &ident).await, before + 1);
    assert_eq!(
        ids(&stack, &polaris, &table).await,
        (7_000..8_000).collect::<Vec<_>>()
    );

    // An empty input empties the table in one snapshot.
    let before = snapshots(&polaris, &ident).await;
    let r = actions::insert_overwrite_stream(&c, &table, lazy(0, 0, 1), Some(&uuid))
        .await
        .unwrap();
    assert_eq!(r.state, TxnState::Done);
    assert_eq!(snapshots(&polaris, &ident).await, before + 1);
    assert!(ids(&stack, &polaris, &table).await.is_empty());
}

/// An append that commits while the overwrite's input still streams is kept:
/// the overwrite removes the files of its base only, as if it ran first. Its
/// rows are not lost and the overwrite's rows are not duplicated.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the Polaris + object store test stack (LAKESPACE_ENGINE_TEST_STACK_ENV)"]
async fn append_during_a_streaming_overwrite_is_kept() {
    let stack = TestStack::load();
    let polaris = catalog::connect(&stack.catalog_config()).await.unwrap();
    let name = "overwrite_stream_race";
    let ident = fresh_table(&polaris, name, FormatVersion::V3).await;
    let table = format!("{WRITE_NS}.{name}");
    let c = coordinator(
        &stack,
        Arc::new(rest_port(&stack).await),
        intent_dir("overwrite-race"),
    );
    let other = Arc::new(coordinator(
        &stack,
        Arc::new(rest_port(&stack).await),
        intent_dir("overwrite-race-other"),
    ));
    append(&c, &table, 0..100).await;
    let uuid = c.load(&ident).await.unwrap().metadata().uuid().to_string();
    let racing = {
        let (other, table) = (other.clone(), table.clone());
        stream::iter(0..4i64).then(move |b| {
            let (other, table) = (other.clone(), table.clone());
            async move {
                if b == 2 {
                    append(&other, &table, 900..950).await;
                }
                Ok(orders(1_000 + b * 10..1_000 + b * 10 + 10))
            }
        })
    };
    let r = actions::insert_overwrite_stream(&c, &table, racing, Some(&uuid))
        .await
        .unwrap();
    assert_eq!(r.state, TxnState::Done);
    let expected: Vec<i64> = (900..950).chain(1_000..1_040).collect();
    assert_eq!(ids(&stack, &polaris, &table).await, expected);
}

/// One overwrite of `LAKESPACE_OVERWRITE_ROWS` rows (default 4,000,000) in
/// batches of 8,192, `LAKESPACE_OVERWRITE_MODE=held` (every batch in memory
/// first, as the gateway did before it streamed) or `streamed`. Measure the
/// peak RSS from outside, one process per mode, on the built test binary:
///
/// ```sh
/// LAKESPACE_OVERWRITE_MODE=held /usr/bin/time -l target/release/deps/it-<hash> \
///   --ignored --exact overwrite_stream::overwrite_peak_rss --nocapture   # -v on Linux
/// ```
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "a measurement: needs the test stack and one process per mode"]
async fn overwrite_peak_rss() {
    let stack = TestStack::load();
    let polaris = catalog::connect(&stack.catalog_config()).await.unwrap();
    let mode = std::env::var("LAKESPACE_OVERWRITE_MODE").unwrap_or_else(|_| "streamed".into());
    let rows: i64 = std::env::var("LAKESPACE_OVERWRITE_ROWS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(4_000_000);
    let name = format!("overwrite_rss_{mode}");
    let ident = fresh_table(&polaris, &name, FormatVersion::V3).await;
    let table = format!("{WRITE_NS}.{name}");
    let c = coordinator(
        &stack,
        Arc::new(rest_port(&stack).await),
        intent_dir(&format!("overwrite-rss-{mode}")),
    );
    let uuid = c.load(&ident).await.unwrap().metadata().uuid().to_string();
    const BATCH: i64 = 8_192;
    let batches = (rows + BATCH - 1) / BATCH;
    let started = std::time::Instant::now();
    let r = if mode == "held" {
        let held: Vec<_> = (0..batches)
            .map(|b| orders(b * BATCH..((b + 1) * BATCH).min(rows)))
            .collect();
        actions::insert_overwrite_bound(&c, &table, held, Some(&uuid)).await
    } else {
        let streamed = stream::iter(0..batches)
            .map(move |b| Ok(orders(b * BATCH..((b + 1) * BATCH).min(rows))));
        actions::insert_overwrite_stream(&c, &table, streamed, Some(&uuid)).await
    }
    .unwrap();
    let seconds = started.elapsed().as_secs_f64();
    assert_eq!(r.state, TxnState::Done);
    // The snapshot's record count, not a read-back: reading every row back
    // would set the process's peak instead of the write.
    let t = polaris.load_table(&ident).await.unwrap();
    let total: i64 = t
        .metadata()
        .current_snapshot()
        .unwrap()
        .summary()
        .additional_properties["total-records"]
        .parse()
        .unwrap();
    assert_eq!(total, rows);
    println!(
        "{}",
        serde_json::json!({"measurement": "overwrite_peak_rss", "mode": mode, "rows": rows,
                           "batch_rows": BATCH, "write_seconds": seconds})
    );
}
