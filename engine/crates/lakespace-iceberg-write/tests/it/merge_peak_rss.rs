//! One MERGE for a peak RSS measured from outside the process.
//!
//! The target holds `LAKESPACE_MERGE_ROWS` rows (default 2,000,000); the
//! source, in batches of 8,192, matches the upper half (updated) and adds as
//! many new keys (inserted). `LAKESPACE_MERGE_MODE=held` keeps the source
//! batches alive beside the MERGE's own copy, as the writer did before it
//! took them out of the request; `taken` lets the MERGE own them. Run one
//! process per mode on the built test binary:
//!
//! ```sh
//! LAKESPACE_MERGE_MODE=held /usr/bin/time -l target/debug/deps/it-<hash> \
//!   --ignored --exact merge_peak_rss::merge_peak_rss --nocapture   # -v on Linux
//! ```

use std::sync::Arc;

use iceberg::Catalog;
use iceberg::spec::FormatVersion;
use lakespace_iceberg::catalog;
use lakespace_iceberg_write::intent::TxnState;
use lakespace_iceberg_write::merge::{Merge, WhenMatched, merge, set_from_source};
use lakespace_iceberg_write::producer::Change;
use lakespace_testkit::test_stack::TestStack;
use lakespace_testkit::write_support::*;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "a measurement: needs the test stack and one process per mode"]
async fn merge_peak_rss() {
    let stack = TestStack::load();
    let polaris = catalog::connect(&stack.catalog_config()).await.unwrap();
    let mode = std::env::var("LAKESPACE_MERGE_MODE").unwrap_or_else(|_| "taken".into());
    let rows: i64 = std::env::var("LAKESPACE_MERGE_ROWS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(2_000_000);
    let name = format!("merge_rss_{mode}");
    let ident = fresh_table(&polaris, &name, FormatVersion::V3).await;
    let table = format!("{WRITE_NS}.{name}");
    let c = coordinator(
        &stack,
        Arc::new(rest_port(&stack).await),
        intent_dir(&format!("merge-rss-{mode}")),
    );
    const BATCH: i64 = 8_192;
    let batches = |from: i64, to: i64| {
        (from..to)
            .step_by(BATCH as usize)
            .map(|b| orders(b..(b + BATCH).min(to)))
            .collect::<Vec<_>>()
    };
    let mut txn = c.begin(&table, "append").await.unwrap();
    // The target is written in parts so that its own batches do not set the peak.
    let mut files = Vec::new();
    for (i, from) in (0..rows).step_by(262_144).enumerate() {
        let part = batches(from, (from + 262_144).min(rows));
        files.extend(
            c.write_local(&txn, &format!("target-{i}"), false, part)
                .await
                .unwrap(),
        );
    }
    c.commit(
        &mut txn,
        Change {
            added_data: files,
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let source = batches(rows / 2, rows / 2 + rows);
    let kept = (mode == "held").then(|| source.clone());
    let started = std::time::Instant::now();
    let r = merge(
        &c,
        &table,
        Merge {
            on: vec!["id".into()],
            source,
            when_matched: Some(WhenMatched::Update(set_from_source(&["region"]))),
            insert_not_matched: true,
            insert_where: None,
            merge_on_read: false,
        },
    )
    .await
    .unwrap();
    let seconds = started.elapsed().as_secs_f64();
    drop(kept);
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
    assert_eq!(total, rows + rows / 2);
    println!(
        "{}",
        serde_json::json!({"measurement": "merge_peak_rss", "mode": mode, "target_rows": rows,
                           "source_rows": rows, "batch_rows": BATCH, "merge_seconds": seconds})
    );
}
