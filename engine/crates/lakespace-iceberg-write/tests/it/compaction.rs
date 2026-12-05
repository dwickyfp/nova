//! Binpack compaction (M4-004) against the catalog stack, for v2 and v3,
//! on a table partitioned by `identity(region)`.
//!
//! - Six appends leave 24 small files, and a merge-on-read delete adds
//!   file-scoped deletes (v3 deletion vectors, v2 position deletes).
//! - A dry run plans one group per region and changes nothing.
//! - The compaction rewrites the 24 files into one per region in one
//!   `replace` snapshot and removes the file-scoped deletes. Rows are
//!   unchanged; on v3 every row keeps `_row_id` and
//!   `_last_updated_sequence_number`. The old snapshot still reads the same
//!   rows, and the base snapshot's pin is released afterwards.
//! - A second run finds nothing to do (a single file per region is below
//!   `min_input_files`).
//! - A DELETE committed while the compaction commits (a race) wins: the
//!   atomic compaction fails with `LAKESPACE_WRITE_CONFLICT`, and no deleted row
//!   comes back. With partial progress each group begins its own
//!   transaction: a race on the first group's region fails that group only,
//!   and the other three commit.
//! - Every run is in the maintenance audit.
//!
//! Run with `cargo test -p lakespace-iceberg-write --test it -- --ignored compaction::`
//! after setting up `engine/catalog-stack/`.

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
use lakespace_iceberg::{StorageProfiles, catalog};
use lakespace_iceberg_write::actions::{self, RowPredicate};
use lakespace_iceberg_write::compaction::{CompactionOptions, plan, rewrite_data_files};
use lakespace_iceberg_write::files::read_live_rows;
use lakespace_iceberg_write::intent::{IntentStore, TxnState};
use lakespace_iceberg_write::producer::{CONFLICT, Change, live_files};
use lakespace_iceberg_write::rest::{Fault, FaultyPort, RestCommitPort};
use lakespace_iceberg_write::txn::Coordinator;
use lakespace_testkit::catalog_stack::{CatalogStack, WRITER};
use lakespace_testkit::write_support::*;

const LAKE_WRITE: &str = "lake_write";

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

async fn count_at(t: &Table, snapshot: i64) -> usize {
    let scan = t
        .scan()
        .snapshot_id(snapshot)
        .select(["id"])
        .build()
        .unwrap();
    let batches: Vec<RecordBatch> = futures::TryStreamExt::try_collect(
        scan.to_arrow(iceberg::arrow::ArrowReaderOptions::builder().build())
            .await
            .unwrap(),
    )
    .await
    .unwrap();
    batches.iter().map(|b| b.num_rows()).sum()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn binpack_compaction_keeps_rows_lineage_and_concurrent_deletes() {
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
    let pins = store.snapshot_pins().unwrap();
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
    // The racing writer has its own gate (a file store), so it can commit
    // while the compaction holds the table's PostgreSQL gate.
    let racer = Arc::new(Coordinator {
        port: Arc::new(
            RestCommitPort::connect(&stack.catalog_config(WRITER))
                .await
                .unwrap(),
        ),
        store: IntentStore::open(intent_dir("compaction-racer")).unwrap(),
        profiles,
        profile: LAKE_WRITE.into(),
    });
    let mut evidence = Vec::new();

    for fv in [FormatVersion::V2, FormatVersion::V3] {
        let name = format!("compact_v{}_{}", fv as u8, uuid::Uuid::now_v7().simple());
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
        let before_snapshot = before.metadata().current_snapshot_id().unwrap();
        let live = live_files(&before).await.unwrap();
        assert_eq!(live.data.len(), 24);
        let deletes_before = live.deletes.len();
        assert!(deletes_before > 0);
        let rows_before = rows(&before).await;
        assert_eq!(rows_before.len(), 580);

        // Dry run.
        let small = CompactionOptions {
            target_file_size: Some(64 << 20),
            ..Default::default()
        };
        let dry = rewrite_data_files(
            &c,
            &table,
            &CompactionOptions {
                dry_run: true,
                ..small.clone()
            },
        )
        .await
        .unwrap();
        assert_eq!(dry.groups.len(), 4, "{dry:?}");
        assert!(dry.groups.iter().all(|g| g.data_files.len() == 6));
        assert_eq!(
            c.load(&ident)
                .await
                .unwrap()
                .metadata()
                .current_snapshot_id(),
            Some(before_snapshot)
        );

        // Compaction.
        let r = rewrite_data_files(&c, &table, &small).await.unwrap();
        assert_eq!((r.committed_groups, r.files_rewritten), (4, 24), "{r:?}");
        assert_eq!(r.deletes_removed, deletes_before, "{r:?}");
        let after = c.load(&ident).await.unwrap();
        let snap = after.metadata().current_snapshot().unwrap();
        assert_eq!(snap.summary().operation, Operation::Replace);
        let live = live_files(&after).await.unwrap();
        assert_eq!((live.data.len(), live.deletes.len()), (4, 0));
        assert_eq!(rows(&after).await, rows_before, "rows or lineage changed");
        assert_eq!(count_at(&after, before_snapshot).await, 580);
        assert!(
            pins.protected(&table, &[before_snapshot])
                .await
                .unwrap()
                .is_empty(),
            "the base pin was not released"
        );

        // Nothing left to do.
        let again = rewrite_data_files(&c, &table, &small).await.unwrap();
        assert!(again.groups.is_empty(), "{again:?}");

        // A delete races the atomic compaction and wins.
        for k in 6..12 {
            append(&c, &table, k * 100..(k + 1) * 100).await;
        }
        let groups = plan(&c, &table, &small).await.unwrap();
        assert_eq!(groups.len(), 4);
        let race = |pred: RowPredicate| {
            let (racer, table) = (racer.clone(), table.clone());
            Arc::new(move || {
                let (racer, table, pred) = (racer.clone(), table.clone(), pred.clone());
                async move {
                    let r = actions::delete_mor(&racer, &table, pred).await.unwrap();
                    assert_eq!(r.state, TxnState::Done);
                }
                .boxed()
            })
        };
        // ids 600..1200 in region north (id % 4 == 0) with id % 7 == 0.
        port.set_hook(race(ids_where(|i| {
            (600..1200).contains(&i) && i % 4 == 0 && i % 7 == 0
        })));
        port.script([Some(Fault::RaceBefore)]);
        let e = rewrite_data_files(&c, &table, &small).await.unwrap_err();
        assert!(e.to_string().contains(CONFLICT), "{e}");
        let t = c.load(&ident).await.unwrap();
        let now = rows(&t).await;
        let raced: Vec<i64> = (600..1200).filter(|i| i % 4 == 0 && i % 7 == 0).collect();
        assert!(
            raced.iter().all(|i| !now.contains_key(i)),
            "a deleted row came back"
        );
        assert_eq!(now.len(), 580 + 600 - raced.len());

        // Partial progress: each group begins its own transaction, so the
        // race only hits the group whose commit it lands on: the first.
        let groups = plan(&c, &table, &small).await.unwrap();
        let regions = ["north", "south", "east", "west"];
        let first = regions
            .iter()
            .position(|r| groups[0].partition.contains(&format!("\"{r}\"")))
            .unwrap() as i64;
        port.set_hook(race(ids_where(move |i| {
            (600..1200).contains(&i) && i % 4 == first && i % 11 == 0
        })));
        port.script([Some(Fault::RaceBefore)]);
        let r = rewrite_data_files(
            &c,
            &table,
            &CompactionOptions {
                partial_progress: true,
                ..small.clone()
            },
        )
        .await
        .unwrap();
        assert_eq!((r.committed_groups, r.failed_groups.len()), (3, 1), "{r:?}");
        assert_eq!(r.failed_groups[0].0, 0, "{r:?}");
        assert!(r.failed_groups[0].1.contains(CONFLICT), "{r:?}");
        let t = c.load(&ident).await.unwrap();
        let now = rows(&t).await;
        let raced2: Vec<i64> = (600..1200)
            .filter(|i| i % 4 == first && i % 11 == 0)
            .collect();
        assert!(raced2.iter().all(|i| !now.contains_key(i)));
        assert_eq!(now.len(), 580 + 600 - raced.len() - raced2.len());

        let runs = store.maintenance_runs(&table).await.unwrap();
        let outcomes: Vec<String> = runs.iter().rev().map(|r| r.outcome.clone()).collect();
        assert_eq!(outcomes, ["DRY_RUN", "DONE", "DONE", "FAILED", "FAILED"]);
        assert!(runs.iter().all(|r| r.kind == "REWRITE_DATA_FILES"));

        evidence.push(serde_json::json!({
            "format": fv as u8,
            "files_before": 24,
            "delete_files_before": deletes_before,
            "files_after": 4,
            "rows": 580,
            "lineage_preserved": fv == FormatVersion::V3,
            "atomic_race": "conflict, no row resurrected",
            "partial_progress_race": "3 groups committed, 1 conflict",
        }));
    }
    std::fs::write(
        lakespace_testkit::cluster::evidence_dir().join("compaction.json"),
        serde_json::to_string_pretty(&serde_json::json!({
            "gate": "M4-004: binpack compaction keeps rows, lineage and concurrent deletes",
            "cases": evidence,
        }))
        .unwrap(),
    )
    .unwrap();
}
