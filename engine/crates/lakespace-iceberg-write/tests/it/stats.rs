//! Statistics refresh (M4-008): NDV theta sketches in a Puffin statistics
//! file, checked by Iceberg Java.
//!
//! On a v2 and a v3 `orders` table with 10 000 rows, 2 000 of them deleted:
//! - [`refresh_statistics`] registers one statistics file for the current
//!   snapshot with one `apache-datasketches-theta-v1` blob per column;
//! - the sketches see only live rows: `region` (4) and `qty` (100) are
//!   exact, and `id` (8 000 distinct, past the sketch's exact mode) is
//!   within 5 %;
//! - each blob deserializes as a compact theta sketch whose estimate is the
//!   blob's `ndv` property;
//! - Iceberg Java's Puffin reader reads the file, and DataSketches Java finds
//!   each sketch equal (theta and retained hashes) to one it builds from the
//!   snapshot's rows the way Iceberg does, with the same `ndv`;
//! - a refresh after a new snapshot registers a second file and keeps the
//!   first; an unknown column fails and registers nothing;
//! - snapshot expiry drops the statistics of the snapshots it expires;
//! - every run is in the maintenance audit (`REFRESH_STATISTICS`).
//!
//! Writes go to the test stack (whose Polaris the Java read-back reaches);
//! the maintenance audit is the catalog stack's PostgreSQL store. Run with
//! `cargo test -p lakespace-iceberg-write --test it -- --ignored stats::` after setting
//! up `engine/test-stack/` and `engine/catalog-stack/`.

use std::sync::Arc;

use datasketches::theta::CompactThetaSketch;
use iceberg::Catalog;
use iceberg::spec::FormatVersion;
use lakespace_iceberg::catalog;
use lakespace_iceberg_write::actions;
use lakespace_iceberg_write::expire::{ExpireOptions, expire_snapshots};
use lakespace_iceberg_write::intent::{IntentStore, TxnState};
use lakespace_iceberg_write::producer::Change;
use lakespace_iceberg_write::stats::{NDV_PROPERTY, StatsOptions, THETA_BLOB, refresh_statistics};
use lakespace_iceberg_write::txn::Coordinator;
use lakespace_testkit::catalog_stack::CatalogStack;
use lakespace_testkit::test_stack::{LAKE_PROFILE, TestStack};
use lakespace_testkit::write_support::*;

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

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "needs the test stack (engine/test-stack) and the catalog stack (engine/catalog-stack)"]
async fn statistics_refresh_matches_iceberg_java() {
    let stack = TestStack::load();
    let polaris = catalog::connect(&stack.catalog_config()).await.unwrap();
    let store = IntentStore::postgres(&CatalogStack::load().engine_db_config())
        .await
        .unwrap();
    let c = Coordinator {
        port: Arc::new(rest_port(&stack).await),
        store: store.clone(),
        profiles: stack.writer_profiles(),
        profile: LAKE_PROFILE.into(),
    };
    let mut tables = Vec::new();
    let mut evidence = Vec::new();

    for fv in [FormatVersion::V2, FormatVersion::V3] {
        let name = format!("stats_v{}", fv as u8);
        let ident = fresh_table(&polaris, &name, fv).await;
        let table = format!("{WRITE_NS}.{name}");
        // A recreated table keeps the audit of earlier runs: count only new ones.
        let before = store.maintenance_runs(&table).await.unwrap().len();

        // No snapshot yet: nothing to compute.
        let r = refresh_statistics(&c, &table, &StatsOptions::default())
            .await
            .unwrap();
        assert!(r.snapshot_id.is_none() && r.statistics_path.is_none());

        append(&c, &table, 0..6_000).await;
        append(&c, &table, 6_000..10_000).await;
        actions::delete(&c, &table, pred(|id, _| id < 2_000))
            .await
            .unwrap();

        let r = refresh_statistics(&c, &table, &StatsOptions::default())
            .await
            .unwrap();
        let t = polaris.load_table(&ident).await.unwrap();
        let md = t.metadata();
        let snap = md.current_snapshot_id().unwrap();
        assert_eq!(r.snapshot_id, Some(snap));
        assert_eq!(r.rows, 8_000);
        let ndv: Vec<(&str, u64)> = r.columns.iter().map(|(n, _, v)| (n.as_str(), *v)).collect();
        assert_eq!(ndv[1], ("region", 4));
        assert_eq!(ndv[2], ("qty", 100));
        assert_eq!(ndv[0].0, "id");
        let err = (ndv[0].1 as f64 - 8_000.0).abs() / 8_000.0;
        assert!(err < 0.05, "id NDV {} is {err:.3} off", ndv[0].1);

        // Registered for the snapshot, readable as compact theta sketches.
        let sf = md.statistics_for_snapshot(snap).expect("registered");
        assert_eq!(Some(&sf.statistics_path), r.statistics_path.as_ref());
        assert_eq!(sf.blob_metadata.len(), 3);
        let io = c.file_io(&table, &sf.statistics_path).await.unwrap();
        let input = io.new_input(&sf.statistics_path).unwrap();
        let reader = iceberg::puffin::PuffinReader::new(input).await.unwrap();
        let meta = reader.file_metadata().await.unwrap().clone();
        assert_eq!(meta.blobs().len(), 3);
        for (b, (_, field, ndv)) in meta.blobs().iter().zip(&r.columns) {
            assert_eq!(b.blob_type(), THETA_BLOB);
            assert_eq!(b.fields(), [*field]);
            assert_eq!(b.snapshot_id(), snap);
            assert_eq!(b.properties()[NDV_PROPERTY], ndv.to_string());
            let blob = reader.blob(b).await.unwrap();
            let sketch = CompactThetaSketch::deserialize(blob.data()).unwrap();
            assert_eq!(sketch.estimate() as u64, *ndv);
        }
        let first = sf.statistics_path.clone();

        // An unknown column fails and registers nothing.
        let e = refresh_statistics(
            &c,
            &table,
            &StatsOptions {
                columns: Some(vec!["missing".into()]),
            },
        )
        .await
        .unwrap_err();
        assert!(e.to_string().contains("no column 'missing'"), "{e}");
        let t = polaris.load_table(&ident).await.unwrap();
        assert_eq!(t.metadata().statistics_iter().count(), 1);

        // A new snapshot gets its own file; the first stays registered.
        append(&c, &table, 10_000..10_100).await;
        let r = refresh_statistics(
            &c,
            &table,
            &StatsOptions {
                columns: Some(vec!["region".into()]),
            },
        )
        .await
        .unwrap();
        assert_eq!(r.columns.len(), 1);
        let t = polaris.load_table(&ident).await.unwrap();
        let paths: Vec<&str> = t
            .metadata()
            .statistics_iter()
            .map(|s| s.statistics_path.as_str())
            .collect();
        assert_eq!(paths.len(), 2);
        assert!(paths.contains(&first.as_str()));

        let runs = store.maintenance_runs(&table).await.unwrap();
        let runs = &runs[..runs.len() - before];
        let outcomes: Vec<&str> = runs.iter().rev().map(|r| r.outcome.as_str()).collect();
        assert_eq!(outcomes, ["DONE", "DONE", "FAILED", "DONE"]);
        assert!(runs.iter().all(|r| r.kind == "REFRESH_STATISTICS"));
        evidence.push(serde_json::json!({
            "format": fv as u8,
            "rows": 8_000,
            "ndv": {"id": ndv[0].1, "region": 4, "qty": 100},
        }));
        tables.push(table);
    }

    let names: Vec<&str> = tables.iter().map(String::as_str).collect();
    let java = java_gate(&stack, &polaris, "stats-readback", &names, None).await;
    let checked: i64 = java["report"]["tables"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["statistics_blobs_checked"].as_i64().unwrap())
        .sum();
    // Per table: three blobs for the first file, one for the second.
    assert_eq!(checked, 8);

    // Expiring every snapshot but the current one drops their statistics.
    let pins = store.snapshot_pins().unwrap();
    for table in &tables {
        let r = expire_snapshots(
            &c,
            &pins,
            table,
            &ExpireOptions {
                older_than_ms: Some(i64::MAX),
                retain_last: Some(1),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert!(!r.expired.is_empty(), "{r:?}");
        let t = polaris
            .load_table(&iceberg::TableIdent::from_strs(table.split('.')).unwrap())
            .await
            .unwrap();
        let md = t.metadata();
        let stats: Vec<i64> = md.statistics_iter().map(|s| s.snapshot_id).collect();
        assert_eq!(stats, [md.current_snapshot_id().unwrap()]);
    }
    std::fs::write(
        lakespace_testkit::cluster::evidence_dir().join("stats.json"),
        serde_json::to_string_pretty(&serde_json::json!({
            "gate": "M4-008: statistics refresh, NDV theta sketches checked by Iceberg Java",
            "cases": evidence,
            "java_blobs_checked": checked,
        }))
        .unwrap(),
    )
    .unwrap();
}
