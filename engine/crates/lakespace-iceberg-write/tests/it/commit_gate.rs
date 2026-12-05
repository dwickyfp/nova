//! The per-table commit gate in PostgreSQL (NOVA-TXN-002 §3; TX2-004/005),
//! against the catalog stack.
//!
//! - Gate rules: a valid lease excludes other transactions; an expired lease
//!   can be taken over with a new epoch, and the old epoch can no longer
//!   dispatch; an unresolved dispatch freezes the table for every transaction
//!   except its own recovery.
//! - TX2-005: a coordinator whose lease expires and is taken over while it
//!   prepares a commit is fenced before it sends anything; recovery commits
//!   the transaction exactly once.
//! - Concurrent coordinators appending to one table all commit, serialized
//!   by the gate.
//!
//! Run with `cargo test -p lakespace-iceberg-write --test it -- --ignored commit_gate::`
//! after setting up `engine/catalog-stack/`.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use iceberg::io::FileIO;
use iceberg::spec::FormatVersion;
use iceberg::table::Table;
use iceberg::{Catalog, NamespaceIdent, TableIdent, TableRequirement, TableUpdate};
use lakespace_iceberg::{StorageProfiles, catalog};
use lakespace_iceberg_write::intent::{FENCED, GATE_BUSY, GATE_FROZEN, IntentStore, TxnState};
use lakespace_iceberg_write::producer::{Change, find_txn_snapshot};
use lakespace_iceberg_write::rest::{CommitOutcome, CommitPort, RestCommitPort};
use lakespace_iceberg_write::txn::Coordinator;
use lakespace_testkit::catalog_stack::{CatalogStack, WRITER};
use lakespace_testkit::write_support::*;

const LAKE_WRITE: &str = "lake_write";
const TTL: Duration = Duration::from_secs(1);

fn has(e: &iceberg::Error, marker: &str) -> bool {
    e.to_string().contains(marker)
}

/// Delays table loads while `slow` is set (a coordinator stalled mid-commit).
struct SlowPort {
    inner: RestCommitPort,
    slow: AtomicBool,
}

#[async_trait]
impl CommitPort for SlowPort {
    async fn load(&self, ident: &TableIdent, file_io: &FileIO) -> iceberg::Result<Table> {
        if self.slow.load(Ordering::SeqCst) {
            tokio::time::sleep(TTL * 3).await;
        }
        self.inner.load(ident, file_io).await
    }
    async fn commit(
        &self,
        ident: &TableIdent,
        requirements: Vec<TableRequirement>,
        updates: Vec<TableUpdate>,
    ) -> iceberg::Result<CommitOutcome> {
        self.inner.commit(ident, requirements, updates).await
    }
}

async fn store(stack: &CatalogStack) -> IntentStore {
    IntentStore::postgres(&stack.engine_db_config())
        .await
        .unwrap()
        .with_gate_ttl(TTL)
}

async fn append(c: &Coordinator, table: &str, ids: std::ops::Range<i64>) -> iceberg::Result<()> {
    let mut txn = c.begin(table, "append").await?;
    let files = c.write_local(&txn, "a", false, vec![orders(ids)]).await?;
    let r = c
        .commit(
            &mut txn,
            Change {
                added_data: files,
                ..Default::default()
            },
        )
        .await?;
    assert_eq!(r.state, TxnState::Done);
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn gate_rules_epochs_and_freeze() {
    let stack = CatalogStack::load();
    let s = store(&stack).await;
    let table = format!("gate.rules_{}", uuid::Uuid::now_v7().simple());

    // A valid lease excludes another transaction.
    let a = s.acquire_gate(&table, "txn-a").await.unwrap();
    assert!(has(
        &s.acquire_gate(&table, "txn-b").await.unwrap_err(),
        GATE_BUSY
    ));

    // After expiry, b takes over with a newer epoch; a is fenced.
    tokio::time::sleep(TTL + Duration::from_millis(300)).await;
    let b = s.acquire_gate(&table, "txn-b").await.unwrap();
    assert!(b.epoch > a.epoch);
    assert!(has(
        &s.dispatch(&table, "txn-a", a).await.unwrap_err(),
        FENCED
    ));

    // b dispatches and "crashes": the table is frozen for c even after the
    // lease expires; b's own recovery may take the gate and resolve it.
    s.dispatch(&table, "txn-b", b).await.unwrap();
    tokio::time::sleep(TTL + Duration::from_millis(300)).await;
    assert!(has(
        &s.acquire_gate(&table, "txn-c").await.unwrap_err(),
        GATE_FROZEN
    ));
    s.release(&table, b).await.unwrap();
    assert!(has(
        &s.acquire_gate(&table, "txn-c").await.unwrap_err(),
        GATE_FROZEN
    ));
    let b2 = s.acquire_gate(&table, "txn-b").await.unwrap();
    assert!(b2.epoch > b.epoch);
    // The superseded epoch cannot resolve or dispatch.
    assert!(has(
        &s.resolve(&table, "txn-b", b).await.unwrap_err(),
        FENCED
    ));
    s.resolve(&table, "txn-b", b2).await.unwrap();
    s.release(&table, b2).await.unwrap();
    let c = s.acquire_gate(&table, "txn-c").await.unwrap();
    assert!(c.epoch > b2.epoch);
    s.release(&table, c).await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn a_stalled_coordinator_is_fenced_and_recovery_commits_once() {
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
    let port = Arc::new(SlowPort {
        inner: RestCommitPort::connect(&stack.catalog_config(WRITER))
            .await
            .unwrap(),
        slow: AtomicBool::new(false),
    });
    let profiles =
        StorageProfiles::new().with_profile(LAKE_WRITE, stack.vended_profile(WRITER, None));
    let store = store(&stack).await;
    let c = Coordinator {
        port: port.clone(),
        store: store.clone(),
        profiles: profiles.clone(),
        profile: LAKE_WRITE.into(),
    };
    let name = format!("gate_{}", uuid::Uuid::now_v7().simple());
    let ident = fresh_table(&writer, &name, FormatVersion::V3).await;
    let table = format!("{WRITE_NS}.{name}");

    // The coordinator stalls after taking the gate; a thief takes it over.
    let mut txn = c.begin(&table, "append").await.unwrap();
    let files = c
        .write_local(&txn, "a", false, vec![orders(0..1_000)])
        .await
        .unwrap();
    port.slow.store(true, Ordering::SeqCst);
    let thief = {
        let (store, table) = (store.clone(), table.clone());
        tokio::spawn(async move {
            tokio::time::sleep(TTL + Duration::from_millis(400)).await;
            let lease = store.acquire_gate(&table, "thief").await.unwrap();
            tokio::time::sleep(TTL * 2).await;
            store.release(&table, lease).await.unwrap();
        })
    };
    let err = c
        .commit(
            &mut txn,
            Change {
                added_data: files,
                ..Default::default()
            },
        )
        .await
        .unwrap_err();
    assert!(has(&err, FENCED), "{err}");
    thief.await.unwrap();
    port.slow.store(false, Ordering::SeqCst);

    // Nothing was sent: no snapshot carries the transaction, no attempt.
    let t = writer.load_table(&ident).await.unwrap();
    assert!(find_txn_snapshot(&t, &txn.intent.txn_id).is_none());
    let stored = store.get(&txn.intent.txn_id).await.unwrap();
    assert_eq!(stored.state, TxnState::Committing);
    assert!(stored.attempts.is_empty(), "{:?}", stored.attempts);

    // Recovery (a new coordinator) commits it exactly once.
    let r = c.recover(&txn.intent.txn_id).await.unwrap();
    assert_eq!(r.state, TxnState::Done);
    let t = writer.load_table(&ident).await.unwrap();
    let marked = t
        .metadata()
        .snapshots()
        .filter(|s| {
            s.summary()
                .additional_properties
                .values()
                .any(|v| v == &txn.intent.txn_id)
        })
        .count();
    assert_eq!(marked, 1, "snapshots carrying the transaction");

    // Concurrent coordinators on one table all commit, serialized.
    let c = Arc::new(Coordinator {
        port: Arc::new(
            RestCommitPort::connect(&stack.catalog_config(WRITER))
                .await
                .unwrap(),
        ),
        store: store.with_gate_ttl(Duration::from_secs(30)),
        profiles,
        profile: LAKE_WRITE.into(),
    });
    let mut tasks = Vec::new();
    for i in 1..=4_i64 {
        let (c, table) = (c.clone(), table.clone());
        tasks.push(tokio::spawn(async move {
            append(&c, &table, i * 1_000..(i + 1) * 1_000).await
        }));
    }
    for t in tasks {
        t.await.unwrap().unwrap();
    }
    let rows = lakespace_rows_vended(&c, &table).await;
    assert_eq!(rows, 5_000);
}

/// Live row count of `table` through the coordinator's vended credential.
async fn lakespace_rows_vended(c: &Coordinator, table: &str) -> usize {
    let t = c.load(&parse(table)).await.unwrap();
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

fn parse(table: &str) -> TableIdent {
    lakespace_iceberg_write::txn::parse_ident(table).unwrap()
}
