//! The engine object catalog (`objects.rs`, migrations
//! `0013_object_catalog.sql` and `0014_object_clock.sql`) on the catalog
//! stack's PostgreSQL 17.
//!
//! Each test builds a scratch schema as the schema owner, applies the
//! migration there, grants the engine's application login as
//! `catalog-stack/bootstrap.sh` grants it, runs the store as that login and
//! removes the schema. The shared `nova_engine` schema is never touched.
//!
//! - objects round-trip; every change is a compare-and-swap on `revision`;
//!   a name or table UUID is held by one live object;
//! - views: RESTRICT names the views that read an object, CASCADE drops
//!   them transitively in one transaction, a dropped source cannot be read
//!   by a new view;
//! - UNDROP restores an object, under a new name when its own is taken;
//! - a view created while its source is dropped never survives the drop;
//! - every committed change moves the change counter once, and a reader
//!   never sees the counter ahead of the rows it counts; a scan pages
//!   through every object, live or dropped; `missing` names purged IDs;
//! - the application login cannot change the schema;
//! - the migration reverses and applies again.
//!
//! Run with `cargo test -p nova-gateway --test it -- --ignored objects::`
//! after setting up `engine/catalog-stack/`.

use std::panic::AssertUnwindSafe;
use std::sync::Arc;

use futures::FutureExt;
use nova_gateway::objects::{Change, Kind, NewKind, NewObject, ObjectCatalog, ObjectName};
use nova_sql::error::ErrorCode;
use nova_testkit::catalog_stack::CatalogStack;

const UP: &str = concat!(
    include_str!("../../migrations/0013_object_catalog.sql"),
    include_str!("../../migrations/0014_object_clock.sql"),
);
const DOWN: &str = concat!(
    include_str!("../../migrations/down/0014_object_clock.sql"),
    include_str!("../../migrations/down/0013_object_catalog.sql"),
);

async fn owner(stack: &CatalogStack) -> tokio_postgres::Client {
    let (client, connection) =
        tokio_postgres::connect(&stack.engine_db_owner_config(), tokio_postgres::NoTls)
            .await
            .expect("the engine database refused its owner");
    tokio::spawn(connection);
    client
}

fn in_schema(sql: &str, schema: &str) -> String {
    sql.replace("nova_engine.", &format!("{schema}."))
}

/// Runs `body` against a scratch schema holding the migration, as the
/// application login, and removes the schema whatever happens.
async fn with_schema<F, Fut>(body: F)
where
    F: FnOnce(CatalogStack, String) -> Fut,
    Fut: std::future::Future<Output = ()>,
{
    let stack = CatalogStack::load();
    let schema = format!("t_objects_{}", uuid::Uuid::now_v7().simple());
    let admin = owner(&stack).await;
    admin
        .batch_execute(&format!(
            "CREATE SCHEMA {schema} AUTHORIZATION nova_engine_owner;
             GRANT USAGE ON SCHEMA {schema} TO nova_engine_app;
             ALTER DEFAULT PRIVILEGES IN SCHEMA {schema}
               GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO nova_engine_app;
             BEGIN; {} COMMIT;",
            in_schema(UP, &schema)
        ))
        .await
        .expect("migration");
    let outcome = AssertUnwindSafe(body(stack, schema.clone()))
        .catch_unwind()
        .await;
    admin
        .batch_execute(&format!("DROP SCHEMA {schema} CASCADE"))
        .await
        .expect("drop the scratch schema");
    if let Err(panic) = outcome {
        std::panic::resume_unwind(panic);
    }
}

async fn app(stack: &CatalogStack, schema: &str) -> ObjectCatalog {
    ObjectCatalog::connect_to(&stack.engine_db_config(), schema)
        .await
        .expect("the engine database refused its application login")
}

fn name(n: &str) -> ObjectName {
    ObjectName::new("lake", "sales", n)
}

fn table(n: &str) -> NewObject {
    NewObject {
        name: name(n),
        kind: NewKind::Table {
            table_uuid: uuid::Uuid::new_v4().to_string(),
        },
        owner_role: Some("builder".into()),
        comment: None,
        retention_days: None,
        created_at: None,
    }
}

fn view(n: &str, sources: &[&str]) -> NewObject {
    NewObject {
        name: name(n),
        kind: NewKind::View {
            definition: "select 1 as one".into(),
            columns: serde_json::json!([{"name": "one", "type": "INT"}]),
            sources: sources.iter().map(|s| s.to_string()).collect(),
        },
        owner_role: Some("builder".into()),
        comment: None,
        retention_days: None,
        created_at: None,
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn objects_round_trip_with_compare_and_swap() {
    with_schema(|stack, schema| async move {
        let c = app(&stack, &schema).await;
        let mut new = table("orders");
        new.comment = Some("all orders".into());
        new.retention_days = Some(7);
        let t = c.create(&new).await.unwrap();
        assert_eq!(t.kind, Kind::Table);
        assert_eq!(t.revision, 1);
        assert_eq!(t.comment.as_deref(), Some("all orders"));
        assert_eq!(c.get(&name("orders")).await.unwrap(), Some(t.clone()));
        assert_eq!(c.by_id(&t.id).await.unwrap(), Some(t.clone()));
        assert_eq!(
            c.list("lake", Some("sales")).await.unwrap(),
            vec![t.clone()]
        );
        assert!(c.list("lake", Some("other")).await.unwrap().is_empty());

        // One live object per name, and per Iceberg table.
        let e = c.create(&table("orders")).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::ObjectExists, "{e}");
        let mut same_table = table("orders_again");
        same_table.kind = NewKind::Table {
            table_uuid: t.table_uuid.clone().unwrap(),
        };
        let e = c.create(&same_table).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::ObjectExists, "{e}");

        // Changes need the current revision.
        let change = Change {
            comment: Some(None),
            retention_days: Some(Some(30)),
            owner_role: Some("steward".into()),
            ..Change::default()
        };
        let t2 = c.update(&t.id, 1, &change).await.unwrap();
        assert_eq!(
            (
                t2.revision,
                t2.comment.clone(),
                t2.retention_days,
                t2.owner_role.as_deref()
            ),
            (2, None, Some(30), Some("steward"))
        );
        let e = c.update(&t.id, 1, &change).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::CatalogConflict, "{e}");

        // A rename keeps the object's identity; a taken name is refused.
        c.create(&table("taken")).await.unwrap();
        let rename = |to: &str| Change {
            rename: Some(to.into()),
            ..Change::default()
        };
        let e = c.update(&t.id, 2, &rename("taken")).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::ObjectExists, "{e}");
        let t3 = c.update(&t.id, 2, &rename("orders_2026")).await.unwrap();
        assert_eq!((t3.id.as_str(), t3.revision), (t.id.as_str(), 3));
        assert_eq!(c.get(&name("orders")).await.unwrap(), None);
        assert_eq!(c.get(&name("orders_2026")).await.unwrap(), Some(t3));

        // A table Nova did not create is recorded without an owner, with
        // the creation time its own metadata gives.
        let then =
            std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000);
        let mut found = table("found");
        found.owner_role = None;
        found.created_at = Some(then);
        let f = c.create(&found).await.unwrap();
        assert_eq!((f.owner_role, f.created_at), (None, then));
    })
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn views_restrict_cascade_and_undrop() {
    with_schema(|stack, schema| async move {
        let c = app(&stack, &schema).await;
        let t = c.create(&table("orders")).await.unwrap();
        let v = c.create(&view("big_orders", &[&t.id])).await.unwrap();
        let w = c.create(&view("big_orders_eu", &[&v.id])).await.unwrap();
        assert_eq!(c.dependents(&t.id).await.unwrap(), vec![v.clone()]);

        // RESTRICT names every view that reads the table, directly or not.
        let e = c
            .drop_object(&t.id, 1, false, Some("s3://lake/m1.json"))
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::DependentObjects, "{e}");
        assert!(
            e.message.contains("lake.sales.big_orders") && e.message.contains("big_orders_eu"),
            "{e}"
        );
        assert!(c.get(&name("orders")).await.unwrap().is_some());

        // CASCADE drops them in the same transaction.
        let dropped = c
            .drop_object(&t.id, 1, true, Some("s3://lake/m1.json"))
            .await
            .unwrap();
        let ids: Vec<&str> = dropped.iter().map(|o| o.id.as_str()).collect();
        assert_eq!(ids, [t.id.as_str(), v.id.as_str(), w.id.as_str()]);
        assert!(dropped.iter().all(|o| o.dropped_at.is_some()));
        assert_eq!(
            dropped[0].metadata_location.as_deref(),
            Some("s3://lake/m1.json")
        );
        assert_eq!(dropped[1].metadata_location, None);
        assert!(c.list("lake", None).await.unwrap().is_empty());

        // A dropped object cannot be the source of a new view.
        let e = c.create(&view("late", &[&t.id])).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::ObjectNotFound, "{e}");

        // UNDROP restores the table, not the views dropped with it.
        let gone = c.dropped(&name("orders")).await.unwrap();
        assert_eq!(gone.len(), 1);
        let back = c.undrop(&t.id, gone[0].revision, None).await.unwrap();
        assert_eq!(back.dropped_at, None);
        assert_eq!(back.metadata_location, None);
        assert_eq!(c.get(&name("big_orders")).await.unwrap(), None);

        // When the name was taken meanwhile, UNDROP needs another name.
        let back = c
            .drop_object(&t.id, back.revision, false, Some("s3://lake/m2.json"))
            .await
            .unwrap();
        c.create(&table("orders")).await.unwrap();
        let e = c.undrop(&t.id, back[0].revision, None).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::ObjectExists, "{e}");
        let renamed = c
            .undrop(&t.id, back[0].revision, Some("orders_old"))
            .await
            .unwrap();
        assert_eq!(renamed.name, name("orders_old"));
        assert_eq!(renamed.id, t.id);
        // A stale revision restores nothing.
        let e = c.undrop(&v.id, 1, None).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::CatalogConflict, "{e}");
    })
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn a_view_created_during_a_drop_never_outlives_its_source() {
    with_schema(|stack, schema| async move {
        // Two gateways: one creates views, the other drops their sources.
        let a = Arc::new(app(&stack, &schema).await);
        let b = Arc::new(app(&stack, &schema).await);
        let (mut views, mut drops) = (0, 0);
        for i in 0..40 {
            let t = a.create(&table(&format!("t{i}"))).await.unwrap();
            let (create, drop) = tokio::join!(
                {
                    let (a, id) = (a.clone(), t.id.clone());
                    async move { a.create(&view(&format!("v{i}"), &[&id])).await }
                },
                {
                    let (b, id) = (b.clone(), t.id.clone());
                    async move { b.drop_object(&id, 1, false, Some("s3://lake/m.json")).await }
                },
            );
            match (&create, &drop) {
                (Ok(_), Err(e)) => {
                    assert!(
                        matches!(
                            e.code,
                            ErrorCode::DependentObjects | ErrorCode::CatalogConflict
                        ),
                        "{e}"
                    );
                    views += 1;
                }
                (Err(e), Ok(_)) => {
                    assert!(
                        matches!(
                            e.code,
                            ErrorCode::ObjectNotFound | ErrorCode::CatalogConflict
                        ),
                        "{e}"
                    );
                    drops += 1;
                }
                other => panic!("both or neither applied: {other:?}"),
            }
            // Never a live view over a dropped table.
            let source = a.by_id(&t.id).await.unwrap().unwrap();
            let live_views = a.dependents(&t.id).await.unwrap();
            assert!(
                source.dropped_at.is_none() || live_views.is_empty(),
                "round {i}"
            );
        }
        assert_eq!(views + drops, 40);
    })
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn the_application_login_cannot_change_the_schema_and_the_migration_reverses() {
    with_schema(|stack, schema| async move {
        let (app_client, connection) =
            tokio_postgres::connect(&stack.engine_db_config(), tokio_postgres::NoTls)
                .await
                .unwrap();
        tokio::spawn(connection);
        for ddl in [
            format!("DROP TABLE {schema}.engine_view_dependencies"),
            format!("ALTER TABLE {schema}.engine_objects ADD COLUMN x int"),
            format!("TRUNCATE {schema}.engine_objects"),
            format!("CREATE TABLE {schema}.extra (x int)"),
            format!("DELETE FROM {schema}.engine_object_clock"),
            format!("INSERT INTO {schema}.engine_object_clock (n) VALUES (0)"),
        ] {
            assert!(app_client.batch_execute(&ddl).await.is_err(), "{ddl}");
        }

        // Down, then up again, as the owner; the store works afterwards.
        let admin = owner(&stack).await;
        admin
            .batch_execute(&format!("BEGIN; {} COMMIT;", in_schema(DOWN, &schema)))
            .await
            .unwrap();
        let left: i64 = admin
            .query_one(
                "SELECT count(*) FROM information_schema.tables WHERE table_schema = $1",
                &[&schema],
            )
            .await
            .unwrap()
            .get(0);
        assert_eq!(left, 0);
        admin
            .batch_execute(&format!("BEGIN; {} COMMIT;", in_schema(UP, &schema)))
            .await
            .unwrap();
        let c = app(&stack, &schema).await;
        c.create(&table("orders")).await.unwrap();
    })
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn the_change_counter_counts_commits_and_a_scan_reads_every_object() {
    with_schema(|stack, schema| async move {
        let c = app(&stack, &schema).await;
        assert_eq!(c.change_counter().await.unwrap(), 0);
        let t = c.create(&table("orders")).await.unwrap();
        assert_eq!(c.change_counter().await.unwrap(), 1);
        // A refused change counts nothing.
        let comment = Change {
            comment: Some(Some("x".into())),
            ..Change::default()
        };
        assert!(c.update(&t.id, 7, &comment).await.is_err());
        assert!(c.create(&table("orders")).await.is_err());
        assert_eq!(c.change_counter().await.unwrap(), 1);
        let t = c.update(&t.id, 1, &comment).await.unwrap();
        assert_eq!(c.change_counter().await.unwrap(), 2);
        c.drop_object(&t.id, t.revision, false, None).await.unwrap();
        assert_eq!(c.change_counter().await.unwrap(), 3);
        let t = c.by_id(&t.id).await.unwrap().unwrap();
        c.undrop(&t.id, t.revision, None).await.unwrap();
        assert_eq!(c.change_counter().await.unwrap(), 4);

        // Pages in object_id order, dropped objects included.
        let mut made = vec![t.id.clone()];
        for i in 0..4 {
            made.push(c.create(&table(&format!("t{i}"))).await.unwrap().id);
        }
        let gone = c.by_id(&made[2]).await.unwrap().unwrap();
        c.drop_object(&gone.id, gone.revision, false, None)
            .await
            .unwrap();
        let mut seen = vec![];
        let mut after: Option<String> = None;
        loop {
            let page = c.scan(after.as_deref(), 2).await.unwrap();
            if page.is_empty() {
                break;
            }
            assert!(page.len() <= 2);
            after = page.last().map(|o| o.id.clone());
            seen.extend(page);
        }
        let ids: Vec<String> = seen.iter().map(|o| o.id.clone()).collect();
        let mut sorted = made.clone();
        sorted.sort_by_key(|id| uuid::Uuid::parse_str(id).unwrap());
        assert_eq!(ids, sorted);
        assert!(
            seen.iter()
                .any(|o| o.id == gone.id && o.dropped_at.is_some())
        );
        for limit in [0, 10_001] {
            assert!(c.scan(None, limit).await.is_err(), "{limit}");
        }

        // `missing` names what has no row, live or dropped, in the order
        // given.
        let absent = uuid::Uuid::now_v7().to_string();
        let asked = vec![
            absent.clone(),
            made[0].clone(),
            "not-an-id".to_owned(),
            gone.id.clone(),
        ];
        assert_eq!(
            c.missing(&asked).await.unwrap(),
            vec![absent, "not-an-id".to_owned()]
        );
        assert!(c.missing(&[]).await.unwrap().is_empty());
    })
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn a_reader_never_sees_the_counter_ahead_of_the_rows() {
    with_schema(|stack, schema| async move {
        const N: usize = 40;
        let writers: Vec<_> = (0..2)
            .map(|w| {
                let schema = schema.clone();
                tokio::spawn(async move {
                    let stack = CatalogStack::load();
                    let c = app(&stack, &schema).await;
                    for i in 0..N / 2 {
                        // Concurrent changes serialize on the counter; a
                        // change that keeps losing is a retryable conflict.
                        loop {
                            match c.create(&table(&format!("w{w}_{i}"))).await {
                                Ok(_) => break,
                                Err(e) if e.code == ErrorCode::CatalogConflict => continue,
                                Err(e) => panic!("{e}"),
                            }
                        }
                    }
                })
            })
            .collect();
        let reader = app(&stack, &schema).await;
        let mut observed = 0;
        loop {
            // Only creates run here, each counted once: a counter of n
            // means n committed objects, all visible to a later read.
            let n = reader.change_counter().await.unwrap();
            let rows = reader.list("lake", Some("sales")).await.unwrap().len();
            assert!(rows as i64 >= n, "counter {n} ahead of {rows} rows");
            assert!(n >= observed, "the counter went back");
            observed = n;
            if n as usize == N {
                break;
            }
            tokio::task::yield_now().await;
        }
        for w in writers {
            w.await.unwrap();
        }
        assert_eq!(reader.change_counter().await.unwrap(), N as i64);
    })
    .await;
}
