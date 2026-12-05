//! Reader snapshot pins (M1-002; Storage Safety "Reader acquisition", SAFE-001)
//! against the catalog stack.
//!
//! - Admission rules: an active pin protects its snapshot from expiry; an
//!   expiring or expired snapshot refuses new pins; a superseded expiry cannot
//!   finish; a pin whose heartbeat lapsed still protects (suspect); a
//!   reclaimed pin is fenced.
//! - SAFE-001: readers pin snapshots of a real table while an expiry removes
//!   snapshots through the catalog (as the maintenance principal). Every
//!   reader either holds a pin on a snapshot that stays in the table, or is
//!   refused; a long-held pinned snapshot is still readable after the expiry.
//!
//! Run with `cargo test -p lakespace-iceberg-write --test it -- --ignored reader_pins::`
//! after setting up `engine/catalog-stack/`.

use std::collections::BTreeSet;
use std::sync::Arc;
use std::time::Duration;

use iceberg::spec::FormatVersion;
use iceberg::{Catalog, NamespaceIdent, TableRequirement, TableUpdate};
use lakespace_iceberg::descriptor::TableBinding;
use lakespace_iceberg::{StorageProfiles, catalog};
use lakespace_iceberg_write::intent::{IntentStore, TxnState};
use lakespace_iceberg_write::pins::{
    EXPIRY_SUPERSEDED, PIN_FENCED, SNAPSHOT_EXPIRED, SnapshotPins,
};
use lakespace_iceberg_write::producer::Change;
use lakespace_iceberg_write::rest::{CommitOutcome, CommitPort, RestCommitPort};
use lakespace_iceberg_write::txn::Coordinator;
use lakespace_testkit::catalog_stack::{CatalogStack, MAINTENANCE, WRITER};
use lakespace_testkit::write_support::*;

const LAKE_WRITE: &str = "lake_write";

fn has(e: &iceberg::Error, marker: &str) -> bool {
    e.to_string().contains(marker)
}

async fn pins(stack: &CatalogStack, ttl: Duration) -> SnapshotPins {
    IntentStore::postgres(&stack.engine_db_config())
        .await
        .unwrap()
        .snapshot_pins()
        .unwrap()
        .with_ttl(ttl)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn pin_and_expiry_admission_rules() {
    let stack = CatalogStack::load();
    let p = pins(&stack, Duration::from_secs(30)).await;
    let t = format!("pins.rules_{}", uuid::Uuid::now_v7().simple());
    let pin = |s: i64| {
        let (p, t) = (p.clone(), t.clone());
        async move { p.pin(&t, "uuid", s, "s3://m.json", "q1").await }
    };

    // An active pin protects its snapshot; the others may go.
    let p1 = pin(1).await.unwrap();
    let plan = p.begin_expiry(&t, &[1, 2]).await.unwrap();
    assert_eq!(plan.protected, vec![1]);
    assert_eq!(plan.expirable, vec![2]);
    assert!(plan.suspect_pins.is_empty());
    // During the transition no candidate can be pinned.
    assert!(has(&pin(2).await.unwrap_err(), SNAPSHOT_EXPIRED));
    assert!(has(&pin(1).await.unwrap_err(), SNAPSHOT_EXPIRED));
    pin(3).await.unwrap();
    // After it, the expired snapshot stays refused; the protected one resumes.
    p.finish_expiry(&plan).await.unwrap();
    assert!(has(&pin(2).await.unwrap_err(), SNAPSHOT_EXPIRED));
    let p1b = pin(1).await.unwrap();
    assert!(p1b.generation > p1.generation);

    // A newer expiry supersedes an older one; aborting re-admits pins.
    let old = p.begin_expiry(&t, &[4]).await.unwrap();
    let new = p.begin_expiry(&t, &[4]).await.unwrap();
    assert!(has(
        &p.finish_expiry(&old).await.unwrap_err(),
        EXPIRY_SUPERSEDED
    ));
    p.abort_expiry(&new).await.unwrap();
    pin(4).await.unwrap();

    // A lapsed heartbeat is suspect, still protective; reclaim fences it.
    let short = p.clone().with_ttl(Duration::from_secs(1));
    let lapsed = short.pin(&t, "uuid", 5, "s3://m.json", "q2").await.unwrap();
    tokio::time::sleep(Duration::from_millis(1_300)).await;
    let plan = p.begin_expiry(&t, &[5]).await.unwrap();
    assert_eq!(plan.protected, vec![5]);
    assert_eq!(plan.suspect_pins, vec![lapsed.pin_id.clone()]);
    p.abort_expiry(&plan).await.unwrap();
    let guard = short.keep_alive(lapsed.clone());
    assert!(p.reclaim(&lapsed.pin_id).await.unwrap());
    assert!(has(&p.renew(&lapsed).await.unwrap_err(), PIN_FENCED));
    tokio::time::sleep(Duration::from_millis(700)).await;
    assert!(guard.is_fenced());
    guard.release().await.unwrap();
    let plan = p.begin_expiry(&t, &[5]).await.unwrap();
    assert_eq!(plan.expirable, vec![5]);
    p.finish_expiry(&plan).await.unwrap();

    // Release is idempotent and ends protection.
    p.release(&p1).await.unwrap();
    p.release(&p1).await.unwrap();
    p.release(&p1b).await.unwrap();
    assert!(has(&p.renew(&p1b).await.unwrap_err(), PIN_FENCED));
    let plan = p.begin_expiry(&t, &[1]).await.unwrap();
    assert_eq!(plan.expirable, vec![1]);
    p.abort_expiry(&plan).await.unwrap();
}

/// Binding of `snapshot_id` as the planner records it.
fn binding(table: &str, t: &iceberg::table::Table, snapshot_id: i64) -> TableBinding {
    TableBinding {
        table_ident: table.to_string(),
        metadata_location: t.metadata_location().unwrap_or_default().to_string(),
        snapshot_id,
        table_uuid: t.metadata().uuid().to_string(),
        ..Default::default()
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn safe_001_readers_race_a_snapshot_expiry() {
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
    let name = format!("pins_{}", uuid::Uuid::now_v7().simple());
    let ident = fresh_table(&writer, &name, FormatVersion::V3).await;
    let table = format!("{WRITE_NS}.{name}");
    let mut snapshots = Vec::new();
    for i in 0..6_i64 {
        let mut txn = c.begin(&table, "append").await.unwrap();
        let files = c
            .write_local(&txn, "a", false, vec![orders(i * 100..(i + 1) * 100)])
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
        snapshots.push(r.snapshot_id.unwrap());
    }
    let p = store.snapshot_pins().unwrap();
    let before = writer.load_table(&ident).await.unwrap();
    let bindings: Vec<TableBinding> = snapshots
        .iter()
        .map(|s| binding(&table, &before, *s))
        .collect();

    // A long-held pin on the second snapshot (rows 0..200), taken first.
    let held = p
        .pin_binding(writer.as_ref(), &bindings[1], "long-query")
        .await
        .unwrap();
    let guard = p.keep_alive(held);

    // Readers pin snapshots 2..=5 (never the first) while the expiry runs.
    // A reader holds its pin until the expiry finished, so a pin admitted
    // before the expiry began is still active when the expiry reads the pins.
    // (A pin released before the expiry began protects nothing, and its
    // snapshot may be expired: that is correct, not a race.)
    let (expiry_done, done) = tokio::sync::watch::channel(false);
    let (pinned_tx, mut pinned_rx) = tokio::sync::mpsc::unbounded_channel();
    let readers: Vec<_> = (0..32_usize)
        .map(|i| {
            let (p, writer, b, ident, mut done, pinned) = (
                p.clone(),
                writer.clone(),
                bindings[1 + i % 4].clone(),
                ident.clone(),
                done.clone(),
                pinned_tx.clone(),
            );
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis((i as u64 * 7) % 60)).await;
                match p.pin_binding(writer.as_ref(), &b, &format!("q{i}")).await {
                    Ok(pin) => {
                        let _ = pinned.send(());
                        // While pinned, the snapshot must stay in the table.
                        done.wait_for(|d| *d).await.unwrap();
                        let t = writer.load_table(&ident).await.unwrap();
                        let present = t.metadata().snapshot_by_id(b.snapshot_id).is_some();
                        p.release(&pin).await.unwrap();
                        (b.snapshot_id, Some(pin.generation), present)
                    }
                    Err(e) => {
                        assert!(has(&e, SNAPSHOT_EXPIRED), "{e}");
                        (b.snapshot_id, None, false)
                    }
                }
            })
        })
        .collect();

    // The expiry starts once a few readers hold pins; the others race it.
    // Candidates are every snapshot but the current one.
    for _ in 0..4 {
        pinned_rx.recv().await.unwrap();
    }
    let candidates = &snapshots[..5];
    let plan = p.begin_expiry(&table, candidates).await.unwrap();
    assert!(plan.protected.contains(&snapshots[1]), "{plan:?}");
    assert!(plan.expirable.contains(&snapshots[0]), "{plan:?}");
    let maintenance = RestCommitPort::connect(&stack.catalog_config(MAINTENANCE))
        .await
        .unwrap();
    let outcome = maintenance
        .commit(
            &ident,
            vec![TableRequirement::UuidMatch {
                uuid: before.metadata().uuid(),
            }],
            vec![TableUpdate::RemoveSnapshots {
                snapshot_ids: plan.expirable.clone(),
            }],
        )
        .await
        .unwrap();
    assert!(matches!(outcome, CommitOutcome::Committed), "{outcome:?}");
    p.finish_expiry(&plan).await.unwrap();
    expiry_done.send(true).unwrap();

    // Every admitted pin kept its snapshot; a pin admitted before the expiry
    // began (an older gate generation) made its snapshot protected.
    let (mut refused, mut before) = (0, 0);
    for r in readers {
        match r.await.unwrap() {
            (snapshot, Some(generation), present) => {
                assert!(present, "pinned snapshot {snapshot} was expired");
                assert!(!plan.expirable.contains(&snapshot), "{snapshot} {plan:?}");
                if generation < plan.generation {
                    before += 1;
                    assert!(plan.protected.contains(&snapshot), "{snapshot} {plan:?}");
                }
            }
            (_, None, _) => refused += 1,
        }
    }
    assert!(before >= 4, "{before} pins admitted before the expiry");

    // The catalog holds exactly the kept snapshots.
    let after = writer.load_table(&ident).await.unwrap();
    let kept: BTreeSet<i64> = after
        .metadata()
        .snapshots()
        .map(|s| s.snapshot_id())
        .collect();
    for s in &plan.expirable {
        assert!(!kept.contains(s), "{s} still present");
    }
    for s in &plan.protected {
        assert!(kept.contains(s), "protected {s} removed");
    }

    // A binding made before the expiry cannot pin an expired snapshot.
    let e = p
        .pin_binding(writer.as_ref(), &bindings[0], "late")
        .await
        .unwrap_err();
    assert!(has(&e, SNAPSHOT_EXPIRED), "{e}");

    // The long-held pinned snapshot is still readable, with its rows.
    assert!(!guard.is_fenced());
    let t = c.load(&ident).await.unwrap();
    let scan = t
        .scan()
        .snapshot_id(snapshots[1])
        .select_all()
        .build()
        .unwrap();
    let batches: Vec<_> = futures::TryStreamExt::try_collect(
        scan.to_arrow(iceberg::arrow::ArrowReaderOptions::builder().build())
            .await
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(batches.iter().map(|b| b.num_rows()).sum::<usize>(), 200);
    guard.release().await.unwrap();

    std::fs::write(
        lakespace_testkit::cluster::evidence_dir().join("reader-pins.json"),
        serde_json::to_string_pretty(&serde_json::json!({
            "gate": "SAFE-001: readers pin snapshots while an expiry removes snapshots",
            "readers": 32,
            "refused": refused,
            "pinned_before_expiry": before,
            "expired": plan.expirable,
            "protected": plan.protected,
            "pinned_snapshots_kept": true,
            "long_pin_rows": 200,
        }))
        .unwrap(),
    )
    .unwrap();
}
