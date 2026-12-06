//! Manifest rewrite and metadata retention (M4-007) against the catalog
//! stack, for v2 and v3, on a table partitioned by `identity(region)`.
//!
//! - Twelve appends and two merge-on-read deletes leave a data manifest per
//!   append and a delete manifest per delete.
//! - A dry run plans the merge and changes nothing.
//! - The rewrite, run as the maintenance principal while a writer appends
//!   concurrently (the append lands first), commits one `replace` snapshot
//!   that merges every small manifest, including the racing append's: one
//!   data and one delete manifest are left. No data changes: rows, v3
//!   lineage, every older snapshot's rows and the snapshot totals are the
//!   same, and merged entries are sorted by partition.
//! - A second run finds nothing to do; every run is in the audit.
//! - `retain_metadata_versions` keeps the metadata log at its maximum.
//!
//! Run with `cargo test -p lakespace-iceberg-write --test it -- --ignored manifests::`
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
use iceberg::spec::{FormatVersion, ManifestContentType, Operation, Transform};
use iceberg::table::Table;
use iceberg::{Catalog, NamespaceIdent};
use lakespace_iceberg::{StorageProfiles, catalog};
use lakespace_iceberg_write::actions::{self, RowPredicate};
use lakespace_iceberg_write::files::read_live_rows;
use lakespace_iceberg_write::intent::{IntentStore, TxnState};
use lakespace_iceberg_write::manifests::{
    ManifestOptions, PREVIOUS_VERSIONS_MAX, plan, retain_metadata_versions, rewrite_manifests,
};
use lakespace_iceberg_write::producer::{Change, live_files};
use lakespace_iceberg_write::rest::{Fault, FaultyPort, RestCommitPort};
use lakespace_iceberg_write::txn::Coordinator;
use lakespace_testkit::catalog_stack::{CatalogStack, MAINTENANCE, WRITER};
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

/// (data manifests, delete manifests) of the current snapshot.
async fn manifest_counts(t: &Table) -> (usize, usize) {
    let s = t.metadata().current_snapshot().unwrap();
    let list = t.manifest_list_reader(s).load().await.unwrap();
    let data = list
        .entries()
        .iter()
        .filter(|m| m.content == ManifestContentType::Data)
        .count();
    (data, list.entries().len() - data)
}

/// Partitions of the live entries, manifest by manifest, in file order.
async fn entry_partitions(t: &Table) -> Vec<String> {
    let s = t.metadata().current_snapshot().unwrap();
    let list = t.manifest_list_reader(s).load().await.unwrap();
    let mut out = Vec::new();
    for mf in list.entries() {
        if mf.content != ManifestContentType::Data {
            continue;
        }
        for e in t.manifest_reader().read(mf).await.unwrap().entries() {
            if e.is_alive() {
                out.push(format!("{:?}", e.data_file().partition()));
            }
        }
    }
    out
}

const TOTALS: [&str; 4] = [
    "total-records",
    "total-data-files",
    "total-delete-files",
    "total-position-deletes",
];

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn manifest_rewrite_changes_no_data_and_survives_a_racing_append() {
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
    let c = Coordinator {
        port: Arc::new(
            RestCommitPort::connect(&stack.catalog_config(WRITER))
                .await
                .unwrap(),
        ),
        store: store.clone(),
        profiles: StorageProfiles::new()
            .with_profile(LAKE_WRITE, stack.vended_profile(WRITER, None)),
        profile: LAKE_WRITE.into(),
    };
    // The maintenance principal rewrites; its commits can be raced.
    let port = Arc::new(FaultyPort::new(
        RestCommitPort::connect(&stack.catalog_config(MAINTENANCE))
            .await
            .unwrap(),
    ));
    let m = Coordinator {
        port: port.clone(),
        store: store.clone(),
        profiles: StorageProfiles::new()
            .with_profile(LAKE_WRITE, stack.vended_profile(MAINTENANCE, None)),
        profile: LAKE_WRITE.into(),
    };
    // The racing writer has its own gate (a file store), so it can commit
    // while the rewrite holds the table's PostgreSQL gate.
    let racer = Arc::new(Coordinator {
        port: Arc::new(
            RestCommitPort::connect(&stack.catalog_config(WRITER))
                .await
                .unwrap(),
        ),
        store: IntentStore::open(intent_dir("manifests-racer")).unwrap(),
        profiles: StorageProfiles::new()
            .with_profile(LAKE_WRITE, stack.vended_profile(WRITER, None)),
        profile: LAKE_WRITE.into(),
    });
    let mut evidence = Vec::new();

    for fv in [FormatVersion::V2, FormatVersion::V3] {
        let name = format!("manifests_v{}_{}", fv as u8, uuid::Uuid::now_v7().simple());
        let ident = fresh_partitioned_table(
            &writer,
            &name,
            fv,
            &[("region", "region", Transform::Identity)],
        )
        .await;
        let table = format!("{WRITE_NS}.{name}");
        for k in 0..12 {
            append(&c, &table, k * 100..(k + 1) * 100).await;
        }
        actions::delete_mor(&c, &table, ids_where(|i| i < 300 && i % 10 == 0))
            .await
            .unwrap();
        actions::delete_mor(
            &c,
            &table,
            ids_where(|i| (600..900).contains(&i) && i % 10 == 1),
        )
        .await
        .unwrap();
        let before = c.load(&ident).await.unwrap();
        let before_snapshot = before.metadata().current_snapshot_id().unwrap();
        let (data_manifests, delete_manifests) = manifest_counts(&before).await;
        assert!(data_manifests >= 12, "{data_manifests}");
        assert!(delete_manifests >= 2, "{delete_manifests}");
        let rows_before = rows(&before).await;
        let history: Vec<(i64, usize)> = {
            let mut h = Vec::new();
            for s in before.metadata().snapshots() {
                h.push((s.snapshot_id(), count_at(&before, s.snapshot_id()).await));
            }
            h
        };

        // Dry run.
        let dry = rewrite_manifests(
            &m,
            &table,
            &ManifestOptions {
                dry_run: true,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(dry.groups.len(), 2, "{dry:?}");
        assert_eq!(
            dry.manifests_before,
            data_manifests + delete_manifests,
            "{dry:?}"
        );
        assert_eq!(
            c.load(&ident)
                .await
                .unwrap()
                .metadata()
                .current_snapshot_id(),
            Some(before_snapshot)
        );

        // The rewrite, with an append landing just before its commit.
        let (r2, t2) = (racer.clone(), table.clone());
        port.set_hook(Arc::new(move || {
            let (racer, table) = (r2.clone(), t2.clone());
            async move { append(&racer, &table, 5_000..5_100).await }.boxed()
        }));
        port.script([Some(Fault::RaceBefore)]);
        let r = rewrite_manifests(&m, &table, &ManifestOptions::default())
            .await
            .unwrap();
        let after = c.load(&ident).await.unwrap();
        let snap = after.metadata().current_snapshot().unwrap();
        assert_eq!(Some(snap.snapshot_id()), r.snapshot_id);
        assert_eq!(snap.summary().operation, Operation::Replace);
        let raced_snapshot = snap.parent_snapshot_id().unwrap();
        assert_ne!(
            raced_snapshot, before_snapshot,
            "the append did not land first"
        );
        // Every small manifest, the racing append's too, was merged.
        assert_eq!(manifest_counts(&after).await, (1, 1));
        assert_eq!(r.replaced, data_manifests + delete_manifests + 1, "{r:?}");
        assert_eq!((r.created, r.kept), (2, 0), "{r:?}");

        // No data change.
        let mut expected = rows_before.clone();
        let raced_rows = rows(&c.load(&ident).await.unwrap()).await;
        for id in 5_000..5_100 {
            let v = raced_rows
                .get(&id)
                .expect("the racing append's row is missing");
            expected.insert(id, *v);
        }
        assert_eq!(raced_rows, expected, "rows or lineage changed");
        for (id, n) in &history {
            assert_eq!(count_at(&after, *id).await, *n, "snapshot {id} changed");
        }
        let parent = after.metadata().snapshot_by_id(raced_snapshot).unwrap();
        for k in TOTALS {
            assert_eq!(
                snap.summary().additional_properties.get(k),
                parent.summary().additional_properties.get(k),
                "{k}"
            );
        }
        let parts = entry_partitions(&after).await;
        assert!(parts.windows(2).all(|w| w[0] <= w[1]), "entries not sorted");

        // Nothing left to do.
        assert!(
            plan(&m, &table, &ManifestOptions::default())
                .await
                .unwrap()
                .is_empty()
        );
        let again = rewrite_manifests(&m, &table, &ManifestOptions::default())
            .await
            .unwrap();
        assert!(again.groups.is_empty() && again.snapshot_id.is_none());

        let runs = store.maintenance_runs(&table).await.unwrap();
        let outcomes: Vec<String> = runs.iter().rev().map(|r| r.outcome.clone()).collect();
        assert_eq!(outcomes, ["DRY_RUN", "DONE", "DONE"]);
        assert!(runs.iter().all(|r| r.kind == "REWRITE_MANIFESTS"));

        // Metadata retention: the log stays at its maximum.
        retain_metadata_versions(&c, &table, 2).await.unwrap();
        for k in 0..3 {
            append(&c, &table, 6_000 + k * 10..6_000 + (k + 1) * 10).await;
        }
        let t = c.load(&ident).await.unwrap();
        assert_eq!(
            t.metadata()
                .properties()
                .get(PREVIOUS_VERSIONS_MAX)
                .map(String::as_str),
            Some("2")
        );
        assert!(
            t.metadata().metadata_log().len() <= 2,
            "{:?}",
            t.metadata().metadata_log()
        );

        evidence.push(serde_json::json!({
            "format": fv as u8,
            "manifests_before": data_manifests + delete_manifests,
            "manifests_after": 2,
            "racing_append": "landed first, merged by the retry",
            "rows": expected.len(),
            "lineage_preserved": fv == FormatVersion::V3,
            "snapshots_checked": history.len(),
            "metadata_log_max": 2,
        }));
    }
    std::fs::write(
        lakespace_testkit::cluster::evidence_dir().join("manifests.json"),
        serde_json::to_string_pretty(&serde_json::json!({
            "gate": "M4-007: manifest rewrite changes no data and survives a racing append",
            "cases": evidence,
        }))
        .unwrap(),
    )
    .unwrap();
}
