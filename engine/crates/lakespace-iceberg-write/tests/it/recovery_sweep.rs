//! M2 recovery and request idempotency against the catalog stack (PostgreSQL
//! intent store and commit gate).
//!
//! - The recovery sweep resumes what crashed coordinators left: a commit that
//!   landed but was never acknowledged, and one that was never sent, each
//!   commit exactly once; an idle OPEN transaction is aborted, and its
//!   coordinator, still holding the old copy, can no longer commit it.
//! - A request retried with the same idempotency key maps to the one
//!   transaction its first attempt began, including under concurrent first
//!   attempts; reusing a key for a different request is refused.
//! - A table frozen by a dispatch whose transaction is already terminal is
//!   unfrozen by the sweep.
//!
//! Run with `cargo test -p lakespace-iceberg-write --test it -- --ignored recovery_sweep::`
//! after setting up `engine/catalog-stack/`.

use std::sync::Arc;
use std::time::Duration;

use iceberg::spec::FormatVersion;
use iceberg::{Catalog, NamespaceIdent, TableIdent};
use lakespace_iceberg::{StorageProfiles, catalog};
use lakespace_iceberg_write::intent::{GATE_FROZEN, IntentStore, STALE_INTENT, TxnState};
use lakespace_iceberg_write::producer::{Change, find_txn_snapshot};
use lakespace_iceberg_write::rest::{Fault, FaultyPort, RestCommitPort};
use lakespace_iceberg_write::txn::{Begun, Coordinator, Txn};
use lakespace_testkit::catalog_stack::{CatalogStack, WRITER};
use lakespace_testkit::write_support::*;

const LAKE_WRITE: &str = "lake_write";
const TTL: Duration = Duration::from_secs(1);

async fn table(
    writer: &Arc<iceberg_catalog_rest::RestCatalog>,
    prefix: &str,
) -> (TableIdent, String) {
    let name = format!("{prefix}_{}", uuid::Uuid::now_v7().simple());
    let ident = fresh_table(writer, &name, FormatVersion::V3).await;
    (ident, format!("{WRITE_NS}.{name}"))
}

async fn written(c: &Coordinator, table: &str, ids: std::ops::Range<i64>) -> (Txn, Change) {
    let txn = c.begin(table, "append").await.unwrap();
    let files = c
        .write_local(&txn, "a", false, vec![orders(ids)])
        .await
        .unwrap();
    (
        txn,
        Change {
            added_data: files,
            ..Default::default()
        },
    )
}

async fn rows(c: &Coordinator, ident: &TableIdent) -> usize {
    let t = c.load(ident).await.unwrap();
    let scan = t.scan().select_all().build().unwrap();
    let batches: Vec<_> = futures::TryStreamExt::try_collect(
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
async fn the_sweep_recovers_crashes_and_idempotency_keys_map_retries() {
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
        .unwrap()
        .with_gate_ttl(TTL);
    let profiles =
        StorageProfiles::new().with_profile(LAKE_WRITE, stack.vended_profile(WRITER, None));
    let faulty = Arc::new(FaultyPort::new(
        RestCommitPort::connect(&stack.catalog_config(WRITER))
            .await
            .unwrap(),
    ));
    let crashing = Coordinator {
        port: faulty.clone(),
        store: store.clone(),
        profiles: profiles.clone(),
        profile: LAKE_WRITE.into(),
    };
    let c = Arc::new(Coordinator {
        port: Arc::new(
            RestCommitPort::connect(&stack.catalog_config(WRITER))
                .await
                .unwrap(),
        ),
        store: store.clone(),
        profiles,
        profile: LAKE_WRITE.into(),
    });

    // Two coordinators crash mid-commit (one table each: an unresolved
    // dispatch freezes its table until recovery).
    let mut crashed = Vec::new();
    for (fault, prefix) in [
        (Fault::LandThenHang, "sweep_land"),
        (Fault::HangBeforeSend, "sweep_drop"),
    ] {
        let (ident, name) = table(&writer, prefix).await;
        let (mut txn, change) = written(&crashing, &name, 0..100).await;
        faulty.script([Some(fault)]);
        let hung =
            tokio::time::timeout(Duration::from_secs(3), crashing.commit(&mut txn, change)).await;
        assert!(hung.is_err(), "{fault:?}: the coordinator should have hung");
        assert_eq!(
            store.get(&txn.intent.txn_id).await.unwrap().state,
            TxnState::Committing
        );
        crashed.push((fault, ident, txn.intent.txn_id.clone()));
    }
    // A third coordinator wrote files and went quiet while OPEN.
    let (open_ident, open_name) = table(&writer, "sweep_open").await;
    let (mut stale, stale_change) = written(&crashing, &open_name, 0..50).await;

    tokio::time::sleep(TTL + Duration::from_millis(300)).await;
    let swept = c
        .recover_unfinished(Duration::ZERO, Duration::from_millis(500))
        .await
        .unwrap();
    for (fault, ident, txn_id) in &crashed {
        let r = swept
            .iter()
            .find(|r| &r.txn_id == txn_id)
            .unwrap_or_else(|| panic!("{fault:?} not swept"));
        let report = r.outcome.as_ref().unwrap();
        assert_eq!(report.state, TxnState::Done, "{fault:?}: {report:?}");
        let attempts = if *fault == Fault::LandThenHang { 1 } else { 2 };
        assert_eq!(report.attempts.len(), attempts, "{fault:?}: {report:?}");
        let t = c.load(ident).await.unwrap();
        let marked = t
            .metadata()
            .snapshots()
            .filter(|s| {
                s.summary()
                    .additional_properties
                    .values()
                    .any(|v| v == txn_id)
            })
            .count();
        assert_eq!(marked, 1, "{fault:?}: snapshots carrying the transaction");
        assert_eq!(rows(&c, ident).await, 100);
    }
    let open = swept
        .iter()
        .find(|r| r.txn_id == stale.intent.txn_id)
        .expect("the OPEN transaction was swept");
    assert_eq!(open.found, TxnState::Open);
    assert_eq!(open.outcome.as_ref().unwrap().state, TxnState::Aborted);
    // Its coordinator wakes up with the old copy: fenced by compare-and-swap.
    let e = crashing.commit(&mut stale, stale_change).await.unwrap_err();
    assert!(e.to_string().contains(STALE_INTENT), "{e}");
    let t = c.load(&open_ident).await.unwrap();
    assert!(find_txn_snapshot(&t, &stale.intent.txn_id).is_none());
    assert_eq!(rows(&c, &open_ident).await, 0);
    // A second sweep finds nothing of these left.
    let again = c
        .recover_unfinished(Duration::ZERO, Duration::from_millis(500))
        .await
        .unwrap();
    assert!(again.iter().all(
        |r| r.txn_id != stale.intent.txn_id && crashed.iter().all(|(_, _, id)| id != &r.txn_id)
    ));

    // An acknowledged refresh can be observed again without rewriting the
    // result. A new occurrence cannot overwrite a target that advanced.
    let (refresh_ident, refresh_name) = table(&writer, "refresh").await;
    let target = c.load(&refresh_ident).await.unwrap();
    let expected = lakespace_iceberg_write::producer::RefreshBase {
        table_uuid: target.metadata().uuid().to_string(),
        schema_id: target.metadata().current_schema_id(),
        snapshot_id: target.metadata().current_snapshot_id(),
    };
    let occurrence = uuid::Uuid::now_v7();
    let first = lakespace_iceberg_write::actions::refresh_overwrite(
        &c,
        &refresh_name,
        expected.clone(),
        occurrence,
        futures::stream::iter([Ok(orders(1..3)), Ok(orders(3..5))]),
    )
    .await
    .unwrap();
    let observed = lakespace_iceberg_write::actions::refresh_overwrite(
        &c,
        &refresh_name,
        expected.clone(),
        occurrence,
        futures::stream::empty(),
    )
    .await
    .unwrap();
    assert_eq!(first.txn_id, observed.txn_id);
    assert_eq!(first.snapshot_id, observed.snapshot_id);
    assert_eq!(observed.state, TxnState::Done);
    assert!(
        lakespace_iceberg_write::actions::refresh_overwrite(
            &c,
            &refresh_name,
            expected,
            uuid::Uuid::now_v7(),
            futures::stream::iter([Ok(orders(20..22))])
        )
        .await
        .is_err()
    );
    assert_eq!(rows(&c, &refresh_ident).await, 4);

    let current = lakespace_iceberg_write::producer::RefreshBase {
        table_uuid: target.metadata().uuid().to_string(),
        schema_id: target.metadata().current_schema_id(),
        snapshot_id: first.snapshot_id,
    };
    let missed = uuid::Uuid::now_v7();
    let stopped = lakespace_iceberg_write::actions::reconcile_refresh(
        &c,
        &refresh_name,
        &current.table_uuid,
        missed,
    )
    .await
    .unwrap();
    assert_eq!(stopped.state, TxnState::Aborted);
    let late = lakespace_iceberg_write::actions::refresh_overwrite(
        &c,
        &refresh_name,
        current.clone(),
        missed,
        futures::stream::iter([Ok(orders(10..12))]),
    )
    .await
    .unwrap();
    assert_eq!(late.txn_id, stopped.txn_id);
    assert_eq!(late.state, TxnState::Aborted);
    let partial = uuid::Uuid::now_v7();
    let source = futures::stream::iter([
        Ok(orders(5..8)),
        Err(iceberg::Error::new(
            iceberg::ErrorKind::Unexpected,
            "source unavailable",
        )),
    ]);
    assert!(
        lakespace_iceberg_write::actions::refresh_overwrite(
            &c,
            &refresh_name,
            current.clone(),
            partial,
            source
        )
        .await
        .is_err()
    );
    let discarded = lakespace_iceberg_write::actions::reconcile_refresh(
        &c,
        &refresh_name,
        &current.table_uuid,
        partial,
    )
    .await
    .unwrap();
    assert_eq!(discarded.state, TxnState::Aborted);
    assert_eq!(
        c.load(&refresh_ident)
            .await
            .unwrap()
            .metadata()
            .current_snapshot_id(),
        first.snapshot_id
    );
    assert_eq!(rows(&c, &refresh_ident).await, 4);

    // Request idempotency: 8 concurrent first attempts of one request.
    let (ident, name) = table(&writer, "idem").await;
    let key = format!("req-{}", uuid::Uuid::now_v7());
    let attempts: Vec<_> = (0..8)
        .map(|_| {
            let (c, name, key) = (c.clone(), name.clone(), key.clone());
            tokio::spawn(async move { c.begin_idempotent(&name, "append", &key).await.unwrap() })
        })
        .collect();
    let mut new = Vec::new();
    let mut existing = Vec::new();
    for a in attempts {
        match a.await.unwrap() {
            Begun::New(txn) => new.push(txn),
            Begun::Existing(intent) => existing.push(intent),
        }
    }
    assert_eq!(new.len(), 1, "exactly one attempt begins the transaction");
    let mut txn = new.pop().unwrap();
    let id = txn.intent.txn_id.clone();
    assert!(existing.iter().all(|i| i.txn_id == id));
    let files = c
        .write_local(&txn, "a", false, vec![orders(0..10)])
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
    // A retry after the commit sees the committed transaction.
    match c.begin_idempotent(&name, "append", &key).await.unwrap() {
        Begun::Existing(i) => {
            assert_eq!(i.txn_id, id);
            assert_eq!(i.state, TxnState::Done);
            assert_eq!(i.committed_snapshot_id, r.snapshot_id);
        }
        Begun::New(_) => panic!("a retry began a second transaction"),
    }
    assert_eq!(rows(&c, &ident).await, 10);
    let e = c
        .begin_idempotent(&name, "overwrite", &key)
        .await
        .unwrap_err();
    assert!(e.to_string().contains("idempotency key reused"), "{e}");

    // A coordinator dispatched for a transaction that is already DONE and
    // died before resolving: the table is frozen until the sweep sees the
    // transaction is terminal.
    let lease = store.acquire_gate(&name, &id).await.unwrap();
    store.dispatch(&name, &id, lease).await.unwrap();
    tokio::time::sleep(TTL + Duration::from_millis(300)).await;
    let e = store.acquire_gate(&name, "other").await.unwrap_err();
    assert!(e.to_string().contains(GATE_FROZEN), "{e}");
    c.recover_unfinished(Duration::ZERO, Duration::from_millis(500))
        .await
        .unwrap();
    let other = store.acquire_gate(&name, "other").await.unwrap();
    store.release(&name, other).await.unwrap();

    std::fs::write(
        lakespace_testkit::cluster::evidence_dir().join("recovery-sweep.json"),
        serde_json::to_string_pretty(&serde_json::json!({
            "gate": "M2 recovery sweep and request idempotency",
            "swept": swept.iter().filter(|r| r.txn_id == stale.intent.txn_id
                || crashed.iter().any(|(_, _, id)| id == &r.txn_id)).collect::<Vec<_>>(),
            "concurrent_first_attempts": 8,
            "transactions_begun": 1,
        }))
        .unwrap(),
    )
    .unwrap();
}
