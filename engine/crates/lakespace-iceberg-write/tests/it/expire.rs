//! Snapshot expiration on the reader pin protocol (M4-005) against the
//! catalog stack. Expiry commits as the maintenance principal.
//!
//! On a v3 table with six snapshots, `history.expire.min-snapshots-to-keep
//! = 2`, a tag on s2, a branch at s4 and a reader pin on s3:
//! - a dry run reports `{s1}` expirable and s3 kept by its pin, and changes
//!   nothing (s1 can still be pinned);
//! - the expiry removes s1 only; s1 can no longer be pinned; the tag, the
//!   branch, the pinned snapshot and the current table still read;
//! - after the pin is released s3 expires;
//! - a stream consumer's snapshot is retained;
//! - a lost response is reconciled from the table, not resent, also when
//!   more snapshots expire than remain; a dropped request is sent again;
//! - a tag moved onto a candidate while the expiry runs (a concurrent ref
//!   change) fails the commit; the expiry recomputes, keeps the newly
//!   tagged snapshot and expires the one the tag left.
//!
//! Run with `cargo test -p lakespace-iceberg-write --test it -- --ignored expire::`
//! after setting up `engine/catalog-stack/`.

use std::collections::BTreeSet;
use std::sync::Arc;

use futures::FutureExt;
use iceberg::spec::{FormatVersion, SnapshotReference, SnapshotRetention};
use iceberg::table::Table;
use iceberg::{Catalog, NamespaceIdent, TableIdent, TableRequirement, TableUpdate};
use lakespace_iceberg::{StorageProfiles, catalog};
use lakespace_iceberg_write::expire::{ExpireOptions, expire_snapshots};
use lakespace_iceberg_write::intent::{IntentStore, TxnState};
use lakespace_iceberg_write::pins::{SNAPSHOT_EXPIRED, SnapshotPins};
use lakespace_iceberg_write::producer::Change;
use lakespace_iceberg_write::rest::{CommitOutcome, CommitPort, Fault, FaultyPort, RestCommitPort};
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

fn snapshots(t: &Table) -> BTreeSet<i64> {
    t.metadata().snapshots().map(|s| s.snapshot_id()).collect()
}

/// Rows of `t` at `snapshot`.
async fn rows_at(t: &Table, snapshot: i64) -> usize {
    let scan = t
        .scan()
        .snapshot_id(snapshot)
        .select(["id"])
        .build()
        .unwrap();
    let batches: Vec<_> = futures::TryStreamExt::try_collect(
        scan.to_arrow(iceberg::arrow::ArrowReaderOptions::builder().build())
            .await
            .unwrap(),
    )
    .await
    .unwrap();
    batches.iter().map(|b| b.num_rows()).sum()
}

async fn set_ref(
    port: &RestCommitPort,
    ident: &TableIdent,
    t: &Table,
    name: &str,
    r: SnapshotReference,
) {
    let out = port
        .commit(
            ident,
            vec![TableRequirement::UuidMatch {
                uuid: t.metadata().uuid(),
            }],
            vec![TableUpdate::SetSnapshotRef {
                ref_name: name.into(),
                reference: r,
            }],
        )
        .await
        .unwrap();
    assert!(matches!(out, CommitOutcome::Committed), "{out:?}");
}

fn tag(id: i64) -> SnapshotReference {
    SnapshotReference::new(
        id,
        SnapshotRetention::Tag {
            max_ref_age_ms: None,
        },
    )
}

async fn pin(
    pins: &SnapshotPins,
    table: &str,
    t: &Table,
    id: i64,
) -> iceberg::Result<lakespace_iceberg_write::pins::Pin> {
    pins.pin(
        table,
        &t.metadata().uuid().to_string(),
        id,
        t.metadata_location().unwrap_or_default(),
        "test-query",
    )
    .await
}

/// Every snapshot so far counts as old.
fn all_old() -> ExpireOptions {
    ExpireOptions {
        older_than_ms: Some(now_ms() + 1),
        ..Default::default()
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64
}

/// NSQL-MNT-005: expiry keeps retention, the current snapshot and every ref,
/// stream offsets and pinned snapshots.
#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn expiry_keeps_refs_pins_and_consumers() {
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
    let c = Coordinator {
        port: Arc::new(
            RestCommitPort::connect(&stack.catalog_config(WRITER))
                .await
                .unwrap(),
        ),
        store: store.clone(),
        profiles: profiles.clone(),
        profile: LAKE_WRITE.into(),
    };
    let writer_port = Arc::new(
        RestCommitPort::connect(&stack.catalog_config(WRITER))
            .await
            .unwrap(),
    );
    let maintenance = Arc::new(FaultyPort::new(
        RestCommitPort::connect(&stack.catalog_config(MAINTENANCE))
            .await
            .unwrap(),
    ));
    let m = Coordinator {
        port: maintenance.clone(),
        store: store.clone(),
        profiles,
        profile: LAKE_WRITE.into(),
    };

    let name = format!("expire_{}", uuid::Uuid::now_v7().simple());
    let ident = fresh_table(&writer, &name, FormatVersion::V3).await;
    let table = format!("{WRITE_NS}.{name}");
    let mut s = vec![];
    for k in 0..6 {
        s.push(append(&c, &table, k * 100..(k + 1) * 100).await);
    }
    let t = c.load(&ident).await.unwrap();
    let out = writer_port
        .commit(
            &ident,
            vec![],
            vec![TableUpdate::SetProperties {
                updates: [(
                    "history.expire.min-snapshots-to-keep".to_string(),
                    "2".to_string(),
                )]
                .into(),
            }],
        )
        .await
        .unwrap();
    assert!(matches!(out, CommitOutcome::Committed), "{out:?}");
    set_ref(&writer_port, &ident, &t, "release", tag(s[1])).await;
    set_ref(
        &writer_port,
        &ident,
        &t,
        "audit",
        SnapshotReference::new(
            s[3],
            SnapshotRetention::Branch {
                min_snapshots_to_keep: Some(1),
                max_snapshot_age_ms: None,
                max_ref_age_ms: None,
            },
        ),
    )
    .await;
    let reader = pin(&pins, &table, &t, s[2]).await.unwrap();

    // Default retention (5 days): every snapshot is young; nothing expires.
    let r = expire_snapshots(&m, &pins, &table, &ExpireOptions::default())
        .await
        .unwrap();
    assert!(r.candidates.is_empty() && r.expired.is_empty(), "{r:?}");

    // Dry run: reports, changes nothing, blocks no pins.
    let dry = expire_snapshots(
        &m,
        &pins,
        &table,
        &ExpireOptions {
            dry_run: true,
            ..all_old()
        },
    )
    .await
    .unwrap();
    let mut cands = dry.candidates.clone();
    cands.sort();
    let mut want = vec![s[0], s[2]];
    want.sort();
    assert_eq!(cands, want);
    assert_eq!(dry.expired, vec![s[0]]);
    assert_eq!(dry.kept_by_pins, vec![s[2]]);
    assert_eq!(snapshots(&c.load(&ident).await.unwrap()).len(), 6);
    let p = pin(&pins, &table, &t, s[0]).await.unwrap();
    pins.release(&p).await.unwrap();

    // The expiry: s1 goes; refs, the pinned snapshot and the table read.
    let r = expire_snapshots(&m, &pins, &table, &all_old())
        .await
        .unwrap();
    assert_eq!(r.expired, vec![s[0]], "{r:?}");
    assert_eq!(r.kept_by_pins, vec![s[2]]);
    let t = c.load(&ident).await.unwrap();
    assert_eq!(snapshots(&t), s[1..].iter().copied().collect());
    let e = pin(&pins, &table, &t, s[0]).await.unwrap_err();
    assert!(e.to_string().contains(SNAPSHOT_EXPIRED), "{e}");
    assert_eq!(rows_at(&t, s[1]).await, 200);
    assert_eq!(rows_at(&t, s[2]).await, 300);
    assert_eq!(rows_at(&t, s[3]).await, 400);
    assert_eq!(rows_at(&t, s[5]).await, 600);

    // Released: s3 expires.
    pins.release(&reader).await.unwrap();
    let r = expire_snapshots(&m, &pins, &table, &all_old())
        .await
        .unwrap();
    assert_eq!(r.expired, vec![s[2]], "{r:?}");
    let t = c.load(&ident).await.unwrap();
    assert_eq!(snapshots(&t), [s[1], s[3], s[4], s[5]].into());

    // A consumer's snapshot is retained.
    let s7 = append(&c, &table, 600..700).await;
    let consumer = ExpireOptions {
        consumer_snapshots: vec![s[4]],
        ..all_old()
    };
    let r = expire_snapshots(&m, &pins, &table, &consumer)
        .await
        .unwrap();
    assert!(r.expired.is_empty(), "{r:?}");
    assert!(snapshots(&c.load(&ident).await.unwrap()).contains(&s[4]));

    // A lost response: reconciled by reading the table, not resent.
    let s8 = append(&c, &table, 700..800).await;
    let keep_one = ExpireOptions {
        retain_last: Some(1),
        ..all_old()
    };
    // A stream offset keeps every later snapshot of main too: the stream
    // reads them all. Without the offset s5 and s7 would go here.
    let r = expire_snapshots(
        &m,
        &pins,
        &table,
        &ExpireOptions {
            consumer_snapshots: vec![s[4]],
            ..keep_one.clone()
        },
    )
    .await
    .unwrap();
    assert!(r.expired.is_empty(), "{r:?}");
    maintenance.script([Some(Fault::LoseResponse)]);
    let r = expire_snapshots(&m, &pins, &table, &keep_one)
        .await
        .unwrap();
    assert_eq!(r.sends, 1, "{r:?}");
    let mut want = vec![s[4], s[5], s7];
    want.sort();
    let mut got = r.expired.clone();
    got.sort();
    assert_eq!(got, want);
    let t = c.load(&ident).await.unwrap();
    assert_eq!(snapshots(&t), [s[1], s[3], s8].into());
    assert_eq!(rows_at(&t, s8).await, 800);

    // An existing tag moved onto a candidate while the expiry runs: the
    // commit fails on the ref requirement; the next round keeps it.
    let s9 = append(&c, &table, 800..900).await;
    let (wp, id) = (writer_port.clone(), ident.clone());
    maintenance.set_hook(Arc::new(move || {
        let (wp, id) = (wp.clone(), id.clone());
        async move {
            let out = wp
                .commit(
                    &id,
                    vec![],
                    vec![TableUpdate::SetSnapshotRef {
                        ref_name: "release".into(),
                        reference: tag(s8),
                    }],
                )
                .await
                .unwrap();
            assert!(matches!(out, CommitOutcome::Committed), "{out:?}");
        }
        .boxed()
    }));
    maintenance.script([Some(Fault::RaceBefore)]);
    let keep_one = ExpireOptions {
        retain_last: Some(1),
        ..all_old()
    };
    let r = expire_snapshots(&m, &pins, &table, &keep_one)
        .await
        .unwrap();
    assert_eq!(r.rounds, 2, "{r:?}");
    assert_eq!(r.expired, vec![s[1]], "{r:?}");
    let t = c.load(&ident).await.unwrap();
    assert_eq!(snapshots(&t), [s[3], s8, s9].into());
    assert_eq!(rows_at(&t, s8).await, 800);

    // A lost response when more snapshots expire (4) than remain (3: the
    // branch, the tag and main), found by the M4-010 chaos run: resending
    // them all made the catalog refuse the commit (HTTP 400). Reconciled
    // instead: one send.
    let mut more = vec![];
    for k in 0..4 {
        more.push(append(&c, &table, 900 + k * 100..1_000 + k * 100).await);
    }
    maintenance.script([Some(Fault::LoseResponse)]);
    let keep_one = || ExpireOptions {
        retain_last: Some(1),
        ..all_old()
    };
    let r = expire_snapshots(&m, &pins, &table, &keep_one())
        .await
        .unwrap();
    assert_eq!(r.sends, 1, "{r:?}");
    let mut want = vec![s9, more[0], more[1], more[2]];
    want.sort();
    let mut got = r.expired.clone();
    got.sort();
    assert_eq!(got, want, "{r:?}");
    let t = c.load(&ident).await.unwrap();
    assert_eq!(snapshots(&t), [s[3], s8, more[3]].into());
    // A dropped request: nothing landed, so it is sent again.
    let last = append(&c, &table, 1_300..1_400).await;
    maintenance.script([Some(Fault::DropRequest)]);
    let r = expire_snapshots(&m, &pins, &table, &keep_one())
        .await
        .unwrap();
    assert_eq!((r.sends, r.expired.clone()), (2, vec![more[3]]), "{r:?}");
    let t = c.load(&ident).await.unwrap();
    assert_eq!(snapshots(&t), [s[3], s8, last].into());
    assert_eq!(rows_at(&t, last).await, 1_400);

    std::fs::write(
        lakespace_testkit::cluster::evidence_dir().join("expire.json"),
        serde_json::to_string_pretty(&serde_json::json!({
            "gate": "M4-005: snapshot expiry keeps refs, pins and consumers",
            "kept_by_pin": true,
            "dry_run_changes_nothing": true,
            "lost_response_sends": 1,
            "dropped_request_sends": 2,
            "concurrent_ref_change_rounds": 2,
        }))
        .unwrap(),
    )
    .unwrap();
}
