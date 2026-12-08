use super::row_change::error_code;
use super::transactions::client;
use super::*;
use iceberg::{Catalog, NamespaceIdent, TableIdent};
use lakespace_sql::ErrorCode;
use lakespace_testkit::catalog_stack::{CatalogStack, PLANNER, WRITER};
use lakespace_testkit::write_support::WRITE_NS;
use serde_json::json;

/// A database the deployment configures without write credentials reads
/// its tables but takes no DML: `INSERT`, `INSERT OVERWRITE`, `UPDATE`,
/// `DELETE` and `MERGE` into one of its tables fail with
/// `LAKESPACE_FEATURE_UNSUPPORTED` and commit nothing, its owner's included.
/// The same table written through a database with write credentials takes
/// them.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn a_database_without_write_credentials_refuses_every_dml() {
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
    let (db, ro) = (format!("rw_{suffix}"), format!("ro_{suffix}"));
    let name = format!("facts_{suffix}");
    let (t, r) = (
        format!("{db}.{WRITE_NS}.{name}"),
        format!("{ro}.{WRITE_NS}.{name}"),
    );
    let ident = TableIdent::new(ns.clone(), name.clone());
    let dir = dir();
    let source = |writes: bool| {
        let mut iceberg = json!({"uri":read.uri,"warehouse":read.warehouse,"credential":read.credential,"scope":read.scope,"lake_root":stack.lake_root(),"storage":{"s3.region":"us-east-1","s3.path-style-access":"true"}});
        if writes {
            iceberg["ddl_credential"] = json!(write.credential);
            iceberg["engine_db"] = json!(stack.engine_db_config());
        }
        iceberg
    };
    let settings = json!({
        "listen":"127.0.0.1:0",
        "coordinator":{"db":stack.engine_db_config(),"name":format!("ro_{suffix}"),"heartbeat_secs":1},
        "databases":[{"name":db,"iceberg":source(true)},{"name":ro,"iceberg":source(false)}],
        "users":[{"name":"cy","salt":"0a0b","password_sha256":password_hash("0a0b","pw"),"default_role":"builder","roles":["builder"]}],
        "roles":[{"name":"builder",
            "grants":[{"table":t},{"table":r}],
            "privileges":[{"privilege":"create","on":format!("{db}.{WRITE_NS}")},
                          {"privilege":"ownership","on":t},{"privilege":"ownership","on":r}]}]
    });
    let path = dir.join("gateway.json");
    std::fs::write(&path, settings.to_string()).unwrap();
    let (_gateway, address) = start(&path);
    let mut cy = client(&address).await;
    cy.handshake("cy", "pw").await.unwrap();

    query(
        &mut cy,
        &format!("CREATE TABLE {t} (id BIGINT NOT NULL, v INT)"),
    )
    .await
    .unwrap();
    query(&mut cy, &format!("INSERT INTO {t} VALUES (1, 10), (2, 20)"))
        .await
        .unwrap();
    let head = || async {
        catalog
            .load_table(&ident)
            .await
            .unwrap()
            .metadata()
            .current_snapshot_id()
    };
    let before = head().await;
    // The read-only database reads the same table.
    assert_eq!(
        query(&mut cy, &format!("SELECT id, v FROM {r} ORDER BY id"))
            .await
            .unwrap(),
        ["1|10", "2|20"]
    );
    for dml in [
        format!("INSERT INTO {r} VALUES (3, 30)"),
        format!("INSERT INTO {r} SELECT id + 10, v FROM {t}"),
        format!("INSERT OVERWRITE INTO {r} SELECT id, v FROM {t}"),
        format!("UPDATE {r} SET v = 0 WHERE id = 1"),
        format!("DELETE FROM {r} WHERE id = 1"),
        format!(
            "MERGE INTO {r} d USING (SELECT 1 AS id, 5 AS v) s ON d.id = s.id \
             WHEN MATCHED THEN UPDATE SET v = s.v"
        ),
    ] {
        match cy.execute(dml.clone(), None).await {
            Err(arrow_flight::error::FlightError::Tonic(status)) => {
                assert_eq!(
                    error_code(&status),
                    ErrorCode::FeatureUnsupported,
                    "{dml}: {}",
                    status.message()
                );
            }
            other => panic!("{dml}: expected a LakeSpace error, got {other:?}"),
        }
    }
    assert_eq!(head().await, before);
    // The writable database still takes DML on the same table.
    query(&mut cy, &format!("UPDATE {t} SET v = 11 WHERE id = 1"))
        .await
        .unwrap();
    assert_eq!(
        query(&mut cy, &format!("SELECT v FROM {r} WHERE id = 1"))
            .await
            .unwrap(),
        ["11"]
    );
    query(
        &mut cy,
        &format!("INSERT INTO {t} SELECT id + 10, v FROM {r}"),
    )
    .await
    .unwrap();
    let mut action = cy
        .do_action(arrow_flight::Action::new(
            "CatalogLineage",
            json!({"name":[db,WRITE_NS,name]}).to_string().into_bytes(),
        ))
        .await
        .unwrap();
    let answer: serde_json::Value =
        serde_json::from_slice(&action.message().await.unwrap().unwrap().body).unwrap();
    let physical = catalog
        .load_table(&ident)
        .await
        .unwrap()
        .metadata()
        .uuid()
        .to_string();
    assert_eq!(answer["anchor"]["kind"], "engine");
    assert!(
        answer["edges"]
            .as_array()
            .unwrap()
            .iter()
            .any(|edge| edge["upstream"] == true
                && edge["endpoint"]
                    == json!({
            "kind":"external_iceberg","catalog":ro,"table_uuid":physical}))
    );
    let (owner, connection) =
        tokio_postgres::connect(&stack.engine_db_owner_config(), tokio_postgres::NoTls)
            .await
            .unwrap();
    tokio::spawn(connection);
    owner.execute("INSERT INTO lakespace_engine.external_lineage_approvals(catalog_identity,iceberg_uuid,engine_id,operator_name) VALUES($1,$2::text::uuid,$3::text::uuid,'operator')",
        &[&ro, &physical, &answer["anchor"]["object_id"].as_str().unwrap()]).await.unwrap();
    let mut action = cy
        .do_action(arrow_flight::Action::new(
            "CatalogLineage",
            json!({"name":[db,WRITE_NS,name]}).to_string().into_bytes(),
        ))
        .await
        .unwrap();
    let linked: serde_json::Value =
        serde_json::from_slice(&action.message().await.unwrap().unwrap().body).unwrap();
    let external = linked["edges"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["endpoint"]["kind"] == "external_iceberg")
        .unwrap();
    assert_eq!(external["endpoint"]["table_uuid"], physical);
    assert_eq!(
        external["mapping"]["object_id"],
        answer["anchor"]["object_id"]
    );
    assert_eq!(
        linked["edges"].as_array().unwrap().len(),
        answer["edges"].as_array().unwrap().len()
    );
    query(&mut cy, &format!("DROP TABLE {t}")).await.unwrap();
    query(
        &mut cy,
        &format!("CREATE TABLE {t} (id BIGINT NOT NULL, v INT)"),
    )
    .await
    .unwrap();
    let mut action = cy
        .do_action(arrow_flight::Action::new(
            "CatalogLineage",
            json!({"name":[db,WRITE_NS,name]}).to_string().into_bytes(),
        ))
        .await
        .unwrap();
    let recreated: serde_json::Value =
        serde_json::from_slice(&action.message().await.unwrap().unwrap().body).unwrap();
    assert_eq!(recreated["anchor"]["kind"], "engine");
    assert_ne!(recreated["anchor"], answer["anchor"]);
    assert!(recreated["edges"].as_array().unwrap().is_empty());
    std::fs::remove_dir_all(&dir).ok();
}
