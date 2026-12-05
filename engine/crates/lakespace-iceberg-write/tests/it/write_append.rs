//! Append end to end against Polaris on MinIO.
//!
//! Durable intent, commit with a transaction marker, UNKNOWN_COMMIT
//! reconciliation (never a blind retry), crash recovery, a concurrent writer
//! forcing a 409, orphan cleanup and abort. Every case is read back through
//! LakeSpace's reader with read-only keys.
//!
//! Run with `cargo test -p lakespace-iceberg-write --test it -- --ignored write_append::`.

use std::sync::Arc;
use std::time::Duration;

use iceberg::spec::FormatVersion;
use iceberg::table::Table;
use lakespace_iceberg::catalog;
use lakespace_iceberg_write::intent::TxnState;
use lakespace_iceberg_write::producer::{Change, TXN_PROPERTY};
use lakespace_iceberg_write::rest::{CommitPort, Fault, FaultyPort, RestCommitPort};
use lakespace_iceberg_write::txn::Coordinator;
use lakespace_testkit::canonical;
use lakespace_testkit::test_stack::{LAKE_PROFILE, TestStack};
use lakespace_testkit::write_support::*;

fn txn_snapshots(table: &Table, txn: &str) -> usize {
    table
        .metadata()
        .snapshots()
        .filter(|s| {
            s.summary()
                .additional_properties
                .get(TXN_PROPERTY)
                .map(String::as_str)
                == Some(txn)
        })
        .count()
}

async fn append(
    c: &Coordinator,
    table: &str,
    ids: std::ops::Range<i64>,
) -> lakespace_iceberg_write::txn::CommitReport {
    let mut txn = c.begin(table, "append").await.unwrap();
    let files = c
        .write_local(&txn, "local", false, vec![orders(ids)])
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

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the Polaris + MinIO test stack (LAKESPACE_ENGINE_TEST_STACK_ENV)"]
async fn append_commits_exactly_once_under_faults() {
    let stack = TestStack::load();
    let polaris = catalog::connect(&stack.catalog_config()).await.unwrap();
    let name = "append_v3";
    let ident = fresh_table(&polaris, name, FormatVersion::V3).await;
    let table = format!("{WRITE_NS}.{name}");
    let port = Arc::new(FaultyPort::new(rest_port(&stack).await));
    let c = coordinator(&stack, port.clone(), intent_dir("append"));
    let mut expected = Vec::new();
    let mut evidence = Vec::new();

    // 1. Plain append.
    let r = append(&c, &table, 0..1000).await;
    assert_eq!(r.state, TxnState::Done);
    assert_eq!(r.attempts.len(), 1);
    expected.push(orders(0..1000));
    evidence.push(serde_json::json!({"case": "append", "report": r}));

    // 2. The commit lands but the response is lost: reconcile finds it, no retry.
    port.script([Some(Fault::LoseResponse)]);
    let r = append(&c, &table, 1000..1500).await;
    assert_eq!(r.state, TxnState::Done);
    assert_eq!(r.attempts.len(), 1, "a landed commit must not be re-sent");
    let t = c.load(&ident).await.unwrap();
    assert_eq!(txn_snapshots(&t, &r.txn_id), 1);
    expected.push(orders(1000..1500));
    evidence.push(serde_json::json!({"case": "lost-response", "report": r}));

    // 3. The request never arrives: reconcile finds nothing, a second attempt commits.
    port.script([Some(Fault::DropRequest)]);
    let r = append(&c, &table, 1500..1700).await;
    assert_eq!(r.state, TxnState::Done);
    assert_eq!(r.attempts.len(), 2);
    let t = c.load(&ident).await.unwrap();
    assert_eq!(txn_snapshots(&t, &r.txn_id), 1);
    // The dead attempt's manifest list was removed.
    let dead = &r.attempts[0].metadata_files;
    for f in dead {
        assert!(
            !c.file_io(&table, f).await.unwrap().exists(f).await.unwrap(),
            "{f} left behind"
        );
    }
    expected.push(orders(1500..1700));
    evidence.push(serde_json::json!({"case": "dropped-request", "report": r}));

    // 4. Another writer commits between our load and our commit: 409, then success.
    {
        let other = coordinator(
            &stack,
            Arc::new(rest_port(&stack).await),
            intent_dir("append-other"),
        );
        let other = Arc::new(other);
        let table2 = table.clone();
        port.set_hook(Arc::new(move || {
            let other = other.clone();
            let table2 = table2.clone();
            Box::pin(async move {
                append(&other, &table2, 5000..5100).await;
            })
        }));
        port.script([Some(Fault::RaceBefore)]);
        let r = append(&c, &table, 1700..1800).await;
        assert_eq!(r.state, TxnState::Done);
        assert_eq!(r.attempts.len(), 2);
        assert!(
            r.attempts[0].outcome.starts_with("CONFLICT"),
            "{:?}",
            r.attempts[0]
        );
        expected.push(orders(5000..5100));
        expected.push(orders(1700..1800));
        evidence.push(serde_json::json!({"case": "concurrent-409", "report": r}));
    }

    // 5. Coordinator crash while a commit is in flight, in both directions:
    //    the commit landed, or it never reached the catalog. Recovery from the
    //    intent alone completes each transaction exactly once.
    for (fault, ids) in [
        (Fault::LandThenHang, 2000..2300),
        (Fault::HangBeforeSend, 2300..2400),
    ] {
        let mut txn = c.begin(&table, "append").await.unwrap();
        let files = c
            .write_local(&txn, "local", false, vec![orders(ids.clone())])
            .await
            .unwrap();
        port.script([Some(fault)]);
        let crashed = tokio::time::timeout(
            Duration::from_secs(10),
            c.commit(
                &mut txn,
                Change {
                    added_data: files,
                    ..Default::default()
                },
            ),
        )
        .await;
        assert!(crashed.is_err(), "the coordinator should have hung");
        let txn_id = txn.intent.txn_id.clone();
        let stored = c.store.get(&txn_id).await.unwrap();
        assert_eq!(stored.state, TxnState::Committing);
        assert_eq!(stored.attempts.len(), 1);
        let fresh = Coordinator {
            port: Arc::new(rest_port(&stack).await),
            store: c.store.clone(),
            profiles: stack.writer_profiles(),
            profile: LAKE_PROFILE.into(),
        };
        let r = fresh.recover(&txn_id).await.unwrap();
        assert_eq!(r.state, TxnState::Done, "{r:?}");
        let attempts = if fault == Fault::LandThenHang { 1 } else { 2 };
        assert_eq!(r.attempts.len(), attempts, "{fault:?}: {r:?}");
        let t = c.load(&ident).await.unwrap();
        assert_eq!(txn_snapshots(&t, &txn_id), 1);
        expected.push(orders(ids));
        evidence.push(serde_json::json!({"case": format!("crash-recover {fault:?}"), "report": r}));
    }

    // 6. A failed writer attempt left files; they are removed after commit.
    {
        let mut txn = c.begin(&table, "append").await.unwrap();
        let orphan = c
            .write_local(&txn, "failed-attempt", false, vec![orders(9000..9100)])
            .await
            .unwrap();
        let files = c
            .write_local(&txn, "good-attempt", false, vec![orders(3000..3100)])
            .await
            .unwrap();
        let r = c
            .commit(
                &mut txn,
                Change {
                    added_data: files.clone(),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert!(r.orphans_removed >= orphan.len());
        let left = c
            .profiles
            .list_prefix(LAKE_PROFILE, &txn.intent.write_prefix)
            .await
            .unwrap();
        let mut want: Vec<String> = files
            .iter()
            .map(|f| f.file.file_path().to_string())
            .collect();
        let mut left = left;
        want.sort();
        left.sort();
        assert_eq!(left, want);
        expected.push(orders(3000..3100));
        evidence.push(serde_json::json!({"case": "orphan-cleanup", "report": r}));
    }

    // 7. Abort removes everything the transaction wrote.
    {
        let mut txn = c.begin(&table, "append").await.unwrap();
        c.write_local(&txn, "local", false, vec![orders(7000..7100)])
            .await
            .unwrap();
        c.abort(&mut txn, "test abort").await.unwrap();
        let left = c
            .profiles
            .list_prefix(LAKE_PROFILE, &txn.intent.write_prefix)
            .await
            .unwrap();
        assert!(left.is_empty(), "{left:?}");
        assert_eq!(
            c.store.get(&txn.intent.txn_id).await.unwrap().state,
            TxnState::Aborted
        );
    }

    // 8. Attempts used up (found by the M4-010 chaos run, where such a
    //    transaction stayed COMMITTING for good: recovery found the attempts
    //    used up again and again).
    {
        let other = Arc::new(coordinator(
            &stack,
            Arc::new(rest_port(&stack).await),
            intent_dir("append-racer"),
        ));
        let next = Arc::new(std::sync::atomic::AtomicI64::new(10_000));
        let table2 = table.clone();
        port.set_hook(Arc::new(move || {
            let (other, table2, next) = (other.clone(), table2.clone(), next.clone());
            Box::pin(async move {
                let start = next.fetch_add(10, std::sync::atomic::Ordering::SeqCst);
                append(&other, &table2, start..start + 10).await;
            })
        }));
        /// An append whose commit result is returned, with its id and prefix.
        async fn attempt(
            c: &Coordinator,
            table: &str,
            ids: std::ops::Range<i64>,
        ) -> (
            String,
            String,
            iceberg::Result<lakespace_iceberg_write::txn::CommitReport>,
        ) {
            let mut txn = c.begin(table, "append").await.unwrap();
            let files = c
                .write_local(&txn, "local", false, vec![orders(ids)])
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
                .await;
            (
                txn.intent.txn_id.clone(),
                txn.intent.write_prefix.clone(),
                r,
            )
        }
        let max = lakespace_iceberg_write::txn::MAX_ATTEMPTS as usize;

        // a. Every attempt loses a race: aborted, its files removed.
        port.script(vec![Some(Fault::RaceBefore); max]);
        let (txn_id, prefix, r) = attempt(&c, &table, 8000..8100).await;
        let e = r.unwrap_err().to_string();
        assert!(e.contains("aborted") && e.contains("attempts"), "{e}");
        assert_eq!(c.store.get(&txn_id).await.unwrap().state, TxnState::Aborted);
        assert!(
            c.profiles
                .list_prefix(LAKE_PROFILE, &prefix)
                .await
                .unwrap()
                .is_empty()
        );
        let t = c.load(&ident).await.unwrap();
        assert_eq!(txn_snapshots(&t, &txn_id), 0);
        for k in 0..max as i64 {
            expected.push(orders(10_000 + k * 10..10_010 + k * 10));
        }

        // b. The last attempt's outcome is unknown and `main` has not moved:
        //    it might still land, so it is left for recovery; once `main`
        //    moves, recovery aborts it.
        let mut faults = vec![Some(Fault::RaceBefore); max - 1];
        faults.push(Some(Fault::DropRequest));
        port.script(faults);
        let (txn_id, prefix, r) = attempt(&c, &table, 8100..8200).await;
        assert!(r.unwrap_err().to_string().contains("unresolved"));
        assert_eq!(
            c.store.get(&txn_id).await.unwrap().state,
            TxnState::Committing
        );
        for k in max as i64..2 * max as i64 - 1 {
            expected.push(orders(10_000 + k * 10..10_010 + k * 10));
        }
        expected.push(orders(8200..8300));
        append(&c, &table, 8200..8300).await;
        let fresh = Coordinator {
            port: Arc::new(rest_port(&stack).await),
            store: c.store.clone(),
            profiles: stack.writer_profiles(),
            profile: LAKE_PROFILE.into(),
        };
        let e = fresh.recover(&txn_id).await.unwrap_err().to_string();
        assert!(e.contains("aborted"), "{e}");
        assert_eq!(c.store.get(&txn_id).await.unwrap().state, TxnState::Aborted);
        assert!(
            c.profiles
                .list_prefix(LAKE_PROFILE, &prefix)
                .await
                .unwrap()
                .is_empty()
        );
        let t = c.load(&ident).await.unwrap();
        assert_eq!(txn_snapshots(&t, &txn_id), 0);
        evidence.push(serde_json::json!({"case": "attempts-used-up", "aborted": 2}));
    }

    // LakeSpace's reader (read-only keys) sees exactly the committed rows.
    let got = lakespace_rows(&stack, &polaris, &table, None, false).await;
    assert_eq!(got, canonical::rows(&expected));
    // v3: every row has a distinct row id.
    let with_lineage = lakespace_rows(&stack, &polaris, &table, None, true).await;
    let ids: std::collections::BTreeSet<i64> = with_lineage
        .iter()
        .map(|r| {
            serde_json::from_str::<serde_json::Value>(r).unwrap()["_row_id"]
                .as_i64()
                .unwrap()
        })
        .collect();
    assert_eq!(ids.len(), got.len());

    let calls = port.calls.lock().unwrap().clone();
    std::fs::write(
        lakespace_testkit::cluster::evidence_dir().join("write-append.json"),
        serde_json::to_string_pretty(&serde_json::json!({
            "table": table, "rows": got.len(), "cases": evidence, "port_calls": calls,
        }))
        .unwrap(),
    )
    .unwrap();
}

#[allow(dead_code)]
fn _port_is_object_safe(p: RestCommitPort) -> Arc<dyn CommitPort> {
    Arc::new(p)
}
