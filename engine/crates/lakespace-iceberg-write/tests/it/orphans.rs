//! Orphan file removal (M4-006) against the catalog stack, as the
//! maintenance principal.
//!
//! A v3 table with `write.metadata.previous-versions-max = 1` takes four
//! appends and a copy-on-write delete. A reader pins s2 with the metadata
//! file it bound, and snapshot expiry keeps one snapshot, so the
//! unreferenced files are those of the expired snapshots: manifest lists,
//! manifests, the rewritten data file, and trimmed metadata files. Present
//! as well: an uncommitted transaction's files, and a stray object outside
//! `data/` and `metadata/`.
//! - With the default 3-day grace nothing is a candidate.
//! - A dry run lists the candidates and deletes nothing.
//! - A volume limit aborts the run before any deletion.
//! - The sweep deletes exactly the candidates. Every deleted object was
//!   unreferenced; an expired manifest list is gone. Kept: the in-flight
//!   transaction's files, the stray object, the pinned metadata file and
//!   every file of the pinned snapshot, including the data file the delete
//!   rewrote. Every retained snapshot still reads with its rows, and the
//!   in-flight transaction then commits.
//! - Once the pin is released and s2 expires, the next sweep removes the
//!   rewritten data file and s2's manifest list; every live file stays.
//! - Every run is in the audit with its outcome.
//!
//! Run with `cargo test -p lakespace-iceberg-write --test it -- --ignored orphans::`
//! after setting up `engine/catalog-stack/`.

use std::collections::BTreeSet;
use std::sync::Arc;
use std::time::Duration;

use datafusion::arrow::array::{AsArray, BooleanArray};
use datafusion::arrow::datatypes::Int64Type;
use datafusion::arrow::record_batch::RecordBatch;
use iceberg::spec::FormatVersion;
use iceberg::table::Table;
use iceberg::{Catalog, NamespaceIdent, TableUpdate};
use lakespace_iceberg::{StorageProfiles, catalog};
use lakespace_iceberg_write::actions::{self, RowPredicate};
use lakespace_iceberg_write::expire::{ExpireOptions, expire_snapshots};
use lakespace_iceberg_write::intent::{IntentStore, TxnState};
use lakespace_iceberg_write::orphan::{ORPHAN_ABORTED, OrphanOptions, remove_orphans};
use lakespace_iceberg_write::producer::Change;
use lakespace_iceberg_write::rest::{CommitOutcome, RestCommitPort};
use lakespace_iceberg_write::txn::Coordinator;
use lakespace_testkit::catalog_stack::{CatalogStack, MAINTENANCE, WRITER};
use lakespace_testkit::write_support::*;

const LAKE_WRITE: &str = "lake_write";

async fn append(c: &Coordinator, table: &str, ids: std::ops::Range<i64>) -> i64 {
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
    r.snapshot_id.unwrap()
}

async fn rows_at(t: &Table, snapshot: i64) -> usize {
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

/// Every location the table references (all snapshots), plus its metadata.
async fn referenced(t: &Table) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    out.insert(t.metadata_location().unwrap().to_string());
    for l in t.metadata().metadata_log() {
        out.insert(l.metadata_file.clone());
    }
    for s in t.metadata().snapshots() {
        out.insert(s.manifest_list().to_string());
        let list = t.manifest_list_reader(s).load().await.unwrap();
        for mf in list.entries() {
            out.insert(mf.manifest_path.clone());
            for e in t.manifest_reader().read(mf).await.unwrap().entries() {
                if e.is_alive() {
                    out.insert(e.data_file().file_path().to_string());
                }
            }
        }
    }
    out
}

async fn exists(c: &Coordinator, table: &str, location: &str) -> bool {
    c.file_io(table, location)
        .await
        .unwrap()
        .exists(location)
        .await
        .unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn orphan_sweep_deletes_only_unreferenced_files() {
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
    let m = Coordinator {
        port: Arc::new(
            RestCommitPort::connect(&stack.catalog_config(MAINTENANCE))
                .await
                .unwrap(),
        ),
        store: store.clone(),
        profiles: StorageProfiles::new()
            .with_profile(LAKE_WRITE, stack.vended_profile(MAINTENANCE, None)),
        profile: LAKE_WRITE.into(),
    };

    let name = format!("orphans_{}", uuid::Uuid::now_v7().simple());
    let ident = fresh_table(&writer, &name, FormatVersion::V3).await;
    let table = format!("{WRITE_NS}.{name}");
    let out = c
        .port
        .commit(
            &ident,
            vec![],
            vec![TableUpdate::SetProperties {
                updates: [(
                    "write.metadata.previous-versions-max".to_string(),
                    "1".to_string(),
                )]
                .into(),
            }],
        )
        .await
        .unwrap();
    assert!(matches!(out, CommitOutcome::Committed), "{out:?}");
    let mut s = vec![];
    for k in 0..2 {
        s.push(append(&c, &table, k * 100..(k + 1) * 100).await);
    }
    // A reader binds s2 and pins it with the metadata file it read.
    let t = c.load(&ident).await.unwrap();
    let pinned_metadata = t.metadata_location().unwrap().to_string();
    let reader = pins
        .pin(
            &table,
            &t.metadata().uuid().to_string(),
            s[1],
            &pinned_metadata,
            "reader",
        )
        .await
        .unwrap();
    let s2_list = t
        .metadata()
        .snapshot_by_id(s[1])
        .unwrap()
        .manifest_list()
        .to_string();
    for k in 2..4 {
        s.push(append(&c, &table, k * 100..(k + 1) * 100).await);
    }
    // Copy-on-write delete of ids < 50: rewrites the first data file.
    let first_file = {
        let t = c.load(&ident).await.unwrap();
        let live = lakespace_iceberg_write::producer::live_files(&t)
            .await
            .unwrap();
        let mut files: Vec<_> = live
            .data
            .iter()
            .map(|e| e.file.file_path().to_string())
            .collect();
        files.sort();
        files
    };
    let pred: RowPredicate = Arc::new(|b: &RecordBatch| {
        let id = b.column_by_name("id").unwrap().as_primitive::<Int64Type>();
        Ok(BooleanArray::from_iter(
            (0..b.num_rows()).map(|i| Some(id.value(i) < 50)),
        ))
    });
    let del = actions::delete_cow(&c, &table, pred).await.unwrap();
    let s_del = del.snapshot_id.unwrap();
    let t = c.load(&ident).await.unwrap();
    let live_after: BTreeSet<String> = lakespace_iceberg_write::producer::live_files(&t)
        .await
        .unwrap()
        .data
        .iter()
        .map(|e| e.file.file_path().to_string())
        .collect();
    let rewritten: Vec<String> = first_file
        .iter()
        .filter(|f| !live_after.contains(*f))
        .cloned()
        .collect();
    assert_eq!(rewritten.len(), 1, "{rewritten:?}");
    let s1_list = t
        .metadata()
        .snapshot_by_id(s[0])
        .unwrap()
        .manifest_list()
        .to_string();

    // Expiry keeps the current snapshot and the pinned s2.
    let r = expire_snapshots(
        &m,
        &pins,
        &table,
        &ExpireOptions {
            older_than_ms: Some(i64::MAX),
            retain_last: Some(1),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(r.kept_by_pins, vec![s[1]], "{r:?}");
    let t = c.load(&ident).await.unwrap();
    let kept: BTreeSet<i64> = t.metadata().snapshots().map(|x| x.snapshot_id()).collect();
    assert_eq!(kept, [s[1], s_del].into());

    // An uncommitted transaction and a stray object.
    let mut inflight = c.begin(&table, "append").await.unwrap();
    let inflight_files = c
        .write_local(&inflight, "a", false, vec![orders(1_000..1_100)])
        .await
        .unwrap();
    let location = t.metadata().location().trim_end_matches('/').to_string();
    let stray = format!("{location}/other/stray.bin");
    c.file_io(&table, &stray)
        .await
        .unwrap()
        .new_output(&stray)
        .unwrap()
        .write(b"not iceberg".to_vec().into())
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(20)).await;

    // Default grace: everything is young.
    let r = remove_orphans(&m, &pins, &table, &OrphanOptions::default())
        .await
        .unwrap();
    assert!(r.candidates.is_empty() && r.too_young > 0, "{r:?}");

    let now = OrphanOptions {
        grace: Duration::ZERO,
        ..Default::default()
    };
    // Dry run.
    let dry = remove_orphans(
        &m,
        &pins,
        &table,
        &OrphanOptions {
            dry_run: true,
            ..now.clone()
        },
    )
    .await
    .unwrap();
    assert!(dry.deleted.is_empty());
    // The rewritten file is still live in the pinned s2.
    assert!(!dry.candidates.contains(&rewritten[0]), "{dry:?}");
    assert!(dry.candidates.contains(&s1_list), "{dry:?}");
    assert_eq!(dry.outside_layout, vec![stray.clone()]);
    assert!(dry.protected_by_writers > 0, "{dry:?}");
    assert!(exists(&m, &table, &s1_list).await);

    // Volume limit.
    let e = remove_orphans(
        &m,
        &pins,
        &table,
        &OrphanOptions {
            max_delete_files: 1,
            ..now.clone()
        },
    )
    .await
    .unwrap_err();
    assert!(e.to_string().contains(ORPHAN_ABORTED), "{e}");
    assert!(exists(&m, &table, &s1_list).await);

    // The sweep.
    let refs_before = referenced(&c.load(&ident).await.unwrap()).await;
    let r = remove_orphans(&m, &pins, &table, &now).await.unwrap();
    assert!(r.failed.is_empty(), "{r:?}");
    let deleted: BTreeSet<String> = r.deleted.iter().cloned().collect();
    assert_eq!(deleted, dry.candidates.iter().cloned().collect(), "{r:?}");
    for d in &deleted {
        assert!(!refs_before.contains(d), "deleted a referenced file {d}");
        assert!(
            !d.contains("/lakespace-txn-") || !d.contains(&inflight.intent.txn_id),
            "{d}"
        );
    }
    assert!(deleted.contains(&s1_list));
    assert!(!exists(&m, &table, &s1_list).await);
    assert!(exists(&m, &table, &rewritten[0]).await);
    assert!(exists(&m, &table, &stray).await);
    assert!(exists(&m, &table, &pinned_metadata).await);
    assert!(exists(&m, &table, &s2_list).await);
    for f in &inflight_files {
        assert!(exists(&m, &table, f.file.file_path()).await);
    }
    let t = c.load(&ident).await.unwrap();
    assert_eq!(rows_at(&t, s[1]).await, 200);
    assert_eq!(rows_at(&t, s_del).await, 350);

    // The in-flight transaction commits after the sweep.
    let rc = c
        .commit(
            &mut inflight,
            Change {
                added_data: inflight_files,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(rc.state, TxnState::Done);
    let t = c.load(&ident).await.unwrap();
    assert_eq!(rows_at(&t, rc.snapshot_id.unwrap()).await, 450);

    // Released: s2 expires and the next sweep removes the rewritten file;
    // the formerly in-flight files are referenced now and stay.
    pins.release(&reader).await.unwrap();
    let re = expire_snapshots(
        &m,
        &pins,
        &table,
        &ExpireOptions {
            older_than_ms: Some(i64::MAX),
            retain_last: Some(1),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(re.expired.contains(&s[1]), "{re:?}");
    tokio::time::sleep(Duration::from_millis(20)).await;
    let r2 = remove_orphans(&m, &pins, &table, &now).await.unwrap();
    assert!(r2.deleted.contains(&rewritten[0]), "{r2:?}");
    assert!(r2.deleted.contains(&s2_list), "{r2:?}");
    assert!(!exists(&m, &table, &rewritten[0]).await);
    let t = c.load(&ident).await.unwrap();
    for f in lakespace_iceberg_write::producer::live_files(&t)
        .await
        .unwrap()
        .data
    {
        assert!(exists(&m, &table, f.file.file_path()).await);
    }
    assert_eq!(
        rows_at(&t, t.metadata().current_snapshot_id().unwrap()).await,
        450
    );

    // The audit.
    let runs = store.maintenance_runs(&table).await.unwrap();
    let seen: Vec<(String, String)> = runs
        .iter()
        .rev()
        .map(|r| (r.kind.clone(), r.outcome.clone()))
        .collect();
    let want: Vec<(String, String)> = [
        ("EXPIRE_SNAPSHOTS", "DONE"),
        ("REMOVE_ORPHANS", "DONE"),
        ("REMOVE_ORPHANS", "DRY_RUN"),
        ("REMOVE_ORPHANS", "ABORTED"),
        ("REMOVE_ORPHANS", "DONE"),
        ("EXPIRE_SNAPSHOTS", "DONE"),
        ("REMOVE_ORPHANS", "DONE"),
    ]
    .iter()
    .map(|(k, o)| (k.to_string(), o.to_string()))
    .collect();
    assert_eq!(seen, want);
    assert_eq!(
        runs[0].stats["deleted"].as_u64().unwrap() as usize,
        r2.deleted.len()
    );

    std::fs::write(
        lakespace_testkit::cluster::evidence_dir().join("orphans.json"),
        serde_json::to_string_pretty(&serde_json::json!({
            "gate": "M4-006: orphan sweep deletes only unreferenced files",
            "listed_files": r.listed_files,
            "referenced": r.referenced,
            "deleted": deleted.len(),
            "protected_by_writers": r.protected_by_writers,
            "outside_layout": r.outside_layout.len(),
            "audit": runs.iter().rev().map(|r| format!("{} {}", r.kind, r.outcome)).collect::<Vec<_>>(),
        }))
        .unwrap(),
    )
    .unwrap();
}

/// Two tables whose locations share a string prefix, as the catalog's
/// default locations do for `x` and `x_twin`: sweeping `x` never lists,
/// reports or deletes an object of `x_twin`, not even the twin's own
/// orphan, and every file of the twin stays.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn orphan_sweep_stays_inside_its_own_table_location() {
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
    let coordinator = |principal: &str| {
        let (config, profile) = (
            stack.catalog_config(principal),
            stack.vended_profile(principal, None),
        );
        let store = store.clone();
        async move {
            Coordinator {
                port: Arc::new(RestCommitPort::connect(&config).await.unwrap()),
                store,
                profiles: StorageProfiles::new().with_profile(LAKE_WRITE, profile),
                profile: LAKE_WRITE.into(),
            }
        }
    };
    let (c, m) = (coordinator(WRITER).await, coordinator(MAINTENANCE).await);

    let name = format!("orphans_{}", uuid::Uuid::now_v7().simple());
    let twin_name = format!("{name}_twin");
    let ident = fresh_table(&writer, &name, FormatVersion::V3).await;
    let twin_ident = fresh_table(&writer, &twin_name, FormatVersion::V3).await;
    let (table, twin) = (
        format!("{WRITE_NS}.{name}"),
        format!("{WRITE_NS}.{twin_name}"),
    );
    append(&c, &table, 0..100).await;
    let twin_snapshot = append(&c, &twin, 0..100).await;

    let location_of = |t: &Table| t.metadata().location().trim_end_matches('/').to_string();
    let here = location_of(&c.load(&ident).await.unwrap());
    let there = location_of(&c.load(&twin_ident).await.unwrap());
    assert!(
        there.starts_with(&here) && !there.starts_with(&format!("{here}/")),
        "the test needs locations that share a string prefix: {here} and {there}"
    );

    // An unreferenced data file in each table.
    let mut orphans = vec![];
    for (t, loc) in [(&table, &here), (&twin, &there)] {
        let orphan = format!(
            "{loc}/data/orphan-{}.parquet",
            uuid::Uuid::now_v7().simple()
        );
        c.file_io(t, &orphan)
            .await
            .unwrap()
            .new_output(&orphan)
            .unwrap()
            .write(b"not iceberg".to_vec().into())
            .await
            .unwrap();
        orphans.push(orphan);
    }
    tokio::time::sleep(Duration::from_millis(20)).await;
    let ours = referenced(&c.load(&ident).await.unwrap()).await;
    let theirs = referenced(&c.load(&twin_ident).await.unwrap()).await;

    let now = OrphanOptions {
        grace: Duration::ZERO,
        ..Default::default()
    };
    let r = remove_orphans(&m, &pins, &table, &now).await.unwrap();
    // The listing holds this table's objects only: its files and its orphan.
    assert_eq!(r.listed_files, ours.len() + 1, "{r:?}");
    let twin_dir = format!("{there}/");
    for seen in r
        .candidates
        .iter()
        .chain(&r.deleted)
        .chain(&r.outside_layout)
        .chain(&r.failed)
    {
        assert!(
            !seen.starts_with(&twin_dir),
            "the sweep of {table} reached {seen}"
        );
    }
    assert_eq!(r.deleted, vec![orphans[0].clone()], "{r:?}");
    assert!(!exists(&m, &table, &orphans[0]).await);
    assert!(exists(&m, &twin, &orphans[1]).await);
    for f in &theirs {
        assert!(exists(&m, &twin, f).await, "{f}");
    }
    let t = c.load(&twin_ident).await.unwrap();
    assert_eq!(rows_at(&t, twin_snapshot).await, 100);

    for i in [&ident, &twin_ident] {
        writer.purge_table(i).await.ok();
    }
}
