//! R2: the same reference tables, written by Iceberg Java into Polaris on S3
//! (MinIO), resolved through the Polaris REST API and read by a Ballista
//! cluster whose processes use their own read-only S3 keys.
//!
//! Needs the research stack: `engine/research/research-stack` (`init-env.sh`,
//! `docker compose up -d`, `bootstrap.sh`) and `fixtures/generate.sh --polaris`.
//! Run with `cargo test -p nova-spike --test polaris_s3 -- --ignored`.

use std::sync::Arc;

use datafusion::prelude::{SessionConfig, SessionContext};
use datafusion_proto::bytes::physical_plan_to_bytes_with_extension_codec;
use nova_iceberg::catalog;
use nova_iceberg::{BindOptions, NovaIcebergTableProvider, NovaPhysicalCodec};
use nova_spike::canonical;
use nova_spike::cluster;
use nova_spike::fixtures::Manifest;
use nova_spike::gate::{self, Capture};
use nova_spike::research_stack::{LAKE_PROFILE, ResearchStack};

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "needs engine/research/research-stack (Polaris + MinIO)"]
async fn polaris_tables_on_s3_match_the_reference() {
    let stack = ResearchStack::load();
    let m = Manifest::load_polaris();
    let polaris = catalog::connect(&stack.catalog_config()).await.unwrap();
    let readers = stack.reader_profiles();

    let capture = Arc::new(Capture::default());
    let evidence = cluster::evidence_dir().join("polaris-s3.evidence.jsonl");
    std::fs::create_dir_all(cluster::evidence_dir()).unwrap();
    let _ = std::fs::remove_file(&evidence);
    let ctx =
        cluster::start_in_process_with(readers.clone(), 3, 2, &evidence, Some(capture.clone()))
            .await
            .unwrap();

    let local = SessionContext::new_with_config(
        SessionConfig::new().with_extension(Arc::new(readers.clone())),
    );
    let mut cases = Vec::new();
    for t in &m.tables {
        let ident = format!("{}.{}", m.namespace, t.table);
        // The catalog's current metadata file is the one Iceberg Java committed last.
        let current = catalog::current_metadata_location(polaris.as_ref(), &ident)
            .await
            .unwrap();
        assert_eq!(current, t.metadata_location, "{ident}");
        for s in &t.snapshots {
            let opts = BindOptions {
                snapshot_id: Some(s.snapshot_id),
                target_partitions: 6,
                target_split_bytes: 64 * 1024,
                row_lineage: false,
                ..BindOptions::default()
            };
            let provider = Arc::new(
                NovaIcebergTableProvider::bind_from_catalog(
                    polaris.as_ref(),
                    &readers,
                    LAKE_PROFILE,
                    &ident,
                    &opts,
                )
                .await
                .unwrap(),
            );
            let _ = ctx.deregister_table("t");
            ctx.register_table("t", provider.clone()).unwrap();
            // The scheduler-side physical plan, encoded as Ballista ships it.
            let _ = local.deregister_table("t");
            local.register_table("t", provider).unwrap();
            let plan = local
                .sql("SELECT * FROM t")
                .await
                .unwrap()
                .create_physical_plan()
                .await
                .unwrap();
            let before = gate::file_len(&evidence);
            let df = ctx.sql("SELECT * FROM t").await.unwrap();
            let plan_bytes =
                physical_plan_to_bytes_with_extension_codec(plan, &NovaPhysicalCodec::default())
                    .unwrap();
            capture
                .payloads
                .lock()
                .unwrap()
                .push(("full-physical-plan", plan_bytes.to_vec()));
            let got = canonical::rows(&df.collect().await.unwrap());
            let d = gate::distribution(
                &gate::evidence_since(&evidence, before),
                &t.table,
                s.snapshot_id,
            );
            let expected = m.expected_rows(s);
            println!(
                "{ident}@{}: rows={} same={} executors={} exactly_once={}",
                s.label,
                got.len(),
                got == expected,
                d.executors.len(),
                d.exactly_once
            );
            assert_eq!(got, expected, "{ident}@{}", s.label);
            assert!(d.exactly_once, "{ident}@{}", s.label);
            cases.push(serde_json::json!({
                "table": ident, "label": s.label, "rows": got.len(),
                "matches_reference": true, "distribution": d,
            }));
        }
    }

    // Real stack secrets as canaries: none may appear in any plan or evidence.
    let mut payloads = capture.payloads.lock().unwrap().clone();
    payloads.push(("evidence", std::fs::read(&evidence).unwrap()));
    let mut leaks = Vec::new();
    for (name, secret) in stack.secrets() {
        for (kind, bytes) in &payloads {
            if gate::contains(bytes, &secret) {
                leaks.push(format!("{name} in {kind}"));
            }
        }
    }
    assert!(leaks.is_empty(), "secrets leaked: {leaks:?}");
    let report = serde_json::json!({
        "gate": "R2 Polaris REST + S3, per-process read-only keys",
        "payloads_scanned": payloads.len(),
        "secrets_checked": stack.secrets().len(),
        "leaks": leaks,
        "cases": cases,
    });
    std::fs::write(
        cluster::evidence_dir().join("polaris-s3.json"),
        serde_json::to_string_pretty(&report).unwrap(),
    )
    .unwrap();
}
