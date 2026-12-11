//! The engine object catalog (`objects.rs`, migrations
//! `0013_object_catalog.sql`, `0014_object_clock.sql`,
//! `0015_object_schemas.sql`, `0016_streams.sql` and
//! `0017_stream_batches.sql`) on the catalog stack's
//! PostgreSQL 17.
//!
//! Each test builds a scratch schema as the schema owner, applies the
//! migration there, grants the engine's application login as
//! `catalog-stack/bootstrap.sh` grants it, runs the store as that login and
//! removes the schema. The shared `lakespace_engine` schema is never touched.
//!
//! - objects round-trip; every change is a compare-and-swap on `revision`;
//!   a name or table UUID is held by one live object;
//! - views: RESTRICT names the views that read an object, CASCADE drops
//!   them transitively in one transaction, a dropped source cannot be read
//!   by a new view;
//! - UNDROP restores an object, under a new name when its own is taken;
//! - a view created while its source is dropped never survives the drop;
//! - CREATE OR REPLACE VIEW replaces a view in place: same ID, new sources,
//!   no cycle;
//! - a schema record has its own name space; DROP SCHEMA is RESTRICT by
//!   default and CASCADE drops the schema's objects, the views elsewhere
//!   that read them and the record in one transaction, keeping each
//!   table's metadata file for UNDROP;
//! - every committed change moves the change counter once, and a reader
//!   never sees the counter ahead of the rows it counts; a scan pages
//!   through every object, live or dropped; `missing` names purged IDs;
//! - streams: bound to a live source table by object ID and table UUID,
//!   sharing the name space; the offset moves only as a compare-and-swap;
//!   expiry sees the offsets of live streams; a dropped or purged source
//!   leaves the stream unbound, never re-bound to a new table of the name;
//! - stream batches: one claimed range per stream at a time, claimed all
//!   or none at the revision it was read; the sink transaction is recorded
//!   only on a batch still claimed; completing moves each offset once,
//!   releasing never does;
//! - load history: a load is recorded once; its loading user, a role that
//!   monitors its pipe and accountadmin see it, a reader of the table does
//!   not; newest first, at most the limit;
//! - the application login cannot change the schema;
//! - the migration reverses and applies again.
//!
//! Run with `cargo test -p lakespace-gateway --test it -- --ignored objects::`
//! after setting up `engine/catalog-stack/`.

use std::panic::AssertUnwindSafe;
use std::sync::Arc;

use futures::FutureExt;
use lakespace_gateway::objects::{
    BatchClaim, BatchState, Change, Claimed, Kind, NewKind, NewObject, NewStream, ObjectCatalog,
    ObjectName, StreamMode,
};
use lakespace_sql::error::ErrorCode;
use lakespace_sql::plan::tasks::ManualRun;
use lakespace_testkit::catalog_stack::CatalogStack;

const UP: &str = concat!(
    include_str!("../../migrations/0013_object_catalog.sql"),
    include_str!("../../migrations/0014_object_clock.sql"),
    include_str!("../../migrations/0015_object_schemas.sql"),
    include_str!("../../migrations/0016_streams.sql"),
    include_str!("../../migrations/0017_stream_batches.sql"),
    include_str!("../../migrations/0019_tasks.sql"),
    include_str!("../../migrations/0020_task_graphs.sql"),
    include_str!("../../migrations/0021_dynamic_refresh.sql"),
    include_str!("../../migrations/0022_dynamic_refresh_mode.sql"),
    include_str!("../../migrations/0031_manual_task_runs.sql"),
    include_str!("../../migrations/0035_load_history.sql"),
);
const DOWN: &str = concat!(
    include_str!("../../migrations/down/0035_load_history.sql"),
    include_str!("../../migrations/down/0031_manual_task_runs.sql"),
    include_str!("../../migrations/down/0022_dynamic_refresh_mode.sql"),
    include_str!("../../migrations/down/0021_dynamic_refresh.sql"),
    include_str!("../../migrations/down/0020_task_graphs.sql"),
    include_str!("../../migrations/down/0019_tasks.sql"),
    include_str!("../../migrations/down/0017_stream_batches.sql"),
    include_str!("../../migrations/down/0016_streams.sql"),
    include_str!("../../migrations/down/0015_object_schemas.sql"),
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

/// A migration in `schema`. Applied migrations keep the names they were
/// written with; the bootstraps read them as the current ones (rebrand R7b).
fn in_schema(sql: &str, schema: &str) -> String {
    sql.replace("nova_engine", "lakespace_engine") // rebrand-r7b: keep, rebrand-r8c: keep, rebrand-r8: keep
        .replace("lakespace_engine.", &format!("{schema}."))
}

/// Runs `body` against a scratch schema holding the migration, as the
/// application login, and removes the schema whatever happens.
pub(crate) async fn with_schema<F, Fut>(body: F)
where
    F: FnOnce(CatalogStack, String) -> Fut,
    Fut: std::future::Future<Output = ()>,
{
    let stack = CatalogStack::load();
    let schema = format!("t_objects_{}", uuid::Uuid::now_v7().simple());
    let admin = owner(&stack).await;
    admin
        .batch_execute(&format!(
            "CREATE SCHEMA {schema} AUTHORIZATION lakespace_engine_owner;
             GRANT USAGE ON SCHEMA {schema} TO lakespace_engine_app;
             ALTER DEFAULT PRIVILEGES IN SCHEMA {schema}
               GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO lakespace_engine_app;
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

pub(crate) async fn app(stack: &CatalogStack, schema: &str) -> ObjectCatalog {
    ObjectCatalog::connect_to(&stack.engine_db_config(), schema)
        .await
        .expect("the engine database refused its application login")
}

/// A manual request that runs as the task's run-as user, as
/// `ALTER PIPE ... REFRESH` asks.
fn queued_by(user: &str) -> ManualRun {
    ManualRun {
        user: user.into(),
        role: "operations".into(),
        as_requester: false,
    }
}

fn name(n: &str) -> ObjectName {
    ObjectName::new("lake", "sales", n)
}

pub(crate) fn table(n: &str) -> NewObject {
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

#[tokio::test]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn ownership_requires_the_exact_live_kind_and_repairs_a_stale_catalog_owner() {
    use datafusion::common::TableReference;
    use lakespace_gateway::ownership::StoreOwners;
    use lakespace_policy::ownership::{CatalogObjects, MemoryOwnership, OwnershipStore, Source};
    use lakespace_sql::ast::ObjectKind;
    use lakespace_sql::plan::policy::{Actor, OwnerLookup, Securable};

    with_schema(|stack, schema| async move {
        let catalog = Arc::new(app(&stack, &schema).await);
        let record = catalog.create(&view("summary", &[])).await.unwrap();
        let store = Arc::new(MemoryOwnership::default());
        store
            .grant_if_unowned(&record.id, "steward", Source::Create)
            .await
            .unwrap();
        let owners = StoreOwners::new(catalog.clone(), store.clone());
        let target = Securable::Table(TableReference::full("lake", "sales", "summary"));
        let actor = Actor {
            user: "alice".into(),
            role: "steward".into(),
        };
        for kind in [ObjectKind::Table, ObjectKind::Stream] {
            let e = owners
                .transfer_catalog_object(kind, &target, "analyst", &actor, false)
                .await
                .unwrap_err();
            assert_eq!(e.code, ErrorCode::ObjectNotFound);
        }
        assert_eq!(
            owners.owner(&target).await.unwrap().as_deref(),
            Some("steward")
        );
        catalog
            .refresh_owner(&record.id, store.as_ref())
            .await
            .unwrap();
        let published = catalog.by_id(&record.id).await.unwrap().unwrap();
        assert_eq!(published.owner_role.as_deref(), Some("steward"));
        assert_eq!(published.revision, record.revision + 1);
        catalog
            .refresh_owner(&record.id, store.as_ref())
            .await
            .unwrap();
        assert_eq!(
            catalog.by_id(&record.id).await.unwrap().unwrap().revision,
            published.revision
        );
    })
    .await;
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

        // A table LakeSpace did not create is recorded without an owner, with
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

fn schema_record(database: &str, schema: &str) -> NewObject {
    NewObject {
        name: ObjectName::new(database, schema, schema),
        kind: NewKind::Schema,
        owner_role: Some("builder".into()),
        comment: Some("sales data".into()),
        retention_days: Some(3),
        created_at: None,
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn drop_schema_restricts_cascades_and_keeps_what_undrop_needs() {
    with_schema(|stack, schema| async move {
        let c = app(&stack, &schema).await;
        // A schema record does not hold its name against a table of the
        // same name, and a second live record of one schema is refused.
        let s = c.create(&schema_record("lake", "sales")).await.unwrap();
        assert_eq!((s.kind, s.retention_days), (Kind::Schema, Some(3)));
        let e = c.create(&schema_record("lake", "sales")).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::ObjectExists, "{e}");
        let same = c.create(&table("sales")).await.unwrap();
        assert_eq!(c.get(&name("sales")).await.unwrap(), Some(same.clone()));
        assert_eq!(c.schema("lake", "sales").await.unwrap(), Some(s.clone()));
        assert_eq!(c.schema("lake", "other").await.unwrap(), None);
        // A schema record names itself.
        let mut odd = schema_record("lake", "x");
        odd.name = ObjectName::new("lake", "x", "y");
        assert!(c.create(&odd).await.is_err());

        let t = c.create(&table("orders")).await.unwrap();
        let v = c.create(&view("big_orders", &[&t.id])).await.unwrap();
        // A view in another schema that reads the table.
        let mut elsewhere = view("orders_eu", &[&v.id]);
        elsewhere.name = ObjectName::new("lake", "reports", "orders_eu");
        let w = c.create(&elsewhere).await.unwrap();
        let unrelated = c
            .create(&NewObject {
                name: ObjectName::new("lake", "reports", "kept"),
                ..table("kept")
            })
            .await
            .unwrap();

        let locations = |l: &[(&str, &str)]| -> std::collections::HashMap<String, Option<String>> {
            l.iter()
                .map(|(id, m)| (id.to_string(), Some(m.to_string())))
                .collect()
        };
        let all = locations(&[(&t.id, "s3://lake/o.json"), (&same.id, "s3://lake/s.json")]);

        // RESTRICT names what the schema holds and what reads it.
        let e = c
            .drop_schema("lake", "sales", Some((&s.id, s.revision)), false, &all)
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::DependentObjects, "{e}");
        assert!(e.message.contains("lake.reports.orders_eu"), "{e}");
        // A stale record revision, or a table the caller did not see, is a
        // conflict; nothing changes.
        let e = c
            .drop_schema("lake", "sales", Some((&s.id, s.revision + 1)), true, &all)
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::CatalogConflict, "{e}");
        let partial = locations(&[(&t.id, "s3://lake/o.json")]);
        let e = c
            .drop_schema("lake", "sales", Some((&s.id, s.revision)), true, &partial)
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::CatalogConflict, "{e}");
        assert_eq!(c.list("lake", Some("sales")).await.unwrap().len(), 4);

        // CASCADE: the tables, the views (here and elsewhere) and the
        // record, in one transaction.
        let before = c.change_counter().await.unwrap();
        let dropped = c
            .drop_schema("lake", "sales", Some((&s.id, s.revision)), true, &all)
            .await
            .unwrap();
        assert_eq!(c.change_counter().await.unwrap(), before + 1);
        let mut ids: Vec<&str> = dropped.iter().map(|o| o.id.as_str()).collect();
        ids.sort_unstable();
        let mut want = vec![
            t.id.as_str(),
            v.id.as_str(),
            w.id.as_str(),
            same.id.as_str(),
            s.id.as_str(),
        ];
        want.sort_unstable();
        assert_eq!(ids, want);
        let at: std::collections::HashSet<_> = dropped.iter().map(|o| o.dropped_at).collect();
        assert_eq!(at.len(), 1, "one commit, one drop time");
        assert!(c.list("lake", Some("sales")).await.unwrap().is_empty());
        assert_eq!(c.schema("lake", "sales").await.unwrap(), None);
        assert_eq!(
            c.list("lake", Some("reports")).await.unwrap(),
            vec![unrelated]
        );

        // Each table keeps its metadata file, so UNDROP TABLE can restore it.
        let gone = c.dropped(&name("orders")).await.unwrap();
        assert_eq!(
            gone[0].metadata_location.as_deref(),
            Some("s3://lake/o.json")
        );
        // The schema can be made again; its old record stays a tombstone.
        c.create(&schema_record("lake", "sales")).await.unwrap();
        c.undrop(&t.id, gone[0].revision, None).await.unwrap();
        // An empty schema without a record drops with nothing to do.
        assert!(
            c.drop_schema("lake", "empty", None, false, &Default::default())
                .await
                .unwrap()
                .is_empty()
        );
    })
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn replace_view_keeps_the_id_and_swaps_its_sources() {
    with_schema(|stack, schema| async move {
        let c = app(&stack, &schema).await;
        let a = c.create(&table("a")).await.unwrap();
        let b = c.create(&table("b")).await.unwrap();
        let v = c.create(&view("v", &[&a.id])).await.unwrap();
        let top = c.create(&view("top", &[&v.id])).await.unwrap();
        c.update(
            &v.id,
            v.revision,
            &Change {
                invalid_reason: Some(Some("a column changed".into())),
                ..Change::default()
            },
        )
        .await
        .unwrap();
        let v = c.by_id(&v.id).await.unwrap().unwrap();
        let columns = serde_json::json!([{"name": "two", "type": "BIGINT"}]);

        // Same ID; new definition, columns and sources; valid again.
        let before = c.change_counter().await.unwrap();
        let r = c
            .replace_view(
                &v.id,
                v.revision,
                "select 2 as two",
                &columns,
                std::slice::from_ref(&b.id),
                Some("new"),
            )
            .await
            .unwrap();
        assert_eq!(c.change_counter().await.unwrap(), before + 1);
        assert_eq!((r.id.as_str(), r.revision), (v.id.as_str(), v.revision + 1));
        assert_eq!(r.definition.as_deref(), Some("select 2 as two"));
        assert_eq!(r.columns.as_ref(), Some(&columns));
        assert_eq!(
            (r.comment.as_deref(), r.invalid_reason.as_deref()),
            (Some("new"), None)
        );
        let sources: Vec<String> = c
            .sources(&v.id)
            .await
            .unwrap()
            .into_iter()
            .map(|o| o.id)
            .collect();
        assert_eq!(sources, std::slice::from_ref(&b.id));
        // a is no longer read by v; b is, and top still reads v.
        assert!(c.dependents(&a.id).await.unwrap().is_empty());
        assert_eq!(c.dependents(&b.id).await.unwrap()[0].id, v.id);
        assert_eq!(c.dependents(&v.id).await.unwrap()[0].id, top.id);

        // A view cannot read itself, or a view that reads it.
        for cycle in [&v.id, &top.id] {
            let e = c
                .replace_view(
                    &v.id,
                    r.revision,
                    "select 1",
                    &columns,
                    std::slice::from_ref(cycle),
                    None,
                )
                .await
                .unwrap_err();
            assert_eq!(e.code, ErrorCode::DependentObjects, "{e}");
        }
        // A stale revision, a dropped source and a table are refused; v is
        // unchanged.
        let e = c
            .replace_view(&v.id, v.revision, "select 1", &columns, &[], None)
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::CatalogConflict, "{e}");
        c.drop_object(&a.id, a.revision, false, Some("s3://lake/a.json"))
            .await
            .unwrap();
        let e = c
            .replace_view(
                &v.id,
                r.revision,
                "select 1",
                &columns,
                std::slice::from_ref(&a.id),
                None,
            )
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::ObjectNotFound, "{e}");
        let e = c
            .replace_view(&b.id, b.revision, "select 1", &columns, &[], None)
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::CatalogConflict, "{e}");
        assert_eq!(c.by_id(&v.id).await.unwrap().unwrap(), r);
    })
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn replace_table_drops_the_old_record_and_records_a_new_table() {
    with_schema(|stack, schema| async move {
        let c = app(&stack, &schema).await;
        let t = c.create(&table("t")).await.unwrap();
        let mut next = table("t");
        next.owner_role = Some("replacer".into());
        next.comment = Some("new".into());

        // In one commit: the old record is dropped with its metadata file,
        // and the name belongs to a new table with its own object ID.
        let before = c.change_counter().await.unwrap();
        let (old, new) = c
            .replace_table(&t.id, t.revision, Some("s3://lake/t.json"), &next)
            .await
            .unwrap();
        assert_eq!(c.change_counter().await.unwrap(), before + 1);
        assert_eq!(old.id, t.id);
        assert!(old.dropped_at.is_some());
        assert_ne!(new.id, t.id);
        let NewKind::Table { table_uuid } = &next.kind else {
            unreachable!()
        };
        assert_eq!(new.table_uuid.as_ref(), Some(table_uuid));
        assert_eq!(
            (new.owner_role.as_deref(), new.comment.as_deref()),
            (Some("replacer"), Some("new"))
        );
        assert_eq!(c.get(&name("t")).await.unwrap().unwrap().id, new.id);
        let gone = c.dropped(&name("t")).await.unwrap();
        assert_eq!(gone[0].id, t.id);
        assert_eq!(
            gone[0].metadata_location.as_deref(),
            Some("s3://lake/t.json")
        );
        // The old table is restorable under another name.
        let back = c
            .undrop(&t.id, gone[0].revision, Some("t_old"))
            .await
            .unwrap();
        assert_eq!(back.name, name("t_old"));
        assert_eq!(c.get(&name("t")).await.unwrap().unwrap().id, new.id);

        // A stale revision, a view, or another name is a conflict; a table
        // a live view reads is not replaced.
        let e = c
            .replace_table(&new.id, new.revision - 1, None, &table("t"))
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::CatalogConflict, "{e}");
        let e = c
            .replace_table(&new.id, new.revision, None, &table("u"))
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::CatalogConflict, "{e}");
        let v = c.create(&view("v", &[&new.id])).await.unwrap();
        let e = c
            .replace_table(&v.id, v.revision, None, &table("v"))
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::CatalogConflict, "{e}");
        let e = c
            .replace_table(&new.id, new.revision, None, &table("t"))
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::DependentObjects, "{e}");
        assert!(e.message.contains("lake.sales.v"), "{e}");
        assert_eq!(c.by_id(&new.id).await.unwrap().unwrap(), new);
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

pub(crate) fn stream(
    n: &str,
    source: &lakespace_gateway::objects::Object,
    offset: Option<i64>,
) -> NewObject {
    NewObject {
        name: name(n),
        kind: NewKind::Stream(NewStream {
            source_id: source.id.clone(),
            source_table_uuid: source.table_uuid.clone().unwrap(),
            mode: StreamMode::All,
            initial_rows: true,
            offset_snapshot_id: offset,
        }),
        owner_role: Some("builder".into()),
        comment: None,
        retention_days: None,
        created_at: None,
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn streams_bind_to_their_source_and_move_only_by_compare_and_swap() {
    with_schema(|stack, schema| async move {
        let c = app(&stack, &schema).await;
        let t = c.create(&table("orders")).await.unwrap();
        let uuid = t.table_uuid.clone().unwrap();
        let s = c
            .create(&stream("orders_feed", &t, Some(10)))
            .await
            .unwrap();
        assert_eq!((s.kind, s.table_uuid.as_deref()), (Kind::Stream, None));
        let got = c.stream(&s.id).await.unwrap().unwrap();
        assert_eq!(got.object, s);
        assert_eq!(got.source_id.as_deref(), Some(t.id.as_str()));
        assert_eq!(got.source_table_uuid, uuid);
        assert_eq!(
            (
                got.mode,
                got.initial_rows,
                got.offset_snapshot_id,
                got.revision
            ),
            (StreamMode::All, true, Some(10), 1)
        );
        assert_eq!(c.streams_of("lake").await.unwrap(), vec![got.clone()]);
        assert!(c.stream(&t.id).await.unwrap().is_none());

        // Streams share the schema's name space with tables and views.
        let e = c.create(&stream("orders", &t, None)).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::ObjectExists, "{e}");
        let e = c.create(&table("orders_feed")).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::ObjectExists, "{e}");

        // The source must be a live table with the recorded UUID.
        let v = c.create(&view("big_orders", &[&t.id])).await.unwrap();
        let mut of_view = stream("of_view", &t, None);
        if let NewKind::Stream(n) = &mut of_view.kind {
            n.source_id = v.id.clone();
        }
        assert!(c.create(&of_view).await.is_err());
        let mut wrong_uuid = stream("wrong_uuid", &t, None);
        if let NewKind::Stream(n) = &mut wrong_uuid.kind {
            n.source_table_uuid = uuid::Uuid::new_v4().to_string();
        }
        assert!(c.create(&wrong_uuid).await.is_err());

        // Expiry sees every live stream's offset on the table.
        let second = c.create(&stream("orders_new", &t, None)).await.unwrap();
        let mut offsets = c.stream_offsets(&uuid).await.unwrap();
        offsets.sort();
        assert_eq!(offsets, [None, Some(10)]);

        // The offset moves only from the revision the reader saw.
        let moved = c.advance_stream(&s.id, 1, Some(12)).await.unwrap();
        assert_eq!(
            (moved.offset_snapshot_id, moved.revision, moved.initial_rows),
            (Some(12), 2, false)
        );
        let e = c.advance_stream(&s.id, 1, Some(13)).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::CatalogConflict, "{e}");
        assert_eq!(
            c.stream(&s.id).await.unwrap().unwrap().offset_snapshot_id,
            Some(12)
        );
        let e = c.advance_stream(&t.id, 1, Some(13)).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::ObjectNotFound, "{e}");

        // OR REPLACE: the old stream is dropped and a new one starts.
        let e = c
            .replace_stream(&second.id, 7, &stream("orders_new", &t, Some(20)))
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::CatalogConflict, "{e}");
        let replaced = c
            .replace_stream(&second.id, 1, &stream("orders_new", &t, Some(20)))
            .await
            .unwrap();
        assert_ne!(replaced.id, second.id);
        assert!(
            c.by_id(&second.id)
                .await
                .unwrap()
                .unwrap()
                .dropped_at
                .is_some()
        );
        let mut offsets = c.stream_offsets(&uuid).await.unwrap();
        offsets.sort();
        assert_eq!(offsets, [Some(12), Some(20)]);

        // A dropped stream protects nothing.
        let r = c.by_id(&replaced.id).await.unwrap().unwrap().revision;
        c.drop_object(&replaced.id, r, false, None).await.unwrap();
        assert_eq!(c.stream_offsets(&uuid).await.unwrap(), [Some(12)]);
        assert_eq!(c.streams_of("lake").await.unwrap().len(), 1);

        // Dropping the source keeps the binding: the stream reads nothing
        // until UNDROP brings the same table back, and a new table of the
        // name is never its source.
        let t_rev = c.by_id(&t.id).await.unwrap().unwrap().revision;
        let dropped = c
            .drop_object(&t.id, t_rev, true, Some("s3://lake/m1.json"))
            .await
            .unwrap();
        assert!(dropped.iter().all(|o| o.id != s.id), "{dropped:?}");
        let fresh = c.create(&table("orders")).await.unwrap();
        let s_now = c.stream(&s.id).await.unwrap().unwrap();
        assert_eq!(s_now.source_id.as_deref(), Some(t.id.as_str()));
        assert_ne!(
            Some(s_now.source_table_uuid.as_str()),
            fresh.table_uuid.as_deref()
        );
        assert!(
            c.stream_offsets(fresh.table_uuid.as_deref().unwrap())
                .await
                .unwrap()
                .is_empty()
        );

        // A purged source row leaves the stream with no source at all.
        let (raw, connection) =
            tokio_postgres::connect(&stack.engine_db_config(), tokio_postgres::NoTls)
                .await
                .unwrap();
        tokio::spawn(connection);
        // (The view dropped with it goes first: it still records its source.)
        for sql in [
            format!(
                "DELETE FROM {schema}.engine_view_dependencies WHERE source_id = $1::text::uuid"
            ),
            format!("DELETE FROM {schema}.engine_objects WHERE object_id = $1::text::uuid"),
        ] {
            raw.execute(&sql, &[&t.id]).await.unwrap();
        }
        let s_now = c.stream(&s.id).await.unwrap().unwrap();
        assert_eq!(s_now.source_id, None);
        assert_eq!(s_now.offset_snapshot_id, Some(12));
        // Expiry still protects its offset: the table UUID stays recorded.
        assert_eq!(c.stream_offsets(&uuid).await.unwrap(), [Some(12)]);
    })
    .await;
}

/// Consuming DML's batches (migration `0017_stream_batches.sql`).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn stream_batches_claim_one_range_at_a_time_and_complete_once() {
    with_schema(|stack, schema| async move {
        use std::time::Duration;
        let c = app(&stack, &schema).await;
        let t = c.create(&table("orders")).await.unwrap();
        let a = c.create(&stream("feed_a", &t, Some(10))).await.unwrap();
        let b = c.create(&stream("feed_b", &t, None)).await.unwrap();
        let sink = uuid::Uuid::new_v4().to_string();
        let hour = Duration::from_secs(3600);
        let claim = |id: &str, revision, start, end| BatchClaim {
            stream_id: id.to_owned(),
            revision,
            start,
            end,
        };
        let batches = |claimed| match claimed {
            Claimed::Batches(b) => b,
            Claimed::Held(h) => panic!("held by {h:?}"),
        };

        // Two streams claimed together, returned in the order asked.
        let both = batches(
            c.claim_batches(
                &[
                    claim(&b.id, 1, None, Some(12)),
                    claim(&a.id, 1, Some(10), Some(12)),
                ],
                &sink,
                "p1",
                hour,
            )
            .await
            .unwrap(),
        );
        assert_eq!(both.len(), 2);
        assert_eq!(
            (
                both[0].stream_id.as_str(),
                both[0].start_snapshot_id,
                both[0].end_snapshot_id
            ),
            (b.id.as_str(), None, Some(12))
        );
        assert_eq!(both[1].stream_id, a.id);
        assert!(both.iter().all(|x| x.state == BatchState::Claimed
            && x.sink_txn_id.is_none()
            && x.claimed_by == "p1"
            && !x.lease_expired));

        // A held stream is not claimed again; nothing else is claimed.
        let c2 = c.create(&stream("feed_c", &t, None)).await.unwrap();
        match c
            .claim_batches(
                &[
                    claim(&c2.id, 1, None, Some(12)),
                    claim(&a.id, 1, Some(10), Some(12)),
                ],
                &sink,
                "p2",
                hour,
            )
            .await
            .unwrap()
        {
            Claimed::Held(h) => assert_eq!(h.batch_id, both[1].batch_id),
            other => panic!("{other:?}"),
        }
        let free = batches(
            c.claim_batches(&[claim(&c2.id, 1, None, Some(12))], &sink, "p2", hour)
                .await
                .unwrap(),
        );
        c.release_batches(&[free[0].batch_id.clone()], false)
            .await
            .unwrap();

        // The sink transaction is recorded once, on claimed batches only.
        let ids: Vec<String> = both.iter().map(|x| x.batch_id.clone()).collect();
        assert!(c.record_sink_txn(&ids, "txn-1").await.unwrap());
        assert!(!c.record_sink_txn(&ids, "txn-2").await.unwrap());
        assert_eq!(c.batches_of_txn("txn-1").await.unwrap().len(), 2);
        assert!(c.batches_of_txn("txn-2").await.unwrap().is_empty());
        // A recorded batch is not released as unrecorded.
        assert_eq!(c.release_batches(&ids, true).await.unwrap(), 0);

        // Completing moves each offset once and clears INITIAL_ROWS.
        c.complete_batches(&ids).await.unwrap();
        c.complete_batches(&ids).await.unwrap();
        let sa = c.stream(&a.id).await.unwrap().unwrap();
        let sb = c.stream(&b.id).await.unwrap().unwrap();
        assert_eq!(
            (sa.offset_snapshot_id, sa.revision, sa.initial_rows),
            (Some(12), 2, false)
        );
        assert_eq!((sb.offset_snapshot_id, sb.revision), (Some(12), 2));
        for id in &ids {
            assert_eq!(
                c.stream_batch(id).await.unwrap().unwrap().state,
                BatchState::Done
            );
        }

        // A range read at an older revision is not claimed.
        let e = c
            .claim_batches(&[claim(&a.id, 1, Some(10), Some(14))], &sink, "p3", hour)
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::CatalogConflict, "{e}");

        // Releasing moves nothing; a released batch is not completed.
        let next = batches(
            c.claim_batches(
                &[claim(&a.id, 2, Some(12), Some(14))],
                &sink,
                "p3",
                Duration::ZERO,
            )
            .await
            .unwrap(),
        );
        assert!(
            c.stream_batch(&next[0].batch_id)
                .await
                .unwrap()
                .unwrap()
                .lease_expired
        );
        assert_eq!(
            c.release_batches(&[next[0].batch_id.clone()], true)
                .await
                .unwrap(),
            1
        );
        let e = c
            .complete_batches(&[next[0].batch_id.clone()])
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::Internal, "{e}");
        let sa = c.stream(&a.id).await.unwrap().unwrap();
        assert_eq!((sa.offset_snapshot_id, sa.revision), (Some(12), 2));
        // ... and the stream can be claimed again.
        batches(
            c.claim_batches(&[claim(&a.id, 2, Some(12), Some(14))], &sink, "p4", hour)
                .await
                .unwrap(),
        );
    })
    .await;
}

#[tokio::test]
#[ignore = "needs catalog-stack PostgreSQL"]
async fn task_occurrences_are_fenced_and_never_replay_an_expired_run() {
    use lakespace_gateway::objects::tasks::RunOutcome;
    use lakespace_sql::plan::schedule::Schedule;
    use lakespace_sql::plan::tasks::{NewTask, Overlap, TaskChange, TaskKind};
    use std::time::Duration;

    with_schema(|stack, schema| async move {
        let first = app(&stack, &schema).await;
        let second = app(&stack, &schema).await;
        let admin = owner(&stack).await;
        let mut new = table("daily");
        new.kind = NewKind::Task(Box::new(NewTask {
            kind: TaskKind::Task,
            owner_principal: "alice".into(),
            service_purpose: None,
            after: vec![],
            finalizer_of: None,
            run_role: "builder".into(),
            body: vec!["SELECT 1".into()],
            bindings: Default::default(),
            schedule: Some(Schedule::every(Duration::from_secs(60)).unwrap()),
            when_streams: vec![],
            when_connectives: vec![],
            overlap: Overlap::Queue,
            retries: 1,
            timeout: None,
            comment: None,
        }));
        let object = first.create(&new).await.unwrap();
        assert!(
            first.task_status("lake", None, TaskKind::Task).await.unwrap()[0]
                .next_run_at
                .is_none()
        );
        first
            .alter_task(&object, &TaskChange::Resume)
            .await
            .unwrap();
        let task = first.get(&new.name).await.unwrap().unwrap();
        admin.batch_execute(&format!("UPDATE {schema}.engine_tasks SET next_run_at=now()-interval '5 min'")).await.unwrap();
        let (a, b) = tokio::join!(first.schedule_tasks("lake"), second.schedule_tasks("lake"));
        assert_eq!(a.unwrap() + b.unwrap(), 1);
        let (a, b) = tokio::join!(
            first.claim_task("lake", "one", 30),
            second.claim_task("lake", "two", 30)
        );
        let mut claims: Vec<_> = [a.unwrap(), b.unwrap()].into_iter().flatten().collect();
        assert_eq!(claims.len(), 1);
        let active = claims.pop().unwrap();
        assert!(first.renew_task(&active, 30).await.unwrap());
        let mut locker = owner(&stack).await;
        let transaction = locker.transaction().await.unwrap();
        let sql = format!("SELECT 1 FROM {schema}.engine_task_runs WHERE run_id=$1::text::uuid FOR UPDATE");
        transaction.query_one(&sql, &[&active.id]).await.unwrap();
        assert!(
            !tokio::time::timeout(Duration::from_secs(2), first.renew_task(&active, 30))
                .await
                .unwrap()
                .unwrap()
        );
        assert!(
            !tokio::time::timeout(
                Duration::from_secs(2),
                first.finish_task(&active, RunOutcome::Succeeded)
            )
            .await
            .unwrap()
            .unwrap()
        );
        transaction.rollback().await.unwrap();
        let manual = second.execute_task(&task, &queued_by("operator")).await.unwrap();
        assert!(
            second
                .claim_task("lake", "two", 30)
                .await
                .unwrap()
                .is_none()
        );
        admin
            .execute(&format!("UPDATE {schema}.engine_task_runs SET lease_until=now()-interval '2 seconds' WHERE run_id=$1::text::uuid"), &[&active.id])
            .await
            .unwrap();
        assert!(!first.renew_task(&active, 30).await.unwrap());
        let next = second
            .claim_task("lake", "two", 30)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(next.id, manual);
        assert!(
            !first
                .finish_task(&active, RunOutcome::Succeeded)
                .await
                .unwrap()
        );
        assert!(
            second
                .finish_task(
                    &next,
                    RunOutcome::Failed {
                        code: ErrorCode::StorageUnavailable,
                        statement: Some(0),
                        safe_to_retry: true
                    }
                )
                .await
                .unwrap()
        );
        let retry = first.claim_task("lake", "one", 30).await.unwrap().unwrap();
        assert_eq!(retry.id, manual);
        assert_eq!(retry.attempt, 2);
        assert!(retry.fence > next.fence);
        assert!(
            !second
                .finish_task(&next, RunOutcome::Succeeded)
                .await
                .unwrap()
        );
        first
            .finish_task(&retry, RunOutcome::Succeeded)
            .await
            .unwrap();
        let interrupted: String = admin
            .query_one(&format!("SELECT state FROM {schema}.engine_task_runs WHERE run_id=$1::text::uuid"), &[&active.id])
            .await
            .unwrap()
            .get(0);
        assert_eq!(interrupted, "interrupted");
        for overlap in [Overlap::Skip, Overlap::Allow] {
            let current = first.get(&new.name).await.unwrap().unwrap();
            let settings = lakespace_sql::plan::tasks::TaskSettings {
                overlap: Some(overlap),
                ..Default::default()
            };
            first
                .alter_task(&current, &TaskChange::Set(settings))
                .await
                .unwrap();
            let current = first.get(&new.name).await.unwrap().unwrap();
            first.execute_task(&current, &queued_by("operator")).await.unwrap();
            let active = first.claim_task("lake", "one", 30).await.unwrap().unwrap();
            let another = second.execute_task(&current, &queued_by("operator")).await.unwrap();
            let next = second.claim_task("lake", "two", 30).await.unwrap();
            if overlap == Overlap::Skip {
                assert!(next.is_none());
                let sql = format!("SELECT state FROM {schema}.engine_task_runs WHERE run_id=$1::text::uuid");
                assert_eq!(
                    admin
                        .query_one(&sql, &[&another])
                        .await
                        .unwrap()
                        .get::<_, &str>(0),
                    "skipped"
                );
            } else {
                let next = next.unwrap();
                assert_eq!(next.id, another);
                assert!(
                    second
                        .finish_task(&next, RunOutcome::Succeeded)
                        .await
                        .unwrap()
                );
            }
            assert!(
                first
                    .finish_task(&active, RunOutcome::Succeeded)
                    .await
                    .unwrap()
            );
        }
        let task = first.get(&new.name).await.unwrap().unwrap();
        first.execute_task(&task, &queued_by("operator")).await.unwrap();
        first.drop_task(&task).await.unwrap();
        assert!(
            first
                .claim_task("lake", "one", 30)
                .await
                .unwrap()
                .is_none()
        );
        assert!(first.task_status("lake", None, TaskKind::Task).await.unwrap().is_empty());
    })
    .await;
}

#[tokio::test]
#[ignore = "needs the disposable PostgreSQL catalog stack"]
async fn refresh_publication_is_fenced_and_retries_observe_the_same_snapshot() {
    with_schema(check_refresh_publication).await;
}

async fn check_refresh_publication(stack: CatalogStack, schema: String) {
    use datafusion::logical_expr::LogicalPlanBuilder;
    use lakespace_gateway::dynamic_refresh::{PreparedRefresh, SourceSnapshot};
    use lakespace_gateway::objects::dynamic::Definition;
    use lakespace_iceberg_write::{actions::RefreshWrite, producer::RefreshBase};

    let app = app(&stack, &schema).await;
    let admin = owner(&stack).await;
    let source = app.create(&table("events")).await.unwrap();
    let mut dynamic = table("daily");
    let source_name = source.name.to_string();
    dynamic.kind = NewKind::DynamicTable(Box::new(Definition {
        creator: "alice".into(),
        role: "builder".into(),
        service_purpose: None,
        query: "SELECT id FROM lake.sales.events".into(),
        columns: serde_json::json!([{"name":"id","type":"BIGINT"}]),
        target_template: serde_json::json!({}),
        sources: [(source_name, source.id.clone())].into(),
        lag_seconds: Some(60),
        requested_mode: "auto".into(),
        chosen_mode: "full".into(),
        initialize: "on_create".into(),
    }));
    let dt = app.create(&dynamic).await.unwrap();
    let base = RefreshBase {
        table_uuid: uuid::Uuid::new_v4().to_string(),
        schema_id: 1,
        snapshot_id: None,
    };
    assert!(
        app.request_refresh(&dt, None, "create", "v1")
            .await
            .is_err()
    );
    assert_eq!(
        app.next_provision("lake").await.unwrap().as_deref(),
        Some(dt.id.as_str())
    );
    assert!(
        app.provision_target(&dt, |_| async {
            Err(lakespace_sql::error::LakeSpaceError::new(
                ErrorCode::StorageUnavailable,
                "catalog unavailable",
            ))
        })
        .await
        .is_err()
    );
    assert_eq!(
        app.drop_object(&source.id, source.revision, true, None)
            .await
            .unwrap_err()
            .code,
        ErrorCode::DependentObjects
    );
    let target_uuid = base.table_uuid.clone();
    app.provision_target(&dt, |template| async move {
        assert!(template.is_object());
        Ok(target_uuid)
    })
    .await
    .unwrap();
    app.provision_target(&dt, |_| async {
        panic!("a verified target must not be created again")
    })
    .await
    .unwrap();
    let queued = format!(
        "SELECT count(*) FROM {schema}.engine_dynamic_refreshes WHERE object_id=$1::text::uuid AND reason='create'"
    );
    assert_eq!(
        admin
            .query_one(&queued, &[&dt.id])
            .await
            .unwrap()
            .get::<_, i64>(0),
        1
    );
    let run_id = app
        .request_refresh(&dt, None, "create", "v1")
        .await
        .unwrap();
    assert_eq!(
        run_id,
        app.request_refresh(&dt, Some("bob"), "manual", "v1")
            .await
            .unwrap()
    );
    let stale = app.claim_refresh("lake", 30).await.unwrap().unwrap();
    let expire = format!(
        "UPDATE {schema}.engine_dynamic_refreshes SET lease_until=clock_timestamp()-interval '1 minute' WHERE run_id=$1::text::uuid"
    );
    admin.execute(&expire, &[&run_id]).await.unwrap();
    let current = app.claim_refresh("lake", 30).await.unwrap().unwrap();
    assert_eq!(current.id, stale.id);
    assert!(!app.renew_refresh(&stale, 30).await.unwrap());
    assert!(app.renew_refresh(&current, 30).await.unwrap());
    let prepared = PreparedRefresh {
        plan: LogicalPlanBuilder::empty(false).build().unwrap(),
        context: ("alice".into(), "builder".into(), "v2".into()),
        sources: [(
            source.id.clone(),
            SourceSnapshot {
                object_id: source.id,
                policy_digest: "receipt".into(),
                table_uuid: source.table_uuid.unwrap(),
                snapshot_id: Some(4),
                schema_id: 1,
            },
        )]
        .into(),
    };
    assert!(
        app.prepare_refresh_write(&stale, &prepared, &base, RefreshWrite::Overwrite)
            .await
            .is_err()
    );
    app.prepare_refresh_write(&current, &prepared, &base, RefreshWrite::Overwrite)
        .await
        .unwrap();
    let counter = app.change_counter().await.unwrap();
    app.publish_refresh(&current, "write-1", 5).await.unwrap();
    app.publish_refresh(&current, "write-1", 5).await.unwrap();
    assert_eq!(app.change_counter().await.unwrap(), counter + 1);
    let (visible, stamps) = app
        .publication(&dt.id, &base.table_uuid, None, base.schema_id)
        .await
        .unwrap();
    assert_eq!(visible, 5);
    assert_eq!(
        stamps,
        prepared.sources.values().cloned().collect::<Vec<_>>()
    );
    assert!(
        app.publication(&dt.id, &base.table_uuid, None, base.schema_id + 1)
            .await
            .is_err()
    );
    assert!(
        app.publication(&dt.id, &base.table_uuid, Some(4), base.schema_id)
            .await
            .is_err()
    );
    assert!(app.publish_refresh(&current, "write-2", 6).await.is_err());
    let next_id = app.request_refresh(&dt, None, "lag", "v2").await.unwrap();
    let next = app.claim_refresh("lake", 30).await.unwrap().unwrap();
    assert!(
        app.prepare_refresh_write(&next, &prepared, &base, RefreshWrite::Overwrite)
            .await
            .is_err()
    );
    let new_base = RefreshBase {
        snapshot_id: Some(5),
        ..base
    };
    app.prepare_refresh_write(&next, &prepared, &new_base, RefreshWrite::Overwrite)
        .await
        .unwrap();
    admin.execute(&expire, &[&next_id]).await.unwrap();
    assert!(app.claim_refresh("lake", 30).await.unwrap().is_none());
    assert!(app.publish_refresh(&next, "late", 7).await.is_err());
    assert_eq!(
        app.request_refresh(&dt, None, "lag", "v2").await.unwrap(),
        next_id
    );
    let row=admin.query_one(&format!("SELECT d.visible_snapshot,r.state FROM {schema}.engine_dynamic_tables d JOIN {schema}.engine_dynamic_refreshes r USING(object_id) WHERE r.run_id=$1::text::uuid"), &[&next_id]).await.unwrap();
    assert_eq!(row.get::<_, i64>(0), 5);
    assert_eq!(row.get::<_, &str>(1), "reconciling");
}

#[tokio::test]
#[ignore = "needs the disposable PostgreSQL catalog stack"]
async fn downstream_refresh_waits_for_its_recorded_parent_occurrence() {
    // NSQL-DT-002: only a dependent occurrence requests this unscheduled parent.
    with_schema(check_downstream_refresh).await;
}

async fn check_downstream_refresh(stack: CatalogStack, schema: String) {
    use lakespace_gateway::objects::dynamic::Definition;

    let catalog = app(&stack, &schema).await;
    let admin = owner(&stack).await;
    let source = catalog.create(&table("events")).await.unwrap();
    let definition = |name: &str, source: &lakespace_gateway::objects::Object, lag| {
        let mut new = table(name);
        new.kind = NewKind::DynamicTable(Box::new(Definition {
            creator: "alice".into(),
            role: "builder".into(),
            service_purpose: None,
            query: format!("SELECT id FROM {}", source.name),
            columns: serde_json::json!([{"name":"id","type":"BIGINT"}]),
            target_template: serde_json::json!({}),
            sources: [(source.name.to_string(), source.id.clone())].into(),
            lag_seconds: lag,
            requested_mode: "full".into(),
            chosen_mode: "full".into(),
            initialize: "on_schedule".into(),
        }));
        new
    };
    let parent = catalog
        .create(&definition("upstream", &source, None))
        .await
        .unwrap();
    let child = catalog
        .create(&definition("downstream", &parent, Some(60)))
        .await
        .unwrap();
    for object in [&parent, &child] {
        catalog
            .provision_target(object, |_| async { Ok(uuid::Uuid::new_v4().to_string()) })
            .await
            .unwrap();
    }
    let child_run = catalog
        .request_refresh(&child, None, "manual", "v1")
        .await
        .unwrap();
    let upstream = catalog.claim_refresh("lake", 30).await.unwrap().unwrap();
    assert_eq!(upstream.object_id, parent.id);
    assert!(catalog.claim_refresh("lake", 30).await.unwrap().is_none());
    let waits = format!(
        "SELECT source_run_id::text FROM {schema}.engine_dynamic_waits WHERE run_id=$1::text::uuid"
    );
    assert_eq!(
        admin
            .query_one(&waits, &[&child_run])
            .await
            .unwrap()
            .get::<_, String>(0),
        upstream.id
    );
    assert!(
        catalog
            .fail_refresh(&upstream, ErrorCode::PermissionDenied)
            .await
            .unwrap()
    );
    assert!(catalog.claim_refresh("lake", 30).await.unwrap().is_none());
    let failure = format!(
        "SELECT error_code FROM {schema}.engine_dynamic_refreshes WHERE run_id=$1::text::uuid AND state='failed'"
    );
    assert_eq!(
        admin
            .query_one(&failure, &[&child_run])
            .await
            .unwrap()
            .get::<_, String>(0),
        "UPSTREAM_UNAVAILABLE"
    );

    let retry = catalog
        .request_refresh(&child, None, "manual", "v2")
        .await
        .unwrap();
    let upstream = catalog.claim_refresh("lake", 30).await.unwrap().unwrap();
    assert_eq!(upstream.object_id, parent.id);
    let terminal = format!(
        "UPDATE {schema}.engine_dynamic_refreshes SET state='up_to_date',finished_at=now(),lease_until=NULL WHERE run_id=$1::text::uuid"
    );
    admin.execute(&terminal, &[&upstream.id]).await.unwrap();
    let ready = catalog.claim_refresh("lake", 30).await.unwrap().unwrap();
    assert_eq!((ready.object_id, ready.id), (child.id, retry));
}

/// `GRANT OWNERSHIP` of a pipe and `SET RUN_AS_USER` change who its loads
/// run as and the catalog's display copy of its owner; a run queued under
/// the old identity is cancelled, never run as it. A pipe is a task row of
/// kind `pipe`; the scratch schema holds the catalog before pipes (0029), so
/// the change is made on a task, through the same `alter_task`.
#[tokio::test]
#[ignore = "needs catalog-stack PostgreSQL"]
async fn a_pipes_owner_and_run_as_user_change_its_run_identity() {
    use lakespace_sql::plan::schedule::Schedule;
    use lakespace_sql::plan::tasks::{NewTask, Overlap, TaskChange, TaskKind};
    use std::time::Duration;

    with_schema(|stack, schema| async move {
        let c = app(&stack, &schema).await;
        let mut new = table("inbox");
        new.kind = NewKind::Task(Box::new(NewTask {
            kind: TaskKind::Task,
            owner_principal: "operator".into(),
            service_purpose: None,
            after: vec![],
            finalizer_of: None,
            run_role: "accountadmin".into(),
            body: vec!["COPY INTO t FROM @s".into()],
            bindings: Default::default(),
            schedule: Some(Schedule::every(Duration::from_secs(60)).unwrap()),
            when_streams: vec![],
            when_connectives: vec![],
            overlap: Overlap::Skip,
            retries: 0,
            timeout: None,
            comment: None,
        }));
        let object = c.create(&new).await.unwrap();
        let queued = c
            .execute_task(&object, &queued_by("operator"))
            .await
            .unwrap();

        let current = c.get(&new.name).await.unwrap().unwrap();
        c.alter_task(&current, &TaskChange::Owner("analyst".into()))
            .await
            .unwrap();
        let current = c.get(&new.name).await.unwrap().unwrap();
        assert_eq!(current.owner_role.as_deref(), Some("analyst"));
        c.alter_task(&current, &TaskChange::RunAs("bob".into()))
            .await
            .unwrap();
        // The old revision is a conflict, not a silent overwrite.
        let e = c
            .alter_task(&current, &TaskChange::RunAs("eve".into()))
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::CatalogConflict, "{e}");

        let [status] = c
            .task_status("lake", None, TaskKind::Task)
            .await
            .unwrap()
            .try_into()
            .unwrap();
        assert_eq!(
            (
                status.owner_principal.as_str(),
                status.run_role.as_str(),
                status.owner_role.as_deref()
            ),
            ("bob", "analyst", Some("analyst"))
        );
        // The load queued as the operator never runs.
        assert!(c.claim_task("lake", "w", 30).await.unwrap().is_none());
        let admin = owner(&stack).await;
        let state: String = admin
            .query_one(
                &format!("SELECT state FROM {schema}.engine_task_runs WHERE run_id=$1::text::uuid"),
                &[&queued],
            )
            .await
            .unwrap()
            .get(0);
        assert_eq!(state, "cancelled");
        // A load queued now runs as bob under analyst.
        c.execute_task(&c.get(&new.name).await.unwrap().unwrap(), &queued_by("bob"))
            .await
            .unwrap();
        let run = c.claim_task("lake", "w", 30).await.unwrap().unwrap();
        assert_eq!((run.owner.as_str(), run.role.as_str()), ("bob", "analyst"));
    })
    .await;
}

/// `EXECUTE TASK` runs as the requester under the requester's active role,
/// for the root and every member of the graph run it starts, and records
/// the requester's role and the owner role. Scheduled runs keep the task's
/// run-as user. `RESUME AFTER` an instant that has passed makes exactly one
/// occurrence due, which `last_scheduled_at` then reports.
#[tokio::test]
#[ignore = "needs catalog-stack PostgreSQL"]
async fn manual_runs_are_the_requesters_and_resume_after_coalesces() {
    use lakespace_gateway::objects::tasks::RunOutcome;
    use lakespace_sql::plan::schedule::Schedule;
    use lakespace_sql::plan::tasks::{NewTask, Overlap, TaskChange, TaskKind};
    use std::time::{Duration, SystemTime};

    with_schema(|stack, schema| async move {
        let c = app(&stack, &schema).await;
        let admin = owner(&stack).await;
        let task = |n: &str, after: Vec<String>, schedule: Option<Schedule>| {
            let mut new = table(n);
            new.kind = NewKind::Task(Box::new(NewTask {
                kind: TaskKind::Task,
                owner_principal: "scheduler".into(),
                service_purpose: None,
                after,
                finalizer_of: None,
                run_role: "builder".into(),
                body: vec!["SELECT 1".into()],
                bindings: Default::default(),
                schedule,
                when_streams: vec![],
                when_connectives: vec![],
                overlap: Overlap::Allow,
                retries: 0,
                timeout: None,
                comment: None,
            }));
            new
        };
        let hourly = Schedule::every(Duration::from_secs(3600)).unwrap();
        let root = c
            .create(&task("root", vec![], Some(hourly)))
            .await
            .unwrap();
        c.create(&task("child", vec![root.id.clone()], None))
            .await
            .unwrap();

        let request = ManualRun {
            user: "carol".into(),
            role: "analyst".into(),
            as_requester: true,
        };
        let queued = c.execute_task(&root, &request).await.unwrap();
        let first = c.claim_task("lake", "w", 30).await.unwrap().unwrap();
        assert_eq!(first.id, queued);
        assert_eq!(
            (first.owner.as_str(), first.role.as_str()),
            ("carol", "analyst")
        );
        assert_eq!(first.manual_root.as_deref(), Some(root.id.as_str()));
        let row = admin
            .query_one(
                &format!("SELECT requested_by, requested_role, task_owner_role FROM {schema}.engine_task_runs WHERE run_id=$1::text::uuid"),
                &[&queued],
            )
            .await
            .unwrap();
        assert_eq!(
            (
                row.get::<_, Option<String>>(0),
                row.get::<_, Option<String>>(1),
                row.get::<_, Option<String>>(2)
            ),
            (
                Some("carol".into()),
                Some("analyst".into()),
                Some("builder".into())
            )
        );
        assert!(
            c.finish_task(&first, RunOutcome::Succeeded)
                .await
                .unwrap()
        );
        let member = c.claim_task("lake", "w", 30).await.unwrap().unwrap();
        assert_ne!(member.task_id, root.id);
        assert_eq!(
            (member.owner.as_str(), member.role.as_str()),
            ("carol", "analyst")
        );
        assert_eq!(member.manual_root.as_deref(), Some(root.id.as_str()));
        assert!(
            c.finish_task(&member, RunOutcome::Succeeded)
                .await
                .unwrap()
        );

        // RESUME AFTER an instant three hours back: one occurrence is due at
        // once (the first hour after it), then the schedule moves to the
        // future. Not the three missed hours.
        let watermark = SystemTime::now() - Duration::from_secs(3 * 3600);
        let current = c.get(&root.name).await.unwrap().unwrap();
        c.alter_task(&current, &TaskChange::ResumeAfter(watermark))
            .await
            .unwrap();
        assert_eq!(c.schedule_tasks("lake").await.unwrap(), 1);
        assert_eq!(c.schedule_tasks("lake").await.unwrap(), 0);
        let scheduled = c.claim_task("lake", "w", 30).await.unwrap().unwrap();
        assert_eq!(
            (scheduled.owner.as_str(), scheduled.role.as_str()),
            ("scheduler", "builder")
        );
        assert!(scheduled.manual_root.is_none());
        let status = c
            .task_status("lake", Some(&root.name), TaskKind::Task)
            .await
            .unwrap()
            .pop()
            .unwrap();
        let due = status.last_scheduled_at.unwrap();
        let expected = watermark + Duration::from_secs(3600);
        let gap = due
            .duration_since(expected)
            .unwrap_or_else(|e| e.duration());
        assert!(gap < Duration::from_millis(1), "{due:?} vs {expected:?}");
        assert!(status.next_run_at.unwrap() > SystemTime::now());

        // A started task refuses a watermark, and so does a future instant.
        let current = c.get(&root.name).await.unwrap().unwrap();
        let e = c
            .alter_task(&current, &TaskChange::ResumeAfter(watermark))
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::InvalidProperty, "{e}");
        c.alter_task(&current, &TaskChange::Suspend).await.unwrap();
        let current = c.get(&root.name).await.unwrap().unwrap();
        let e = c
            .alter_task(
                &current,
                &TaskChange::ResumeAfter(SystemTime::now() + Duration::from_secs(600)),
            )
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::InvalidProperty, "{e}");
    })
    .await;
}

fn load(
    id: &str,
    user: &str,
    minute: u64,
    run: Option<&str>,
) -> lakespace_sql::plan::loads::LoadRecord {
    use datafusion::common::TableReference;
    use lakespace_sql::plan::loads::{FirstRejected, LoadFile, LoadRecord, LoadRun};
    let at = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_800_000_000 + minute * 60);
    LoadRecord {
        load_id: id.into(),
        table: TableReference::full("sales", "public", "orders"),
        stage: TableReference::full("sales", "public", "landing"),
        user: user.into(),
        role: "loader".into(),
        run: run.map(|task| LoadRun {
            task_id: task.into(),
            run_id: uuid::Uuid::now_v7().to_string(),
        }),
        pipe: None,
        state: "partially_loaded".into(),
        error_code: None,
        rows_loaded: 9,
        rows_rejected: 1,
        first_rejected: Some(FirstRejected {
            file: "daily/a.csv".into(),
            row: 4,
            column: "qty".into(),
            reason: "does not cast to INT".into(),
        }),
        files: vec![LoadFile {
            file: "daily/a.csv".into(),
            status: "PARTIALLY_LOADED".into(),
            rows_loaded: 9,
            rows_rejected: 1,
            note: Some("1 row did not cast to its column or left a NOT NULL column empty".into()),
        }],
        started_at: at,
        finished_at: at + std::time::Duration::from_secs(2),
    }
}

/// NSQL-STG-009 (store half): a load is recorded once, with its load log
/// and the place of its first rejected row; its loading user, a role that
/// monitors its pipe and accountadmin see it, and a reader of the table who
/// is none of them does not.
#[tokio::test]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn loads_are_recorded_once_and_shown_only_to_who_may_see_them() {
    use lakespace_sql::plan::loads::LoadScope;
    with_schema(|stack, schema| async move {
        let c = app(&stack, &schema).await;
        let pipe = uuid::Uuid::now_v7().to_string();
        let (own, piped, other) = (
            uuid::Uuid::now_v7().to_string(),
            uuid::Uuid::now_v7().to_string(),
            uuid::Uuid::now_v7().to_string(),
        );
        c.record_load("sales", &load(&own, "alice", 1, None))
            .await
            .unwrap();
        c.record_load("sales", &load(&piped, "pipe_owner", 2, Some(&pipe)))
            .await
            .unwrap();
        c.record_load("sales", &load(&other, "carol", 3, None))
            .await
            .unwrap();
        // Recording a load again changes nothing.
        c.record_load("sales", &load(&own, "alice", 9, None))
            .await
            .unwrap();

        let ids = |loads: Vec<lakespace_sql::plan::loads::LoadRecord>| {
            loads.into_iter().map(|l| l.load_id).collect::<Vec<_>>()
        };
        let all = c.loads("sales", LoadScope::Everyone, 10).await.unwrap();
        assert_eq!(
            ids(all.clone()),
            [other.clone(), piped.clone(), own.clone()]
        );
        let first = &all[2];
        assert_eq!(first.user, "alice");
        assert_eq!(first.rows_loaded, 9);
        assert_eq!(
            first
                .first_rejected
                .as_ref()
                .map(|f| (f.row, f.column.as_str())),
            Some((4, "qty"))
        );
        assert_eq!(first.files[0].status, "PARTIALLY_LOADED");
        assert_eq!(
            c.loads("sales", LoadScope::Everyone, 1)
                .await
                .unwrap()
                .len(),
            1,
            "at most the limit"
        );

        // alice sees her own load; with the pipe monitored, its loads too.
        let none: Vec<String> = vec![];
        let mine = LoadScope::Visible {
            user: "alice",
            pipes: &none,
        };
        assert_eq!(
            ids(c.loads("sales", mine, 10).await.unwrap()),
            std::slice::from_ref(&own)
        );
        let monitored = vec![pipe.clone()];
        let watching = LoadScope::Visible {
            user: "alice",
            pipes: &monitored,
        };
        assert_eq!(
            ids(c.loads("sales", watching, 10).await.unwrap()),
            [piped.clone(), own.clone()]
        );
        // A reader of the table who neither loaded nor monitors sees none.
        let reader = LoadScope::Visible {
            user: "dave",
            pipes: &none,
        };
        assert!(c.loads("sales", reader, 10).await.unwrap().is_empty());
        // Another database's loads are not listed.
        assert!(
            c.loads("other", LoadScope::Everyone, 10)
                .await
                .unwrap()
                .is_empty()
        );
    })
    .await;
}

/// Ends every backend whose `application_name` is `tag`, as PostgreSQL ends
/// every connection when it restarts or resets after a crash. Returns how
/// many it ended. A login may end its own role's backends.
pub(crate) async fn end_backends(stack: &CatalogStack, tag: &str) -> i64 {
    let (killer, connection) =
        tokio_postgres::connect(&stack.engine_db_config(), tokio_postgres::NoTls)
            .await
            .expect("the engine database refused its application login");
    tokio::spawn(connection);
    killer
        .query_one(
            "SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity
             WHERE application_name = $1 AND pid <> pg_backend_pid()",
            &[&tag],
        )
        .await
        .unwrap()
        .get(0)
}

/// The engine database ends the catalog's connection (a restart, or a
/// reset of every connection): later statements reconnect, with no restart
/// of the gateway. Before, every later statement failed with
/// `LAKESPACE_STORAGE_UNAVAILABLE` until the gateway restarted.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn the_catalog_reconnects_after_the_database_ends_its_connection() {
    with_schema(|stack, schema| async move {
        let tag = format!("lakespace_reconnect_{}", uuid::Uuid::now_v7().simple());
        let config = format!("{} application_name={tag}", stack.engine_db_config());
        let c = ObjectCatalog::connect_to(&config, &schema).await.unwrap();
        let t = c.create(&table("orders")).await.unwrap();

        for round in 0..2 {
            assert_eq!(end_backends(&stack, &tag).await, 1, "round {round}");
            // The connection task sees the end shortly; a statement in that
            // moment fails as unavailable, never with a wrong answer.
            let mut back = None;
            for _ in 0..100 {
                match c.get(&name("orders")).await {
                    Ok(found) => {
                        back = Some(found);
                        break;
                    }
                    Err(e) => assert_eq!(e.code, ErrorCode::StorageUnavailable, "{e}"),
                }
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            }
            assert_eq!(
                back,
                Some(Some(t.clone())),
                "round {round}: the catalog did not reconnect"
            );
        }
        // Writes work again too, in a transaction on the new connection.
        let more = c.create(&table("returns")).await.unwrap();
        assert_eq!(c.by_id(&more.id).await.unwrap(), Some(more));
    })
    .await;
}
