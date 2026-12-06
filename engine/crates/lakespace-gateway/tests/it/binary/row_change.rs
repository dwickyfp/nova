use super::merge_recovery::Relay;
use super::transactions::{client, sql_status};
use super::*;
use iceberg::{Catalog, NamespaceIdent, TableIdent};
use lakespace_sql::ErrorCode;
use lakespace_testkit::catalog_stack::{CatalogStack, PLANNER, WRITER};
use lakespace_testkit::write_support::WRITE_NS;
use serde_json::json;

/// A structured field of an error status (`code`, `sqlstate`, ...).
pub(super) fn field<'a>(status: &'a tonic::Status, name: &str) -> &'a str {
    let prefix = "lakespace-";
    status
        .metadata()
        .get(format!("{prefix}{name}").as_str())
        .unwrap()
        .to_str()
        .unwrap()
}

pub(super) fn error_code(status: &tonic::Status) -> ErrorCode {
    let code = field(status, "code");
    *ErrorCode::ALL.iter().find(|c| c.as_str() == code).unwrap()
}

/// `UPDATE` and `DELETE` without `FROM` or `USING` through Flight SQL change exactly the
/// rows their condition selects, in one snapshot of the version they were
/// bound against; a statement that changes nothing commits nothing; a role
/// that reads the table filtered is refused; and a commit whose outcome is
/// unknown is verified by query ID, never replayed.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn update_and_delete_commit_once_against_their_bound_version() {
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
    let db = format!("rows_{suffix}");
    let schema = format!("{db}.{WRITE_NS}");
    let name = format!("items_{suffix}");
    let target = format!("{schema}.{name}");
    let dir = dir();
    let relay = Relay::new(&read.uri, &dir);
    let settings = json!({
        "listen":"127.0.0.1:0",
        "coordinator":{"db":stack.engine_db_config(),"name":format!("rc_{suffix}"),"heartbeat_secs":1},
        "pools":[{"name":"default","max_concurrent":3,"queue_len":0,"memory_bytes":268435456,"statement_timeout_ms":7000}],
        "databases":[{"name":db,"iceberg":{"uri":relay.uri,"warehouse":read.warehouse,"credential":read.credential,"scope":read.scope,"lake_root":stack.lake_root(),"storage":{"s3.region":"us-east-1","s3.path-style-access":"true"},"ddl_credential":write.credential,"engine_db":stack.engine_db_config()}}],
        "users":[
            {"name":"alice","salt":"0a0b","password_sha256":password_hash("0a0b","pw"),"default_role":"builder","roles":["builder"]},
            {"name":"rita","salt":"0c0d","password_sha256":password_hash("0c0d","pw"),"default_role":"regional","roles":["regional"]}
        ],
        "roles":[
            {"name":"builder","grants":[{"table":target}],
             "privileges":[{"privilege":"create","on":schema},{"privilege":"ownership","on":target}]},
            {"name":"regional","grants":[{"table":target,"row_filter":"id > 2"}],
             "privileges":[{"privilege":"update","on":target},{"privilege":"delete","on":target}]}
        ]
    });
    let path = dir.join("gateway.json");
    std::fs::write(&path, settings.to_string()).unwrap();
    let (gateway, address) = start(&path);
    let mut alice = client(&address).await;
    alice.handshake("alice", "pw").await.unwrap();
    let mut rita = client(&address).await;
    rita.handshake("rita", "pw").await.unwrap();
    let rows = format!("SELECT id, qty, name FROM {target} ORDER BY id");

    query(
        &mut alice,
        &format!("CREATE TABLE {target} (id BIGINT NOT NULL, qty INT, name VARCHAR)"),
    )
    .await
    .unwrap();
    query(
        &mut alice,
        &format!("INSERT INTO {target} VALUES (1,10,'a'),(2,20,'b'),(3,30,NULL),(4,NULL,'d')"),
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
    let inserted = head().await;

    // A filtered reader never changes rows, not even the ones it sees.
    for sql in [
        format!("UPDATE {target} SET qty = 0 WHERE id = 3"),
        format!("DELETE FROM {target} WHERE id = 3"),
    ] {
        assert_eq!(
            error_code(&sql_status(&mut rita, &sql).await),
            ErrorCode::PermissionDenied
        );
    }
    assert_eq!(head().await, inserted);

    assert_eq!(
        query(
            &mut alice,
            &format!("UPDATE {target} SET qty = qty + 100, name = upper(name) WHERE id >= 2"),
        )
        .await
        .unwrap(),
        ["3"]
    );
    assert_eq!(
        query(&mut alice, &rows).await.unwrap(),
        ["1|10|a", "2|120|B", "3|130|NULL", "4|NULL|D"]
    );
    let updated = head().await;
    assert_ne!(updated, inserted);

    // A condition that matches no row commits nothing.
    assert_eq!(
        query(&mut alice, &format!("DELETE FROM {target} WHERE id = 99"))
            .await
            .unwrap(),
        ["0"]
    );
    assert_eq!(head().await, updated);
    // A NULL condition does not match.
    assert_eq!(
        query(&mut alice, &format!("DELETE FROM {target} WHERE qty > 100"))
            .await
            .unwrap(),
        ["2"]
    );
    assert_eq!(
        query(&mut alice, &rows).await.unwrap(),
        ["1|10|a", "4|NULL|D"]
    );
    let deleted = head().await;

    assert_eq!(
        error_code(&sql_status(&mut alice, &format!("UPDATE {target} SET id = NULL")).await),
        ErrorCode::ConstraintViolation
    );
    assert_eq!(head().await, deleted);

    // The commit is held at the catalog until the statement times out: its
    // outcome is unknown, and inspecting the query verifies it without
    // sending the change again.
    relay.arm("POST", &name);
    let held = format!("DELETE FROM {target} WHERE id = 1");
    let (status, ()) = tokio::join!(sql_status(&mut alice, &held), relay.reached());
    assert_eq!(field(&status, "sqlstate"), "08007");
    assert_eq!(field(&status, "commit-outcome"), "unknown");
    let id = field(&status, "query-id").to_owned();
    relay.release();
    let inspect = format!("DESCRIBE QUERY '{id}'");
    for _ in 0..2 {
        let report = query(&mut alice, &inspect).await.unwrap();
        assert!(
            report[0].contains("|write|succeeded|")
                && report[0].contains("row_change_commit_verified"),
            "{report:?}"
        );
        assert_eq!(query(&mut alice, &rows).await.unwrap(), ["4|NULL|D"]);
    }
    let landed = catalog.load_table(&ident).await.unwrap();
    assert_eq!(
        landed
            .metadata()
            .current_snapshot()
            .unwrap()
            .parent_snapshot_id(),
        deleted
    );

    query(&mut alice, &format!("DROP TABLE {target}"))
        .await
        .unwrap();
    drop(gateway);
    drop(relay);
    std::fs::remove_dir_all(dir).unwrap();
}
