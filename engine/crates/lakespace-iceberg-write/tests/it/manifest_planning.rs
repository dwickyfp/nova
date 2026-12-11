//! What planning a scan costs as data manifests accumulate (a measurement).
//!
//! One table grows by small appends (one data manifest each). At each
//! checkpoint this times, median of `REPS`:
//! - iceberg-rust's `plan_files` alone (manifest list, manifests, pruning);
//! - LakeSpace's `plan_scan`, which also reads the live data manifests for
//!   split offsets and statistics, and packs the work;
//! - the same with a selective predicate on `id`.
//!
//! The difference between the first two is LakeSpace's own planning cost.
//! Run with `cargo test -p lakespace-iceberg-write --test it -- --ignored --nocapture manifest_planning::`.

use std::sync::Arc;
use std::time::Instant;

use futures::TryStreamExt;
use iceberg::expr::Reference;
use iceberg::spec::{Datum, FormatVersion};
use lakespace_iceberg::{BindOptions, LakeSpaceIcebergTableProvider, catalog, planner};
use lakespace_iceberg_write::intent::TxnState;
use lakespace_iceberg_write::producer::Change;
use lakespace_testkit::test_stack::{LAKE_PROFILE, TestStack};
use lakespace_testkit::write_support::*;

const REPS: usize = 5;
const CHECKPOINTS: [usize; 4] = [10, 50, 200, 400];

fn median(mut v: Vec<f64>) -> f64 {
    v.sort_by(|a, b| a.total_cmp(b));
    v[v.len() / 2]
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "a measurement: needs the test stack"]
async fn planning_cost_by_manifest_count() {
    let stack = TestStack::load();
    let polaris = catalog::connect(&stack.catalog_config()).await.unwrap();
    let name = "manifest_planning";
    fresh_table(&polaris, name, FormatVersion::V2).await;
    let table = format!("{WRITE_NS}.{name}");
    let c = coordinator(
        &stack,
        Arc::new(rest_port(&stack).await),
        intent_dir("manifest-planning"),
    );
    let readers = stack.reader_profiles();
    let mut appended = 0;
    let mut results = Vec::new();
    for checkpoint in CHECKPOINTS {
        while appended < checkpoint {
            let from = appended as i64 * 100;
            let mut txn = c.begin(&table, "append").await.unwrap();
            let files = c
                .write_local(&txn, "m", false, vec![orders(from..from + 100)])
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
            appended += 1;
        }
        let provider = LakeSpaceIcebergTableProvider::bind_from_catalog(
            polaris.as_ref(),
            &readers,
            LAKE_PROFILE,
            &table,
            &BindOptions {
                target_partitions: 8,
                ..BindOptions::default()
            },
        )
        .await
        .unwrap();
        let binding = provider.binding();
        let loaded =
            planner::load_table(&readers, LAKE_PROFILE, &binding.metadata_location, &table)
                .await
                .unwrap();
        let (mut iceberg_ms, mut lakespace_ms, mut filtered_ms) = (vec![], vec![], vec![]);
        let mut metrics = None;
        let mut filtered_files = 0;
        let predicate = Reference::new("id").equal_to(Datum::long(150));
        for _ in 0..REPS {
            let t = Instant::now();
            let tasks: Vec<_> = loaded
                .scan()
                .select_all()
                .build()
                .unwrap()
                .plan_files()
                .await
                .unwrap()
                .try_collect()
                .await
                .unwrap();
            iceberg_ms.push(t.elapsed().as_secs_f64() * 1000.0);
            assert_eq!(tasks.len(), checkpoint);

            let t = Instant::now();
            let planned = planner::plan_scan(&loaded, binding, None).await.unwrap();
            lakespace_ms.push(t.elapsed().as_secs_f64() * 1000.0);
            metrics = Some(planned.metrics);

            let t = Instant::now();
            let planned = planner::plan_scan_filtered(&loaded, binding, None, Some(&predicate))
                .await
                .unwrap();
            filtered_ms.push(t.elapsed().as_secs_f64() * 1000.0);
            filtered_files = planned.metrics.data_files;
        }
        let metrics = metrics.unwrap();
        let row = serde_json::json!({
            "data_manifests": metrics.data_manifests_read,
            "data_files": metrics.data_files,
            "iceberg_plan_files_ms": median(iceberg_ms),
            "lakespace_plan_scan_ms": median(lakespace_ms),
            "lakespace_filtered_ms": median(filtered_ms),
            "filtered_data_files": filtered_files,
        });
        println!("{row}");
        results.push(row);
    }
    println!(
        "{}",
        serde_json::json!({"measurement": "manifest_planning", "reps": REPS, "results": results})
    );
}
