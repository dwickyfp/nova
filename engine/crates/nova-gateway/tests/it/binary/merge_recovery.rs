use super::*;
use nova_iceberg_write::txn::Coordinator;
use std::time::Duration;

struct Relay {
    _process: Gateway,
    directory: PathBuf,
    uri: String,
}

impl Relay {
    fn new(uri: &str, directory: &Path) -> Self {
        let script =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/it/binary/merge_catalog_fault.py");
        let mut child = Gateway {
            child: Command::new("python3")
                .arg(script)
                .arg(uri)
                .arg(directory)
                .stdout(Stdio::piped())
                .spawn()
                .unwrap(),
            stderr: None,
        };
        let mut address = String::new();
        BufReader::new(child.stdout.take().unwrap())
            .read_line(&mut address)
            .unwrap();
        assert!(address.starts_with("http://127.0.0.1:"));
        Self {
            _process: child,
            directory: directory.into(),
            uri: address.trim().into(),
        }
    }

    fn arm(&self, method: &str, table: &str) {
        let pending = self.directory.join("next-barrier");
        std::fs::write(
            &pending,
            format!("{method} {table} {}", uuid::Uuid::new_v4().simple()),
        )
        .unwrap();
        std::fs::rename(pending, self.directory.join("barrier")).unwrap();
    }

    async fn reached(&self) {
        tokio::time::timeout(Duration::from_secs(15), async {
            while !self.directory.join("reached").exists() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("catalog reached the specified barrier");
    }

    fn release(&self) {
        let barrier = self.directory.join("barrier");
        let gate = std::fs::read_to_string(&barrier).unwrap();
        std::fs::remove_file(barrier).unwrap();
        std::fs::write(
            self.directory.join(gate.split_whitespace().last().unwrap()),
            [],
        )
        .unwrap();
        std::fs::remove_file(self.directory.join("reached")).unwrap();
    }
}

async fn client(address: &str, user: &str) -> FlightSqlServiceClient<Channel> {
    let channel = Channel::from_shared(format!("http://{address}"))
        .unwrap()
        .connect()
        .await
        .unwrap();
    let mut client = FlightSqlServiceClient::new(channel);
    client.handshake(user, &format!("{user}-pw")).await.unwrap();
    client
}

async fn refused_merge(
    c: &mut FlightSqlServiceClient<Channel>,
    sql: &str,
    state: &str,
    outcome: &str,
) -> String {
    let result = tokio::time::timeout(Duration::from_secs(25), c.execute(sql.into(), None))
        .await
        .unwrap_or_else(|_| {
            panic!("Flight MERGE did not return SQLSTATE {state} within 25 seconds")
        });
    let e = match result {
        Err(arrow_flight::error::FlightError::Tonic(e)) => e,
        Ok(_) => panic!("expected MERGE SQLSTATE {state}, received successful FlightInfo"),
        Err(other) => panic!(
            "expected MERGE SQLSTATE {state}, received FlightError variant {:?}",
            std::mem::discriminant(&other)
        ),
    };
    let metadata = e.metadata();
    assert_eq!(
        metadata.get("nova-sqlstate").unwrap().to_str().unwrap(),
        state,
        "gRPC code {:?}",
        e.code()
    );
    assert_eq!(
        metadata
            .get("nova-commit-outcome")
            .unwrap()
            .to_str()
            .unwrap(),
        outcome,
        "gRPC code {:?}",
        e.code()
    );
    metadata
        .get("nova-query-id")
        .unwrap()
        .to_str()
        .unwrap()
        .into()
}

async fn receipt(pg: &tokio_postgres::Client, query_id: &str) -> Option<String> {
    pg.query_opt(
        "SELECT txn_id::text FROM nova_engine.merge_query_receipts WHERE query_id=$1::text::uuid",
        &[&query_id],
    )
    .await
    .unwrap()
    .map(|row| row.get(0))
}

async fn running_receipt(pg: &tokio_postgres::Client, gateway: &str) -> (String, String) {
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let sql = "SELECT q.query_id::text, r.txn_id::text FROM nova_engine.gateway_queries q
                       JOIN nova_engine.merge_query_receipts r USING (query_id)
                       JOIN nova_engine.gateway_instances i USING (instance_id)
                       WHERE i.name=$1 AND q.state='running'";
            if let Some(row) = pg.query_opt(sql, &[&gateway]).await.unwrap() {
                return (row.get(0), row.get(1));
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("MERGE receipt was visible before dispatch")
}

pub(super) async fn verify(path: &Path, writer: &Coordinator, dst: &str) {
    let dir = path.parent().unwrap();
    let mut config: serde_json::Value =
        serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
    let iceberg = &mut config["databases"][0]["iceberg"];
    let relay = Relay::new(iceberg["uri"].as_str().unwrap(), dir);
    iceberg["uri"] = relay.uri.clone().into();
    let db = iceberg["engine_db"].clone();
    let name = format!("merge-{}", uuid::Uuid::now_v7().simple());
    config["coordinator"] = serde_json::json!({"db":db,"name":name,"heartbeat_secs":1});
    config["pools"] = serde_json::json!([{"name":"default","max_concurrent":4,"memory_bytes":268435456,"statement_timeout_ms":7000}]);
    for (user, role) in [("admin", "accountadmin"), ("mixed", "AccountAdmin")] {
        config["users"].as_array_mut().unwrap().push(serde_json::json!({
            "name":user, "salt":"0102", "password_sha256": password_hash("0102", &format!("{user}-pw")),
            "default_role":role, "roles":[role]
        }));
        config["roles"]
            .as_array_mut()
            .unwrap()
            .push(serde_json::json!({"name":role,"grants":[]}));
    }
    std::fs::write(path, config.to_string()).unwrap();
    let (mut gateway, address) = start(path);
    let mut pg = engine_db().await;
    let mut owner = client(&address, "cy").await;
    let dst_name = dst.rsplit('.').next().unwrap();
    let target = dst.split_once('.').unwrap().1;
    let ident = nova_iceberg_write::txn::parse_ident(target).unwrap();
    let count = || async {
        writer
            .load(&ident)
            .await
            .unwrap()
            .metadata()
            .snapshots()
            .count()
    };
    let before = count().await;
    let current = format!("select qty from {dst} where id=4");
    assert_eq!(query(&mut owner, &current).await.unwrap(), ["1004"]);
    let merge = format!(
        "merge into {dst} d using (select id, qty + cast(1 as int) as qty from {dst} where id=4) s on d.id=s.id when matched then update set qty=s.qty"
    );

    // Stop the binder, then stop the writer's OPEN insert after binding.
    // Neither boundary can have admitted a catalog attempt or linked an intent.
    for barrier in [
        "LOCK TABLE nova_engine.engine_objects IN ACCESS EXCLUSIVE MODE",
        "LOCK TABLE nova_engine.write_intents IN SHARE MODE",
    ] {
        let lock = pg.transaction().await.unwrap();
        lock.batch_execute(barrier).await.unwrap();
        let cancelled = refused_merge(&mut owner, &merge, "57014", "none").await;
        lock.rollback().await.unwrap();
        assert!(receipt(&pg, &cancelled).await.is_none());
        assert_eq!(count().await, before);
        assert!(
            query(&mut owner, &format!("describe query '{cancelled}'"))
                .await
                .unwrap()[0]
                .contains("|cancelled|")
        );
    }

    // The receipt is durable while the writer waits for its target gate.
    let gate = writer.store.acquire_gate(target, "fixture").await.unwrap();
    let (cancelled, (recorded_id, txn)) = tokio::join!(
        refused_merge(&mut owner, &merge, "57014", "none"),
        running_receipt(&pg, &name)
    );
    assert_eq!(cancelled, recorded_id);
    let open = writer.store.get(&txn).await.unwrap();
    assert_eq!(open.state, nova_iceberg_write::intent::TxnState::Open);
    assert!(open.attempts.is_empty());
    writer.store.release(target, gate).await.unwrap();
    assert_eq!(
        writer.recover(&txn).await.unwrap().state,
        nova_iceberg_write::intent::TxnState::Aborted
    );
    assert_eq!(count().await, before);

    let gate = writer.store.acquire_gate(target, "fixture").await.unwrap();
    let external = Coordinator {
        port: writer.port.clone(),
        store: nova_iceberg_write::intent::IntentStore::open(dir.join("external-writer")).unwrap(),
        profiles: writer.profiles.clone(),
        profile: writer.profile.clone(),
    };
    let (conflict, (original, txn)) =
        tokio::join!(refused_merge(&mut owner, &merge, "40001", "none"), async {
            let original = running_receipt(&pg, &name).await;
            super::iceberg_stack::append(&external, target, 20000..20001).await;
            writer.store.release(target, gate).await.unwrap();
            original
        });
    assert_eq!(conflict, original);
    assert_eq!(
        writer.store.get(&txn).await.unwrap().state,
        nova_iceberg_write::intent::TxnState::Aborted
    );
    assert_eq!(count().await, before + 1);
    relay.arm("POST", dst_name);
    let (uncertain, ()) = tokio::join!(
        refused_merge(&mut owner, &merge, "08007", "unknown"),
        relay.reached()
    );
    let txn = receipt(&pg, &uncertain)
        .await
        .expect("intent recorded before dispatch");
    assert_eq!(
        writer
            .store
            .idempotent_txn(&format!("merge/query/{uncertain}"))
            .await
            .unwrap(),
        Some(txn.clone())
    );
    assert_eq!(count().await, before + 2);
    gateway.kill().unwrap();
    gateway.wait().unwrap();
    relay.release();
    let (_restarted, address) = start(path);
    let mut owner = client(&address, "cy").await;
    let describe = format!("describe query '{uncertain}'");
    let unobserved = writer.store.get(&txn).await.unwrap();
    assert_eq!(
        unobserved.state,
        nova_iceberg_write::intent::TxnState::Committing
    );
    for denied in ["bob", "mixed"] {
        let mut viewer = client(&address, denied).await;
        if denied == "mixed" {
            viewer
                .execute_update(r#"use role "AccountAdmin""#.into(), None)
                .await
                .unwrap();
        }
        assert_eq!(query(&mut viewer, &describe).await, Err(Code::NotFound));
        assert_eq!(writer.store.get(&txn).await.unwrap(), unobserved);
    }
    let accepted = writer
        .load(&ident)
        .await
        .unwrap()
        .metadata()
        .current_snapshot_id()
        .unwrap();
    for _ in 0..2 {
        assert!(query(&mut owner, &describe).await.unwrap()[0].contains("|write|succeeded|"));
        let retry = writer.recover(&txn).await.unwrap();
        assert_eq!(retry.txn_id, txn);
        assert_eq!(retry.snapshot_id, Some(accepted));
        assert_eq!(retry.attempts.len(), 1);
        assert_eq!(query(&mut owner, &current).await.unwrap(), ["1005"]);
        assert_eq!(count().await, before + 2);
    }

    // Disconnect while the catalog's accepted response is still withheld.
    relay.arm("POST", dst_name);
    let next = merge.clone();
    let call = tokio::spawn(async move { owner.execute(next, None).await });
    relay.reached().await;
    let (interrupted, _) = running_receipt(&pg, &name).await;
    call.abort();
    let _ = call.await;
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let row = pg.query_one("SELECT state, reason FROM nova_engine.gateway_queries WHERE query_id=$1::text::uuid", &[&interrupted]).await.unwrap();
            if row.get::<_, String>(0) == "interrupted" {
                assert_eq!(row.get::<_, String>(1), "disconnected");
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }).await.expect("dropping the RPC interrupted the original statement");
    relay.release();
    let mut admin = client(&address, "admin").await;
    let mut owner = client(&address, "cy").await;
    assert!(
        query(&mut admin, &format!("describe query '{interrupted}'"))
            .await
            .unwrap()[0]
            .contains("|write|succeeded|")
    );
    assert_eq!(query(&mut owner, &current).await.unwrap(), ["1006"]);
    assert_eq!(count().await, before + 3);

    config.as_object_mut().unwrap().remove("coordinator");
    std::fs::write(path, config.to_string()).unwrap();
    let (_unrecorded, address) = start(path);
    let mut owner = client(&address, "cy").await;
    assert_eq!(query(&mut owner, &current).await.unwrap(), ["1006"]);
    refused_merge(&mut owner, &merge, "0A000", "none").await;
    assert_eq!(count().await, before + 3);
}
