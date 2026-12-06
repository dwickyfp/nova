use super::merge_recovery::Relay;
use super::transactions::{client, sql_status};
use super::*;
use arrow::array::Array;
use iceberg::{Catalog, NamespaceIdent, TableIdent};
use lakespace_iceberg::catalog;
use lakespace_testkit::catalog_stack::{CatalogStack, MAINTENANCE, PLANNER, WRITER};
use lakespace_testkit::write_support::WRITE_NS;
use serde_json::json;

async fn cursor(
    client: &mut FlightSqlServiceClient<Channel>,
    feed: &str,
) -> (Option<i64>, Option<i64>) {
    let info = client
        .execute(format!("DESCRIBE STREAM {feed}"), None)
        .await
        .unwrap();
    let batches: Vec<_> = client
        .do_get(info.endpoint[0].ticket.clone().unwrap())
        .await
        .unwrap()
        .try_collect()
        .await
        .unwrap();
    // DESCRIBE STREAM is one row per property: property, value, ...
    let mut values = std::collections::HashMap::new();
    for batch in &batches {
        let text = |i: usize| {
            batch
                .column(i)
                .as_any()
                .downcast_ref::<arrow::array::StringArray>()
                .unwrap()
                .clone()
        };
        let (properties, value) = (text(0), text(1));
        for row in 0..batch.num_rows() {
            values.insert(
                properties.value(row).to_owned(),
                (!value.is_null(row)).then(|| value.value(row).to_owned()),
            );
        }
    }
    let field = |name: &str| values[name].as_deref().map(|v| v.parse::<i64>().unwrap());
    (field("offset_snapshot_id"), field("current_snapshot_id"))
}

/// The rows of `sql`, or a panic that names the statement's full status.
async fn rows_of(client: &mut FlightSqlServiceClient<Channel>, sql: &str) -> Vec<String> {
    let result = async {
        let info = client.execute(sql.into(), None).await?;
        let ticket = info.endpoint[0].ticket.clone().unwrap();
        let batches: Vec<RecordBatch> = client.do_get(ticket).await?.try_collect().await?;
        Ok::<_, arrow_flight::error::FlightError>(rows(&batches))
    }
    .await;
    result.unwrap_or_else(|e| panic!("{sql}: {e:?}"))
}

/// NSQL-TXN-011: the offset is settled against the exact sink commit.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn commit_and_rollback_a_stream_range_and_verify_an_unknown_commit() {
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
    let db = format!("txstream_{suffix}");
    let schema = format!("{db}.{WRITE_NS}");
    let sink_name = format!("sink_{suffix}");
    let sink = format!("{schema}.{sink_name}");
    let src = format!("{schema}.src_{suffix}");
    let feed = format!("{schema}.feed_{suffix}");
    let other = format!("{schema}.other_{suffix}");
    let dir = dir();
    let relay = Relay::new(&read.uri, &dir);
    let settings = json!({
        "listen":"127.0.0.1:0",
        "coordinator":{"db":stack.engine_db_config(),"name":format!("ts_{suffix}"),"heartbeat_secs":1},
        "pools":[{"name":"default","max_concurrent":3,"queue_len":0,"memory_bytes":268435456,"statement_timeout_ms":7000}],
        "databases":[{"name":db,"iceberg":{"uri":relay.uri,"warehouse":read.warehouse,"credential":read.credential,"scope":read.scope,"lake_root":stack.lake_root(),"storage":{"s3.region":"us-east-1","s3.path-style-access":"true"},"ddl_credential":write.credential,"maintenance_credential":stack.catalog_config(MAINTENANCE).credential,"engine_db":stack.engine_db_config()}}],
        "users":[{"name":"alice","salt":"0a0b","password_sha256":password_hash("0a0b","pw"),"default_role":"builder","roles":["builder"]}],
        "roles":[{"name":"builder","grants":[{"table":src,"row_filter":"id > 0","masks":{"v":"-9"}},{"table":sink},{"table":other},{"table":feed}],
            "privileges":[{"privilege":"create","on":schema},{"privilege":"ownership","on":src},{"privilege":"ownership","on":sink},{"privilege":"ownership","on":other},{"privilege":"ownership","on":feed}]}]
    });
    let path = dir.join("gateway.json");
    std::fs::write(&path, settings.to_string()).unwrap();
    let (gateway, address) = start(&path);
    let mut writer = client(&address).await;
    writer.handshake("alice", "pw").await.unwrap();
    let mut observer = client(&address).await;
    observer.handshake("alice", "pw").await.unwrap();
    for table in [&src, &sink, &other] {
        query(
            &mut writer,
            &format!("CREATE TABLE {table} (id BIGINT,v BIGINT)"),
        )
        .await
        .unwrap();
    }
    query(&mut writer, &format!("CREATE STREAM {feed} ON TABLE {src}"))
        .await
        .unwrap();
    query(
        &mut observer,
        &format!("INSERT INTO {src} VALUES (-1,0),(1,41),(2,42)"),
    )
    .await
    .unwrap();
    let copy = format!("INSERT INTO {sink} SELECT id,v FROM {feed}");
    let rows = format!("SELECT id,v FROM {sink} ORDER BY id");
    let changes = format!("SELECT id FROM {feed} ORDER BY id");
    let ids = TableIdent::new(ns, sink_name.clone());
    let head = || async {
        catalog
            .load_table(&ids)
            .await
            .unwrap()
            .metadata()
            .current_snapshot_id()
    };
    // A table nobody wrote reads as empty outside a transaction.
    assert!(rows_of(&mut observer, &rows).await.is_empty());
    // Private VALUES rows read back through a plain grant, then discarded.
    query(&mut writer, "BEGIN").await.unwrap();
    query(&mut writer, &format!("INSERT INTO {sink} VALUES (9,9)"))
        .await
        .unwrap();
    assert_eq!(query(&mut writer, &rows).await.unwrap(), ["9|9"]);
    query(&mut writer, "ROLLBACK").await.unwrap();
    let initial = head().await;
    let (before, first) = cursor(&mut observer, &feed).await;
    assert!(first.is_some() && first != before);
    query(&mut writer, "BEGIN").await.unwrap();
    assert_eq!(query(&mut writer, &copy).await.unwrap(), ["2"]);
    assert_eq!(query(&mut writer, &rows).await.unwrap(), ["1|-9", "2|-9"]);
    assert!(rows_of(&mut observer, &rows).await.is_empty());
    assert_eq!(cursor(&mut observer, &feed).await.0, before);
    query(&mut writer, "ROLLBACK").await.unwrap();
    assert_eq!(head().await, initial);
    assert_eq!(cursor(&mut observer, &feed).await.0, before);
    assert_eq!(query(&mut observer, &changes).await.unwrap(), ["1", "2"]);

    query(&mut writer, "BEGIN").await.unwrap();
    query(&mut writer, &copy).await.unwrap();
    let duplicate = sql_status(&mut writer, &copy).await;
    assert_eq!(
        duplicate.metadata().get("lakespace-code").unwrap(),
        "LAKESPACE_FEATURE_UNSUPPORTED"
    );
    let aborted = sql_status(&mut writer, "COMMIT").await;
    assert_eq!(
        aborted.metadata().get("lakespace-code").unwrap(),
        "LAKESPACE_TRANSACTION_ABORTED"
    );
    assert_eq!(head().await, initial);
    assert_eq!(cursor(&mut observer, &feed).await.0, before);

    query(&mut writer, "BEGIN").await.unwrap();
    query(&mut writer, &copy).await.unwrap();
    query(&mut observer, &format!("INSERT INTO {src} VALUES (3,43)"))
        .await
        .unwrap();
    query(&mut writer, "COMMIT").await.unwrap();
    let (offset, latest) = cursor(&mut observer, &feed).await;
    assert_eq!(offset, first);
    assert_ne!(offset, latest);
    assert_eq!(query(&mut observer, &changes).await.unwrap(), ["3"]);
    assert_eq!(query(&mut observer, &rows).await.unwrap(), ["1|-9", "2|-9"]);
    let committed = head().await;
    assert_ne!(committed, initial);

    query(&mut writer, "BEGIN").await.unwrap();
    query(&mut writer, &copy).await.unwrap();
    query(
        &mut observer,
        &format!("INSERT INTO {other} SELECT id,v FROM {feed}"),
    )
    .await
    .unwrap();
    let conflict = sql_status(&mut writer, "COMMIT").await;
    assert_eq!(
        conflict.metadata().get("lakespace-sqlstate").unwrap(),
        "40001"
    );
    assert_eq!(head().await, committed);
    assert_eq!(cursor(&mut observer, &feed).await.0, latest);
    assert_eq!(
        query(&mut observer, &format!("SELECT id,v FROM {other}"))
            .await
            .unwrap(),
        ["3|-9"]
    );

    query(&mut observer, &format!("INSERT INTO {src} VALUES (4,44)"))
        .await
        .unwrap();
    query(&mut writer, "BEGIN").await.unwrap();
    query(&mut writer, &copy).await.unwrap();
    relay.arm("POST", &sink_name);
    let (status, ()) = tokio::join!(sql_status(&mut writer, "COMMIT"), relay.reached());
    assert_eq!(
        status.metadata().get("lakespace-sqlstate").unwrap(),
        "08007"
    );
    assert_eq!(
        status.metadata().get("lakespace-commit-outcome").unwrap(),
        "unknown"
    );
    let id = status
        .metadata()
        .get("lakespace-query-id")
        .unwrap()
        .to_str()
        .unwrap();
    let (offset, fourth) = cursor(&mut observer, &feed).await;
    assert_eq!(offset, latest);
    assert_ne!(fourth, latest);
    relay.release();
    let inspect = format!("DESCRIBE QUERY '{id}'");
    for _ in 0..2 {
        let report = query(&mut observer, &inspect).await.unwrap();
        assert!(report[0].contains("|write|succeeded|"), "{report:?}");
        assert_eq!(cursor(&mut observer, &feed).await.0, fourth);
        assert_eq!(
            query(&mut observer, &rows).await.unwrap(),
            ["1|-9", "2|-9", "4|-9"]
        );
    }
    let table = catalog.load_table(&ids).await.unwrap();
    let snapshot = table.metadata().current_snapshot().unwrap();
    assert_eq!(snapshot.parent_snapshot_id(), committed);
    assert!(
        snapshot
            .summary()
            .additional_properties
            .contains_key(lakespace_gateway::consume::MARKER)
    );

    query(&mut observer, &format!("INSERT INTO {src} VALUES (5,45)"))
        .await
        .unwrap();
    query(&mut writer, "BEGIN").await.unwrap();
    assert_eq!(
        query(&mut writer, &format!("{copy} WHERE id < 0"))
            .await
            .unwrap(),
        ["0"]
    );
    query(&mut writer, "COMMIT").await.unwrap();
    let (offset, fifth) = cursor(&mut observer, &feed).await;
    assert_eq!(offset, fifth);
    assert_ne!(offset, fourth);
    assert_eq!(
        query(&mut observer, &rows).await.unwrap(),
        ["1|-9", "2|-9", "4|-9"]
    );
    let filtered = catalog.load_table(&ids).await.unwrap();
    let filtered_snapshot = filtered.metadata().current_snapshot().unwrap();
    assert_eq!(
        filtered_snapshot.parent_snapshot_id(),
        Some(snapshot.snapshot_id())
    );
    assert!(
        filtered_snapshot
            .summary()
            .additional_properties
            .contains_key(lakespace_gateway::consume::MARKER)
    );
    let empty_commit = Some(filtered_snapshot.snapshot_id());
    query(&mut writer, "BEGIN").await.unwrap();
    assert_eq!(query(&mut writer, &copy).await.unwrap(), ["0"]);
    query(&mut writer, "COMMIT").await.unwrap();
    assert_eq!(head().await, empty_commit);
    assert_eq!(cursor(&mut observer, &feed).await.0, fifth);
    query(&mut observer, &format!("INSERT INTO {src} VALUES (6,46)"))
        .await
        .unwrap();
    query(&mut writer, "BEGIN").await.unwrap();
    query(&mut writer, &format!("INSERT INTO {sink} VALUES (7,47)"))
        .await
        .unwrap();
    query(&mut writer, &copy).await.unwrap();
    query(&mut writer, "COMMIT").await.unwrap();
    assert_eq!(
        query(&mut observer, &rows).await.unwrap(),
        ["1|-9", "2|-9", "4|-9", "6|-9", "7|47"]
    );
    let (offset, current) = cursor(&mut observer, &feed).await;
    assert_eq!(offset, current);
    assert_ne!(offset, fifth);

    query(&mut writer, &format!("DROP STREAM {feed}"))
        .await
        .unwrap();
    for table in [&other, &sink, &src] {
        query(&mut writer, &format!("DROP TABLE {table}"))
            .await
            .unwrap();
    }
    drop(gateway);
    drop(relay);
    std::fs::remove_dir_all(dir).unwrap();
}
