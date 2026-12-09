//! The PostgreSQL intent store (`lakespace_engine.write_intents`) against the
//! catalog stack's database, as the engine's data-only login.
//!
//! Every update is a compare-and-swap: a stale copy can neither overwrite a
//! newer intent nor re-create one; concurrent updaters lose no update; the
//! engine login cannot change the schema or the migration ledger.
//!
//! Run with `cargo test -p lakespace-iceberg-write --test it -- --ignored intent_pg::`
//! after setting up `engine/catalog-stack/`.

use std::sync::Arc;

use lakespace_iceberg_write::intent::{Intent, IntentStore, STALE_INTENT, TxnState};
use lakespace_testkit::catalog_stack::CatalogStack;

fn intent(txn_id: &str) -> Intent {
    Intent {
        table_uuid: None,
        txn_id: txn_id.into(),
        table: "writes.pg_store".into(),
        operation: "append".into(),
        state: TxnState::Open,
        base_snapshot_id: None,
        base_schema_id: 0,
        write_prefix: format!("s3://lake/warehouse/writes/pg_store/data/lakespace-txn-{txn_id}"),
        data_files: vec![],
        delete_files: vec![],
        change_json: None,
        attempts: vec![],
        committed_snapshot_id: None,
        history: vec![],
        version: 0,
    }
}

fn is_stale(e: &iceberg::Error) -> bool {
    e.to_string().contains(STALE_INTENT)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn intents_are_compare_and_swap_in_postgres() {
    let stack = CatalogStack::load();
    let store = IntentStore::postgres(&stack.engine_db_config())
        .await
        .unwrap();
    let id = uuid::Uuid::now_v7().to_string();

    // Create, read back, list.
    let mut a = intent(&id);
    store.put(&mut a).await.unwrap();
    assert_eq!(a.version, 1);
    assert_eq!(store.get(&id).await.unwrap(), a);
    assert!(store.all().await.unwrap().contains_key(&id));

    // A second create of the same transaction is refused.
    let mut again = intent(&id);
    assert!(is_stale(&store.put(&mut again).await.unwrap_err()));

    // Two copies at version 1: the first update wins, the stale one is refused.
    let mut b = store.get(&id).await.unwrap();
    a.transition(TxnState::Committing, "file set fixed");
    store.put(&mut a).await.unwrap();
    b.transition(TxnState::Aborted, "stale coordinator");
    let err = store.put(&mut b).await.unwrap_err();
    assert!(is_stale(&err), "{err}");
    assert_eq!(b.version, 1, "a refused put leaves the copy's version");
    let stored = store.get(&id).await.unwrap();
    assert_eq!(stored.state, TxnState::Committing);
    assert_eq!(stored.version, 2);

    // Concurrent read-modify-write: every update lands exactly once.
    let store = Arc::new(store);
    let mut tasks = Vec::new();
    for n in 0..16 {
        let (store, id) = (store.clone(), id.clone());
        tasks.push(tokio::spawn(async move {
            let mut retries = 0;
            loop {
                let mut i = store.get(&id).await.unwrap();
                i.history.push(format!("writer {n}"));
                match store.put(&mut i).await {
                    Ok(()) => return retries,
                    Err(e) if is_stale(&e) => retries += 1,
                    Err(e) => panic!("{e}"),
                }
            }
        }));
    }
    let mut retries = 0;
    for t in tasks {
        retries += t.await.unwrap();
    }
    let done = store.get(&id).await.unwrap();
    assert_eq!(done.version, 2 + 16);
    for n in 0..16 {
        let line = format!("writer {n}");
        assert_eq!(
            done.history.iter().filter(|h| **h == line).count(),
            1,
            "{line}"
        );
    }
    println!("16 concurrent updates, {retries} stale retries");

    // The engine login has data privileges only.
    let (client, conn) = tokio_postgres::connect(&stack.engine_db_config(), tokio_postgres::NoTls)
        .await
        .unwrap();
    tokio::spawn(conn);
    for sql in [
        "CREATE TABLE lakespace_engine.not_allowed (a int)",
        "ALTER TABLE lakespace_engine.write_intents ADD COLUMN x int",
        "DROP TABLE lakespace_engine.write_intents",
        "DELETE FROM lakespace_engine.schema_migrations",
        "CREATE SCHEMA not_allowed",
    ] {
        assert!(client.batch_execute(sql).await.is_err(), "allowed: {sql}");
    }
    let applied: i64 = client
        .query_one(
            "SELECT count(*) FROM lakespace_engine.write_intents WHERE txn_id = $1",
            &[&id],
        )
        .await
        .unwrap()
        .get(0);
    assert_eq!(applied, 1);
}

/// The engine database ends the store's connection (a restart, or a reset
/// of every connection): later calls reconnect. Before, a closed connection
/// failed every later call until the process restarted.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn the_store_reconnects_after_the_database_ends_its_connection() {
    let stack = CatalogStack::load();
    let tag = format!("lakespace_reconnect_{}", uuid::Uuid::now_v7().simple());
    let store = IntentStore::postgres(&format!(
        "{} application_name={tag}",
        stack.engine_db_config()
    ))
    .await
    .unwrap();
    let id = uuid::Uuid::now_v7().to_string();
    let mut a = intent(&id);
    store.put(&mut a).await.unwrap();

    let (killer, connection) =
        tokio_postgres::connect(&stack.engine_db_config(), tokio_postgres::NoTls)
            .await
            .unwrap();
    tokio::spawn(connection);
    for round in 0..2 {
        let ended: i64 = killer
            .query_one(
                "SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity
                 WHERE application_name = $1 AND pid <> pg_backend_pid()",
                &[&tag],
            )
            .await
            .unwrap()
            .get(0);
        assert_eq!(ended, 1, "round {round}");
        let mut back = None;
        for _ in 0..100 {
            if let Ok(found) = store.get(&id).await {
                back = Some(found);
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
        assert_eq!(
            back.as_ref(),
            Some(&a),
            "round {round}: the store did not reconnect"
        );
    }
    // An update after the reconnect lands once.
    a.transition(TxnState::Aborted, "after a reconnect");
    store.put(&mut a).await.unwrap();
    assert_eq!(store.get(&id).await.unwrap().state, TxnState::Aborted);
}
