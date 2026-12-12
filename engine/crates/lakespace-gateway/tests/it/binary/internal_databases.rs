use super::row_change::error_code;
use super::transactions::client;
use super::*;
use iceberg::{Catalog, NamespaceIdent};
use lakespace_iceberg::catalog::RestCatalogConfig;
use lakespace_sql::ErrorCode;
use lakespace_testkit::catalog_stack::{CatalogStack, MAINTENANCE, PLANNER, WRITER};
use serde_json::json;

/// The `lakespace-code` of a statement the gateway refuses.
async fn refused(c: &mut FlightSqlServiceClient<Channel>, sql: &str) -> ErrorCode {
    match c.execute(sql.into(), None).await {
        Err(arrow_flight::error::FlightError::Tonic(status)) => error_code(&status),
        other => panic!("{sql}: expected a refusal, got {other:?}"),
    }
}

/// The notice a statement leaves, if any.
async fn notice(c: &mut FlightSqlServiceClient<Channel>, sql: &str) -> Option<String> {
    let info = c.execute(sql.into(), None).await.unwrap();
    info.try_decode_schema()
        .unwrap()
        .metadata()
        .get("lakespace.warning")
        .cloned()
}

/// An internal database (grammar/ddl.md §2) through the gateway, with the
/// catalog stack's Polaris: `CREATE DATABASE` needs `CREATE DATABASE` on
/// the account and makes a Polaris catalog of its own at its own folder;
/// the role that made it creates a schema and a table there, writes rows
/// and reads them back; the database is recorded `ready` and served again
/// after a restart; a repeated create is `LAKESPACE_OBJECT_EXISTS` (a
/// notice with `IF NOT EXISTS`). `DROP DATABASE` refuses it while it holds
/// a table (`RESTRICT`) and to a role that did not make it; `CASCADE`
/// removes its record and its Polaris catalog, and the name can be taken
/// again by an empty database. A configured database is not dropped. Without an
/// internal catalog configured, `CREATE DATABASE` is refused with a
/// message that says so.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn create_database_makes_an_internal_database_its_role_builds_in() {
    let stack = CatalogStack::load();
    let (read, write, maintain) = (
        stack.catalog_config(PLANNER),
        stack.catalog_config(WRITER),
        stack.catalog_config(MAINTENANCE),
    );
    let suffix = uuid::Uuid::now_v7().simple();
    let (lake, db) = (format!("lake_{suffix}"), format!("internal_{suffix}"));
    let (schema, table) = (format!("{db}.sales"), format!("{db}.sales.orders"));
    let list = [
        "NAMESPACE_LIST",
        "TABLE_LIST",
        "NAMESPACE_READ_PROPERTIES",
        "TABLE_READ_PROPERTIES",
    ];
    let with = |extra: &[&str]| -> Vec<String> {
        extra
            .iter()
            .chain(list.iter())
            .map(|p| (*p).to_owned())
            .collect()
    };
    let internal = json!({
        "template": lake,
        "management_uri": stack.management_uri(),
        "admin_credential": stack.root_credential(),
        "realm": stack.realm(),
        "lake_root": format!("s3://{}/databases", stack.bucket()),
        "storage_config": stack.storage_config(),
        "catalog_roles": [
            {"catalog_role": "engine_plan", "principal_role": PLANNER,
             "privileges": with(&["TABLE_READ_DATA"])},
            {"catalog_role": "engine_write", "principal_role": WRITER,
             "privileges": with(&["TABLE_WRITE_DATA", "TABLE_CREATE", "TABLE_DROP",
                 "TABLE_MANAGE_STRUCTURE", "TABLE_WRITE_PROPERTIES", "NAMESPACE_CREATE",
                 "NAMESPACE_DROP", "NAMESPACE_WRITE_PROPERTIES"])},
            {"catalog_role": "engine_maintain", "principal_role": MAINTENANCE,
             "privileges": with(&["TABLE_WRITE_DATA", "TABLE_REMOVE_SNAPSHOTS"])}
        ]
    });
    let settings = |internal: Option<&serde_json::Value>| {
        let mut s = json!({
            "listen": "127.0.0.1:0",
            "coordinator": {"db": stack.engine_db_config(), "name": format!("internal-{suffix}")},
            "databases": [{"name": lake, "iceberg": {
                "uri": read.uri, "warehouse": read.warehouse, "credential": read.credential,
                "scope": read.scope, "lake_root": stack.lake_root(),
                "storage": {"s3.region": "us-east-1", "s3.path-style-access": "true"},
                "ddl_credential": write.credential, "maintenance_credential": maintain.credential,
                "maintenance_workers": 0, "engine_db": stack.engine_db_config()}}],
            "users": [
                {"name": "cy", "salt": "0a0b", "password_sha256": password_hash("0a0b", "pw"),
                 "default_role": "builder", "roles": ["builder"]},
                {"name": "bob", "salt": "0c0d", "password_sha256": password_hash("0c0d", "pw"),
                 "default_role": "reader", "roles": ["reader"]}],
            "roles": [
                {"name": "builder", "grants": [{"table": table}], "privileges": [
                    {"privilege": "create database", "on": "account"},
                    {"privilege": "create", "on": db},
                    {"privilege": "create", "on": schema},
                    {"privilege": "ownership", "on": table}]},
                {"name": "reader", "grants": []}]
        });
        match internal {
            Some(i) => s["internal_catalog"] = i.clone(),
            None => {
                // Privileges on a database no one configured need an internal catalog.
                s["roles"][0]["privileges"] =
                    json!([{"privilege": "create database", "on": "account"}]);
                s["roles"][0]["grants"] = json!([]);
            }
        }
        s
    };
    let dir = dir();
    let path = dir.join("gateway.json");

    // Without an internal catalog the statement says what is missing.
    std::fs::write(&path, settings(None).to_string()).unwrap();
    let (gateway, address) = start(&path);
    let mut cy = client(&address).await;
    cy.handshake("cy", "pw").await.unwrap();
    match cy.execute(format!("create database {db}"), None).await {
        Err(arrow_flight::error::FlightError::Tonic(status)) => {
            assert_eq!(error_code(&status), ErrorCode::FeatureUnsupported);
            assert!(
                status.message().contains("no internal catalog configured"),
                "{status:?}"
            );
        }
        other => panic!("expected a refusal, got {other:?}"),
    }
    drop(gateway);

    std::fs::write(&path, settings(Some(&internal)).to_string()).unwrap();
    let (gateway, address) = start(&path);
    let mut cy = client(&address).await;
    cy.handshake("cy", "pw").await.unwrap();
    let mut bob = client(&address).await;
    bob.handshake("bob", "pw").await.unwrap();

    // Only a role with CREATE DATABASE makes one.
    assert_eq!(
        refused(&mut bob, &format!("create database {db}")).await,
        ErrorCode::PermissionDenied
    );
    assert_eq!(
        notice(&mut cy, &format!("create database {db}")).await,
        None
    );

    // Polaris holds a catalog of its own for it, at its own folder.
    let warehouse = format!("lakespace_{db}");
    let own = |credential: &str| RestCatalogConfig {
        uri: read.uri.clone(),
        warehouse: warehouse.clone(),
        credential: credential.to_owned(),
        scope: read.scope.clone(),
    };
    let writer = lakespace_iceberg::catalog::connect(&own(&write.credential))
        .await
        .unwrap();
    // NSQL-NAME-003: it holds schema `public` and nothing else.
    let namespaces = writer.list_namespaces(None).await.unwrap();
    assert_eq!(
        namespaces,
        [NamespaceIdent::new("public".into())],
        "{namespaces:?}"
    );

    // Its maker builds in it: a schema, a table, rows, and reads them back.
    query(&mut cy, &format!("create schema {schema}"))
        .await
        .unwrap();
    assert!(
        writer
            .namespace_exists(&NamespaceIdent::new("sales".into()))
            .await
            .unwrap()
    );
    query(
        &mut cy,
        &format!("create table {table} (id BIGINT, amount DOUBLE)"),
    )
    .await
    .unwrap();
    query(
        &mut cy,
        &format!("insert into {table} values (1, 9.5), (2, 20.0)"),
    )
    .await
    .unwrap();
    let select = format!("select count(*), sum(amount) from {table}");
    assert_eq!(query(&mut cy, &select).await, Ok(vec!["2|29.5".into()]));
    let location = writer
        .load_table(&iceberg::TableIdent::from_strs(["sales", "orders"]).unwrap())
        .await
        .unwrap()
        .metadata()
        .location()
        .to_owned();
    assert!(
        location.starts_with(&format!("s3://{}/databases/{db}/", stack.bucket())),
        "{location}"
    );

    // The name is taken now, as a statement or with IF NOT EXISTS.
    assert_eq!(
        refused(&mut cy, &format!("create database {db}")).await,
        ErrorCode::ObjectExists
    );
    assert!(
        notice(&mut cy, &format!("create database if not exists {db}"))
            .await
            .unwrap()
            .contains("already exists")
    );
    assert_eq!(
        refused(&mut cy, &format!("create database {lake}")).await,
        ErrorCode::ObjectExists
    );
    // The configured database is not dropped in SQL.
    assert_eq!(
        refused(&mut cy, &format!("drop database {lake}")).await,
        ErrorCode::FeatureUnsupported
    );

    // The engine database records it ready, with no address or credential.
    let (pg, connection) =
        tokio_postgres::connect(&stack.engine_db_config(), tokio_postgres::NoTls)
            .await
            .unwrap();
    tokio::spawn(connection);
    let row = pg
        .query_one(
            "SELECT warehouse, owner_role, state FROM lakespace_engine.internal_databases \
             WHERE database_name = $1",
            &[&db],
        )
        .await
        .unwrap();
    assert_eq!(
        (
            row.get::<_, String>(0),
            row.get::<_, String>(1),
            row.get::<_, String>(2)
        ),
        (warehouse.clone(), "builder".to_owned(), "ready".to_owned())
    );

    // A gateway that starts later serves it.
    drop(gateway);
    let (_gateway, address) = start(&path);
    let mut cy = client(&address).await;
    cy.handshake("cy", "pw").await.unwrap();
    assert_eq!(query(&mut cy, &select).await, Ok(vec!["2|29.5".into()]));

    // DROP DATABASE: RESTRICT (the default) refuses while it holds a
    // table, a role that did not create it may not, CASCADE drops it.
    assert_eq!(
        refused(&mut cy, &format!("drop database {db}")).await,
        ErrorCode::DependentObjects
    );
    assert_eq!(query(&mut cy, &select).await, Ok(vec!["2|29.5".into()]));
    let mut bob = client(&address).await;
    bob.handshake("bob", "pw").await.unwrap();
    assert_eq!(
        refused(&mut bob, &format!("drop database {db} cascade")).await,
        ErrorCode::PermissionDenied
    );
    query(&mut cy, &format!("drop database {db} cascade"))
        .await
        .unwrap();
    // Its record and its Polaris catalog are gone, and so is the database.
    let left = pg
        .query(
            "SELECT state FROM lakespace_engine.internal_databases WHERE database_name = $1",
            &[&db],
        )
        .await
        .unwrap();
    assert!(left.is_empty());
    let gone = match lakespace_iceberg::catalog::connect(&own(&write.credential)).await {
        Err(_) => true,
        Ok(catalog) => catalog.list_namespaces(None).await.is_err(),
    };
    assert!(gone, "the catalog of {db} is still served");
    assert!(
        notice(&mut cy, &format!("drop database if exists {db}"))
            .await
            .unwrap()
            .contains("does not exist")
    );
    // The name can be taken again, and the new database is empty.
    assert_eq!(
        notice(&mut cy, &format!("create database {db}")).await,
        None
    );
    assert_eq!(
        query(&mut cy, &format!("show schemas in database {db}"))
            .await
            .map(|rows| rows.iter().any(|r| r.starts_with("sales|"))),
        Ok(false)
    );
    query(&mut cy, &format!("drop database {db}"))
        .await
        .unwrap();
    std::fs::remove_dir_all(dir).ok();
}
