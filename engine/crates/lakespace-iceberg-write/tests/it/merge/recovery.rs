use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use iceberg::TableIdent;
use iceberg::spec::FormatVersion;
use lakespace_iceberg::catalog;
use lakespace_iceberg_write::actions::NO_ROWS_MATCHED;
use lakespace_iceberg_write::intent::TxnState;
use lakespace_iceberg_write::merge::{
    MERGE_CARDINALITY, Merge, OUTCOME_UNKNOWN, WhenMatched, merge_at, set_from_source,
};
use lakespace_iceberg_write::producer::{CONFLICT, TXN_PROPERTY, WriteBase};
use lakespace_iceberg_write::rest::{Fault, FaultyPort, RestCommitPort};
use lakespace_iceberg_write::txn::{Coordinator, MAX_ATTEMPTS};
use lakespace_testkit::test_stack::TestStack;
use lakespace_testkit::write_support::{coordinator, fresh_table, intent_dir, rest_port};

use super::{m, rows, source};

struct Fixture {
    stack: TestStack,
    ident: TableIdent,
    name: String,
    intents: PathBuf,
    port: Arc<FaultyPort<RestCommitPort>>,
    writer: Coordinator,
    base: WriteBase,
}

impl Fixture {
    async fn new(case: &str) -> Self {
        let stack = TestStack::load();
        let catalog = catalog::connect(&stack.catalog_config()).await.unwrap();
        let name = format!("merge_{case}_{}", uuid::Uuid::now_v7().simple());
        let ident = fresh_table(&catalog, &name, FormatVersion::V3).await;
        let port = Arc::new(FaultyPort::new(rest_port(&stack).await));
        let intents = intent_dir(&name);
        let writer = coordinator(&stack, port.clone(), intents.clone());
        let base = WriteBase::from_table(&writer.load(&ident).await.unwrap());
        assert_eq!(base.snapshot_id, None);
        Self {
            stack,
            name: ident.to_string(),
            ident,
            port,
            intents,
            writer,
            base,
        }
    }

    async fn reopen(&self) -> Coordinator {
        coordinator(
            &self.stack,
            Arc::new(rest_port(&self.stack).await),
            self.intents.clone(),
        )
    }
}

fn insert(keys: &[i64], mor: bool) -> Merge {
    let records: Vec<_> = keys
        .iter()
        .map(|&k| (Some(k), Some("west"), Some((k * 10) as i32)))
        .collect();
    m(&["id"], source(&records), None, true, mor)
}

#[tokio::test]
#[ignore = "needs the Polaris + MinIO test stack"]
async fn concurrent_insert_only_merges_cannot_publish_the_same_absent_key() {
    for mor in [false, true] {
        let f = Fixture::new("same_key").await;
        let other = Arc::new(f.reopen().await);
        let (name, base) = (f.name.clone(), f.base.clone());
        f.port.set_hook(Arc::new(move || {
            let (other, name, base) = (other.clone(), name.clone(), base.clone());
            Box::pin(async move {
                let (report, affected) = merge_at(&other, &name, base, insert(&[7], mor))
                    .await
                    .unwrap();
                assert_eq!((report.state, affected), (TxnState::Done, 1));
            })
        }));
        f.port.script([Some(Fault::RaceBefore)]);
        let failed = merge_at(&f.writer, &f.name, f.base.clone(), insert(&[7], mor))
            .await
            .unwrap_err();
        assert!(failed.to_string().contains(CONFLICT), "{failed}");
        let intents = f.writer.store.all().await.unwrap();
        assert_eq!(intents.len(), 2);
        let loser = intents
            .values()
            .find(|i| i.state == TxnState::Aborted)
            .unwrap();
        assert_eq!(loser.base_snapshot_id, None);
        assert_eq!(loser.attempts.len(), 1);
        assert!(loser.attempts[0].outcome.starts_with("CONFLICT"));
        assert_eq!(loser.committed_snapshot_id, None);

        let t = f.writer.load(&f.ident).await.unwrap();
        let base = WriteBase::from_table(&t);
        let stale = merge_at(&f.writer, &f.name, f.base, insert(&[8], mor))
            .await
            .unwrap_err();
        assert!(stale.to_string().contains(CONFLICT), "{stale}");
        let noop = merge_at(&f.writer, &f.name, base.clone(), insert(&[7], mor))
            .await
            .unwrap_err();
        assert!(noop.to_string().contains(NO_ROWS_MATCHED), "{noop}");
        let ambiguous = merge_at(&f.writer, &f.name, base.clone(), insert(&[7, 7, 8], mor))
            .await
            .unwrap_err();
        assert!(
            ambiguous.to_string().contains(MERGE_CARDINALITY),
            "{ambiguous}"
        );
        let after = f.writer.load(&f.ident).await.unwrap();
        assert_eq!(after.metadata().current_snapshot_id(), base.snapshot_id);
        assert_eq!(after.metadata().snapshots().count(), 1);
        assert_eq!(
            rows(&f.writer, &f.ident).await,
            [(7, Some("west".into()), Some(70))]
        );
    }
}

#[tokio::test]
#[ignore = "needs the Polaris + MinIO test stack"]
async fn merge_counts_changed_target_rows_and_rejects_a_different_binding() {
    let f = Fixture::new("affected").await;
    let mut wrong_schema = f.base.clone();
    wrong_schema.schema_id += 1;
    let mut wrong_table = f.base.clone();
    wrong_table.table_uuid = uuid::Uuid::now_v7().to_string();
    for base in [wrong_schema, wrong_table] {
        let error = merge_at(&f.writer, &f.name, base, insert(&[7], false))
            .await
            .unwrap_err();
        assert!(error.to_string().contains(CONFLICT), "{error}");
    }
    assert!(f.writer.store.all().await.unwrap().is_empty());
    let (_, inserted) = merge_at(&f.writer, &f.name, f.base, insert(&[7, 7], false))
        .await
        .unwrap();
    assert_eq!(inserted, 2);
    let base = WriteBase::from_table(&f.writer.load(&f.ident).await.unwrap());
    let records = source(&[
        (Some(7), Some("west"), Some(71)),
        (Some(8), Some("west"), Some(80)),
    ]);
    let statement = m(
        &["id"],
        records,
        Some(WhenMatched::Update(set_from_source(&["qty"]))),
        true,
        false,
    );
    let (_, changed) = merge_at(&f.writer, &f.name, base, statement).await.unwrap();
    assert_eq!(changed, 3);
    assert_eq!(
        rows(&f.writer, &f.ident).await,
        [
            (7, Some("west".into()), Some(71)),
            (7, Some("west".into()), Some(71)),
            (8, Some("west".into()), Some(80)),
        ]
    );
}

#[tokio::test]
#[ignore = "needs the Polaris + MinIO test stack"]
async fn dropped_request_retries_and_lost_reply_reconciles_one_merge() {
    let f = Fixture::new("retry").await;
    f.port
        .script([Some(Fault::DropRequest), Some(Fault::LoseResponse)]);
    let (report, affected) = merge_at(&f.writer, &f.name, f.base.clone(), insert(&[7], false))
        .await
        .unwrap();
    assert_eq!((report.state, affected), (TxnState::Done, 1));
    assert_eq!(report.attempts.len(), 2);
    for attempt in &report.attempts {
        assert_eq!(attempt.parent_snapshot_id, None);
        assert!(attempt.outcome.starts_with("UNKNOWN"));
    }
    let reopened = f.reopen().await;
    let stored = reopened.store.get(&report.txn_id).await.unwrap();
    assert_eq!(stored.attempts, report.attempts);
    let snapshot = report.attempts[1].snapshot_id;
    assert_eq!(stored.committed_snapshot_id, Some(snapshot));
    let observed = reopened.recover(&report.txn_id).await.unwrap();
    assert_eq!(observed.snapshot_id, Some(snapshot));
    let t = reopened.load(&f.ident).await.unwrap();
    assert_eq!(t.metadata().snapshots().count(), 1);
    let head = t.metadata().current_snapshot().unwrap();
    assert_eq!(head.snapshot_id(), snapshot);
    assert_eq!(
        head.summary().additional_properties.get(TXN_PROPERTY),
        Some(&report.txn_id)
    );
    assert_eq!(
        rows(&reopened, &f.ident).await,
        [(7, Some("west".into()), Some(70))]
    );
}

#[tokio::test]
#[ignore = "needs the Polaris + MinIO test stack"]
async fn exhausted_ambiguous_attempts_return_the_recoverable_transaction_id() {
    let f = Fixture::new("unresolved").await;
    f.port.script(std::iter::repeat_n(
        Some(Fault::DropRequest),
        MAX_ATTEMPTS as usize,
    ));
    let error = merge_at(&f.writer, &f.name, f.base.clone(), insert(&[7], false))
        .await
        .unwrap_err();
    let reopened = f.reopen().await;
    let intents = reopened.store.all().await.unwrap();
    assert_eq!(intents.len(), 1);
    let intent = intents.values().next().unwrap();
    assert_eq!(
        error.message(),
        format!("{OUTCOME_UNKNOWN}: {}", intent.txn_id)
    );
    assert_eq!(intent.attempts.len(), MAX_ATTEMPTS as usize);
    assert_eq!(
        reopened
            .load(&f.ident)
            .await
            .unwrap()
            .metadata()
            .current_snapshot_id(),
        None
    );

    let (winner, _) = merge_at(&reopened, &f.name, f.base, insert(&[7], false))
        .await
        .unwrap();
    let error = reopened.recover(&intent.txn_id).await.unwrap_err();
    assert!(error.to_string().contains(CONFLICT), "{error}");
    let terminal = reopened.recover(&intent.txn_id).await.unwrap();
    assert_eq!(terminal.state, TxnState::Aborted);
    assert_eq!(terminal.snapshot_id, None);
    let t = reopened.load(&f.ident).await.unwrap();
    assert_eq!(t.metadata().snapshots().count(), 1);
    assert_eq!(t.metadata().current_snapshot_id(), winner.snapshot_id);
    assert_eq!(
        rows(&reopened, &f.ident).await,
        [(7, Some("west".into()), Some(70))]
    );
}

#[tokio::test]
#[ignore = "needs the Polaris + MinIO test stack"]
async fn recovery_checks_history_before_deciding_if_the_match_set_is_stale() {
    for (fault, landed) in [(Fault::LandThenHang, true), (Fault::HangBeforeSend, false)] {
        let f = Fixture::new("recovery").await;
        f.port.script([Some(fault)]);
        // Drop the caller only once the port has reached the scripted fault.
        tokio::select! {
            result = merge_at(&f.writer, &f.name, f.base.clone(), insert(&[7], true)) => panic!("expected interrupted dispatch, got {result:?}"),
            () = async {
                tokio::time::timeout(Duration::from_secs(60), async {
                    while f.port.calls.lock().unwrap().is_empty() {
                        tokio::time::sleep(Duration::from_millis(10)).await;
                    }
                }).await.expect("MERGE reached the catalog fault");
            } => {}
        }
        let recovered = f.reopen().await;
        let intents = recovered.store.all().await.unwrap();
        assert_eq!(intents.len(), 1);
        let intent = intents.values().next().unwrap();
        assert_eq!(intent.state, TxnState::Committing);
        assert_eq!(intent.attempts.len(), 1);
        let id = &intent.txn_id;
        let target = recovered.load(&f.ident).await.unwrap();
        let current = WriteBase::from_table(&target);
        assert_eq!(current.snapshot_id.is_some(), landed);
        let other_key = if landed { 8 } else { 7 };
        let (other, _) = merge_at(&recovered, &f.name, current, insert(&[other_key], true))
            .await
            .unwrap();

        if landed {
            let report = recovered.recover(id).await.unwrap();
            assert_eq!(report.state, TxnState::Done);
            assert_eq!(report.snapshot_id, Some(intent.attempts[0].snapshot_id));
        } else {
            let error = recovered.recover(id).await.unwrap_err();
            assert!(error.to_string().contains(CONFLICT), "{error}");
            assert_eq!(
                recovered.store.get(id).await.unwrap().state,
                TxnState::Aborted
            );
        }
        let retry = recovered.recover(id).await.unwrap();
        assert_eq!(retry.attempts.len(), 1);
        assert_eq!(
            retry.snapshot_id,
            landed.then_some(intent.attempts[0].snapshot_id)
        );
        let t = recovered.load(&f.ident).await.unwrap();
        assert_eq!(t.metadata().current_snapshot_id(), other.snapshot_id);
        let markers = t
            .metadata()
            .snapshots()
            .filter(|s| s.summary().additional_properties.get(TXN_PROPERTY) == Some(id))
            .count();
        assert_eq!(markers, usize::from(landed));
        let mut expected = vec![(7, Some("west".into()), Some(70))];
        if landed {
            expected.push((8, Some("west".into()), Some(80)));
        }
        assert_eq!(rows(&recovered, &f.ident).await, expected);
    }
}
