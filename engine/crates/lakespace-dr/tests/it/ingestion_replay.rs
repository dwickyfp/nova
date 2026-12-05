//! DR-004 / ING-002. A single replayable partition delivers immutable order
//! ranges to the PG-backed append coordinator. Only the source cursor is a
//! fixture. The write intent, request key, snapshot, dump and restore are real.

use std::ops::Range;
use std::sync::Arc;
use std::time::Duration;

use futures::TryStreamExt;
use iceberg::spec::FormatVersion;
use iceberg::{Catalog, NamespaceIdent, TableIdent};
use lakespace_dr::{Scope, Stack};
use lakespace_iceberg::{StorageProfiles, catalog};
use lakespace_iceberg_write::intent::{IntentStore, TxnState};
use lakespace_iceberg_write::producer::{Change, find_txn_snapshot};
use lakespace_iceberg_write::rest::{CommitPort, Fault, FaultyPort, RestCommitPort};
use lakespace_iceberg_write::txn::{Begun, CommitReport, Coordinator};
use lakespace_testkit::canonical;
use lakespace_testkit::catalog_stack::{CatalogStack, WRITER};
use lakespace_testkit::write_support::{WRITE_NS, fresh_table, orders};
use tokio_postgres::{Client, NoTls};

// Source v1 emits one order per offset. Each run owns one partition and sink.
const FIRST_END: i64 = 3;
const LAST_END: i64 = 8;

async fn source(config: &str, schema: &str, initialize: bool) -> Client {
    let (pg, connection) = tokio_postgres::connect(config, NoTls).await.unwrap();
    tokio::spawn(connection);
    if initialize {
        pg.batch_execute(&format!(
            "CREATE SCHEMA {schema};
             CREATE TABLE {schema}.cursor (next_offset bigint NOT NULL, snapshot_id bigint);
             INSERT INTO {schema}.cursor VALUES (0, NULL)"
        ))
        .await
        .unwrap();
    }
    pg.batch_execute(&format!("SET search_path TO {schema}"))
        .await
        .unwrap();
    pg
}

async fn cursor(pg: &Client) -> (i64, Option<i64>) {
    let row = pg
        .query_one("SELECT next_offset, snapshot_id FROM cursor", &[])
        .await
        .unwrap();
    (row.get(0), row.get(1))
}

async fn acknowledge(pg: &Client, range: Range<i64>, report: &CommitReport) {
    assert_eq!(report.state, TxnState::Done);
    let snapshot = report.snapshot_id.expect("published sink snapshot");
    let advanced = pg
        .execute(
            "UPDATE cursor SET next_offset=$2, snapshot_id=$3 WHERE next_offset=$1",
            &[&range.start, &range.end, &snapshot],
        )
        .await
        .unwrap();
    assert_eq!(advanced, 1);
}

async fn coordinator(stack: &CatalogStack, config: &str, port: Arc<dyn CommitPort>) -> Coordinator {
    let profile = "lake_write";
    Coordinator {
        port,
        store: IntentStore::postgres(config)
            .await
            .unwrap()
            .with_gate_ttl(Duration::from_secs(1)),
        profiles: StorageProfiles::new().with_profile(profile, stack.vended_profile(WRITER, None)),
        profile: profile.into(),
    }
}

async fn deliver(c: &Coordinator, table: &str, range: Range<i64>) -> CommitReport {
    let key = format!("{table}/orders-v1/{}-{}", range.start, range.end);
    match c.begin_idempotent(table, "append", &key).await.unwrap() {
        Begun::Existing(intent) => c.recover(&intent.txn_id).await.unwrap(),
        Begun::New(mut txn) => {
            let files = c
                .write_local(&txn, "orders", false, vec![orders(range)])
                .await
                .unwrap();
            c.commit(
                &mut txn,
                Change {
                    added_data: files,
                    ..Default::default()
                },
            )
            .await
            .unwrap()
        }
    }
}

async fn assert_rows(c: &Coordinator, sink: &TableIdent, end: i64) {
    let table = c.load(sink).await.unwrap();
    let batches = table
        .scan()
        .select_all()
        .build()
        .unwrap()
        .to_arrow(iceberg::arrow::ArrowReaderOptions::builder().build())
        .await
        .unwrap()
        .try_collect::<Vec<_>>()
        .await
        .unwrap();
    assert_eq!(
        canonical::rows(&batches),
        canonical::rows(&[orders(0..end)])
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the disposable catalog stack (engine/catalog-stack)"]
async fn interrupted_ingestion_replays_from_the_restored_cursor() {
    for fault in [Fault::HangBeforeSend, Fault::LandThenHang] {
        replay(fault).await;
    }
}

async fn replay(fault: Fault) {
    let stack = CatalogStack::load();
    let dr = Stack::load(&CatalogStack::dir(), None).await.unwrap();
    let run = uuid::Uuid::now_v7().simple().to_string();
    let name = format!("ingest_{run}");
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
    let sink = fresh_table(&writer, &name, FormatVersion::V2).await;
    let table = sink.to_string();
    let pg = source(&stack.engine_db_owner_config(), &name, true).await;
    let port = Arc::new(FaultyPort::new(
        RestCommitPort::connect(&stack.catalog_config(WRITER))
            .await
            .unwrap(),
    ));
    let c = coordinator(&stack, &stack.engine_db_config(), port.clone()).await;
    let first = deliver(&c, &table, 0..FIRST_END).await;
    acknowledge(&pg, 0..FIRST_END, &first).await;

    // Drop the in-flight delivery only after the port reached the requested
    // fault. A slow catalog must not turn a before-send case into a false pass.
    let (offset, _) = cursor(&pg).await;
    assert_eq!(offset, FIRST_END);
    port.calls.lock().unwrap().clear();
    port.script([Some(fault)]);
    tokio::select! {
        report = deliver(&c, &table, offset..LAST_END) => panic!("fault returned: {report:?}"),
        result = tokio::time::timeout(Duration::from_secs(60), async {
            while port.calls.lock().unwrap().is_empty() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }) => result.expect("delivery did not reach the fault"),
    }
    let landed = fault == Fault::LandThenHang;
    assert_rows(&c, &sink, if landed { LAST_END } else { FIRST_END }).await;
    let scope = Scope {
        namespaces: vec![],
        tables: vec![table.clone()],
    };
    let dir = std::env::temp_dir().join(&name);
    let manifest = lakespace_dr::checkpoint(&dr, &scope, &dir).await.unwrap();
    assert_eq!(manifest["status"], "UNRESOLVED", "{manifest:#}");
    let interrupted = manifest["unresolved_operations"][0]["txn_id"]
        .as_str()
        .unwrap();
    let restored = lakespace_dr::restore(&dr, &dir, &run).await.unwrap();
    assert_eq!(restored["status"], "SAFE_HOLD", "{restored:#}");
    assert_eq!(restored["blocked_tables"], serde_json::json!([table]));
    let scratch_db = lakespace_dr::restore::targets(&run).unwrap().0;
    assert_eq!(restored["databases"]["engine"], scratch_db.as_str());
    // Polaris still serves the isolated sink. Verify its metadata is exactly
    // what the scratch catalog contains before the only surviving writer resumes.
    assert!(
        restored["checks"]
            .as_array()
            .unwrap()
            .iter()
            .all(|check| check["ok"] == true),
        "{restored:#}"
    );
    assert_eq!(
        manifest["catalog"]["tables"][0]["metadata_location"],
        writer
            .load_table(&sink)
            .await
            .unwrap()
            .metadata_location_result()
            .unwrap()
    );
    {
        let pg = source(
            &format!("{} dbname={scratch_db}", stack.engine_db_owner_config()),
            &name,
            false,
        )
        .await;
        let restored_port = Arc::new(FaultyPort::new(
            RestCommitPort::connect(&stack.catalog_config(WRITER))
                .await
                .unwrap(),
        ));
        let resumed = coordinator(
            &stack,
            &format!("{} dbname={scratch_db}", stack.engine_db_config()),
            restored_port.clone(),
        )
        .await;
        assert_eq!(cursor(&pg).await, (FIRST_END, first.snapshot_id));
        let pending = resumed.store.get(interrupted).await.unwrap();
        assert_eq!(pending.state, TxnState::Committing);
        let at_crash = resumed.load(&sink).await.unwrap();
        assert_eq!(find_txn_snapshot(&at_crash, interrupted).is_some(), landed);
        assert_eq!(
            find_txn_snapshot(&at_crash, &first.txn_id),
            first.snapshot_id
        );

        // Redelivery reads the restored cursor. Repeat once more before the
        // source acknowledges, as if the successful reply was lost.
        let remaining = cursor(&pg).await.0..LAST_END;
        let recovered = deliver(&resumed, &table, remaining.clone()).await;
        assert_eq!(recovered.txn_id, interrupted);
        let duplicate = deliver(&resumed, &table, remaining.clone()).await;
        assert_eq!(duplicate.txn_id, recovered.txn_id);
        assert_eq!(duplicate.snapshot_id, recovered.snapshot_id);
        assert_eq!(
            restored_port.calls.lock().unwrap().len(),
            usize::from(!landed)
        );
        let committed = resumed.load(&sink).await.unwrap();
        assert_eq!(committed.metadata().snapshots().count(), 2);
        assert_eq!(
            find_txn_snapshot(&committed, interrupted),
            recovered.snapshot_id
        );
        assert_rows(&resumed, &sink, LAST_END).await;
        acknowledge(&pg, remaining, &duplicate).await;
        assert_eq!(
            cursor(&pg).await,
            (LAST_END, committed.metadata().current_snapshot_id())
        );
    }
    assert_eq!(cursor(&pg).await, (FIRST_END, first.snapshot_id));
    lakespace_dr::discard(&dr, &run).await.unwrap();
    // Retire the original fixture intent through its owner. The replay has
    // already published the transaction marker, so this cannot send a write.
    port.calls.lock().unwrap().clear();
    let cleaned = c.recover(interrupted).await.unwrap();
    assert_eq!(cleaned.state, TxnState::Done);
    assert!(port.calls.lock().unwrap().is_empty());
    pg.batch_execute(&format!("DROP SCHEMA {name} CASCADE"))
        .await
        .unwrap();
    writer.drop_table(&sink).await.unwrap();
    std::fs::remove_dir_all(dir).unwrap();
}
