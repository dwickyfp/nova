//! Vended, table-scoped storage credentials (ADR-003 M1 addendum, Q2).
//!
//! Against the production-shaped catalog stack: no engine process holds a
//! storage key. The coordinator writes as the writer principal and keeps its
//! intents in the engine's PostgreSQL database; three
//! executors each authenticate as the executor principal (reads) and the
//! writer principal (write tasks) and load their own short-lived credentials
//! per table; the client and the scheduler (which plans physically) each run
//! as the planner principal with their own credential cache. A distributed `INSERT ... SELECT` into a
//! partitioned v3 table commits, a distributed scan reads it back, and:
//!
//! - no plan or task payload carries a principal secret, a stack secret, any
//!   vended key, secret or session token, or a storage credential property;
//! - an executor's credential for one table cannot read another table's
//!   files and cannot write its own;
//! - credentials are cached per table until shortly before they expire.
//!
//! Run with `cargo test -p lakespace-iceberg-write --test it -- --ignored vended::`
//! after setting up `engine/catalog-stack/`.

use std::collections::BTreeSet;
use std::sync::Arc;
use std::time::Duration;

use datafusion::arrow::array::{Array, Int64Array, UInt64Array};
use datafusion::prelude::SessionContext;
use iceberg::spec::{FormatVersion, Transform};
use iceberg::{Catalog, NamespaceIdent};
use lakespace_iceberg::{BindOptions, LakeSpaceIcebergTableProvider, StorageProfiles, catalog};
use lakespace_iceberg_write::exec::{LakeSpaceIcebergWriteTarget, WriteBinding};
use lakespace_iceberg_write::intent::{IntentStore, TxnState};
use lakespace_iceberg_write::producer::Change;
use lakespace_iceberg_write::rest::RestCommitPort;
use lakespace_iceberg_write::txn::Coordinator;
use lakespace_testkit::catalog_stack::{CatalogStack, EXECUTOR, PLANNER, WRITER};
use lakespace_testkit::cluster;
use lakespace_testkit::gate::{self, Capture};
use lakespace_testkit::write_support::*;

/// Read profile (executor or planner principal).
const LAKE: &str = "lake";
/// Write profile (writer principal), named by write bindings.
const LAKE_WRITE: &str = "lake_write";
/// Property names that would mean a credential travelled in a payload.
const CREDENTIAL_PROPS: [&str; 4] = [
    "s3.access-key-id",
    "s3.secret-access-key",
    "s3.session-token",
    "credential",
];

fn bind_options(partitions: u32) -> BindOptions {
    BindOptions {
        snapshot_id: None,
        target_partitions: partitions,
        target_split_bytes: 1,
        row_lineage: false,
        ..BindOptions::default()
    }
}

async fn totals(ctx: &SessionContext, table: &str) -> (i64, i64) {
    let out = ctx
        .sql(&format!("SELECT count(*), sum(id) FROM {table}"))
        .await
        .unwrap()
        .collect()
        .await
        .unwrap();
    let b = &out[0];
    let count = b.column(0).as_any().downcast_ref::<Int64Array>().unwrap();
    let sum = b.column(1).as_any().downcast_ref::<Int64Array>().unwrap();
    (count.value(0), sum.value(0))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn executors_load_their_own_vended_credentials() {
    let stack = CatalogStack::load();
    let writer_catalog = catalog::connect(&stack.catalog_config(WRITER))
        .await
        .unwrap();
    let ns = NamespaceIdent::new(WRITE_NS.into());
    if !writer_catalog.namespace_exists(&ns).await.unwrap() {
        writer_catalog
            .create_namespace(&ns, Default::default())
            .await
            .unwrap();
    }
    let coordinator_profiles =
        StorageProfiles::new().with_profile(LAKE_WRITE, stack.vended_profile(WRITER, None));
    let c = Coordinator {
        port: Arc::new(
            RestCommitPort::connect(&stack.catalog_config(WRITER))
                .await
                .unwrap(),
        ),
        store: IntentStore::postgres(&stack.engine_db_config())
            .await
            .unwrap(),
        profiles: coordinator_profiles.clone(),
        profile: LAKE_WRITE.into(),
    };

    // Source and a second table, written by the coordinator with vended keys.
    // Fresh names per run: the catalog does not purge dropped tables.
    let run = uuid::Uuid::now_v7().simple().to_string();
    let src = format!("{WRITE_NS}.vended_src_{run}");
    let other = format!("{WRITE_NS}.vended_other_{run}");
    let mut expected = (0_i64, 0_i64);
    for (table, files) in [(&src, 4_i64), (&other, 1)] {
        fresh_table(
            &writer_catalog,
            table.split('.').nth(1).unwrap(),
            FormatVersion::V3,
        )
        .await;
        let mut txn = c.begin(table, "append").await.unwrap();
        let mut written = Vec::new();
        for i in 0..files {
            let ids = i * 5_000..(i + 1) * 5_000;
            if table == &src {
                expected.0 += ids.end - ids.start;
                expected.1 += ids.clone().sum::<i64>();
            }
            written.extend(
                c.write_local(&txn, &format!("f{i}"), false, vec![orders(ids)])
                    .await
                    .unwrap(),
            );
        }
        let r = c
            .commit(
                &mut txn,
                Change {
                    added_data: written,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(r.state, TxnState::Done);
    }
    assert_eq!(coordinator_profiles.vended_loads(LAKE_WRITE).unwrap(), 2);

    // The cluster: client and scheduler as the planner principal, three
    // executors; every process has its own profiles (no shared credential cache).
    let planner = StorageProfiles::new().with_profile(LAKE, stack.vended_profile(PLANNER, None));
    let scheduler = StorageProfiles::new().with_profile(LAKE, stack.vended_profile(PLANNER, None));
    let executors: Vec<StorageProfiles> = (0..3)
        .map(|_| {
            StorageProfiles::new()
                .with_profile(LAKE, stack.vended_profile(EXECUTOR, None))
                .with_profile(LAKE_WRITE, stack.vended_profile(WRITER, None))
        })
        .collect();
    let capture = Arc::new(Capture::default());
    let evidence = cluster::evidence_dir().join("vended.evidence.jsonl");
    std::fs::create_dir_all(cluster::evidence_dir()).unwrap();
    let _ = std::fs::remove_file(&evidence);
    let ctx = cluster::start_in_process_roles(
        planner.clone(),
        scheduler.clone(),
        |i| executors[i].clone(),
        3,
        2,
        &evidence,
        Some(capture.clone()),
    )
    .await
    .unwrap();
    let planner_catalog = catalog::connect(&stack.catalog_config(PLANNER))
        .await
        .unwrap();
    let provider = LakeSpaceIcebergTableProvider::bind_from_catalog(
        planner_catalog.as_ref(),
        &planner,
        LAKE,
        &src,
        &bind_options(6),
    )
    .await
    .unwrap();
    ctx.register_table("src", Arc::new(provider)).unwrap();
    assert_eq!(totals(&ctx, "src").await, expected, "distributed scan");

    // Distributed INSERT ... SELECT into a partitioned v3 table.
    fresh_partitioned_table(
        &writer_catalog,
        &format!("vended_dst_{run}"),
        FormatVersion::V3,
        &[("region", "region", Transform::Identity)],
    )
    .await;
    let dst = format!("{WRITE_NS}.vended_dst_{run}");
    let mut txn = c.begin(&dst, "insert").await.unwrap();
    let binding = WriteBinding::for_txn(&txn, LAKE_WRITE).unwrap();
    ctx.register_table(
        "dst",
        Arc::new(LakeSpaceIcebergWriteTarget::new(binding).unwrap()),
    )
    .unwrap();
    let out = ctx
        .sql("INSERT INTO dst SELECT * FROM src")
        .await
        .unwrap()
        .collect()
        .await
        .unwrap();
    let inserted: u64 = out
        .iter()
        .map(|b| {
            let c = b.column(0).as_any().downcast_ref::<UInt64Array>().unwrap();
            (0..c.len()).map(|i| c.value(i)).sum::<u64>()
        })
        .sum();
    assert_eq!(inserted as i64, expected.0);
    let (chosen, rows) = c.collect_fragments(&txn).await.unwrap();
    assert_eq!(rows as i64, expected.0);
    let r = c
        .commit(
            &mut txn,
            Change {
                added_data: chosen,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(r.state, TxnState::Done);
    let provider = LakeSpaceIcebergTableProvider::bind_from_catalog(
        planner_catalog.as_ref(),
        &planner,
        LAKE,
        &dst,
        &bind_options(6),
    )
    .await
    .unwrap();
    ctx.register_table("dst_read", Arc::new(provider)).unwrap();
    assert_eq!(totals(&ctx, "dst_read").await, expected, "read back");

    // Each executor loaded its own credentials, at most once per table.
    let reads: Vec<u64> = executors
        .iter()
        .map(|p| p.vended_loads(LAKE).unwrap())
        .collect();
    let writes: Vec<u64> = executors
        .iter()
        .map(|p| p.vended_loads(LAKE_WRITE).unwrap())
        .collect();
    assert!(
        reads.iter().filter(|&&n| n > 0).count() >= 2,
        "reads loaded on {reads:?}"
    );
    assert!(reads.iter().all(|&n| n <= 2), "cache per table: {reads:?}");
    assert!(
        writes.iter().sum::<u64>() >= 2,
        "writes loaded on {writes:?}"
    );
    assert!(
        writes.iter().all(|&n| n <= 1),
        "cache per table: {writes:?}"
    );

    // No credential in any plan or task payload.
    let payloads = capture.payloads.lock().unwrap().clone();
    let kinds: BTreeSet<&str> = payloads.iter().map(|(k, _)| *k).collect();
    for kind in [
        "scan-exec",
        "ballista-physical",
        "write-target",
        "write-exec",
    ] {
        assert!(kinds.contains(kind), "{kind} not captured: {kinds:?}");
    }
    let holders: Vec<&StorageProfiles> = executors
        .iter()
        .chain([&planner, &scheduler, &coordinator_profiles])
        .collect();
    let mut leaks = Vec::new();
    for (kind, bytes) in &payloads {
        for (name, secret) in stack.secrets() {
            if gate::contains(bytes, &secret) {
                leaks.push(format!("{name} in {kind}"));
            }
        }
        for prop in CREDENTIAL_PROPS {
            if gate::contains(bytes, prop) {
                leaks.push(format!("property {prop} in {kind}"));
            }
        }
        if holders.iter().any(|p| p.contains_vended_secret(bytes)) {
            leaks.push(format!("a vended credential in {kind}"));
        }
    }
    assert!(leaks.is_empty(), "{leaks:?}");
    let cached: usize = holders
        .iter()
        .map(|p| p.vended_cached(LAKE).unwrap_or(0) + p.vended_cached(LAKE_WRITE).unwrap_or(0))
        .sum();
    assert!(cached >= 4, "leak scan covered {cached} cached credentials");

    // Table scope: an executor's credential for `src` reads `src`, but not
    // `other`, and writes nothing.
    let probe = &executors[0];
    let src_meta = catalog::current_metadata_location(planner_catalog.as_ref(), &src)
        .await
        .unwrap();
    let other_meta = catalog::current_metadata_location(planner_catalog.as_ref(), &other)
        .await
        .unwrap();
    let io = probe.table_file_io(LAKE, &src, &src_meta).await.unwrap();
    assert!(io.new_input(&src_meta).unwrap().read().await.is_ok());
    let cross = io.new_input(&other_meta).unwrap().read().await;
    assert!(cross.is_err(), "executor read another table's metadata");
    let stray = format!(
        "{}/data/stray-{}.bin",
        src_meta.split("/metadata/").next().unwrap(),
        std::process::id()
    );
    let write = io.new_output(&stray).unwrap().write("x".into()).await;
    assert!(write.is_err(), "executor credential wrote {stray}");

    // Refresh: a margin longer than the credential's lifetime reloads on every
    // use; the default margin reuses the cached credential.
    let eager = StorageProfiles::new().with_profile(
        LAKE,
        stack.vended_profile(EXECUTOR, Some(Duration::from_secs(2 * 3600))),
    );
    let lazy = StorageProfiles::new().with_profile(LAKE, stack.vended_profile(EXECUTOR, None));
    for _ in 0..2 {
        eager.table_io(LAKE, &src).await.unwrap();
        lazy.table_io(LAKE, &src).await.unwrap();
    }
    assert_eq!(eager.vended_loads(LAKE).unwrap(), 2);
    assert_eq!(lazy.vended_loads(LAKE).unwrap(), 1);

    // A table made again under the same name at a location of its own (DROP
    // then CREATE, or CREATE OR REPLACE TABLE): the cached credential covers
    // only the old location, so reading the new table loads a new one.
    let again = format!("vended_again_{run}");
    let again_ident = format!("{WRITE_NS}.{again}");
    let ns = NamespaceIdent::new(WRITE_NS.into());
    let ident = iceberg::TableIdent::new(ns.clone(), again.clone());
    let mut metas = vec![];
    for _ in 0..2 {
        if writer_catalog.table_exists(&ident).await.unwrap() {
            writer_catalog.drop_table(&ident).await.unwrap();
        }
        let made = writer_catalog
            .create_table(
                &ns,
                iceberg::TableCreation::builder()
                    .name(again.clone())
                    .location(format!(
                        "{}/{WRITE_NS}/{again}_{}",
                        stack.lake_root(),
                        uuid::Uuid::now_v7().simple()
                    ))
                    .schema(orders_schema())
                    .build(),
            )
            .await
            .unwrap();
        let meta = made.metadata_location().unwrap().to_owned();
        let io = lazy.table_file_io(LAKE, &again_ident, &meta).await.unwrap();
        assert!(io.new_input(&meta).unwrap().read().await.is_ok(), "{meta}");
        metas.push(meta);
    }
    assert_eq!(lazy.vended_loads(LAKE).unwrap(), 3);
    // The new table's credential does not read the old table's files.
    let io = lazy
        .table_file_io(LAKE, &again_ident, &metas[1])
        .await
        .unwrap();
    assert!(io.new_input(&metas[0]).unwrap().read().await.is_err());
    writer_catalog.drop_table(&ident).await.unwrap();

    std::fs::write(
        cluster::evidence_dir().join("vended.json"),
        serde_json::to_string_pretty(&serde_json::json!({
            "gate": "vended table-scoped credentials; no storage key in any engine process",
            "rows": expected.0,
            "executor_read_loads": reads,
            "executor_write_loads": writes,
            "payloads_scanned": payloads.len(),
            "payload_kinds": kinds,
            "cached_credentials_scanned": cached,
            "leaks": leaks,
            "cross_table_read_denied": true,
            "executor_write_denied": true,
            "refresh": {"eager_loads": 2, "lazy_loads": 1},
        }))
        .unwrap(),
    )
    .unwrap();
}
