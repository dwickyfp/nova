//! A token the catalog rejects is replaced, against the test stack.
//!
//! The port's cached token is swapped for one Polaris does not accept (as
//! after a token expires or the catalog restarts with new keys). A table
//! load, a direct commit and a whole append each still succeed: the 401
//! drops the token and the request is sent once more with a fresh one.
//!
//! Run with `cargo test -p lakespace-iceberg-write --test it -- --ignored tokens::`
//! after setting up the test stack.

use std::collections::HashMap;
use std::sync::Arc;

use iceberg::TableUpdate;
use iceberg::spec::FormatVersion;
use lakespace_iceberg::catalog;
use lakespace_iceberg_write::intent::TxnState;
use lakespace_iceberg_write::producer::Change;
use lakespace_iceberg_write::rest::{CommitOutcome, CommitPort};
use lakespace_testkit::test_stack::TestStack;
use lakespace_testkit::write_support::*;

const REJECTED: &str = "lakespace-test-rejected-token";

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the Polaris + MinIO test stack (LAKESPACE_ENGINE_TEST_STACK_ENV)"]
async fn a_rejected_token_is_replaced_and_the_request_sent_once_more() {
    let stack = TestStack::load();
    let polaris = catalog::connect(&stack.catalog_config()).await.unwrap();
    let name = "token_refresh";
    let ident = fresh_table(&polaris, name, FormatVersion::V2).await;
    let table = format!("{WRITE_NS}.{name}");
    let port = Arc::new(rest_port(&stack).await);
    let c = coordinator(&stack, port.clone(), intent_dir("tokens"));

    // 1. A table load through the catalog client.
    port.tokens().force(REJECTED).await;
    c.load(&ident).await.expect("load after a rejected token");
    assert_ne!(port.tokens().token().await.unwrap(), REJECTED);

    // 2. A commit sent by the port itself: the 401 applied nothing, so the
    // second send is the only one that lands.
    port.tokens().force(REJECTED).await;
    let outcome = port
        .commit(
            &ident,
            vec![],
            vec![TableUpdate::SetProperties {
                updates: HashMap::from([("lakespace.test.token".to_string(), "1".to_string())]),
            }],
        )
        .await
        .expect("commit after a rejected token");
    assert_eq!(outcome, CommitOutcome::Committed);
    let t = c.load(&ident).await.unwrap();
    assert_eq!(
        t.metadata().properties().get("lakespace.test.token"),
        Some(&"1".to_string())
    );

    // 3. A whole append, from begin to commit.
    port.tokens().force(REJECTED).await;
    let mut txn = c.begin(&table, "append").await.unwrap();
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
    assert_eq!(r.state, TxnState::Done);
    assert_eq!(r.attempts.len(), 1);
    let rows = lakespace_rows(&stack, &polaris, &table, None, false).await;
    assert_eq!(rows.len(), 10);
}
