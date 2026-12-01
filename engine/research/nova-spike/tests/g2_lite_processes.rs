//! G2-lite with real process boundaries: the scheduler and three executors are
//! separate OS processes (`nova-spike-node`) on this machine. Plans, tasks and
//! shuffle data cross process boundaries over Ballista's gRPC/Flight services.

use std::collections::BTreeSet;
use std::path::Path;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use nova_iceberg::{BindOptions, NovaIcebergTableProvider};
use nova_spike::cluster::{self, WAREHOUSE_PROFILE};
use nova_spike::fixtures::Manifest;
use nova_spike::{canonical, gate};

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the Iceberg Java fixtures: engine/fixtures/generate.sh, then cargo test -- --ignored"]
async fn g2_lite_separate_processes() {
    let m = Manifest::load();
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let canary = format!("nova-profile-canary-proc-{nanos:x}");
    let evidence = cluster::evidence_dir().join("g2-lite-processes.evidence.jsonl");
    let _ = std::fs::remove_file(&evidence);

    let procs = cluster::start_processes(
        Path::new(env!("CARGO_BIN_EXE_nova-spike-node")),
        &m.warehouse(),
        &canary,
        3,
        2,
        &evidence,
    )
    .await
    .expect("processes start");
    let profiles = cluster::profiles(&m.warehouse(), &canary);
    let ctx = cluster::client(&procs.scheduler_url, profiles.clone(), None)
        .await
        .unwrap();

    let cases = [
        ("ice001_large", "current"),
        ("ice002_v2_compat", "s3_pos_and_eq"),
        ("ice003_dv", "s4_dv_merged"),
        ("ice004_eqdel", "s4_eq_kv_and_dv_p2"),
        ("ice005_evolve", "s4_deletes_on_old_spec"),
        ("ice006_v3_types", "s2_default_and_dv"),
    ];
    let mut results = Vec::new();
    let mut all_pids = BTreeSet::new();
    for (table, label) in cases {
        let t = m.table(table);
        let s = t.snapshots.iter().find(|s| s.label == label).unwrap();
        let opts = BindOptions {
            snapshot_id: Some(s.snapshot_id),
            target_partitions: 6,
            target_split_bytes: 32 * 1024,
            row_lineage: false,
            ..BindOptions::default()
        };
        let provider = Arc::new(
            NovaIcebergTableProvider::bind(
                &profiles,
                WAREHOUSE_PROFILE,
                &format!("nova.{table}"),
                &t.metadata_location,
                &opts,
            )
            .await
            .unwrap(),
        );
        ctx.deregister_table("t").unwrap();
        ctx.register_table("t", provider).unwrap();
        let before = gate::file_len(&evidence);
        let got = canonical::rows(
            &ctx.sql("SELECT * FROM t")
                .await
                .unwrap()
                .collect()
                .await
                .unwrap(),
        );
        let d = gate::distribution(
            &gate::evidence_since(&evidence, before),
            table,
            s.snapshot_id,
        );
        all_pids.extend(d.pids.iter().copied());
        let expected = m.expected_rows(s);
        results.push(serde_json::json!({
            "table": table, "label": label, "rows": got.len(),
            "matches_reference": got == expected, "distribution": d,
        }));
        assert_eq!(
            got, expected,
            "{table}/{label}: rows differ from Iceberg Java"
        );
        assert!(d.exactly_once, "{table}/{label}: not read exactly once");
        if table == "ice001_large" {
            assert!(
                d.pids.len() >= 2,
                "ICE-001 scan ran in processes {:?}",
                d.pids
            );
        }
    }
    let test_pid = std::process::id();
    assert!(
        !all_pids.contains(&test_pid),
        "a scan partition ran in the client process"
    );
    let evidence_bytes = std::fs::read(&evidence).unwrap();
    assert!(!gate::contains(&evidence_bytes, &canary));

    let report = serde_json::json!({
        "gate": "G2-lite (separate processes: 1 scheduler + 3 executors x 2 vcores)",
        "client_pid": test_pid,
        "executor_pids": all_pids,
        "cases": results,
    });
    let text = m.redact(&serde_json::to_string_pretty(&report).unwrap());
    std::fs::write(
        cluster::evidence_dir().join("g2-lite-processes.json"),
        &text,
    )
    .unwrap();
    println!("{text}");
    drop(procs);
}
