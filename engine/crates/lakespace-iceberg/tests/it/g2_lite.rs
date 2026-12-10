//! G2-lite exit gate, in-process cluster: one Ballista scheduler and three
//! executors in this test process.
//!
//! For every fixture table and snapshot (Iceberg v3 with deletion vectors, row
//! lineage, defaults, nanosecond timestamps and variant; plus a v2 table with
//! position and equality delete files) the distributed scan must return exactly
//! the rows Iceberg Java's generic reader returned, every planned range must be
//! read exactly once, and no credential may appear in any serialized plan.

use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use datafusion::arrow::array::Int64Array;
use datafusion::physical_plan::displayable;
use datafusion::prelude::{SessionConfig, SessionContext};
use datafusion_proto::bytes::{
    logical_plan_to_bytes_with_extension_codec, physical_plan_to_bytes_with_extension_codec,
};
use iceberg::io::{FileIOBuilder, LocalFsStorageFactory};
use lakespace_iceberg::{
    BindOptions, LakeSpaceIcebergTableProvider, LakeSpaceLogicalCodec, LakeSpacePhysicalCodec,
    planner,
};
use lakespace_testkit::canonical;
use lakespace_testkit::cluster::{self, WAREHOUSE_PROFILE};
use lakespace_testkit::fixtures::Manifest;
use lakespace_testkit::gate::{self, Capture, Distribution};

#[derive(Debug, serde::Serialize)]
struct Case {
    table: String,
    label: String,
    format_version: u8,
    snapshot_id: i64,
    expected_rows: usize,
    ballista_rows: usize,
    ballista_matches_reference: bool,
    local_matches_reference: bool,
    count_star_matches: bool,
    lineage_matches_reference: Option<bool>,
    /// The same snapshot planned with one range per row group.
    max_split_ranges: usize,
    max_split_matches_reference: bool,
    max_split_lineage_matches_reference: Option<bool>,
    max_split_exactly_once: bool,
    delete_refs: usize,
    dv_refs: usize,
    plan: planner::PlanMetrics,
    distribution: Distribution,
}

fn profile_canary() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    format!("lakespace-profile-canary-{}-{nanos:x}", std::process::id())
}

async fn rows(ctx: &SessionContext, sql: &str) -> Vec<String> {
    canonical::rows(&ctx.sql(sql).await.unwrap().collect().await.unwrap())
}

async fn count(ctx: &SessionContext, sql: &str) -> i64 {
    let batches = ctx.sql(sql).await.unwrap().collect().await.unwrap();
    batches[0]
        .column(0)
        .as_any()
        .downcast_ref::<Int64Array>()
        .unwrap()
        .value(0)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "needs the Iceberg Java fixtures: engine/fixtures/generate.sh, then cargo test -- --ignored"]
async fn g2_lite_in_process_cluster() {
    let m = Manifest::load();
    let canary = profile_canary();
    let capture = Arc::new(Capture::default());
    let evidence = cluster::evidence_dir().join("g2-lite-in-process.evidence.jsonl");
    let _ = std::fs::remove_file(&evidence);

    let ctx = cluster::start_in_process(
        &m.warehouse(),
        &canary,
        3,
        2,
        &evidence,
        Some(capture.clone()),
    )
    .await
    .expect("cluster starts");
    let profiles = cluster::profiles(&m.warehouse(), &canary);
    let local = SessionContext::new_with_config(
        SessionConfig::new()
            .with_target_partitions(4)
            .with_extension(Arc::new(profiles.clone())),
    );

    let mut cases = Vec::new();
    for t in &m.tables {
        let ident = format!("lakespace.{}", t.table);
        for s in &t.snapshots {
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
                    &ident,
                    &t.metadata_location,
                    &opts,
                )
                .await
                .expect("bind"),
            );
            let table =
                planner::load_table(&profiles, WAREHOUSE_PROFILE, &t.metadata_location, &ident)
                    .await
                    .unwrap();
            let plan = planner::plan_scan(&table, provider.binding(), None)
                .await
                .unwrap()
                .metrics;

            ctx.deregister_table("t").unwrap();
            ctx.register_table("t", provider.clone()).unwrap();
            local.deregister_table("t").unwrap();
            local.register_table("t", provider.clone()).unwrap();

            let expected = m.expected_rows(s);
            let before = gate::file_len(&evidence);
            let got = rows(&ctx, "SELECT * FROM t").await;
            let distribution = gate::distribution(
                &gate::evidence_since(&evidence, before),
                &t.table,
                s.snapshot_id,
            );
            let local_rows = rows(&local, "SELECT * FROM t").await;
            let n = count(&ctx, "SELECT count(*) FROM t").await;

            let lineage_matches_reference =
                lineage_matches(&ctx, &m, &profiles, t, s, &opts, "lineage").await;

            // Maximal splitting: every row group is its own range, so deletes,
            // deletion vectors and _row_id must use file-global positions.
            let split_opts = BindOptions {
                target_split_bytes: 1,
                target_partitions: 8,
                ..opts.clone()
            };
            let split = Arc::new(
                LakeSpaceIcebergTableProvider::bind(
                    &profiles,
                    WAREHOUSE_PROFILE,
                    &ident,
                    &t.metadata_location,
                    &split_opts,
                )
                .await
                .expect("bind"),
            );
            let max_split_ranges = planner::plan_scan(&table, split.binding(), None)
                .await
                .unwrap()
                .metrics
                .works;
            ctx.deregister_table("t").unwrap();
            ctx.register_table("t", split).unwrap();
            let before = gate::file_len(&evidence);
            let split_rows = rows(&ctx, "SELECT * FROM t").await;
            let max_split_exactly_once = gate::distribution(
                &gate::evidence_since(&evidence, before),
                &t.table,
                s.snapshot_id,
            )
            .exactly_once;
            if split_rows != expected {
                report_diff(
                    &format!("{}/{} max split", t.table, s.label),
                    &expected,
                    &split_rows,
                );
            }
            let max_split_lineage_matches_reference =
                lineage_matches(&ctx, &m, &profiles, t, s, &split_opts, "lineage max split").await;

            if got != expected {
                report_diff(&format!("{}/{}", t.table, s.label), &expected, &got);
            }
            cases.push(Case {
                table: t.table.clone(),
                label: s.label.clone(),
                format_version: s.format_version,
                snapshot_id: s.snapshot_id,
                expected_rows: expected.len(),
                ballista_rows: got.len(),
                ballista_matches_reference: got == expected,
                local_matches_reference: local_rows == expected,
                count_star_matches: n as usize == expected.len(),
                lineage_matches_reference,
                max_split_ranges,
                max_split_matches_reference: split_rows == expected,
                max_split_lineage_matches_reference,
                max_split_exactly_once,
                delete_refs: s.delete_refs,
                dv_refs: s.dv_refs,
                plan,
                distribution,
            });
        }
    }

    // ---- no credentials in any serialized plan --------------------------------
    let table_canary = m.table_property_canary.clone();
    let t = m.table("ice001_large");
    let provider = Arc::new(
        LakeSpaceIcebergTableProvider::bind(
            &profiles,
            WAREHOUSE_PROFILE,
            "lakespace.ice001_large",
            &t.metadata_location,
            &BindOptions::default(),
        )
        .await
        .unwrap(),
    );
    local.deregister_table("t").unwrap();
    local.register_table("t", provider.clone()).unwrap();
    let df = local
        .sql("SELECT region, count(*), sum(qty) FROM t GROUP BY region")
        .await
        .unwrap();
    let logical = df.clone().into_optimized_plan().unwrap();
    let physical = df.create_physical_plan().await.unwrap();
    let logical_bytes =
        logical_plan_to_bytes_with_extension_codec(&logical, &LakeSpaceLogicalCodec::default())
            .unwrap();
    let physical_bytes = physical_plan_to_bytes_with_extension_codec(
        physical.clone(),
        &LakeSpacePhysicalCodec::default(),
    )
    .unwrap();
    let texts = format!(
        "{}\n{:?}\n{:?}",
        displayable(physical.as_ref()).indent(true),
        physical,
        provider
    );
    let evidence_bytes = std::fs::read(&evidence).unwrap();
    let payloads = capture.payloads.lock().unwrap().clone();
    let payload_kinds: std::collections::BTreeMap<&str, usize> =
        payloads.iter().fold(Default::default(), |mut m, (k, _)| {
            *m.entry(*k).or_default() += 1;
            m
        });

    let mut leaks = Vec::new();
    for secret in [&canary, &table_canary] {
        for (kind, bytes) in &payloads {
            if gate::contains(bytes, secret) {
                leaks.push(format!("codec payload {kind}"));
            }
        }
        if gate::contains(&logical_bytes, secret) {
            leaks.push("logical plan bytes".into());
        }
        if gate::contains(&physical_bytes, secret) {
            leaks.push("physical plan bytes".into());
        }
        if gate::contains(texts.as_bytes(), secret) {
            leaks.push("plan display/debug text".into());
        }
        if gate::contains(&evidence_bytes, secret) {
            leaks.push("executor evidence".into());
        }
    }
    // Positive controls: the scan would have caught a leak.
    let metadata_file = std::fs::read(t.metadata_location.trim_start_matches("file:")).unwrap();
    let control_table_property_in_metadata = gate::contains(&metadata_file, &table_canary);
    let control_fileio_serialization_leaks = gate::contains(
        &FileIOBuilder::new(Arc::new(LocalFsStorageFactory))
            .with_prop("s3.secret-access-key", &canary)
            .build()
            .serialize_all()
            .unwrap(),
        &canary,
    );

    // ---- report ----------------------------------------------------------------
    let report = serde_json::json!({
        "gate": "G2-lite (in-process cluster: 1 scheduler, 3 executors x 2 vcores)",
        "reference_reader": m.writer,
        "engine_build": lakespace_iceberg::descriptor::ENGINE_BUILD,
        "cases": cases,
        "secrets": {
            "leaks": leaks,
            "codec_payloads_scanned": payload_kinds,
            "logical_plan_bytes": logical_bytes.len(),
            "physical_plan_bytes": physical_bytes.len(),
            "control_table_property_present_in_metadata_file": control_table_property_in_metadata,
            "control_fileio_serialize_all_contains_profile_secret": control_fileio_serialization_leaks,
        },
    });
    let text = m.redact(&serde_json::to_string_pretty(&report).unwrap());
    std::fs::write(
        cluster::evidence_dir().join("g2-lite-in-process.json"),
        &text,
    )
    .unwrap();
    println!("{text}");

    // ---- gate ------------------------------------------------------------------
    for c in &cases {
        let id = format!("{}/{}", c.table, c.label);
        assert!(
            c.ballista_matches_reference,
            "{id}: distributed rows differ from Iceberg Java"
        );
        assert!(
            c.local_matches_reference,
            "{id}: local rows differ from Iceberg Java"
        );
        assert!(c.count_star_matches, "{id}: count(*) differs");
        assert_ne!(
            c.lineage_matches_reference,
            Some(false),
            "{id}: row lineage differs"
        );
        assert!(
            c.max_split_matches_reference,
            "{id}: rows differ with one range per row group"
        );
        assert_ne!(
            c.max_split_lineage_matches_reference,
            Some(false),
            "{id}: row lineage differs when split"
        );
        assert!(
            c.max_split_exactly_once,
            "{id}: split ranges not read exactly once"
        );
        assert!(
            c.distribution.exactly_once,
            "{id}: a partition or range was not read exactly once"
        );
        assert_eq!(
            c.distribution.rows as usize, c.expected_rows,
            "{id}: scan rows"
        );
    }
    let big = cases
        .iter()
        .find(|c| c.table == "ice001_large" && c.label == "current")
        .unwrap();
    assert!(
        big.distribution.executors.len() >= 2,
        "ICE-001 scan ran on {:?}",
        big.distribution.executors
    );
    assert!(
        big.plan.works > big.plan.data_files,
        "files were not split by row group"
    );
    assert!(
        cases
            .iter()
            .any(|c| c.dv_refs > 0 && c.ballista_matches_reference),
        "no DV case ran"
    );
    assert!(
        control_table_property_in_metadata && control_fileio_serialization_leaks,
        "controls failed"
    );
    assert!(leaks.is_empty(), "credential leaks: {leaks:?}");
    assert!(
        payload_kinds.contains_key("scan-exec") && payload_kinds.contains_key("table-provider")
    );
}

/// Reads `_row_id` and `_last_updated_sequence_number` for every live row and
/// compares them with Iceberg Java's projection of the same metadata columns.
async fn lineage_matches(
    ctx: &SessionContext,
    m: &Manifest,
    profiles: &lakespace_iceberg::StorageProfiles,
    t: &lakespace_testkit::fixtures::FixtureTable,
    s: &lakespace_testkit::fixtures::FixtureSnapshot,
    opts: &BindOptions,
    what: &str,
) -> Option<bool> {
    let reference = s.lineage.as_ref()?;
    let opts = BindOptions {
        row_lineage: true,
        ..opts.clone()
    };
    let ident = format!("lakespace.{}", t.table);
    let lineage = Arc::new(
        LakeSpaceIcebergTableProvider::bind(
            profiles,
            WAREHOUSE_PROFILE,
            &ident,
            &t.metadata_location,
            &opts,
        )
        .await
        .expect("bind with lineage"),
    );
    ctx.deregister_table("l").unwrap();
    ctx.register_table("l", lineage).unwrap();
    let got = rows(
        ctx,
        "SELECT id, _row_id, _last_updated_sequence_number FROM l",
    )
    .await;
    let want = m.reference(reference);
    if got != want {
        report_diff(&format!("{}/{} {what}", t.table, s.label), &want, &got);
    }
    Some(got == want)
}

fn report_diff(what: &str, want: &[String], got: &[String]) {
    let w: std::collections::BTreeSet<_> = want.iter().collect();
    let g: std::collections::BTreeSet<_> = got.iter().collect();
    let missing: Vec<_> = w.difference(&g).take(3).collect();
    let extra: Vec<_> = g.difference(&w).take(3).collect();
    eprintln!(
        "MISMATCH {what}: reference {} rows, got {}; missing e.g. {missing:?}; unexpected e.g. {extra:?}",
        want.len(),
        got.len()
    );
}
