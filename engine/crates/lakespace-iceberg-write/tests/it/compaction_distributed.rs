//! Distributed binpack compaction (M4-004) against the catalog stack, for
//! v2 and v3, on a table partitioned by `identity(region)`.
//!
//! Same plan, validation and commit as `compaction.rs`, with each group's
//! rows rewritten on three Ballista executors: the scan binds the
//! transaction's base snapshot restricted to the group's files (executor
//! principal), and the executors write through a lineage-preserving rewrite
//! target (writer principal). The client and scheduler run as the planner
//! principal.
//!
//! - 24 small files and merge-on-read deletes become one file per region in
//!   one `replace` snapshot (each group is its own job, with one task per
//!   target file size), with no deletes left. Rows are unchanged; on v3
//!   every row keeps `_row_id` and `_last_updated_sequence_number`.
//! - A scan restricted to a file that is no longer live is refused.
//! - No task payload carries a storage credential.
//! - A DELETE racing the commit wins: `LAKESPACE_WRITE_CONFLICT`, and no deleted
//!   row comes back.
//! - The runs are in the maintenance audit, marked distributed.
//!
//! Run with `cargo test -p lakespace-iceberg-write --test it
//! -- --ignored compaction_distributed::` after setting up `engine/catalog-stack/`.

use std::collections::BTreeMap;
use std::sync::Arc;

use datafusion::arrow::array::{AsArray, BooleanArray};
use datafusion::arrow::datatypes::{Int32Type, Int64Type};
use datafusion::arrow::record_batch::RecordBatch;
use futures::FutureExt;
use iceberg::metadata_columns::{
    RESERVED_COL_NAME_LAST_UPDATED_SEQUENCE_NUMBER, RESERVED_COL_NAME_ROW_ID,
};
use iceberg::spec::{FormatVersion, Operation, Transform};
use iceberg::table::Table;
use iceberg::{Catalog, NamespaceIdent};
use lakespace_iceberg::{BindOptions, LakeSpaceIcebergTableProvider, StorageProfiles, catalog};
use lakespace_iceberg_write::actions::{self, RowPredicate};
use lakespace_iceberg_write::compaction::{
    CompactionOptions, DistributedRewrite, Rewriter, rewrite_data_files_with,
};
use lakespace_iceberg_write::files::read_live_rows;
use lakespace_iceberg_write::intent::{IntentStore, TxnState};
use lakespace_iceberg_write::producer::{CONFLICT, Change, live_files};
use lakespace_iceberg_write::rest::{Fault, FaultyPort, RestCommitPort};
use lakespace_iceberg_write::txn::Coordinator;
use lakespace_testkit::catalog_stack::{CatalogStack, EXECUTOR, PLANNER, WRITER};
use lakespace_testkit::cluster;
use lakespace_testkit::gate::{self, Capture};
use lakespace_testkit::write_support::*;

const LAKE: &str = "lake";
const LAKE_WRITE: &str = "lake_write";
const CREDENTIAL_PROPS: [&str; 4] = [
    "s3.access-key-id",
    "s3.secret-access-key",
    "s3.session-token",
    "credential",
];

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

fn ids_where(f: impl Fn(i64) -> bool + Send + Sync + 'static) -> RowPredicate {
    Arc::new(move |b: &RecordBatch| {
        let id = b.column_by_name("id").unwrap().as_primitive::<Int64Type>();
        Ok(BooleanArray::from_iter(
            (0..b.num_rows()).map(|i| Some(f(id.value(i)))),
        ))
    })
}

/// Every live row: id -> (qty, row id, last updated sequence number).
async fn rows(t: &Table) -> BTreeMap<i64, (i32, Option<i64>, Option<i64>)> {
    let mut out = BTreeMap::new();
    for e in live_files(t).await.unwrap().data {
        for b in read_live_rows(t, e.file.file_path()).await.unwrap() {
            let id = b.column_by_name("id").unwrap().as_primitive::<Int64Type>();
            let qty = b.column_by_name("qty").unwrap().as_primitive::<Int32Type>();
            // Inherited lineage may arrive encoded; compare plain values.
            let cast = |name: &str| {
                b.column_by_name(name).map(|c| {
                    datafusion::arrow::compute::cast(
                        c,
                        &datafusion::arrow::datatypes::DataType::Int64,
                    )
                    .unwrap()
                })
            };
            let (row_ids, seqs) = (
                cast(RESERVED_COL_NAME_ROW_ID),
                cast(RESERVED_COL_NAME_LAST_UPDATED_SEQUENCE_NUMBER),
            );
            let lineage = |c: &Option<datafusion::arrow::array::ArrayRef>, i: usize| {
                c.as_ref().map(|c| c.as_primitive::<Int64Type>().value(i))
            };
            for i in 0..b.num_rows() {
                let prev = out.insert(
                    id.value(i),
                    (qty.value(i), lineage(&row_ids, i), lineage(&seqs, i)),
                );
                assert!(prev.is_none(), "id {} twice", id.value(i));
            }
        }
    }
    out
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn distributed_compaction_keeps_rows_lineage_and_concurrent_deletes() {
    let stack = CatalogStack::load();
    let writer = catalog::connect(&stack.catalog_config(WRITER))
        .await
        .unwrap();
    let ns = NamespaceIdent::new(WRITE_NS.into());
    if !writer.namespace_exists(&ns).await.unwrap() {
        writer
            .create_namespace(&ns, Default::default())
            .await
            .unwrap();
    }
    let store = IntentStore::postgres(&stack.engine_db_config())
        .await
        .unwrap();
    let profiles =
        StorageProfiles::new().with_profile(LAKE_WRITE, stack.vended_profile(WRITER, None));
    let port = Arc::new(FaultyPort::new(
        RestCommitPort::connect(&stack.catalog_config(WRITER))
            .await
            .unwrap(),
    ));
    let c = Coordinator {
        port: port.clone(),
        store: store.clone(),
        profiles: profiles.clone(),
        profile: LAKE_WRITE.into(),
    };
    let racer = Arc::new(Coordinator {
        port: Arc::new(
            RestCommitPort::connect(&stack.catalog_config(WRITER))
                .await
                .unwrap(),
        ),
        store: IntentStore::open(intent_dir("compaction-distributed-racer")).unwrap(),
        profiles,
        profile: LAKE_WRITE.into(),
    });

    // The cluster: client and scheduler as the planner principal, three
    // executors reading as the executor principal and writing as the writer.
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
    let evidence_log = cluster::evidence_dir().join("compaction_distributed.evidence.jsonl");
    std::fs::create_dir_all(cluster::evidence_dir()).unwrap();
    let _ = std::fs::remove_file(&evidence_log);
    let ctx = cluster::start_in_process_roles(
        planner.clone(),
        scheduler,
        |i| executors[i].clone(),
        3,
        2,
        &evidence_log,
        Some(capture.clone()),
    )
    .await
    .unwrap();
    let planner_catalog = catalog::connect(&stack.catalog_config(PLANNER))
        .await
        .unwrap();
    let (probe_ctx, planner_profiles) = (ctx.clone(), planner.clone());
    let rewriter = Rewriter::Distributed(Arc::new(DistributedRewrite {
        ctx,
        catalog: planner_catalog.clone(),
        read_profiles: planner,
        read_profile: LAKE.into(),
        write_profile: LAKE_WRITE.into(),
        target_partitions: 6,
    }));
    let small = CompactionOptions {
        target_file_size: Some(64 << 20),
        ..Default::default()
    };
    let mut evidence = Vec::new();

    for fv in [FormatVersion::V2, FormatVersion::V3] {
        let name = format!(
            "compact_dist_v{}_{}",
            fv as u8,
            uuid::Uuid::now_v7().simple()
        );
        let ident = fresh_partitioned_table(
            &writer,
            &name,
            fv,
            &[("region", "region", Transform::Identity)],
        )
        .await;
        let table = format!("{WRITE_NS}.{name}");
        for k in 0..6 {
            append(&c, &table, k * 100..(k + 1) * 100).await;
        }
        actions::delete_mor(&c, &table, ids_where(|i| i < 200 && i % 10 == 0))
            .await
            .unwrap();
        let before = c.load(&ident).await.unwrap();
        let live = live_files(&before).await.unwrap();
        assert_eq!(live.data.len(), 24);
        let before_files: Vec<String> = live
            .data
            .iter()
            .map(|e| e.file.file_path().to_string())
            .collect();
        let deletes_before = live.deletes.len();
        assert!(deletes_before > 0);
        let rows_before = rows(&before).await;
        assert_eq!(rows_before.len(), 580);

        let r = rewrite_data_files_with(&c, &table, &small, &rewriter)
            .await
            .unwrap();
        assert_eq!((r.committed_groups, r.files_rewritten), (4, 24), "{r:?}");
        assert_eq!(r.deletes_removed, deletes_before, "{r:?}");
        let after = c.load(&ident).await.unwrap();
        let snap = after.metadata().current_snapshot().unwrap();
        assert_eq!(snap.summary().operation, Operation::Replace);
        let live = live_files(&after).await.unwrap();
        assert_eq!(live.deletes.len(), 0);
        // One job per group, one task per target size: one file per region.
        assert_eq!(live.data.len(), 4);
        assert_eq!(rows(&after).await, rows_before, "rows or lineage changed");

        // A file restriction names live files only: a rewritten file is refused.
        let gone = before_files[0].clone();
        let bound = async {
            let p = LakeSpaceIcebergTableProvider::bind_from_catalog(
                planner_catalog.as_ref(),
                &planner_profiles,
                LAKE,
                &table,
                &BindOptions {
                    data_files: vec![gone.clone()],
                    ..Default::default()
                },
            )
            .await?;
            let probe = format!("probe_{}", uuid::Uuid::now_v7().simple());
            probe_ctx.register_table(&probe, Arc::new(p))?;
            let r = probe_ctx
                .sql(&format!("SELECT count(*) FROM {probe}"))
                .await?
                .collect()
                .await;
            probe_ctx.deregister_table(&probe)?;
            r
        }
        .await;
        let e = bound.expect_err("a rewritten file was scanned");
        assert!(e.to_string().contains("is not live"), "{e}");

        // A delete races the commit and wins.
        for k in 6..12 {
            append(&c, &table, k * 100..(k + 1) * 100).await;
        }
        let pred = ids_where(|i| (600..1200).contains(&i) && i % 4 == 0 && i % 7 == 0);
        let (r2, t2) = (racer.clone(), table.clone());
        port.set_hook(Arc::new(move || {
            let (racer, table, pred) = (r2.clone(), t2.clone(), pred.clone());
            async move {
                let r = actions::delete_mor(&racer, &table, pred).await.unwrap();
                assert_eq!(r.state, TxnState::Done);
            }
            .boxed()
        }));
        port.script([Some(Fault::RaceBefore)]);
        let e = rewrite_data_files_with(&c, &table, &small, &rewriter)
            .await
            .unwrap_err();
        assert!(e.to_string().contains(CONFLICT), "{e}");
        let now = rows(&c.load(&ident).await.unwrap()).await;
        let raced: Vec<i64> = (600..1200).filter(|i| i % 4 == 0 && i % 7 == 0).collect();
        assert!(
            raced.iter().all(|i| !now.contains_key(i)),
            "a deleted row came back"
        );
        assert_eq!(now.len(), 580 + 600 - raced.len());

        let runs = store.maintenance_runs(&table).await.unwrap();
        let outcomes: Vec<String> = runs.iter().rev().map(|r| r.outcome.clone()).collect();
        assert_eq!(outcomes, ["DONE", "FAILED"]);
        assert!(runs.iter().all(|r| r.stats["distributed"] == true));

        evidence.push(serde_json::json!({
            "format": fv as u8,
            "files_before": 24,
            "delete_files_before": deletes_before,
            "files_after": 4,
            "rows": 580,
            "lineage_preserved": fv == FormatVersion::V3,
            "race": "conflict, no row resurrected",
        }));
    }

    // No task payload carried a storage credential.
    let payloads = capture.payloads.lock().unwrap().clone();
    let kinds: std::collections::BTreeSet<&str> = payloads.iter().map(|(k, _)| *k).collect();
    for kind in ["scan-exec", "write-target", "write-exec"] {
        assert!(kinds.contains(kind), "{kind} not captured: {kinds:?}");
    }
    let mut leaks = Vec::new();
    for (kind, bytes) in &payloads {
        for (name, secret) in stack.secrets() {
            if gate::contains(bytes, &secret) {
                leaks.push(format!("{name} in {kind}"));
            }
        }
        for prop in CREDENTIAL_PROPS {
            if gate::contains(bytes, prop) {
                leaks.push(format!("{prop} in {kind}"));
            }
        }
    }
    assert!(leaks.is_empty(), "credentials in payloads: {leaks:?}");
    std::fs::write(
        cluster::evidence_dir().join("compaction_distributed.json"),
        serde_json::to_string_pretty(&serde_json::json!({
            "gate": "M4-004: distributed compaction on Ballista keeps rows, lineage and concurrent deletes",
            "executors": 3,
            "payloads_checked": payloads.len(),
            "cases": evidence,
        }))
        .unwrap(),
    )
    .unwrap();
}
