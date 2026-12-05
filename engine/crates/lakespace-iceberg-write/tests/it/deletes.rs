//! Delete-file compaction (M4-008) against the catalog stack, on a table
//! partitioned by `identity(region)`.
//!
//! v2:
//! - Merge-on-read deletes leave two or three position-delete files per data
//!   file; an equality delete (as another writer would add) covers region
//!   `south`; a data file removed without its deletes leaves dangling
//!   deletes; one data file has every row deleted.
//! - A dry run plans and changes nothing.
//! - The rewrite leaves at most one position-delete file per data file and
//!   no equality or dangling delete, removes the fully deleted data file,
//!   and reads the same rows. A second run has nothing to do.
//! - A DELETE racing the rewrite on one of its data files wins
//!   (`LAKESPACE_WRITE_CONFLICT`), and no deleted row comes back.
//!
//! v3 (upgraded from v2): legacy position-delete files and an equality
//! delete become one deletion vector per data file, rows and lineage are
//! the same, and merge-on-read, refused before, works again.
//!
//! Run with `cargo test -p lakespace-iceberg-write --test it -- --ignored deletes::`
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
use iceberg::spec::{
    DataContentType, DataFileFormat, FormatVersion, Operation, PartitionKey, Transform,
};
use iceberg::table::Table;
use iceberg::writer::base_writer::equality_delete_writer::{
    EqualityDeleteFileWriterBuilder, EqualityDeleteWriterConfig,
};
use iceberg::writer::file_writer::ParquetWriterBuilder;
use iceberg::writer::file_writer::location_generator::{
    DefaultFileNameGenerator, DefaultLocationGenerator,
};
use iceberg::writer::file_writer::rolling_writer::RollingFileWriterBuilder;
use iceberg::writer::{IcebergWriter, IcebergWriterBuilder};
use iceberg::{Catalog, NamespaceIdent, TableIdent, TableRequirement, TableUpdate};
use lakespace_iceberg::{StorageProfiles, catalog};
use lakespace_iceberg_write::actions::{self, RowPredicate};
use lakespace_iceberg_write::deletes::{DeleteOptions, plan, rewrite_delete_files};
use lakespace_iceberg_write::files::{self, read_live_rows};
use lakespace_iceberg_write::intent::{IntentStore, TxnState};
use lakespace_iceberg_write::producer::{CONFLICT, Change, LiveFiles, SpecFile, live_files};
use lakespace_iceberg_write::rest::{CommitOutcome, CommitPort, Fault, FaultyPort, RestCommitPort};
use lakespace_iceberg_write::txn::Coordinator;
use lakespace_testkit::catalog_stack::{CatalogStack, WRITER};
use lakespace_testkit::write_support::*;
use parquet::file::properties::WriterProperties;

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

/// Commits an equality delete on `id` for `ids`, in the partition of `like`
/// (a live data file), as another writer would.
async fn equality_delete(c: &Coordinator, table: &str, like: &str, ids: &[i64]) {
    let mut txn = c.begin(table, "external-equality-delete").await.unwrap();
    let md = txn.base.metadata().clone();
    let live = live_files(&txn.base).await.unwrap();
    let entry = live.data_file(like).unwrap().clone();
    let schema = md.current_schema().clone();
    let spec = md
        .partition_spec_by_id(entry.spec_id)
        .unwrap()
        .as_ref()
        .clone();
    let partition = PartitionKey::new(spec, schema.clone(), entry.file.partition().clone());
    let config = EqualityDeleteWriterConfig::new(vec![1], schema.clone()).unwrap();
    let delete_schema =
        iceberg::arrow::arrow_schema_to_schema(config.projected_arrow_schema_ref()).unwrap();
    let io = c
        .file_io(&txn.intent.table, &txn.intent.write_prefix)
        .await
        .unwrap();
    let rolling = RollingFileWriterBuilder::new_with_default_file_size(
        ParquetWriterBuilder::new(WriterProperties::builder().build(), Arc::new(delete_schema)),
        io,
        DefaultLocationGenerator::with_data_location(txn.intent.write_prefix.clone()),
        DefaultFileNameGenerator::new("eq".into(), None, iceberg::spec::DataFileFormat::Parquet),
    );
    let mut w = EqualityDeleteFileWriterBuilder::new(rolling, config)
        .build(Some(partition))
        .await
        .unwrap();
    let target = files::arrow_schema(&schema).unwrap();
    let mut batches = Vec::new();
    for id in ids {
        batches.push(files::conform(&orders(*id..*id + 1), &target).unwrap());
    }
    let batch = datafusion::arrow::compute::concat_batches(&target, batches.iter()).unwrap();
    w.write(batch).await.unwrap();
    let written = w.close().await.unwrap();
    let r = c
        .commit(
            &mut txn,
            Change {
                operation: Some(Operation::Delete),
                added_deletes: written
                    .into_iter()
                    .map(|file| SpecFile {
                        file,
                        spec_id: entry.spec_id,
                    })
                    .collect(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(r.state, TxnState::Done);
}

/// Live delete files per data file, and (equality deletes, scoped
/// position-delete files, DVs).
fn delete_shape(live: &LiveFiles) -> (BTreeMap<String, usize>, (usize, usize, usize)) {
    let mut per = BTreeMap::new();
    let (mut eq, mut pos, mut dv) = (0, 0, 0);
    for d in &live.deletes {
        match d.file.content_type() {
            DataContentType::EqualityDeletes => eq += 1,
            _ if d.file.file_format() == DataFileFormat::Puffin => dv += 1,
            _ => pos += 1,
        }
        if let Some(t) = files::scoped_data_file(&d.file) {
            *per.entry(t).or_insert(0) += 1;
        }
    }
    (per, (eq, pos, dv))
}

async fn upgrade_to_v3(port: &RestCommitPort, ident: &TableIdent, t: &Table) {
    let out = port
        .commit(
            ident,
            vec![TableRequirement::UuidMatch {
                uuid: t.metadata().uuid(),
            }],
            vec![TableUpdate::UpgradeFormatVersion {
                format_version: FormatVersion::V3,
            }],
        )
        .await
        .unwrap();
    assert!(matches!(out, CommitOutcome::Committed), "{out:?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn delete_compaction_merges_converts_and_drops_deletes() {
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
    let rest = RestCommitPort::connect(&stack.catalog_config(WRITER))
        .await
        .unwrap();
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
        store: IntentStore::open(intent_dir("deletes-racer")).unwrap(),
        profiles,
        profile: LAKE_WRITE.into(),
    });
    let mut evidence = Vec::new();

    // v2.
    let name = format!("deletes_v2_{}", uuid::Uuid::now_v7().simple());
    let ident = fresh_partitioned_table(
        &writer,
        &name,
        FormatVersion::V2,
        &[("region", "region", Transform::Identity)],
    )
    .await;
    let table = format!("{WRITE_NS}.{name}");
    for k in 0..4 {
        append(&c, &table, k * 100..(k + 1) * 100).await;
    }
    actions::delete_mor(&c, &table, ids_where(|i| i % 7 == 0))
        .await
        .unwrap();
    actions::delete_mor(&c, &table, ids_where(|i| i % 7 == 1))
        .await
        .unwrap();
    // Every row of append 0's `north` file.
    actions::delete_mor(&c, &table, ids_where(|i| i < 100 && i % 4 == 0))
        .await
        .unwrap();
    let t = c.load(&ident).await.unwrap();
    let live = live_files(&t).await.unwrap();
    // An equality delete (as another writer would add) in region `south`.
    let like = live
        .data
        .iter()
        .find(|e| format!("{:?}", e.file.partition()).contains("\"south\""))
        .unwrap()
        .file
        .file_path()
        .to_string();
    equality_delete(&c, &table, &like, &[205, 213, 305]).await;
    // A data file removed without its deletes leaves them dangling.
    let t = c.load(&ident).await.unwrap();
    let live = live_files(&t).await.unwrap();
    let (per, _) = delete_shape(&live);
    let east = live
        .data
        .iter()
        .find(|e| {
            format!("{:?}", e.file.partition()).contains("\"east\"")
                && per.get(e.file.file_path()).copied().unwrap_or(0) > 0
        })
        .unwrap()
        .file
        .file_path()
        .to_string();
    let east_rows = read_live_rows(&t, &east)
        .await
        .unwrap()
        .iter()
        .map(|b| b.num_rows())
        .sum::<usize>();
    let mut txn = c.begin(&table, "external-remove").await.unwrap();
    c.commit(
        &mut txn,
        Change {
            operation: Some(Operation::Delete),
            removed_data: [east.clone()].into(),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let before = c.load(&ident).await.unwrap();
    let before_snapshot = before.metadata().current_snapshot_id().unwrap();
    let rows_before = rows(&before).await;
    let live = live_files(&before).await.unwrap();
    let (per, (eq, pos, _)) = delete_shape(&live);
    assert_eq!(eq, 1);
    assert!(per.values().any(|n| *n >= 3), "{per:?}");
    assert!(per.contains_key(&east), "no dangling delete");
    let deletes_before = eq + pos;
    // 58 + 57 ids are 0 or 1 mod 7, 17 more in append 0's `north` file, 3 equality.
    let expected_rows = 400 - 58 - 57 - 17 - 3 - east_rows;
    assert_eq!(rows_before.len(), expected_rows);

    // Dry run.
    let dry = rewrite_delete_files(
        &c,
        &table,
        &DeleteOptions {
            dry_run: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(dry.plan.dangling >= 1, "{:?}", dry.plan);
    assert!(!dry.plan.data_files.is_empty());
    assert_eq!(
        c.load(&ident)
            .await
            .unwrap()
            .metadata()
            .current_snapshot_id(),
        Some(before_snapshot)
    );

    // The rewrite.
    let r = rewrite_delete_files(&c, &table, &DeleteOptions::default())
        .await
        .unwrap();
    assert_eq!(r.data_files_removed, 1, "{r:?}");
    let after = c.load(&ident).await.unwrap();
    let snap = after.metadata().current_snapshot().unwrap();
    assert_eq!(snap.summary().operation, Operation::Replace);
    let live = live_files(&after).await.unwrap();
    let (per, (eq, pos, dv)) = delete_shape(&live);
    assert_eq!((eq, dv), (0, 0));
    assert!(per.values().all(|n| *n == 1), "{per:?}");
    assert!(
        per.keys().all(|f| live.data_file(f).is_some()),
        "dangling left"
    );
    assert_eq!(live.data.len(), 16 - 2);
    assert!(pos < deletes_before, "{pos} >= {deletes_before}");
    assert_eq!(rows(&after).await, rows_before, "rows changed");
    assert!(
        plan(&c, &table, &DeleteOptions::default())
            .await
            .unwrap()
            .removed_deletes
            .is_empty()
    );
    evidence.push(serde_json::json!({
        "format": 2,
        "delete_files_before": deletes_before,
        "equality_deletes_before": 1,
        "delete_files_after": pos,
        "data_files_removed": 1,
        "dangling_removed": dry.plan.dangling,
        "rows": rows_before.len(),
    }));

    // A delete races the rewrite on one of its data files and wins.
    actions::delete_mor(&c, &table, ids_where(|i| i % 7 == 2))
        .await
        .unwrap();
    let todo = plan(&c, &table, &DeleteOptions::default()).await.unwrap();
    assert!(!todo.data_files.is_empty());
    port.set_hook({
        let (racer, table) = (racer.clone(), table.clone());
        Arc::new(move || {
            let (racer, table) = (racer.clone(), table.clone());
            async move {
                let r = actions::delete_mor(&racer, &table, ids_where(|i| i % 7 == 3))
                    .await
                    .unwrap();
                assert_eq!(r.state, TxnState::Done);
            }
            .boxed()
        })
    });
    port.script([Some(Fault::RaceBefore)]);
    let e = rewrite_delete_files(&c, &table, &DeleteOptions::default())
        .await
        .unwrap_err();
    assert!(e.to_string().contains(CONFLICT), "{e}");
    let now = rows(&c.load(&ident).await.unwrap()).await;
    assert!(now.keys().all(|i| i % 7 > 3), "a deleted row came back");
    let runs = store.maintenance_runs(&table).await.unwrap();
    let outcomes: Vec<String> = runs.iter().rev().map(|r| r.outcome.clone()).collect();
    assert_eq!(outcomes, ["DRY_RUN", "DONE", "FAILED"]);
    assert!(runs.iter().all(|r| r.kind == "REWRITE_DELETE_FILES"));

    // v3, upgraded from v2 with legacy position deletes and an equality delete.
    let name = format!("deletes_v3_{}", uuid::Uuid::now_v7().simple());
    let ident = fresh_partitioned_table(
        &writer,
        &name,
        FormatVersion::V2,
        &[("region", "region", Transform::Identity)],
    )
    .await;
    let table = format!("{WRITE_NS}.{name}");
    for k in 0..2 {
        append(&c, &table, k * 100..(k + 1) * 100).await;
    }
    actions::delete_mor(&c, &table, ids_where(|i| i % 7 == 0))
        .await
        .unwrap();
    let t = c.load(&ident).await.unwrap();
    upgrade_to_v3(&rest, &ident, &t).await;
    let t = c.load(&ident).await.unwrap();
    let like = live_files(&t)
        .await
        .unwrap()
        .data
        .iter()
        .find(|e| format!("{:?}", e.file.partition()).contains("\"west\""))
        .unwrap()
        .file
        .file_path()
        .to_string();
    equality_delete(&c, &table, &like, &[3, 11, 103]).await;
    let refused = actions::delete_mor(&c, &table, ids_where(|i| i == 50)).await;
    assert!(refused.is_err(), "merge-on-read over legacy deletes");
    let before = c.load(&ident).await.unwrap();
    let rows_before = rows(&before).await;
    assert_eq!(rows_before.len(), 200 - 29 - 3);
    let r = rewrite_delete_files(&c, &table, &DeleteOptions::default())
        .await
        .unwrap();
    let after = c.load(&ident).await.unwrap();
    let live = live_files(&after).await.unwrap();
    let (per, (eq, pos, dv)) = delete_shape(&live);
    assert_eq!((eq, pos), (0, 0), "{r:?}");
    assert_eq!(dv, live.data.len());
    assert!(per.values().all(|n| *n == 1));
    assert_eq!(rows(&after).await, rows_before, "rows or lineage changed");
    actions::delete_mor(&c, &table, ids_where(|i| i == 50))
        .await
        .unwrap();
    assert_eq!(
        rows(&c.load(&ident).await.unwrap()).await.len(),
        200 - 29 - 3 - 1
    );
    evidence.push(serde_json::json!({
        "format": 3,
        "legacy_position_deletes_and_equality": "converted to one DV per data file",
        "dvs_after": dv,
        "lineage_preserved": true,
        "merge_on_read_after": "works",
    }));

    std::fs::write(
        lakespace_testkit::cluster::evidence_dir().join("deletes.json"),
        serde_json::to_string_pretty(&serde_json::json!({
            "gate": "M4-008: delete-file compaction merges, converts and drops deletes without changing rows",
            "cases": evidence,
        }))
        .unwrap(),
    )
    .unwrap();
}
