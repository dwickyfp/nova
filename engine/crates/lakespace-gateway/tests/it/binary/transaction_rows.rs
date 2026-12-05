use super::merge_recovery::Relay;
use super::row_change::{error_code, field};
use super::transactions::{client, sql_status};
use super::*;
use iceberg::{Catalog, NamespaceIdent, TableIdent};
use lakespace_sql::ErrorCode;
use lakespace_testkit::catalog_stack::{CatalogStack, PLANNER, WRITER};
use lakespace_testkit::write_support::WRITE_NS;
use serde_json::json;

/// NSQL-TXN-012 and NSQL-TXN-013: inside `BEGIN`, `INSERT ... SELECT`,
/// `UPDATE`, `DELETE` and `MERGE`
/// change the transaction's private view of one table: later statements see
/// them, other sessions and the catalog do not. `COMMIT` publishes them as
/// one snapshot of the version the transaction pinned, `ROLLBACK` leaves
/// nothing, a concurrent commit is a serialization conflict, and a commit
/// whose outcome is unknown is verified by query ID, never replayed.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn row_changes_inside_a_transaction_commit_as_one_snapshot() {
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
    let db = format!("txrows_{suffix}");
    let schema = format!("{db}.{WRITE_NS}");
    let name = format!("items_{suffix}");
    let target = format!("{schema}.{name}");
    let source = format!("{schema}.src_{suffix}");
    let dir = dir();
    let relay = Relay::new(&read.uri, &dir);
    let settings = json!({
        "listen":"127.0.0.1:0",
        "coordinator":{"db":stack.engine_db_config(),"name":format!("tr_{suffix}"),"heartbeat_secs":1},
        "pools":[{"name":"default","max_concurrent":3,"queue_len":0,"memory_bytes":268435456,"statement_timeout_ms":7000}],
        "databases":[{"name":db,"iceberg":{"uri":relay.uri,"warehouse":read.warehouse,"credential":read.credential,"scope":read.scope,"lake_root":stack.lake_root(),"storage":{"s3.region":"us-east-1","s3.path-style-access":"true"},"ddl_credential":write.credential,"engine_db":stack.engine_db_config()}}],
        "users":[{"name":"alice","salt":"0a0b","password_sha256":password_hash("0a0b","pw"),"default_role":"builder","roles":["builder"]}],
        "roles":[{"name":"builder","grants":[{"table":target},{"table":source}],
            "privileges":[{"privilege":"create","on":schema},{"privilege":"ownership","on":target},{"privilege":"ownership","on":source}]}]
    });
    let path = dir.join("gateway.json");
    std::fs::write(&path, settings.to_string()).unwrap();
    let (gateway, address) = start(&path);
    let mut writer = client(&address).await;
    writer.handshake("alice", "pw").await.unwrap();
    let mut observer = client(&address).await;
    observer.handshake("alice", "pw").await.unwrap();
    for table in [&target, &source] {
        query(
            &mut writer,
            &format!("CREATE TABLE {table} (id BIGINT NOT NULL, qty INT, name VARCHAR)"),
        )
        .await
        .unwrap();
    }
    query(
        &mut writer,
        &format!("INSERT INTO {target} VALUES (1,10,'a'),(2,20,'b'),(3,30,NULL)"),
    )
    .await
    .unwrap();
    query(
        &mut writer,
        &format!("INSERT INTO {source} VALUES (7,70,'g'),(8,80,'h')"),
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
    let rows = format!("SELECT id, qty, name FROM {target} ORDER BY id");
    let seeded = head().await;

    query(&mut writer, "BEGIN").await.unwrap();
    for (sql, count) in [
        (format!("INSERT INTO {target} VALUES (4,40,'d')"), "1"),
        (
            format!("UPDATE {target} SET qty = qty + 1 WHERE id >= 2"),
            "3",
        ),
        (format!("DELETE FROM {target} WHERE qty > 30"), "2"),
        (
            format!("INSERT INTO {target} SELECT id, qty, upper(name) FROM {source} WHERE id = 7"),
            "1",
        ),
        (
            format!(
                "MERGE INTO {target} t USING {source} s ON t.id = s.id \
                 WHEN MATCHED THEN UPDATE SET qty = s.qty + 1, name = lower(t.name) \
                 WHEN NOT MATCHED THEN INSERT VALUES (s.id, s.qty, s.name)"
            ),
            "2",
        ),
    ] {
        assert_eq!(query(&mut writer, &sql).await.unwrap(), [count], "{sql}");
    }
    assert_eq!(
        query(&mut writer, &rows).await.unwrap(),
        ["1|10|a", "2|21|b", "7|71|g", "8|80|h"]
    );
    assert_eq!(
        query(&mut observer, &rows).await.unwrap(),
        ["1|10|a", "2|20|b", "3|30|NULL"]
    );
    assert_eq!(head().await, seeded);
    query(&mut writer, "COMMIT").await.unwrap();
    let committed = catalog.load_table(&ident).await.unwrap();
    let snapshot = committed.metadata().current_snapshot().unwrap();
    assert_eq!(snapshot.parent_snapshot_id(), seeded, "one snapshot");
    let committed = Some(snapshot.snapshot_id());
    assert_eq!(
        query(&mut observer, &rows).await.unwrap(),
        ["1|10|a", "2|21|b", "7|71|g", "8|80|h"]
    );

    // ROLLBACK publishes nothing.
    query(&mut writer, "BEGIN").await.unwrap();
    assert_eq!(
        query(&mut writer, &format!("DELETE FROM {target}"))
            .await
            .unwrap(),
        ["4"]
    );
    assert!(query(&mut writer, &rows).await.unwrap().is_empty());
    query(&mut writer, "ROLLBACK").await.unwrap();
    assert_eq!(head().await, committed);
    assert_eq!(
        query(&mut writer, &rows).await.unwrap(),
        ["1|10|a", "2|21|b", "7|71|g", "8|80|h"]
    );

    // Another session commits to the target first: COMMIT fails and writes
    // nothing of the transaction.
    query(&mut writer, "BEGIN").await.unwrap();
    query(
        &mut writer,
        &format!("UPDATE {target} SET qty = 0 WHERE id = 1"),
    )
    .await
    .unwrap();
    query(
        &mut observer,
        &format!("INSERT INTO {target} VALUES (9,90,'i')"),
    )
    .await
    .unwrap();
    let raced = head().await;
    let conflict = sql_status(&mut writer, "COMMIT").await;
    assert_eq!(error_code(&conflict), ErrorCode::SerializationConflict);
    assert_eq!(head().await, raced);
    assert_eq!(
        query(&mut observer, &rows).await.unwrap(),
        ["1|10|a", "2|21|b", "7|71|g", "8|80|h", "9|90|i"]
    );

    // The COMMIT is held at the catalog until it times out: its outcome is
    // unknown, and inspecting the query verifies it without replaying it.
    query(&mut writer, "BEGIN").await.unwrap();
    query(&mut writer, &format!("DELETE FROM {target} WHERE id = 2"))
        .await
        .unwrap();
    query(
        &mut writer,
        &format!("INSERT INTO {target} VALUES (5,50,'e')"),
    )
    .await
    .unwrap();
    relay.arm("POST", &name);
    let (status, ()) = tokio::join!(sql_status(&mut writer, "COMMIT"), relay.reached());
    assert_eq!(field(&status, "sqlstate"), "08007");
    assert_eq!(field(&status, "commit-outcome"), "unknown");
    let id = field(&status, "query-id").to_owned();
    relay.release();
    let inspect = format!("DESCRIBE QUERY '{id}'");
    for _ in 0..2 {
        let report = query(&mut observer, &inspect).await.unwrap();
        assert!(report[0].contains("|write|succeeded|"), "{report:?}");
        assert_eq!(
            query(&mut observer, &rows).await.unwrap(),
            ["1|10|a", "5|50|e", "7|71|g", "8|80|h", "9|90|i"]
        );
    }
    let landed = catalog.load_table(&ident).await.unwrap();
    assert_eq!(
        landed
            .metadata()
            .current_snapshot()
            .unwrap()
            .parent_snapshot_id(),
        raced
    );

    for table in [&target, &source] {
        query(&mut writer, &format!("DROP TABLE {table}"))
            .await
            .unwrap();
    }
    drop(gateway);
    drop(relay);
    std::fs::remove_dir_all(dir).unwrap();
}
