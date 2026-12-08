use super::*;
use iceberg::{Catalog, NamespaceIdent, TableIdent};
use lakespace_iceberg::catalog;
use lakespace_testkit::catalog_stack::{CatalogStack, PLANNER, WRITER};
use lakespace_testkit::write_support::WRITE_NS;
use serde_json::json;

pub(super) async fn client(address: &str) -> FlightSqlServiceClient<Channel> {
    let channel = Channel::from_shared(format!("http://{address}"))
        .unwrap()
        .connect()
        .await
        .unwrap();
    FlightSqlServiceClient::new(channel)
}
pub(super) async fn sql_status(
    client: &mut FlightSqlServiceClient<Channel>,
    sql: &str,
) -> tonic::Status {
    let err = client.execute(sql.into(), None).await.unwrap_err();
    let arrow_flight::error::FlightError::Tonic(status) = err else {
        panic!("expected a Flight SQL error")
    };
    *status
}

async fn sql_error(client: &mut FlightSqlServiceClient<Channel>, sql: &str) -> String {
    sql_status(client, sql)
        .await
        .metadata()
        .get("lakespace-code")
        .unwrap()
        .to_str()
        .unwrap()
        .to_owned()
}

async fn assert_prepare_aborted(client: &mut FlightSqlServiceClient<Channel>, query: &str) {
    let Err(arrow_flight::error::FlightError::Tonic(status)) =
        client.prepare(query.to_owned(), None).await
    else {
        panic!("preparing a query in an aborted transaction must fail");
    };
    assert_eq!(
        status.metadata().get("lakespace-code").unwrap(),
        "LAKESPACE_TRANSACTION_ABORTED"
    );
}

// Clients can send parameters with the update command itself or bind them in a separate RPC.
async fn reject_update_batch(
    client: &mut FlightSqlServiceClient<Channel>,
    sql: String,
    batch: RecordBatch,
) {
    use arrow_flight::sql::{
        ActionCreatePreparedStatementRequest, ActionCreatePreparedStatementResult, Any,
        CommandPreparedStatementUpdate, ProstMessageExt,
    };
    let create = ActionCreatePreparedStatementRequest {
        query: sql,
        transaction_id: None,
    };
    let mut created = client
        .do_action(Action::new(
            "CreatePreparedStatement",
            create.as_any().encode_to_vec(),
        ))
        .await
        .unwrap();
    let any = Any::decode(created.message().await.unwrap().unwrap().body).unwrap();
    let handle = any
        .unpack::<ActionCreatePreparedStatementResult>()
        .unwrap()
        .unwrap()
        .prepared_statement_handle;
    let command = CommandPreparedStatementUpdate {
        prepared_statement_handle: handle,
    };
    let descriptor = arrow_flight::FlightDescriptor::new_cmd(command.as_any().encode_to_vec());
    let frames = arrow_flight::encode::FlightDataEncoderBuilder::new()
        .with_flight_descriptor(Some(descriptor))
        .with_schema(batch.schema())
        .build(futures::stream::iter([Ok(batch)]))
        .try_collect::<Vec<_>>()
        .await
        .unwrap();
    let error = match client.do_put(futures::stream::iter(frames)).await {
        Ok(mut reply) => reply.message().await.unwrap_err().code(),
        Err(error) => code(error),
    };
    assert_eq!(error, Code::InvalidArgument);
}

/// NSQL-TXN-001, NSQL-TXN-002, NSQL-TXN-005, NSQL-TXN-006, NSQL-TXN-007, NSQL-TXN-008 and NSQL-TXN-010.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn explicit_append_commits_once_and_disconnect_rolls_back() {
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
    let db = format!("txn_{suffix}");
    let schema = format!("{db}.{WRITE_NS}");
    let name = format!("items_{suffix}");
    let target = format!("{schema}.{name}");
    let other = format!("{schema}.other_{suffix}");
    let dir = dir();
    let relay = super::merge_recovery::Relay::new(&read.uri, &dir);
    let settings = json!({
        "listen":"127.0.0.1:0",
        "coordinator":{"db":stack.engine_db_config(),"name":format!("tx_{suffix}"),"heartbeat_secs":1},
        "pools":[{"name":"default","max_concurrent":2,"queue_len":0,"memory_bytes":268435456,"statement_timeout_ms":7000}],
        "databases":[{"name":db,"iceberg":{"uri":relay.uri,"warehouse":read.warehouse,"credential":read.credential,"scope":read.scope,"lake_root":stack.lake_root(),"storage":{"s3.region":"us-east-1","s3.path-style-access":"true"},"ddl_credential":write.credential,"engine_db":stack.engine_db_config()}}],
        "users":[{"name":"alice","salt":"0a0b","password_sha256":password_hash("0a0b","pw"),"default_role":"builder","roles":["builder"]}],
        "roles":[{"name":"builder","grants":[{"table":target,"row_filter":"id > 0","masks":{"v":"-9"}},{"table":other}],
            "privileges":[{"privilege":"create","on":schema},{"privilege":"ownership","on":target},{"privilege":"ownership","on":other}]}]
    });
    let path = dir.join("gateway.json");
    std::fs::write(&path, settings.to_string()).unwrap();
    let (gateway, address) = start(&path);
    let mut writer = client(&address).await;
    writer.handshake("alice", "pw").await.unwrap();
    let mut observer = client(&address).await;
    observer.handshake("alice", "pw").await.unwrap();
    for t in [&target, &other] {
        query(
            &mut writer,
            &format!("CREATE TABLE {t} (id BIGINT,v BIGINT)"),
        )
        .await
        .unwrap();
    }
    let ident = TableIdent::new(ns, name);
    let snapshot = || async {
        catalog
            .load_table(&ident)
            .await
            .unwrap()
            .metadata()
            .current_snapshot_id()
    };
    let read = format!("SELECT id,v FROM {target} ORDER BY id");
    let insert = |id: i32| format!("INSERT INTO {target} VALUES ({id},88)");
    let before = snapshot().await;
    query(&mut writer, "BEGIN").await.unwrap();
    assert_eq!(writer.execute_update(insert(1), None).await.unwrap(), 1);
    {
        let mut prepared = writer
            .prepare(format!("INSERT INTO {target} VALUES (2,99),(-1,55)"), None)
            .await
            .unwrap();
        assert_eq!(prepared.execute_update().await.unwrap(), 2);
        prepared.close().await.unwrap();
    }
    assert_eq!(query(&mut writer, &read).await.unwrap(), ["1|-9", "2|-9"]);
    assert!(query(&mut observer, &read).await.unwrap().is_empty());
    assert_eq!(snapshot().await, before);
    let commit = writer.execute("COMMIT".into(), None).await.unwrap();
    let commit_id = String::from_utf8(commit.app_metadata.to_vec()).unwrap();
    let _: Vec<RecordBatch> = writer
        .do_get(commit.endpoint[0].ticket.clone().unwrap())
        .await
        .unwrap()
        .try_collect()
        .await
        .unwrap();
    let after = snapshot().await.unwrap();
    assert_eq!(
        catalog
            .load_table(&ident)
            .await
            .unwrap()
            .metadata()
            .snapshot_by_id(after)
            .unwrap()
            .parent_snapshot_id(),
        before
    );
    let committed = ["1|-9", "2|-9"];
    assert_eq!(query(&mut observer, &read).await.unwrap(), committed);
    query(&mut writer, "BEGIN").await.unwrap();
    query(&mut writer, &insert(3)).await.unwrap();
    assert_eq!(
        query(&mut writer, &read).await.unwrap(),
        ["1|-9", "2|-9", "3|-9"]
    );
    query(&mut writer, "ROLLBACK").await.unwrap();
    assert_eq!(query(&mut writer, &read).await.unwrap(), committed);
    assert_eq!(snapshot().await, Some(after));
    query(&mut writer, "BEGIN").await.unwrap();
    query(&mut writer, &insert(3)).await.unwrap();
    assert_eq!(
        sql_error(&mut writer, &format!("INSERT INTO {other} VALUES (1,1)")).await,
        "LAKESPACE_FEATURE_UNSUPPORTED"
    );
    assert_eq!(
        sql_error(&mut writer, "COMMIT").await,
        "LAKESPACE_TRANSACTION_ABORTED"
    );
    assert_eq!(snapshot().await, Some(after));
    query(&mut writer, "BEGIN").await.unwrap();
    query(&mut writer, &insert(3)).await.unwrap();
    let mut occupied = Vec::new();
    for _ in 0..2 {
        let info = observer.execute("SELECT 1".into(), None).await.unwrap();
        occupied.push(info.endpoint[0].ticket.clone().unwrap());
    }
    assert_eq!(
        sql_error(&mut writer, &insert(4)).await,
        "LAKESPACE_RESOURCE_EXHAUSTED"
    );
    for ticket in occupied {
        let _: Vec<RecordBatch> = observer
            .do_get(ticket)
            .await
            .unwrap()
            .try_collect()
            .await
            .unwrap();
    }
    assert_eq!(
        sql_error(&mut writer, "COMMIT").await,
        "LAKESPACE_TRANSACTION_ABORTED"
    );
    assert_eq!(snapshot().await, Some(after));
    query(&mut writer, "BEGIN").await.unwrap();
    query(&mut writer, &insert(4)).await.unwrap();
    // A SELECT can still fail while the client fetches its rows. COMMIT cannot
    // publish the pending write while that earlier statement remains incomplete.
    let unread = writer.execute(read.clone(), None).await.unwrap();
    let ticket = unread.endpoint[0].ticket.clone().unwrap();
    let mut foreign = client(&address).await;
    foreign.set_token(writer.token().unwrap().clone());
    assert_eq!(
        code(foreign.do_get(ticket.clone()).await.unwrap_err()),
        Code::NotFound
    );
    assert_eq!(
        sql_error(&mut writer, "COMMIT").await,
        "LAKESPACE_TRANSACTION_ABORTED"
    );
    assert_eq!(snapshot().await, Some(after));
    assert_eq!(
        code(writer.do_get(ticket).await.unwrap_err()),
        Code::NotFound
    );
    query(&mut writer, "BEGIN").await.unwrap();
    query(&mut writer, &insert(4)).await.unwrap();
    assert_eq!(
        query(&mut writer, &read).await.unwrap(),
        ["1|-9", "2|-9", "4|-9"]
    );
    let token = writer.token().unwrap().clone();
    let mut resumed = client(&address).await;
    resumed.set_token(token);
    assert_eq!(
        query(&mut resumed, "COMMIT").await,
        Err(Code::FailedPrecondition)
    );
    drop(writer);
    // Reuse the still-valid bearer on a new socket. A commit can succeed only after
    // the old transport has discarded its transaction.
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        loop {
            match query(&mut resumed, "COMMIT").await {
                Ok(_) => break,
                Err(Code::FailedPrecondition) => {
                    tokio::time::sleep(std::time::Duration::from_millis(20)).await
                }
                other => panic!("unexpected COMMIT outcome {other:?}"),
            }
        }
    })
    .await
    .expect("disconnect did not discard the open transaction");
    let mut fresh = client(&address).await;
    fresh.handshake("alice", "pw").await.unwrap();
    assert_eq!(query(&mut fresh, &read).await.unwrap(), committed);
    assert_eq!(snapshot().await, Some(after));
    assert_eq!(query(&mut observer, &read).await.unwrap(), committed);
    query(&mut resumed, "BEGIN").await.unwrap();
    query(&mut resumed, &insert(5)).await.unwrap();
    query(&mut observer, &insert(6)).await.unwrap();
    let conflict = sql_status(&mut resumed, "COMMIT").await;
    assert_eq!(
        conflict.metadata().get("lakespace-code").unwrap(),
        "LAKESPACE_SERIALIZATION_CONFLICT"
    );
    assert_eq!(
        conflict.metadata().get("lakespace-sqlstate").unwrap(),
        "40001"
    );
    assert_eq!(
        query(&mut observer, &read).await.unwrap(),
        ["1|-9", "2|-9", "6|-9"]
    );
    let historical = format!("SELECT id,v FROM {target} AT (QUERY => '{commit_id}') ORDER BY id");
    assert_eq!(query(&mut observer, &historical).await.unwrap(), committed);
    query(&mut resumed, "BEGIN").await.unwrap();
    query(&mut resumed, &insert(7)).await.unwrap();
    let parent = snapshot().await;
    relay.arm("POST", ident.name());
    let (reply, ()) = tokio::join!(resumed.execute("COMMIT".into(), None), relay.reached());
    let Err(arrow_flight::error::FlightError::Tonic(status)) = reply else {
        panic!("expected an unknown commit outcome")
    };
    let info = status.metadata();
    assert_eq!(
        info.get("lakespace-code").unwrap(),
        "LAKESPACE_COMMIT_OUTCOME_UNKNOWN"
    );
    assert_eq!(info.get("lakespace-sqlstate").unwrap(), "08007");
    assert_eq!(info.get("lakespace-commit-outcome").unwrap(), "unknown");
    let id = info.get("lakespace-query-id").unwrap().to_str().unwrap();
    relay.release();
    let verified = query(&mut observer, &format!("DESCRIBE QUERY '{id}'"))
        .await
        .unwrap();
    assert!(
        verified[0].contains("|write|succeeded|") && verified[0].contains("append_commit_verified"),
        "{verified:?}"
    );
    assert_eq!(
        query(&mut observer, &read).await.unwrap(),
        ["1|-9", "2|-9", "6|-9", "7|-9"]
    );
    let historical = format!("SELECT id,v FROM {target} AT (QUERY => '{id}') ORDER BY id");
    assert_eq!(
        query(&mut observer, &historical).await.unwrap(),
        ["1|-9", "2|-9", "6|-9", "7|-9"]
    );
    let pg = engine_db().await;
    let key = format!("explicit-append/query/{id}");
    let attempt_count: i32 = pg
        .query_one(
            "SELECT jsonb_array_length(i.body->'attempts') FROM lakespace_engine.write_intents i
             JOIN lakespace_engine.request_idempotency k USING (txn_id) WHERE k.idempotency_key=$1",
            &[&key],
        )
        .await
        .unwrap()
        .get(0);
    assert_eq!(attempt_count, 1);
    let table = catalog.load_table(&ident).await.unwrap();
    assert_eq!(
        table
            .metadata()
            .current_snapshot()
            .unwrap()
            .parent_snapshot_id(),
        parent
    );
    let pivot = format!("SELECT * FROM {target} PIVOT (COUNT(v) FOR id IN (ANY ORDER BY id))");
    query(&mut resumed, "BEGIN").await.unwrap();
    query(&mut resumed, &insert(8)).await.unwrap();
    assert_eq!(query(&mut resumed, &pivot).await.unwrap(), ["1|1|1|1|1"]);
    assert_eq!(query(&mut observer, &pivot).await.unwrap(), ["1|1|1|1"]);
    let mut foreign = client(&address).await;
    foreign.set_token(resumed.token().unwrap().clone());
    assert_eq!(
        code(foreign.prepare(pivot.clone(), None).await.err().unwrap()),
        Code::FailedPrecondition
    );
    let prepared = resumed.prepare(pivot.clone(), None).await.unwrap();
    assert_eq!(prepared.dataset_schema().unwrap().fields().len(), 5);
    prepared.close().await.unwrap();
    query(&mut resumed, "COMMIT").await.unwrap();
    for reader in [&mut resumed, &mut observer] {
        assert_eq!(query(reader, &pivot).await.unwrap(), ["1|1|1|1|1"]);
    }
    let settled = snapshot().await;
    query(&mut resumed, "BEGIN").await.unwrap();
    query(&mut resumed, &insert(9)).await.unwrap();
    let mut bad = resumed.prepare(insert(10), None).await.unwrap();
    let batch = RecordBatch::try_from_iter([(
        "v",
        Arc::new(Int32Array::from(vec![1, 2])) as arrow::array::ArrayRef,
    )])
    .unwrap();
    bad.set_parameters(batch.clone()).unwrap();
    assert_eq!(
        code(bad.execute_update().await.unwrap_err()),
        Code::InvalidArgument
    );
    assert_prepare_aborted(&mut resumed, &pivot).await;
    assert_eq!(
        sql_error(&mut resumed, "COMMIT").await,
        "LAKESPACE_TRANSACTION_ABORTED"
    );
    assert_eq!(snapshot().await, settled);
    bad.close().await.unwrap();
    query(&mut resumed, "BEGIN").await.unwrap();
    query(&mut resumed, &insert(9)).await.unwrap();
    reject_update_batch(&mut resumed, insert(10), batch).await;
    assert_eq!(
        sql_error(&mut resumed, "COMMIT").await,
        "LAKESPACE_TRANSACTION_ABORTED"
    );
    assert_eq!(snapshot().await, settled);

    query(&mut resumed, "BEGIN").await.unwrap();
    query(&mut resumed, &insert(9)).await.unwrap();
    let unread = resumed.execute(read.clone(), None).await.unwrap();
    assert_prepare_aborted(&mut resumed, &pivot).await;
    query(&mut resumed, "ROLLBACK").await.unwrap();
    assert_eq!(
        code(
            resumed
                .do_get(unread.endpoint[0].ticket.clone().unwrap())
                .await
                .unwrap_err()
        ),
        Code::NotFound
    );
    assert_eq!(query(&mut resumed, &pivot).await.unwrap(), ["1|1|1|1|1"]);

    query(&mut resumed, "BEGIN").await.unwrap();
    query(&mut resumed, &insert(9)).await.unwrap();
    // Leave the client window full while ROLLBACK invalidates a DoGet already in progress.
    let nums = (0..256)
        .map(|n| format!("({n})"))
        .collect::<Vec<_>>()
        .join(",");
    let streamed = format!(
        "SELECT t.id, '{}', a.n, b.n FROM {target} t CROSS JOIN (VALUES {nums}) a(n)
        CROSS JOIN (VALUES {nums}) b(n) WHERE t.id=9",
        "x".repeat(2048)
    );
    let info = resumed.execute(streamed, None).await.unwrap();
    let mut flight = resumed
        .do_get(info.endpoint[0].ticket.clone().unwrap())
        .await
        .unwrap();
    let first = flight.try_next().await.unwrap().unwrap();
    assert!(first.num_rows() > 0);
    query(&mut resumed, "ROLLBACK").await.unwrap();
    let end = flight
        .try_for_each(|_| futures::future::ready(Ok(())))
        .await
        .unwrap_err();
    assert_eq!(code(end), Code::FailedPrecondition);
    assert_eq!(snapshot().await, settled);

    query(&mut resumed, "BEGIN").await.unwrap();
    query(&mut resumed, &insert(9)).await.unwrap();
    let uuid = table.metadata().uuid();
    let trigger = format!("reject_receipt_{suffix}");
    pg.batch_execute(&format!(
        "CREATE FUNCTION lakespace_engine.{trigger}() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'injected receipt failure'; END $$;
        CREATE TRIGGER {trigger} BEFORE INSERT ON lakespace_engine.merge_query_receipts FOR EACH ROW
        WHEN (NEW.table_uuid = '{uuid}'::uuid) EXECUTE FUNCTION lakespace_engine.{trigger}()"
    ))
    .await
    .unwrap();
    let posts = || {
        std::fs::read_to_string(dir.join("table-posts"))
            .unwrap()
            .lines()
            .filter(|t| *t == ident.name())
            .count()
    };
    let before_posts = posts();
    let refused = sql_status(&mut resumed, "COMMIT").await;
    assert_eq!(
        refused.metadata().get("lakespace-code").unwrap(),
        "LAKESPACE_STORAGE_UNAVAILABLE"
    );
    let id = refused
        .metadata()
        .get("lakespace-query-id")
        .unwrap()
        .to_str()
        .unwrap();
    let row = pg.query_one("SELECT i.state, jsonb_array_length(i.body->'attempts') FROM lakespace_engine.write_intents i
            JOIN lakespace_engine.request_idempotency k USING (txn_id) WHERE k.idempotency_key=$1", &[&format!("explicit-append/query/{id}")]).await.unwrap();
    assert_eq!(row.get::<_, String>(0), "ABORTED");
    assert_eq!(row.get::<_, i32>(1), 0);
    assert_eq!(posts(), before_posts);
    assert_eq!(snapshot().await, settled);
    pg.batch_execute(&format!("DROP TRIGGER {trigger} ON lakespace_engine.merge_query_receipts; DROP FUNCTION lakespace_engine.{trigger}()")).await.unwrap();
    for t in [&other, &target] {
        query(&mut observer, &format!("DROP TABLE {t}"))
            .await
            .unwrap();
    }
    drop(gateway);
    drop(relay);
    std::fs::remove_dir_all(dir).unwrap();
}
