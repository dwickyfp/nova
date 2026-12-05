//! Consuming DML's crash cases (`consume.rs`; NOVA-CDC-003): a statement
//! that stops at any point leaves a batch the next statement on the stream
//! resolves from its sink transaction, with no lost and no duplicate
//! effect.
//!
//! - after the sink commit, before the offset moved: the batch is
//!   completed, the offset moves once, and the next statement, which read
//!   the old offset, must read again;
//! - after the rows were written, before the commit: while the lease runs
//!   the stream stays held; after it the transaction is aborted, the batch
//!   released and the offset unchanged;
//! - after the claim, before a transaction was recorded: released once its
//!   lease runs out.
//!
//! The object catalog is a scratch schema (as in `objects::`); the sink is a
//! real Iceberg table written through the transaction coordinator.
//!
//! Run with `cargo test -p lakespace-gateway --test it -- --ignored consume::`
//! after setting up `engine/catalog-stack/`.

use std::sync::Arc;
use std::time::Duration;

use ::iceberg::Catalog;
use ::iceberg::spec::FormatVersion;
use lakespace_gateway::consume::{self, MARKER};
use lakespace_gateway::objects::{BatchClaim, BatchState, ObjectCatalog, StreamBatch};
use lakespace_iceberg::{StorageProfiles, catalog};
use lakespace_iceberg_write::intent::{IntentStore, TxnState};
use lakespace_iceberg_write::producer::Change;
use lakespace_iceberg_write::rest::RestCommitPort;
use lakespace_iceberg_write::txn::Coordinator;
use lakespace_sql::error::ErrorCode;
use lakespace_testkit::catalog_stack::{CatalogStack, WRITER};
use lakespace_testkit::write_support::{WRITE_NS, fresh_table, orders};

use crate::objects::{app, stream, table, with_schema};

const LAKE_WRITE: &str = "lake_write";
const HOUR: Duration = Duration::from_secs(3600);

async fn coordinator(stack: &CatalogStack) -> Coordinator {
    Coordinator {
        port: Arc::new(
            RestCommitPort::connect(&stack.catalog_config(WRITER))
                .await
                .unwrap(),
        ),
        store: IntentStore::postgres(&stack.engine_db_config())
            .await
            .unwrap(),
        profiles: StorageProfiles::new()
            .with_profile(LAKE_WRITE, stack.vended_profile(WRITER, None)),
        profile: LAKE_WRITE.into(),
    }
}

/// A fresh sink table; its name and Iceberg table UUID.
async fn sink(stack: &CatalogStack) -> (String, String) {
    let writer = catalog::connect(&stack.catalog_config(WRITER))
        .await
        .unwrap();
    let ns = ::iceberg::NamespaceIdent::new(WRITE_NS.into());
    if !writer.namespace_exists(&ns).await.unwrap() {
        writer
            .create_namespace(&ns, Default::default())
            .await
            .unwrap();
    }
    let name = format!("consume_{}", uuid::Uuid::now_v7().simple());
    let ident = fresh_table(&writer, &name, FormatVersion::V3).await;
    let t = writer.load_table(&ident).await.unwrap();
    (
        format!("{WRITE_NS}.{name}"),
        t.metadata().uuid().to_string(),
    )
}

async fn snapshots(c: &Coordinator, table: &str) -> Vec<::iceberg::spec::SnapshotRef> {
    let t = c
        .load(&lakespace_iceberg_write::txn::parse_ident(table).unwrap())
        .await
        .unwrap();
    t.metadata().snapshots().cloned().collect()
}

/// What a consuming statement does up to its commit: begins the sink
/// transaction, records it on `batches` and writes rows `ids`.
async fn write(
    c: &Coordinator,
    objects: &ObjectCatalog,
    table: &str,
    batches: &[StreamBatch],
    ids: std::ops::Range<i64>,
) -> (lakespace_iceberg_write::txn::Txn, Change) {
    let txn = c.begin(table, "append").await.unwrap();
    let batch_ids: Vec<String> = batches.iter().map(|b| b.batch_id.clone()).collect();
    assert!(
        objects
            .record_sink_txn(&batch_ids, &txn.intent.txn_id)
            .await
            .unwrap()
    );
    let files = c
        .write_local(&txn, "a", false, vec![orders(ids)])
        .await
        .unwrap();
    let mut change = Change {
        added_data: files,
        ..Default::default()
    };
    let (k, v) = consume::marker(batches);
    change.summary.insert(k, v);
    (txn, change)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn a_crash_after_the_sink_commit_moves_the_offset_once() {
    with_schema(|stack, schema| async move {
        let objects = app(&stack, &schema).await;
        let c = coordinator(&stack).await;
        let (sink_name, sink_uuid) = sink(&stack).await;
        let src = objects.create(&table("orders")).await.unwrap();
        let feed = objects
            .create(&stream("feed", &src, Some(10)))
            .await
            .unwrap();
        let claim = |revision, end| BatchClaim {
            stream_id: feed.id.clone(),
            revision,
            start: Some(10),
            end: Some(end),
        };

        let batches = consume::claim(&objects, &c, &[claim(1, 12)], &sink_uuid, HOUR)
            .await
            .unwrap();
        let (mut txn, change) = write(&c, &objects, &sink_name, &batches, 0..3).await;
        let report = c.commit(&mut txn, change).await.unwrap();
        assert_eq!(report.state, TxnState::Done);
        // The process stops here: the offset has not moved.
        let s = objects.stream(&feed.id).await.unwrap().unwrap();
        assert_eq!((s.offset_snapshot_id, s.revision), (Some(10), 1));
        let committed = snapshots(&c, &sink_name).await;
        assert_eq!(committed.len(), 1);
        assert_eq!(
            committed[0].summary().additional_properties.get(MARKER),
            Some(&batches[0].batch_id)
        );

        // The next statement read the stream at the old offset: claiming
        // resolves the batch (the write committed, so the offset moves to
        // its end) and then refuses the stale read.
        let e = consume::claim(&objects, &c, &[claim(1, 13)], &sink_uuid, HOUR)
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::CatalogConflict, "{e}");
        let s = objects.stream(&feed.id).await.unwrap().unwrap();
        assert_eq!((s.offset_snapshot_id, s.revision), (Some(12), 2));
        assert_eq!(
            objects
                .stream_batch(&batches[0].batch_id)
                .await
                .unwrap()
                .unwrap()
                .state,
            BatchState::Done
        );
        // Read again, it claims the range after the moved offset; the
        // committed rows were written once.
        let next = consume::claim(
            &objects,
            &c,
            &[BatchClaim {
                start: Some(12),
                ..claim(2, 13)
            }],
            &sink_uuid,
            HOUR,
        )
        .await
        .unwrap();
        assert_eq!(next[0].start_snapshot_id, Some(12));
        assert_eq!(snapshots(&c, &sink_name).await.len(), 1);
    })
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn a_crash_before_the_sink_commit_moves_nothing() {
    with_schema(|stack, schema| async move {
        let objects = app(&stack, &schema).await;
        let c = coordinator(&stack).await;
        let (sink_name, sink_uuid) = sink(&stack).await;
        let src = objects.create(&table("orders")).await.unwrap();
        let feed = objects
            .create(&stream("feed", &src, Some(10)))
            .await
            .unwrap();
        let claim = BatchClaim {
            stream_id: feed.id.clone(),
            revision: 1,
            start: Some(10),
            end: Some(12),
        };

        // Rows written, the process stops before its commit. While its
        // lease runs, the stream stays held.
        let held = consume::claim(&objects, &c, std::slice::from_ref(&claim), &sink_uuid, HOUR)
            .await
            .unwrap();
        let (txn, _) = write(&c, &objects, &sink_name, &held, 0..3).await;
        let e = consume::claim(&objects, &c, std::slice::from_ref(&claim), &sink_uuid, HOUR)
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::CatalogConflict, "{e}");
        assert!(e.message.contains("another statement"), "{e}");
        drop(txn);

        // Once its lease has run out the open transaction is aborted and
        // the batch released; the next claim takes the same range.
        let expired = objects
            .create(&stream("feed_expired", &src, Some(10)))
            .await
            .unwrap();
        let claim2 = BatchClaim {
            stream_id: expired.id.clone(),
            ..claim.clone()
        };
        let lapsed = consume::claim(
            &objects,
            &c,
            std::slice::from_ref(&claim2),
            &sink_uuid,
            Duration::ZERO,
        )
        .await
        .unwrap();
        let (mut stale, change) = write(&c, &objects, &sink_name, &lapsed, 3..6).await;
        let again = consume::claim(
            &objects,
            &c,
            std::slice::from_ref(&claim2),
            &sink_uuid,
            HOUR,
        )
        .await
        .unwrap();
        assert_eq!(again[0].start_snapshot_id, Some(10));
        assert_ne!(again[0].batch_id, lapsed[0].batch_id);
        let released = objects
            .stream_batch(&lapsed[0].batch_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(released.state, BatchState::Aborted);
        let intent = c
            .store
            .get(released.sink_txn_id.as_deref().unwrap())
            .await
            .unwrap();
        assert_eq!(intent.state, TxnState::Aborted);
        // The stopped statement, if it wakes, cannot commit.
        let late = c.commit(&mut stale, change).await;
        assert!(
            late.as_ref().map_or(true, |r| !matches!(
                r.state,
                TxnState::Done | TxnState::Committed
            )),
            "{late:?}"
        );
        let s = objects.stream(&expired.id).await.unwrap().unwrap();
        assert_eq!((s.offset_snapshot_id, s.revision), (Some(10), 1));
        assert!(snapshots(&c, &sink_name).await.is_empty());

        // A claim whose statement stopped before it began a transaction is
        // released once its lease runs out.
        let bare = objects
            .create(&stream("feed_bare", &src, Some(10)))
            .await
            .unwrap();
        let claim3 = BatchClaim {
            stream_id: bare.id.clone(),
            ..claim
        };
        let first = consume::claim(
            &objects,
            &c,
            std::slice::from_ref(&claim3),
            &sink_uuid,
            Duration::ZERO,
        )
        .await
        .unwrap();
        consume::claim(
            &objects,
            &c,
            std::slice::from_ref(&claim3),
            &sink_uuid,
            HOUR,
        )
        .await
        .unwrap();
        assert_eq!(
            objects
                .stream_batch(&first[0].batch_id)
                .await
                .unwrap()
                .unwrap()
                .state,
            BatchState::Aborted
        );
    })
    .await;
}
