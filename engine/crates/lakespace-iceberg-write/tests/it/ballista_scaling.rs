//! Does a query get faster with more executors? (a measurement)
//!
//! One Iceberg table of `ROWS` rows in `FILES` data files, one aggregation
//! with a shuffle, run on an in-process Ballista cluster of 1, 2 and 4
//! executors with `SLOTS` task slots each (an executor stands in for a node of
//! that many cores), and on the local engine for reference. Every run must
//! return the local rows. Prints median wall time per executor count.
//!
//! One host: executors share its CPU, memory and network, so this shows how
//! work spreads over executors' slots, not cross-host scaling. The last case
//! adds an executor to a running scheduler and checks that it takes tasks.
//!
//! Run with `cargo test --release -p lakespace-iceberg-write --test it -- --ignored --nocapture ballista_scaling::`.

use std::collections::BTreeSet;
use std::sync::Arc;
use std::time::Instant;

use datafusion::prelude::{SessionConfig, SessionContext};
use iceberg::spec::FormatVersion;
use lakespace_iceberg::{BindOptions, LakeSpaceIcebergTableProvider, catalog};
use lakespace_iceberg_write::intent::TxnState;
use lakespace_iceberg_write::producer::Change;
use lakespace_testkit::canonical;
use lakespace_testkit::cluster;
use lakespace_testkit::test_stack::{LAKE_PROFILE, TestStack};
use lakespace_testkit::write_support::*;

const FILES: i64 = 32;
const ROWS: i64 = 16_000_000;
const SLOTS: usize = 2;
const REPS: usize = 3;
const QUERY: &str = "SELECT region, qty % 10 AS bucket, COUNT(*) AS n, SUM(id) AS s, \
     AVG(qty) AS a, COUNT(DISTINCT id % 200000) AS d \
     FROM t GROUP BY region, qty % 10 ORDER BY region, bucket";

fn median(mut v: Vec<f64>) -> f64 {
    v.sort_by(|a, b| a.total_cmp(b));
    v[v.len() / 2]
}

async fn timed(ctx: &SessionContext) -> (f64, Vec<String>) {
    let started = Instant::now();
    let batches = ctx.sql(QUERY).await.unwrap().collect().await.unwrap();
    (
        started.elapsed().as_secs_f64() * 1000.0,
        canonical::rows(&batches),
    )
}

/// Executor labels that wrote scan evidence to `path`.
fn executors_in(path: &std::path::Path) -> BTreeSet<String> {
    std::fs::read_to_string(path)
        .unwrap_or_default()
        .lines()
        .filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
        .filter_map(|v| {
            v.get("executor")
                .and_then(|e| e.as_str())
                .map(str::to_string)
        })
        .collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "a measurement: needs the test stack; run in release"]
async fn queries_spread_over_more_executors() {
    let stack = TestStack::load();
    let polaris = catalog::connect(&stack.catalog_config()).await.unwrap();
    let name = "ballista_scaling";
    fresh_table(&polaris, name, FormatVersion::V2).await;
    let table = format!("{WRITE_NS}.{name}");
    let c = coordinator(
        &stack,
        Arc::new(rest_port(&stack).await),
        intent_dir("ballista-scaling"),
    );
    let mut txn = c.begin(&table, "append").await.unwrap();
    let mut files = Vec::new();
    let per_file = ROWS / FILES;
    for f in 0..FILES {
        let from = f * per_file;
        let batches: Vec<_> = (from..from + per_file)
            .step_by(65_536)
            .map(|b| orders(b..(b + 65_536).min(from + per_file)))
            .collect();
        files.extend(
            c.write_local(&txn, &format!("f{f}"), false, batches)
                .await
                .unwrap(),
        );
    }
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

    let readers = stack.reader_profiles();
    let bind = |partitions: u32| BindOptions {
        target_partitions: partitions,
        target_split_bytes: 8 << 20,
        ..BindOptions::default()
    };
    let provider = |partitions| {
        let (polaris, readers, table) = (polaris.clone(), readers.clone(), table.clone());
        async move {
            Arc::new(
                LakeSpaceIcebergTableProvider::bind_from_catalog(
                    polaris.as_ref(),
                    &readers,
                    LAKE_PROFILE,
                    &table,
                    &bind(partitions),
                )
                .await
                .unwrap(),
            )
        }
    };

    // Reference: the local engine with every core.
    let local = SessionContext::new_with_config(
        SessionConfig::new()
            .with_target_partitions(8)
            .with_extension(Arc::new(readers.clone())),
    );
    local.register_table("t", provider(32).await).unwrap();
    let (_, expected) = timed(&local).await;
    let local_ms = median({
        let mut v = Vec::new();
        for _ in 0..REPS {
            v.push(timed(&local).await.0);
        }
        v
    });
    let mut results =
        vec![serde_json::json!({"engine": "local", "cores": 8, "median_ms": local_ms})];

    let evidence_root = cluster::evidence_dir().join("ballista-scaling");
    std::fs::create_dir_all(&evidence_root).unwrap();
    let mut one = None;
    for executors in [1usize, 2, 4] {
        let evidence = evidence_root.join(format!("e{executors}.jsonl"));
        let _ = std::fs::remove_file(&evidence);
        let ctx =
            cluster::start_in_process_with(readers.clone(), executors, SLOTS, &evidence, None)
                .await
                .unwrap();
        ctx.register_table("t", provider(32).await).unwrap();
        let (_, rows) = timed(&ctx).await; // warm-up, checked
        assert_eq!(rows, expected, "{executors} executors");
        let mut v = Vec::new();
        for _ in 0..REPS {
            let (ms, rows) = timed(&ctx).await;
            assert_eq!(rows, expected);
            v.push(ms);
        }
        let ms = median(v.clone());
        let base = *one.get_or_insert(ms);
        let used = executors_in(&evidence);
        results.push(serde_json::json!({
            "engine": "ballista", "executors": executors, "slots_per_executor": SLOTS,
            "runs_ms": v, "median_ms": ms, "speedup_vs_1": base / ms,
            "executors_with_scan_tasks": used.len(),
        }));
        println!("{}", results.last().unwrap());
    }

    // An executor joins a running scheduler: later queries use it too.
    let evidence = evidence_root.join("hot-add.jsonl");
    let _ = std::fs::remove_file(&evidence);
    let url = cluster::start_scheduler(readers.clone(), None)
        .await
        .unwrap();
    for i in 0..2 {
        cluster::start_executor(
            &url,
            readers.clone(),
            &format!("exec-{i}"),
            &evidence,
            SLOTS,
            None,
        )
        .await
        .unwrap();
    }
    let ctx = cluster::client(&url, readers.clone(), None).await.unwrap();
    ctx.register_table("t", provider(32).await).unwrap();
    let running = {
        let ctx = ctx.clone();
        tokio::spawn(async move { timed(&ctx).await })
    };
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    cluster::start_executor(&url, readers.clone(), "exec-2", &evidence, SLOTS, None)
        .await
        .unwrap();
    let (during_ms, rows) = running.await.unwrap();
    assert_eq!(rows, expected, "the query running while an executor joined");
    let during = executors_in(&evidence);
    let _ = std::fs::remove_file(&evidence);
    let (after_ms, rows) = timed(&ctx).await;
    assert_eq!(rows, expected);
    let after = executors_in(&evidence);
    assert!(
        after.contains("exec-2"),
        "the new executor took tasks: {after:?}"
    );
    results.push(serde_json::json!({
        "case": "hot_add", "before": 2, "after": 3,
        "query_during_join_ms": during_ms, "executors_during": during,
        "query_after_join_ms": after_ms, "executors_after": after,
    }));
    println!(
        "{}",
        serde_json::json!({"measurement": "ballista_scaling", "rows": ROWS, "files": FILES,
                           "reps": REPS, "results": results})
    );
}
