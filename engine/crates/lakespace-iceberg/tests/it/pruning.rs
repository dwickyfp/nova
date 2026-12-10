//! Filter pushdown prunes files and row groups without changing results.
//!
//! Oracle: the unfiltered scan of a snapshot (already proven identical to
//! Iceberg Java by G2-lite) is loaded into a `MemTable`, and the same SQL runs
//! there. The pruned scan must return exactly those rows, both in plain
//! DataFusion and through an in-process Ballista cluster. Pruning must also
//! actually happen where the data allows it.

use std::collections::BTreeSet;
use std::path::Path;
use std::sync::Arc;

use datafusion::datasource::{MemTable, TableProvider};
use datafusion::prelude::{SessionConfig, SessionContext};
use lakespace_iceberg::evidence::PartitionEvidence;
use lakespace_iceberg::{BindOptions, LakeSpaceIcebergTableProvider};
use lakespace_testkit::cluster::{self, WAREHOUSE_PROFILE};
use lakespace_testkit::fixtures::Manifest;
use lakespace_testkit::{canonical, gate};

/// (table, snapshot label, filter, the most data files the scan may read)
const QUERIES: &[(&str, &str, &str, Option<usize>)] = &[
    ("ice001_large", "current", "region = 'emea'", Some(3)),
    (
        "ice001_large",
        "current",
        "id BETWEEN 100000 AND 100500",
        Some(1),
    ),
    ("ice001_large", "current", "id < 50 OR id > 299990", Some(2)),
    ("ice001_large", "current", "NOT (region = 'na')", Some(9)),
    (
        "ice001_large",
        "current",
        "region IN ('apac', 'latam') AND qty > 500",
        Some(6),
    ),
    (
        "ice001_large",
        "current",
        "amount < CAST(100.00 AS DECIMAL(12, 2))",
        None,
    ),
    (
        "ice001_large",
        "current",
        "event_date >= DATE '2026-12-01'",
        None,
    ),
    ("ice001_large", "current", "region LIKE 'la%'", Some(3)),
    ("ice001_large", "current", "qty IS NULL", None),
    ("ice001_large", "current", "id = 10200", Some(1)),
    (
        "ice001_large",
        "current",
        "id = 10200 OR price > 999.5",
        None,
    ),
    ("ice001_large", "appended", "id >= 299000", Some(1)),
    (
        "ice002_v2_compat",
        "s3_pos_and_eq",
        "part = 1 AND payload = 'p1-3'",
        Some(2),
    ),
    (
        "ice002_v2_compat",
        "s3_pos_and_eq",
        "payload LIKE 'p2-1%'",
        None,
    ),
    ("ice003_dv", "s4_dv_merged", "id < 100", None),
    ("ice004_eqdel", "s4_eq_kv_and_dv_p2", "k = 'a'", None),
    (
        "ice004_eqdel",
        "s4_eq_kv_and_dv_p2",
        "k IS NULL OR v = 3",
        None,
    ),
    ("ice004_eqdel", "s4_eq_kv_and_dv_p2", "p = 2", None),
    (
        "ice005_evolve",
        "s4_deletes_on_old_spec",
        "full_name LIKE 'u1%'",
        None,
    ),
    ("ice005_evolve", "s4_deletes_on_old_spec", "level = 7", None),
    (
        "ice005_evolve",
        "s4_deletes_on_old_spec",
        "level IS NULL",
        None,
    ),
    (
        "ice005_evolve",
        "s4_deletes_on_old_spec",
        "tier = 'gold'",
        None,
    ),
    (
        "ice005_evolve",
        "s4_deletes_on_old_spec",
        "tier IS NULL",
        None,
    ),
    (
        "ice005_evolve",
        "s4_deletes_on_old_spec",
        "score > 5000000100",
        None,
    ),
    (
        "ice005_evolve",
        "s4_deletes_on_old_spec",
        "NOT (flag = true)",
        None,
    ),
    (
        "ice006_v3_types",
        "s2_default_and_dv",
        "label = 'dflt'",
        None,
    ),
    (
        "ice006_v3_types",
        "s2_default_and_dv",
        "ts_ntz_ns > CAST('2026-05-28 20:26:40.987650000' AS TIMESTAMP)",
        None,
    ),
    (
        "ice006_v3_types",
        "s2_default_and_dv",
        "ts_ns IS NULL",
        None,
    ),
];

#[derive(Debug, serde::Serialize)]
struct Outcome {
    table: &'static str,
    label: &'static str,
    filter: &'static str,
    rows: usize,
    local_matches_oracle: bool,
    ballista_matches_oracle: bool,
    files_read: usize,
    live_files: usize,
    ranges_read: usize,
    bytes_read: u64,
    full_scan_bytes_read: u64,
    rows_from_scan: u64,
}

fn local_ctx(warehouse: &Path, evidence: &Path) -> SessionContext {
    let config = cluster::executor_config(
        SessionConfig::new().with_extension(Arc::new(cluster::profiles(warehouse, "x"))),
        "local",
        evidence,
    );
    SessionContext::new_with_config(config)
}

struct Scan {
    files: BTreeSet<String>,
    ranges: usize,
    bytes_read: u64,
    rows: u64,
}

fn scan_of(e: &[PartitionEvidence]) -> Scan {
    Scan {
        files: e
            .iter()
            .flat_map(|p| p.works.iter().map(|w| w.file.clone()))
            .collect(),
        ranges: e.iter().map(|p| p.works.len()).sum(),
        bytes_read: e.iter().map(|p| p.bytes_read).sum(),
        rows: e.iter().map(|p| p.rows).sum(),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "needs the Iceberg Java fixtures: engine/fixtures/generate.sh, then cargo test -- --ignored"]
async fn pruned_scans_return_the_oracle_rows() {
    let m = Manifest::load();
    let dir = cluster::evidence_dir();
    std::fs::create_dir_all(&dir).unwrap();
    let local_evidence = dir.join("pruning-local.evidence.jsonl");
    let cluster_evidence = dir.join("pruning-ballista.evidence.jsonl");
    let _ = std::fs::remove_file(&local_evidence);
    let _ = std::fs::remove_file(&cluster_evidence);

    let ballista = cluster::start_in_process(&m.warehouse(), "x", 3, 2, &cluster_evidence, None)
        .await
        .unwrap();
    let local = local_ctx(&m.warehouse(), &local_evidence);
    let profiles = cluster::profiles(&m.warehouse(), "x");

    let mut outcomes = Vec::new();
    for &(table, label, filter, max_files) in QUERIES {
        let t = m.table(table);
        let s = t.snapshots.iter().find(|s| s.label == label).unwrap();
        let opts = BindOptions {
            snapshot_id: Some(s.snapshot_id),
            target_partitions: 6,
            target_split_bytes: 64 * 1024,
            row_lineage: false,
            ..BindOptions::default()
        };
        let provider = Arc::new(
            LakeSpaceIcebergTableProvider::bind(
                &profiles,
                WAREHOUSE_PROFILE,
                &format!("lakespace.{table}"),
                &t.metadata_location,
                &opts,
            )
            .await
            .unwrap(),
        );
        for ctx in [&local, &ballista] {
            let _ = ctx.deregister_table("t");
            ctx.register_table("t", provider.clone()).unwrap();
        }

        // The unfiltered scan, proven equal to Iceberg Java by G2-lite.
        let before = gate::file_len(&local_evidence);
        let full = local
            .sql("SELECT * FROM t")
            .await
            .unwrap()
            .collect()
            .await
            .unwrap();
        let full_scan = scan_of(&gate::evidence_since(&local_evidence, before));
        assert_eq!(
            canonical::rows(&full),
            m.expected_rows(s),
            "{table}/{label}"
        );

        let oracle_ctx = SessionContext::new();
        let mem = MemTable::try_new(provider.schema(), vec![full]).unwrap();
        oracle_ctx.register_table("t", Arc::new(mem)).unwrap();
        let sql = format!("SELECT * FROM t WHERE {filter}");
        let expected =
            canonical::rows(&oracle_ctx.sql(&sql).await.unwrap().collect().await.unwrap());

        let before = gate::file_len(&local_evidence);
        let got_local = canonical::rows(&local.sql(&sql).await.unwrap().collect().await.unwrap());
        let pruned = scan_of(&gate::evidence_since(&local_evidence, before));
        let got_ballista =
            canonical::rows(&ballista.sql(&sql).await.unwrap().collect().await.unwrap());

        let outcome = Outcome {
            table,
            label,
            filter,
            rows: expected.len(),
            local_matches_oracle: got_local == expected,
            ballista_matches_oracle: got_ballista == expected,
            files_read: pruned.files.len(),
            live_files: full_scan.files.len(),
            ranges_read: pruned.ranges,
            bytes_read: pruned.bytes_read,
            full_scan_bytes_read: full_scan.bytes_read,
            rows_from_scan: pruned.rows,
        };
        println!("{}", serde_json::to_string(&outcome).unwrap());
        assert_eq!(got_local, expected, "{table}/{label}: {filter} (local)");
        assert_eq!(
            got_ballista, expected,
            "{table}/{label}: {filter} (Ballista)"
        );
        if let Some(max) = max_files {
            assert!(
                pruned.files.len() <= max,
                "{table}/{label}: {filter} read {} files, expected at most {max}",
                pruned.files.len()
            );
        }
        outcomes.push(outcome);
    }

    // Row-group pruning must cut bytes on the selective ICE-001 range query.
    let rg = outcomes
        .iter()
        .find(|o| o.filter == "id BETWEEN 100000 AND 100500")
        .unwrap();
    assert!(
        rg.bytes_read * 4 < rg.full_scan_bytes_read,
        "range query read {} of {} bytes",
        rg.bytes_read,
        rg.full_scan_bytes_read
    );
    let report = serde_json::json!({ "gate": "pruning", "cases": outcomes });
    std::fs::write(
        dir.join("pruning.json"),
        m.redact(&serde_json::to_string_pretty(&report).unwrap()),
    )
    .unwrap();
}
