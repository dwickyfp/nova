use super::row_change::error_code;
use super::transactions::client;
use super::*;
use iceberg::{Catalog, NamespaceIdent, TableIdent};
use lakespace_sql::ErrorCode;
use lakespace_testkit::catalog_stack::{CatalogStack, PLANNER, WRITER};
use lakespace_testkit::write_support::WRITE_NS;
use serde_json::json;

/// The current snapshot of `table`.
async fn current(catalog: &impl Catalog, table: &TableIdent) -> i64 {
    let t = catalog.load_table(table).await.unwrap();
    t.metadata().current_snapshot_id().unwrap()
}

/// The LakeSpace code and message of a statement that fails.
async fn refused(c: &mut FlightSqlServiceClient<Channel>, sql: &str) -> (ErrorCode, String) {
    match c.execute(sql.to_string(), None).await {
        Err(arrow_flight::error::FlightError::Tonic(status)) => {
            (error_code(&status), status.message().to_string())
        }
        other => panic!("{sql}: expected a LakeSpace error, got {other:?}"),
    }
}

/// Change queries through Flight SQL (grammar/query.md §2.1):
///
/// - NSQL-TT-006: `CHANGES (MODE => ALL) AT (...) [END (...)]` returns the
///   insert and delete events of the commits after `AT` through `END`, an
///   update as a delete and an insert, with the stream metadata columns;
/// - NSQL-TT-007: `CHANGES (MODE => APPEND_ONLY)` returns the inserts
///   alone.
///
/// The role's row filter and masks apply to every event. A table that does
/// not track its changes, a range over commits before tracking began, an
/// `END` before `AT` and a point the table never held are refused.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn changes_return_the_events_of_a_range_under_the_role_policy() {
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
    let db = format!("changes_{suffix}");
    let schema = format!("{db}.{WRITE_NS}");
    let [orders, late, plain] = ["orders", "late", "plain"].map(|t| format!("{t}_{suffix}"));
    let full = |t: &str| format!("{schema}.{t}");
    let ident = |t: &str| TableIdent::new(ns.clone(), t.to_string());
    let (o, l, p) = (full(&orders), full(&late), full(&plain));
    let feeds = [format!("{o}_feed"), format!("{l}_feed")];
    let owned: Vec<&String> = [&o, &l, &p].into_iter().chain(&feeds).collect();
    let dir = dir();
    let settings = json!({
        "listen":"127.0.0.1:0",
        "coordinator":{"db":stack.engine_db_config(),"name":format!("ch_{suffix}"),"heartbeat_secs":1},
        "databases":[{"name":db,"iceberg":{"uri":read.uri,"warehouse":read.warehouse,"credential":read.credential,"scope":read.scope,"lake_root":stack.lake_root(),"storage":{"s3.region":"us-east-1","s3.path-style-access":"true"},"ddl_credential":write.credential,"engine_db":stack.engine_db_config()}}],
        "users":[
            {"name":"cy","salt":"0a0b","password_sha256":password_hash("0a0b","pw"),"default_role":"builder","roles":["builder"]},
            {"name":"alice","salt":"0c0d","password_sha256":password_hash("0c0d","pw"),"default_role":"analyst","roles":["analyst"]}],
        "roles":[
            {"name":"builder",
             "grants":owned.iter().map(|t| json!({"table":t})).collect::<Vec<_>>(),
             "privileges":std::iter::once(json!({"privilege":"create","on":schema}))
                .chain(owned.iter().map(|t| json!({"privilege":"ownership","on":t})))
                .collect::<Vec<_>>()},
            {"name":"analyst",
             "grants":[{"table":o,"row_filter":"id <> 3","masks":{"v":"NULL"}}]}]
    });
    let path = dir.join("gateway.json");
    std::fs::write(&path, settings.to_string()).unwrap();
    let (_gateway, address) = start(&path);
    let mut cy = client(&address).await;
    cy.handshake("cy", "pw").await.unwrap();
    let mut alice = client(&address).await;
    alice.handshake("alice", "pw").await.unwrap();

    for t in [&o, &l, &p] {
        query(
            &mut cy,
            &format!("CREATE TABLE {t} (id BIGINT NOT NULL, v INT)"),
        )
        .await
        .unwrap();
        query(&mut cy, &format!("INSERT INTO {t} VALUES (1, 10), (2, 20)"))
            .await
            .unwrap();
    }
    // A stream turns change tracking on; the commits after it are recorded.
    query(&mut cy, &format!("CREATE STREAM {} ON TABLE {o}", feeds[0]))
        .await
        .unwrap();
    let s0 = current(catalog.as_ref(), &ident(&orders)).await;
    query(&mut cy, &format!("INSERT INTO {o} VALUES (3, 30), (4, 40)"))
        .await
        .unwrap();
    let s1 = current(catalog.as_ref(), &ident(&orders)).await;
    query(&mut cy, &format!("UPDATE {o} SET v = v + 1 WHERE id = 1"))
        .await
        .unwrap();
    query(&mut cy, &format!("DELETE FROM {o} WHERE id = 2"))
        .await
        .unwrap();

    let events = |range: &str| {
        format!(
            "SELECT id, v, \"lakespace$action\", \"lakespace$is_update\" FROM {o} {range} \
             ORDER BY \"lakespace$commit_sequence\", id, \"lakespace$action\""
        )
    };
    let all = [
        "3|30|INSERT|false",
        "4|40|INSERT|false",
        "1|10|DELETE|true",
        "1|11|INSERT|true",
        "2|20|DELETE|false",
    ];
    // NSQL-TT-006: every event after AT, through the current snapshot.
    assert_eq!(
        query(
            &mut cy,
            &events(&format!("CHANGES (MODE => ALL) AT (SNAPSHOT => {s0})"))
        )
        .await
        .unwrap(),
        all
    );
    // END bounds the range; AT = END is empty.
    assert_eq!(
        query(
            &mut cy,
            &events(&format!(
                "CHANGES (MODE => ALL) AT (SNAPSHOT => {s0}) END (SNAPSHOT => {s1})"
            ))
        )
        .await
        .unwrap(),
        all[..2]
    );
    assert_eq!(
        query(
            &mut cy,
            &events(&format!(
                "CHANGES (MODE => ALL) AT (SNAPSHOT => {s1}) END (SNAPSHOT => {s1})"
            ))
        )
        .await
        .unwrap(),
        Vec::<String>::new()
    );
    // NSQL-TT-007: inserts only; an update's after image is not one.
    assert_eq!(
        query(
            &mut cy,
            &events(&format!(
                "CHANGES (MODE => APPEND_ONLY) AT (SNAPSHOT => {s0})"
            ))
        )
        .await
        .unwrap(),
        all[..2]
    );
    // The metadata columns name each event's commit; an alias reads them.
    assert_eq!(
        query(
            &mut cy,
            &format!(
                "SELECT count(DISTINCT c.\"lakespace$commit_sequence\"), count(c.\"lakespace$row_id\") \
                 FROM {o} CHANGES (MODE => ALL) AT (SNAPSHOT => {s0}) c"
            )
        )
        .await
        .unwrap(),
        ["3|5"]
    );
    // The role's row filter and mask apply to every event.
    assert_eq!(
        query(
            &mut alice,
            &events(&format!("CHANGES (MODE => ALL) AT (SNAPSHOT => {s0})"))
        )
        .await
        .unwrap(),
        [
            "4|NULL|INSERT|false",
            "1|NULL|DELETE|true",
            "1|NULL|INSERT|true",
            "2|NULL|DELETE|false",
        ]
    );
    // A role without a grant learns nothing of the table's changes.
    let (code, _) = refused(
        &mut alice,
        &format!("SELECT * FROM {p} CHANGES (MODE => ALL) AT (SNAPSHOT => {s0})"),
    )
    .await;
    assert_eq!(code, ErrorCode::PermissionDenied);

    // An untracked table, and a range over commits before tracking began.
    let p0 = current(catalog.as_ref(), &ident(&plain)).await;
    let (code, message) = refused(
        &mut cy,
        &format!("SELECT * FROM {p} CHANGES (MODE => ALL) AT (SNAPSHOT => {p0})"),
    )
    .await;
    assert_eq!(code, ErrorCode::FeatureUnsupported, "{message}");
    assert!(message.contains("does not track its changes"), "{message}");
    let l0 = current(catalog.as_ref(), &ident(&late)).await;
    query(&mut cy, &format!("INSERT INTO {l} VALUES (3, 30)"))
        .await
        .unwrap();
    query(&mut cy, &format!("CREATE STREAM {} ON TABLE {l}", feeds[1]))
        .await
        .unwrap();
    let (code, message) = refused(
        &mut cy,
        &format!("SELECT * FROM {l} CHANGES (MODE => ALL) AT (SNAPSHOT => {l0})"),
    )
    .await;
    assert_eq!(code, ErrorCode::FeatureUnsupported, "{message}");
    assert!(message.contains("cannot be verified"), "{message}");

    // END before AT, and a point before the table existed.
    let (code, message) = refused(
        &mut cy,
        &events(&format!(
            "CHANGES (MODE => ALL) AT (SNAPSHOT => {s1}) END (SNAPSHOT => {s0})"
        )),
    )
    .await;
    assert_eq!(code, ErrorCode::SyntaxError, "{message}");
    let (code, message) = refused(
        &mut cy,
        &events("CHANGES (MODE => ALL) AT (OFFSET => -1 DAY)"),
    )
    .await;
    assert_eq!(code, ErrorCode::SnapshotExpired, "{message}");
    std::fs::remove_dir_all(&dir).ok();
}
