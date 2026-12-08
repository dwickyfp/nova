use std::time::Duration;

use iceberg::{Catalog, NamespaceIdent};
use lakespace_iceberg::catalog;
use lakespace_testkit::catalog_stack::{CatalogStack, PLANNER, WRITER};
use lakespace_testkit::write_support::WRITE_NS;
use serde_json::{Value, json};

use super::{
    Channel, Code, FlightSqlServiceClient, Gateway, Path, dir, password_hash, query, start,
};

async fn clients(
    config: &Path,
    settings: &Value,
) -> (
    Gateway,
    FlightSqlServiceClient<Channel>,
    FlightSqlServiceClient<Channel>,
) {
    std::fs::write(config, settings.to_string()).unwrap();
    let (gateway, address) = start(config);
    std::fs::remove_file(config).unwrap();
    let channel = Channel::from_shared(format!("http://{address}"))
        .unwrap()
        .connect()
        .await
        .unwrap();
    let mut builder = FlightSqlServiceClient::new(channel.clone());
    let mut reader = FlightSqlServiceClient::new(channel);
    builder.handshake("owner", "owner-pw").await.unwrap();
    reader.handshake("reader", "reader-pw").await.unwrap();
    (gateway, builder, reader)
}

/// Match the writer receipt to the catalog's visible snapshot independently of the Flight result.
async fn published(
    pg: &tokio_postgres::Client,
    target: &str,
    reason: &str,
    mode: &str,
    parent: Option<i64>,
) -> i64 {
    let sql = "SELECT r.state, r.refresh_mode, r.expected_snapshot, r.published_snapshot,
                      d.visible_snapshot, r.error_code
               FROM lakespace_engine.engine_objects o
               JOIN lakespace_engine.engine_dynamic_tables d USING (object_id)
               JOIN lakespace_engine.engine_dynamic_refreshes r USING (object_id)
               WHERE o.database_name || '.' || o.schema_name || '.' || o.object_name = $1
                 AND o.dropped_at IS NULL AND r.reason = $2 AND r.state IN ('succeeded','failed')";
    tokio::time::timeout(Duration::from_secs(40), async {
        loop {
            if let Some(row) = pg.query_opt(sql, &[&target, &reason]).await.unwrap() {
                assert_eq!(
                    row.get::<_, &str>(0),
                    "succeeded",
                    "{:?}",
                    row.get::<_, Option<&str>>(5)
                );
                assert_eq!(row.get::<_, &str>(1), mode);
                assert_eq!(row.get::<_, Option<i64>>(2), parent);
                let snapshot = row.get::<_, i64>(3);
                assert_eq!(row.get::<_, Option<i64>>(4), Some(snapshot));
                assert_ne!(Some(snapshot), parent);
                return snapshot;
            }
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
    })
    .await
    .expect("refresh did not reach a terminal state")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn incremental_snapshot_checks_the_readers_current_grants_and_target_policies() {
    let stack = CatalogStack::load();
    let read = stack.catalog_config(PLANNER);
    let write = stack.catalog_config(WRITER);
    let catalog = catalog::connect(&write).await.unwrap();
    let ns = NamespaceIdent::new(WRITE_NS.into());
    if !catalog.namespace_exists(&ns).await.unwrap() {
        catalog
            .create_namespace(&ns, Default::default())
            .await
            .unwrap();
    }
    let suffix = uuid::Uuid::now_v7().simple();
    let database = format!("policy_{suffix}");
    let schema = format!("{database}.{WRITE_NS}");
    let source = format!("{schema}.events_{suffix}");
    let target = format!("{schema}.report_{suffix}");
    let source_grant = json!({"table": source, "row_filter": "id > 0"});
    let target_policy =
        json!({"table": target, "row_filter": "amount >= 20", "masks": {"amount": "-999"}});
    let settings = json!({
        "listen": "127.0.0.1:0",
        "coordinator": {"db":stack.engine_db_config(),"name":database},
        "databases": [{"name": database, "iceberg": {
            "uri": read.uri, "warehouse": read.warehouse, "credential": read.credential,
            "scope": read.scope, "lake_root": stack.lake_root(),
            "storage": {"s3.region": "us-east-1", "s3.path-style-access": "true"},
            "ddl_credential": write.credential, "engine_db": stack.engine_db_config()
        }}],
        "users": [
            {"name": "owner", "salt": "0a0b", "password_sha256": password_hash("0a0b","owner-pw"),
             "default_role": "builder", "roles": ["builder"]},
            {"name": "reader", "salt": "0e0f", "password_sha256": password_hash("0e0f","reader-pw"),
             "default_role": "reader", "roles": ["reader","source_only"]}
        ],
        "roles": [
            {"name": "builder", "grants": [source_grant], "privileges": [
                {"privilege": "create", "on": schema},
                {"privilege": "create dynamic table", "on": schema},
                {"privilege": "ownership", "on": source},
                {"kind": "dynamic_table", "privilege": "ownership", "on": target},
                {"kind": "dynamic_table", "privilege": "select", "on": target}
            ]},
            {"name": "reader", "grants": [source_grant, target_policy], "privileges": [
                {"kind": "dynamic_table", "privilege": "select", "on": target}
            ]},
            {"name": "source_only", "grants": [source_grant, target_policy]}
        ]
    });
    let (pg, connection) =
        tokio_postgres::connect(&stack.engine_db_config(), tokio_postgres::NoTls)
            .await
            .unwrap();
    tokio::spawn(connection);
    let directory = dir();
    let config = directory.join("gateway.json");
    let (gateway, mut owner, mut reader) = clients(&config, &settings).await;
    let read_target = format!("SELECT id, amount FROM {target} ORDER BY id");
    query(
        &mut owner,
        &format!("CREATE TABLE {source} (id BIGINT, amount BIGINT)"),
    )
    .await
    .unwrap();
    query(
        &mut owner,
        &format!("INSERT INTO {source} VALUES (1,10),(2,20)"),
    )
    .await
    .unwrap();
    query(&mut owner, &format!("CREATE DYNAMIC TABLE {target} TARGET_LAG = DOWNSTREAM REFRESH_MODE = INCREMENTAL AS SELECT id, amount FROM {source}")).await.unwrap();
    let initial = published(&pg, &target, "create", "full", None).await;
    assert_eq!(query(&mut reader, &read_target).await.unwrap(), ["2|-999"]);

    query(
        &mut owner,
        &format!("INSERT INTO {source} VALUES (-1,80),(3,15),(4,40)"),
    )
    .await
    .unwrap();
    query(&mut owner, &format!("ALTER DYNAMIC TABLE {target} REFRESH"))
        .await
        .unwrap();
    let delta = published(&pg, &target, "manual", "incremental", Some(initial)).await;
    let expected_owner = ["1|10", "2|20", "3|15", "4|40"];
    let expected_reader = ["2|-999", "4|-999"];
    assert_eq!(
        query(&mut owner, &read_target).await.unwrap(),
        expected_owner
    );
    assert_eq!(
        query(&mut reader, &read_target).await.unwrap(),
        expected_reader
    );
    query(&mut reader, "USE ROLE source_only").await.unwrap();
    assert_eq!(
        query(&mut reader, &read_target).await,
        Err(Code::PermissionDenied)
    );
    drop(gateway);

    // Reload only the reader's source grant. The target grant, policies and publication persist.
    let mut revoked = settings.clone();
    revoked["roles"][1]["grants"] = json!([target_policy]);
    let (gateway, mut owner, mut reader) = clients(&config, &revoked).await;
    assert_eq!(
        query(&mut reader, &read_target).await,
        Err(Code::PermissionDenied)
    );
    assert_eq!(
        query(&mut owner, &read_target).await.unwrap(),
        expected_owner
    );
    drop(gateway);

    let (gateway, mut owner, mut reader) = clients(&config, &settings).await;
    assert_eq!(
        published(&pg, &target, "manual", "incremental", Some(initial)).await,
        delta
    );
    assert_eq!(
        query(&mut reader, &read_target).await.unwrap(),
        expected_reader
    );
    query(&mut owner, &format!("DROP DYNAMIC TABLE {target}"))
        .await
        .unwrap();
    query(&mut owner, &format!("DROP TABLE {source}"))
        .await
        .unwrap();
    drop(gateway);
    std::fs::remove_dir(directory).unwrap();
}
