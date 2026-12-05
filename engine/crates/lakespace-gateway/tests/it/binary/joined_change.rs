use super::row_change::error_code;
use super::transactions::{client, sql_status};
use super::*;
use iceberg::transaction::{ApplyTransactionAction, Transaction};
use iceberg::{Catalog, NamespaceIdent, TableIdent};
use lakespace_sql::ErrorCode;
use lakespace_testkit::catalog_stack::{CatalogStack, PLANNER, WRITER};
use lakespace_testkit::write_support::WRITE_NS;
use serde_json::json;

/// NSQL-DML-005, NSQL-DML-006 and NSQL-DML-007 on Iceberg tables through
/// Flight SQL: `UPDATE ... FROM` sets each matched row from its one source
/// row, a row with two source rows fails and writes nothing, and
/// `DELETE ... USING` on a merge-on-read table writes delete files that
/// readers apply. Inside `BEGIN` the join reads the transaction's view.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn update_from_and_delete_using_change_iceberg_rows() {
    let stack = CatalogStack::load();
    let read = stack.catalog_config(PLANNER);
    let write = stack.catalog_config(WRITER);
    let catalog = lakespace_iceberg::catalog::connect(&write).await.unwrap();
    let ns = NamespaceIdent::new(WRITE_NS.into());
    if !catalog.namespace_exists(&ns).await.unwrap() {
        catalog
            .create_namespace(&ns, Default::default())
            .await
            .unwrap();
    }
    let suffix = uuid::Uuid::now_v7().simple();
    let db = format!("joined_{suffix}");
    let schema = format!("{db}.{WRITE_NS}");
    let name = format!("items_{suffix}");
    let target = format!("{schema}.{name}");
    let source = format!("{schema}.src_{suffix}");
    let dir = dir();
    let settings = json!({
        "listen":"127.0.0.1:0",
        "coordinator":{"db":stack.engine_db_config(),"name":format!("jc_{suffix}"),"heartbeat_secs":1},
        "pools":[{"name":"default","max_concurrent":3,"queue_len":0,"memory_bytes":268435456,"statement_timeout_ms":7000}],
        "databases":[{"name":db,"iceberg":{"uri":read.uri,"warehouse":read.warehouse,"credential":read.credential,"scope":read.scope,"lake_root":stack.lake_root(),"storage":{"s3.region":"us-east-1","s3.path-style-access":"true"},"ddl_credential":write.credential,"engine_db":stack.engine_db_config()}}],
        "users":[{"name":"alice","salt":"0a0b","password_sha256":password_hash("0a0b","pw"),"default_role":"builder","roles":["builder"]}],
        "roles":[{"name":"builder","grants":[{"table":target},{"table":source}],
            "privileges":[{"privilege":"create","on":schema},{"privilege":"ownership","on":target},{"privilege":"ownership","on":source}]}]
    });
    let path = dir.join("gateway.json");
    std::fs::write(&path, settings.to_string()).unwrap();
    let (gateway, address) = start(&path);
    let mut alice = client(&address).await;
    alice.handshake("alice", "pw").await.unwrap();
    for table in [&target, &source] {
        query(
            &mut alice,
            &format!("CREATE TABLE {table} (id BIGINT NOT NULL, qty INT, name VARCHAR)"),
        )
        .await
        .unwrap();
    }
    query(
        &mut alice,
        &format!("INSERT INTO {target} VALUES (1,10,'a'),(2,20,'b'),(3,30,NULL)"),
    )
    .await
    .unwrap();
    query(
        &mut alice,
        &format!("INSERT INTO {source} VALUES (2,200,'x'),(3,300,'y'),(3,301,'z')"),
    )
    .await
    .unwrap();
    let ident = TableIdent::new(ns, name.clone());
    let head = || async {
        catalog
            .load_table(&ident)
            .await
            .unwrap()
            .metadata()
            .current_snapshot_id()
    };
    let rows = format!("SELECT id, qty, name FROM {target} ORDER BY id, name");

    // NSQL-DML-005: one source row per matched target row.
    assert_eq!(
        query(
            &mut alice,
            &format!(
                "UPDATE {target} t SET qty = s.qty, name = s.name FROM {source} s \
                 WHERE t.id = s.id AND s.id = 2"
            ),
        )
        .await
        .unwrap(),
        ["1"]
    );
    assert_eq!(
        query(&mut alice, &rows).await.unwrap(),
        ["1|10|a", "2|200|x", "3|30|NULL"]
    );

    // NSQL-DML-006: target row 3 matches two source rows.
    let updated = head().await;
    let status = sql_status(
        &mut alice,
        &format!("UPDATE {target} t SET qty = s.qty FROM {source} s WHERE t.id = s.id"),
    )
    .await;
    assert_eq!(error_code(&status), ErrorCode::DmlNondeterministic);
    assert_eq!(head().await, updated);

    // Inside BEGIN the join also matches the transaction's own rows.
    query(&mut alice, "BEGIN").await.unwrap();
    query(
        &mut alice,
        &format!("INSERT INTO {target} VALUES (4,40,'d')"),
    )
    .await
    .unwrap();
    assert_eq!(
        query(
            &mut alice,
            &format!(
                "UPDATE {target} t SET name = s.name FROM {source} s \
                 WHERE t.id = s.id + 1 AND s.qty = 300"
            ),
        )
        .await
        .unwrap(),
        ["1"]
    );
    query(&mut alice, "COMMIT").await.unwrap();
    let committed = catalog.load_table(&ident).await.unwrap();
    assert_eq!(
        committed
            .metadata()
            .current_snapshot()
            .unwrap()
            .parent_snapshot_id(),
        updated,
        "one snapshot"
    );
    assert_eq!(
        query(&mut alice, &rows).await.unwrap(),
        ["1|10|a", "2|200|x", "3|30|NULL", "4|40|y"]
    );

    // NSQL-DML-007: merge-on-read DELETE ... USING writes delete files.
    let tx = Transaction::new(&committed);
    let tx = tx
        .update_table_properties()
        .set("write.delete.mode".into(), "merge-on-read".into())
        .apply(tx)
        .unwrap();
    tx.commit(catalog.as_ref()).await.unwrap();
    let before = head().await;
    assert_eq!(
        query(
            &mut alice,
            &format!("DELETE FROM {target} USING {source} WHERE {target}.id = {source}.id"),
        )
        .await
        .unwrap(),
        ["2"]
    );
    let deleted = catalog.load_table(&ident).await.unwrap();
    let snapshot = deleted.metadata().current_snapshot().unwrap();
    assert_eq!(snapshot.parent_snapshot_id(), before);
    let added = &snapshot.summary().additional_properties;
    assert_ne!(
        added.get("added-delete-files").map(String::as_str),
        None,
        "{added:?}"
    );
    assert_ne!(
        added.get("added-delete-files").map(String::as_str),
        Some("0"),
        "{added:?}"
    );
    assert_eq!(
        query(&mut alice, &rows).await.unwrap(),
        ["1|10|a", "4|40|y"]
    );

    for table in [&target, &source] {
        query(&mut alice, &format!("DROP TABLE {table}"))
            .await
            .unwrap();
    }
    drop(gateway);
    std::fs::remove_dir_all(dir).unwrap();
}
