//! Distributed append through Ballista.
//!
//! `INSERT INTO <LakeSpace write target> SELECT * FROM <LakeSpace Iceberg table>` runs on
//! three executors that write with their own storage keys. A first job fails
//! after one partition left its fragment (an abandoned, duplicate attempt);
//! the rerun in the same transaction completes, the coordinator commits one
//! attempt per partition, and the abandoned files are removed. v3 and v2,
//! and a v3 table partitioned by `identity(region), bucket(4, id)`, where every
//! write task fans its rows out into the table's partitions.
//!
//! Run with `cargo test -p lakespace-iceberg-write --test it -- --ignored write_distributed::`.

use std::collections::BTreeSet;
use std::sync::Arc;

use datafusion::arrow::array::{Array, UInt64Array};
use datafusion::prelude::SessionContext;
use iceberg::spec::{FormatVersion, Transform};
use lakespace_iceberg::{BindOptions, LakeSpaceIcebergTableProvider, catalog};
use lakespace_iceberg_write::exec::{LakeSpaceIcebergWriteTarget, WriteBinding};
use lakespace_iceberg_write::intent::TxnState;
use lakespace_iceberg_write::producer::Change;
use lakespace_iceberg_write::txn::{FRAGMENT_DIR, Fragment};
use lakespace_testkit::cluster;
use lakespace_testkit::gate::{self, Capture};
use lakespace_testkit::test_stack::{LAKE_PROFILE, TestStack};
use lakespace_testkit::write_support::*;

async fn insert(ctx: &SessionContext, binding: WriteBinding) -> datafusion::error::Result<u64> {
    let _ = ctx.deregister_table("dst");
    ctx.register_table("dst", Arc::new(LakeSpaceIcebergWriteTarget::new(binding)?))?;
    let out = ctx
        .sql("INSERT INTO dst SELECT * FROM src")
        .await?
        .collect()
        .await?;
    Ok(out
        .iter()
        .map(|b| {
            let c = b.column(0).as_any().downcast_ref::<UInt64Array>().unwrap();
            (0..c.len()).map(|i| c.value(i)).sum::<u64>()
        })
        .sum())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "needs the Polaris + MinIO test stack (LAKESPACE_ENGINE_TEST_STACK_ENV)"]
async fn insert_select_runs_on_executors_and_commits_once() {
    let stack = TestStack::load();
    let polaris = catalog::connect(&stack.catalog_config()).await.unwrap();
    let port = Arc::new(rest_port(&stack).await);
    let c = coordinator(&stack, port, intent_dir("distributed"));

    // Source: six files written locally.
    fresh_table(&polaris, "dist_src", FormatVersion::V3).await;
    let src = format!("{WRITE_NS}.dist_src");
    let mut txn = c.begin(&src, "append").await.unwrap();
    let mut files = Vec::new();
    for i in 0..6 {
        files.extend(
            c.write_local(
                &txn,
                &format!("src{i}"),
                false,
                vec![orders(i * 10_000..(i + 1) * 10_000)],
            )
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
    let source_rows = lakespace_rows(&stack, &polaris, &src, None, false).await;
    assert_eq!(source_rows.len(), 60_000);

    // Executors get the writer keys; payloads are captured for a leak scan.
    let capture = Arc::new(Capture::default());
    let evidence = cluster::evidence_dir().join("write-distributed.evidence.jsonl");
    std::fs::create_dir_all(cluster::evidence_dir()).unwrap();
    let _ = std::fs::remove_file(&evidence);
    let ctx = cluster::start_in_process_with(
        stack.writer_profiles(),
        3,
        2,
        &evidence,
        Some(capture.clone()),
    )
    .await
    .unwrap();
    let provider = LakeSpaceIcebergTableProvider::bind_from_catalog(
        polaris.as_ref(),
        &stack.writer_profiles(),
        LAKE_PROFILE,
        &src,
        &BindOptions {
            snapshot_id: None,
            target_partitions: 6,
            target_split_bytes: 1,
            row_lineage: false,
            ..BindOptions::default()
        },
    )
    .await
    .unwrap();
    ctx.register_table("src", Arc::new(provider)).unwrap();

    let mut cases = Vec::new();
    let partitioned: &[(&str, &str, Transform)] = &[
        ("region", "region", Transform::Identity),
        ("id", "id_bucket", Transform::Bucket(4)),
    ];
    for (name, fv, inject, spec) in [
        ("dist_v3", FormatVersion::V3, true, &[][..]),
        ("dist_v2", FormatVersion::V2, false, &[][..]),
        ("dist_v3_part", FormatVersion::V3, false, partitioned),
    ] {
        fresh_partitioned_table(&polaris, name, fv, spec).await;
        let table = format!("{WRITE_NS}.{name}");
        let mut txn = c.begin(&table, "insert").await.unwrap();
        let binding = WriteBinding::for_txn(&txn, LAKE_PROFILE).unwrap();

        let mut failed_job = None;
        if inject {
            let mut faulty = binding.clone();
            faulty.fail_partition_after_fragment = 3;
            let res = insert(&ctx, faulty).await;
            let err = res.expect_err("the injected failure fails the job");
            failed_job = Some(err.to_string().chars().take(200).collect::<String>());
        }
        let reported = insert(&ctx, binding).await.unwrap();
        assert_eq!(reported, 60_000);

        // Fragments: every attempt that finished, including the abandoned one.
        let dir = format!("{}/{FRAGMENT_DIR}", txn.intent.write_prefix);
        let all = c.profiles.list_prefix(LAKE_PROFILE, &dir).await.unwrap();
        let io = c.file_io(&txn.intent.table, &dir).await.unwrap();
        let mut fragments = Vec::new();
        for p in &all {
            let f: Fragment =
                serde_json::from_slice(&io.new_input(p).unwrap().read().await.unwrap()).unwrap();
            fragments.push(f);
        }
        let (chosen, rows) = c.collect_fragments(&txn).await.unwrap();
        assert_eq!(rows, 60_000);
        let executors: BTreeSet<String> = fragments
            .iter()
            .filter_map(|f| f.executor.clone())
            .collect();
        assert!(executors.len() >= 2, "writes ran on {executors:?}");
        if inject {
            assert!(
                fragments.len() > 6,
                "expected an abandoned attempt, got {}",
                fragments.len()
            );
        }

        if !spec.is_empty() {
            for f in &chosen {
                let path = f.file.file_path();
                assert_eq!(f.file.partition().fields().len(), 2, "{path}");
                assert!(
                    path.contains("/region=") && path.contains("/id_bucket="),
                    "{path}"
                );
            }
            // Four regions times four buckets, at least one file each.
            let parts: std::collections::HashSet<_> =
                chosen.iter().map(|f| f.file.partition().clone()).collect();
            assert_eq!(parts.len(), 16, "partitions written");
        }
        let r = c
            .commit(
                &mut txn,
                Change {
                    added_data: chosen.clone(),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(r.state, TxnState::Done);
        let left = c
            .profiles
            .list_prefix(LAKE_PROFILE, &txn.intent.write_prefix)
            .await
            .unwrap();
        assert_eq!(left.len(), chosen.len(), "only committed files remain");

        let got = lakespace_rows(&stack, &polaris, &table, None, false).await;
        assert_eq!(got, source_rows, "{table}");
        println!(
            "{table}: rows={} files={} fragments={} executors={executors:?} orphans_removed={}",
            got.len(),
            chosen.len(),
            fragments.len(),
            r.orphans_removed
        );
        cases.push(serde_json::json!({
            "table": table, "format_version": fv as u8, "rows": got.len(),
            "matches_source": true, "files_committed": chosen.len(),
            "fragments_seen": fragments.len(), "executors": executors,
            "injected_failed_job": failed_job, "orphans_removed": r.orphans_removed,
            "report": r,
        }));
    }

    // No secret in any plan payload.
    let payloads = capture.payloads.lock().unwrap().clone();
    let kinds: BTreeSet<&str> = payloads.iter().map(|(k, _)| *k).collect();
    assert!(
        kinds.contains("write-target") && kinds.contains("write-exec"),
        "{kinds:?}"
    );
    let mut leaks = Vec::new();
    for (name, secret) in stack.secrets() {
        for (kind, bytes) in &payloads {
            if gate::contains(bytes, &secret) {
                leaks.push(format!("{name} in {kind}"));
            }
        }
    }
    assert!(leaks.is_empty(), "{leaks:?}");
    std::fs::write(
        cluster::evidence_dir().join("write-distributed.json"),
        serde_json::to_string_pretty(&serde_json::json!({
            "gate": "distributed INSERT ... SELECT, 3 executors, per-executor keys",
            "payloads_scanned": payloads.len(), "payload_kinds": kinds, "leaks": leaks,
            "cases": cases,
        }))
        .unwrap(),
    )
    .unwrap();
}
