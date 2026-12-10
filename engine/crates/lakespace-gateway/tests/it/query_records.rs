//! The gateway's durable query records (`queries.rs`, migration
//! `0018_gateway_queries.sql`) on the catalog stack's PostgreSQL 17.
//!
//! Each test builds a scratch schema as the schema owner, applies the
//! migration there, grants the engine's application login as
//! `catalog-stack/bootstrap.sh` grants it, runs the log as that login and
//! removes the schema. The shared `lakespace_engine` schema is never touched; a
//! branch whose migration is not on main sets `LAKESPACE_ENGINE_DB_NAME` to its
//! own database.
//!
//! - a restart (a new instance of the name) fences the old one: its open
//!   reads are `failed`, its open writes `interrupted`, it can record
//!   nothing more and its late ends do not overwrite those outcomes;
//! - concurrent starts of one name leave one live instance, each under its
//!   own epoch;
//! - a statement recorded while its instance is being fenced never stays
//!   open;
//! - a stop closes what is open; old records and instances are purged;
//! - statements run through the gateway are recorded with their outcome,
//!   their counts and the rows each user function evaluated;
//! - the application login cannot change the schema; the migration
//!   reverses and applies again.
//!
//! Run with `cargo test -p lakespace-gateway --test it -- --ignored
//! query_records::` after setting up `engine/catalog-stack/`.

use std::panic::AssertUnwindSafe;
use std::sync::Arc;
use std::time::Duration;

use futures::FutureExt;
use lakespace_gateway::coordinator::Coordinator;
use lakespace_gateway::queries::{
    Begin, Closed, Kind, Liveness, Outcome, QueryLog, RESTARTED, STOPPED,
};
use lakespace_sql::error::ErrorCode;
use lakespace_testkit::catalog_stack::CatalogStack;
use uuid::Uuid;

const UP: &str = concat!(
    include_str!("../../migrations/0018_gateway_queries.sql"),
    include_str!("../../migrations/0023_query_snapshots.sql"),
    "\n",
    include_str!("../../migrations/0024_merge_query_receipts.sql"),
    "\n",
    include_str!("../../migrations/0026_query_statistics.sql"),
    "\n",
    include_str!("../../migrations/0028_query_function_calls.sql"),
    include_str!("../../migrations/0033_query_lineage.sql"),
    include_str!("../../migrations/0034_query_cpu_time.sql"),
    include_str!("../../migrations/0036_query_rows_produced.sql")
);
const DOWN: &str = concat!(
    include_str!("../../migrations/down/0036_query_rows_produced.sql"),
    include_str!("../../migrations/down/0034_query_cpu_time.sql"),
    include_str!("../../migrations/down/0033_query_lineage.sql"),
    include_str!("../../migrations/down/0028_query_function_calls.sql"),
    "\n",
    include_str!("../../migrations/down/0026_query_statistics.sql"),
    "\n",
    include_str!("../../migrations/down/0024_merge_query_receipts.sql"),
    "\n",
    include_str!("../../migrations/down/0023_query_snapshots.sql"),
    include_str!("../../migrations/down/0018_gateway_queries.sql")
);

async fn connect(config: &str) -> tokio_postgres::Client {
    let (client, connection) = tokio_postgres::connect(config, tokio_postgres::NoTls)
        .await
        .expect("the engine database refused the login");
    tokio::spawn(connection);
    client
}

/// A migration in `schema`. Applied migrations keep the names they were
/// written with; the bootstraps read them as the current ones (rebrand R7b).
fn in_schema(sql: &str, schema: &str) -> String {
    sql.replace("nova_engine", "lakespace_engine") // rebrand-r7b: keep, rebrand-r8c: keep, rebrand-r8: keep
        .replace("lakespace_engine.", &format!("{schema}."))
}

/// Runs `body` against a scratch schema holding the migration, and removes
/// the schema whatever happens.
async fn with_schema<F, Fut>(body: F)
where
    F: FnOnce(CatalogStack, String) -> Fut,
    Fut: std::future::Future<Output = ()>,
{
    let stack = CatalogStack::load();
    let schema = format!("t_queries_{}", Uuid::now_v7().simple());
    let admin = connect(&stack.engine_db_owner_config()).await;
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

async fn start(stack: &CatalogStack, schema: &str, name: &str) -> (QueryLog, Vec<Closed>) {
    QueryLog::start(&stack.engine_db_config(), schema, name)
        .await
        .expect("start")
}

fn begin(id: Uuid, kind: Kind) -> Begin<'static> {
    Begin {
        query_id: id,
        session_id: "s1",
        principal: "alice",
        role: "analyst",
        pool: "default",
        kind,
    }
}

/// The state, error code and reason of each record, by query ID.
async fn records(
    stack: &CatalogStack,
    schema: &str,
) -> std::collections::BTreeMap<Uuid, (String, Option<String>, Option<String>)> {
    let admin = connect(&stack.engine_db_owner_config()).await;
    admin
        .query(
            &format!(
                "SELECT query_id::text, state, error_code, reason FROM {schema}.gateway_queries"
            ),
            &[],
        )
        .await
        .unwrap()
        .iter()
        .map(|r| {
            (
                r.get::<_, String>(0).parse().unwrap(),
                (r.get(1), r.get(2), r.get(3)),
            )
        })
        .collect()
}

async fn live(stack: &CatalogStack, schema: &str, name: &str) -> Vec<i64> {
    let admin = connect(&stack.engine_db_owner_config()).await;
    admin
        .query(
            &format!(
                "SELECT epoch FROM {schema}.gateway_instances
                 WHERE name = $1 AND state IN ('running', 'draining')"
            ),
            &[&name],
        )
        .await
        .unwrap()
        .iter()
        .map(|r| r.get(0))
        .collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn only_successful_writes_publish_lineage_and_purge_keeps_it() {
    with_schema(|stack, schema| async move {
        let app = connect(&stack.engine_db_config()).await;
        let (log, _) = start(&stack, &schema, "writer").await;
        let target = Uuid::now_v7();
        let source = Uuid::now_v7();
        let succeeded = Uuid::now_v7();
        let failed = Uuid::now_v7();
        let intent = serde_json::json!({"target_id": target.to_string(),
            "sources": [{"kind":"engine","object_id":source.to_string()}],
            "statement_kind": "insert"}).to_string();
        for (id, outcome) in [(succeeded, Outcome::Succeeded), (failed, Outcome::Failed(ErrorCode::Internal))] {
            log.begin(&begin(id, Kind::Write)).await.unwrap();
            app.execute(&format!("UPDATE {schema}.gateway_queries SET lineage=$2::text::jsonb WHERE query_id=$1::text::uuid"),
                &[&id.to_string(), &intent]).await.unwrap();
            log.finish(id, outcome).await.unwrap();
        }
        app.batch_execute(&format!("DELETE FROM {schema}.gateway_queries")).await.unwrap();
        let rows = app.query(&format!("SELECT query_id::text, target_id::text, sources->0->>'object_id' FROM {schema}.query_write_lineage"), &[]).await.unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].get::<_, String>(0), succeeded.to_string());
        assert_eq!(rows[0].get::<_, String>(1), target.to_string());
        assert_eq!(rows[0].get::<_, String>(2), source.to_string());
        assert!(app.batch_execute(&format!("DELETE FROM {schema}.query_write_lineage")).await.is_err());
    }).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn a_restart_fences_the_old_instance_and_closes_what_it_left_open() {
    with_schema(|stack, schema| async move {
        let (old, closed) = start(&stack, &schema, "gw").await;
        assert!(closed.is_empty());
        assert_eq!(old.epoch(), 1);
        let (read, write, done) = (Uuid::now_v7(), Uuid::now_v7(), Uuid::now_v7());
        old.begin(&begin(read, Kind::Read)).await.unwrap();
        old.begin(&begin(write, Kind::Write)).await.unwrap();
        old.begin(&begin(done, Kind::Read)).await.unwrap();
        old.finish(done, Outcome::Succeeded).await.unwrap();
        // Another name is a separate slot.
        let (other, _) = start(&stack, &schema, "other").await;
        let elsewhere = Uuid::now_v7();
        other.begin(&begin(elsewhere, Kind::Read)).await.unwrap();

        // The old instance "crashed": a new one takes the name.
        let (new, closed) = start(&stack, &schema, "gw").await;
        assert_eq!(new.epoch(), 2);
        let closed: std::collections::BTreeMap<_, _> = closed
            .iter()
            .map(|c| (c.query_id, (c.kind, c.state.as_str(), c.principal.as_str())))
            .collect();
        assert_eq!(
            closed,
            [
                (read, (Kind::Read, "failed", "alice")),
                (write, (Kind::Write, "interrupted", "alice")),
            ]
            .into_iter()
            .collect()
        );
        assert_eq!(live(&stack, &schema, "gw").await, [2]);

        // The fenced instance knows, records nothing more, and its late end
        // keeps the successor's outcome.
        assert_eq!(old.heartbeat().await.unwrap(), Liveness::Fenced);
        let e = old
            .begin(&begin(Uuid::now_v7(), Kind::Read))
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::ResourceExhausted);
        old.finish(read, Outcome::Succeeded).await.unwrap();
        assert_eq!(new.heartbeat().await.unwrap(), Liveness::Live);
        assert_eq!(other.heartbeat().await.unwrap(), Liveness::Live);

        let r = records(&stack, &schema).await;
        let restarted = Some(RESTARTED.to_owned());
        assert_eq!(r[&read], ("failed".into(), None, restarted.clone()));
        assert_eq!(r[&write], ("interrupted".into(), None, restarted));
        assert_eq!(r[&done], ("succeeded".into(), None, None));
        assert_eq!(r[&elsewhere], ("running".into(), None, None));
    })
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn concurrent_starts_leave_one_live_instance() {
    with_schema(|stack, schema| async move {
        let starts = (0..8).map(|_| {
            let (config, schema) = (stack.engine_db_config(), schema.clone());
            tokio::spawn(async move { QueryLog::start(&config, &schema, "gw").await.unwrap().0 })
        });
        let mut logs = Vec::new();
        for s in starts {
            logs.push(s.await.unwrap());
        }
        let mut epochs: Vec<i64> = logs.iter().map(QueryLog::epoch).collect();
        epochs.sort();
        assert_eq!(epochs, (1..=8).collect::<Vec<_>>());
        let newest = *epochs.last().unwrap();
        assert_eq!(live(&stack, &schema, "gw").await, [newest]);
        for log in &logs {
            let expected = if log.epoch() == newest {
                Liveness::Live
            } else {
                Liveness::Fenced
            };
            assert_eq!(log.heartbeat().await.unwrap(), expected, "{}", log.epoch());
        }
    })
    .await;
}

/// Statements recorded while a successor fences their instance either
/// commit first (and are closed by the fence) or are refused: none stays
/// open under the fenced instance.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn a_statement_recorded_while_fenced_never_stays_open() {
    with_schema(|stack, schema| async move {
        for round in 0..5 {
            let (old, _) = start(&stack, &schema, "gw").await;
            let old = Arc::new(old);
            let begins: Vec<_> = (0..40)
                .map(|i| {
                    let old = old.clone();
                    tokio::spawn(async move {
                        if i % 4 == 0 {
                            tokio::task::yield_now().await;
                        }
                        let kind = if i % 2 == 0 { Kind::Read } else { Kind::Write };
                        old.begin(&begin(Uuid::now_v7(), kind)).await
                    })
                })
                .collect();
            let (new, _) = start(&stack, &schema, "gw").await;
            let (mut ok, mut refused) = (0, 0);
            for b in begins {
                match b.await.unwrap() {
                    Ok(()) => ok += 1,
                    Err(e) => {
                        assert_eq!(e.code, ErrorCode::ResourceExhausted, "{e}");
                        refused += 1;
                    }
                }
            }
            assert_eq!(ok + refused, 40, "round {round}");
            let admin = connect(&stack.engine_db_owner_config()).await;
            let open: i64 = admin
                .query_one(
                    &format!(
                        "SELECT count(*) FROM {schema}.gateway_queries
                         WHERE instance_id = $1::text::uuid AND finished_at IS NULL"
                    ),
                    &[&old.instance().to_string()],
                )
                .await
                .unwrap()
                .get(0);
            assert_eq!(open, 0, "round {round}: {ok} recorded, {refused} refused");
            drop(new);
        }
    })
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn a_stop_closes_what_is_open_and_old_records_are_purged() {
    with_schema(|stack, schema| async move {
        let (log, _) = start(&stack, &schema, "gw").await;
        let (read, write, done) = (Uuid::now_v7(), Uuid::now_v7(), Uuid::now_v7());
        log.begin(&begin(read, Kind::Read)).await.unwrap();
        log.begin(&begin(write, Kind::Write)).await.unwrap();
        log.begin(&begin(done, Kind::Read)).await.unwrap();
        log.finish(done, Outcome::Failed(ErrorCode::DivisionByZero))
            .await
            .unwrap();
        log.drain().await.unwrap();
        // Draining records nothing new.
        assert!(log.begin(&begin(Uuid::now_v7(), Kind::Read)).await.is_err());
        let closed = log.stop().await.unwrap();
        assert_eq!(closed.len(), 2);
        let r = records(&stack, &schema).await;
        let stopped = Some(STOPPED.to_owned());
        assert_eq!(r[&read], ("failed".into(), None, stopped.clone()));
        assert_eq!(r[&write], ("interrupted".into(), None, stopped));
        assert_eq!(
            r[&done],
            (
                "failed".into(),
                Some("LAKESPACE_DIVISION_BY_ZERO".into()),
                None
            )
        );
        assert!(live(&stack, &schema, "gw").await.is_empty());
        // A second stop finds nothing more.
        assert!(log.stop().await.unwrap().is_empty());

        // A newer record stays; finished ones older than the age go, and
        // with them the stopped instance.
        let (next, _) = start(&stack, &schema, "gw").await;
        let recent = Uuid::now_v7();
        next.begin(&begin(recent, Kind::Read)).await.unwrap();
        next.finish(recent, Outcome::Cancelled("client"))
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(1100)).await;
        let fresh = Uuid::now_v7();
        next.begin(&begin(fresh, Kind::Read)).await.unwrap();
        next.finish(fresh, Outcome::Succeeded).await.unwrap();
        assert_eq!(next.purge(Duration::from_secs(1)).await.unwrap(), 4);
        let r = records(&stack, &schema).await;
        assert_eq!(r.keys().copied().collect::<Vec<_>>(), [fresh]);
        let admin = connect(&stack.engine_db_owner_config()).await;
        let instances: i64 = admin
            .query_one(
                &format!("SELECT count(*) FROM {schema}.gateway_instances"),
                &[],
            )
            .await
            .unwrap()
            .get(0);
        assert_eq!(instances, 1, "only the live instance is left");
    })
    .await;
}

/// The coordinator over a real log: statements recorded and closed in
/// order; a drained coordinator records the instance stopped.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn the_coordinator_records_and_stops() {
    with_schema(|stack, schema| async move {
        let (log, _) = start(&stack, &schema, "gw").await;
        let c = Coordinator::new(
            Some(log),
            Duration::from_secs(60),
            Duration::from_secs(3600),
        );
        c.listening();
        assert_eq!(c.ready(), Ok(()));
        let (a, b, gone) = (Uuid::now_v7(), Uuid::now_v7(), Uuid::now_v7());
        c.begin(&begin(a, Kind::Read))
            .await
            .unwrap()
            .finish(Outcome::Succeeded);
        c.begin(&begin(b, Kind::Write))
            .await
            .unwrap()
            .finish(Outcome::Failed(ErrorCode::ConstraintViolation));
        // A call dropped with its statement open.
        drop(c.begin(&begin(gone, Kind::Read)).await.unwrap());
        let open = Uuid::now_v7();
        let still = c.begin(&begin(open, Kind::Write)).await.unwrap();
        c.flush().await;
        let r = records(&stack, &schema).await;
        assert_eq!(r[&a].0, "succeeded");
        assert_eq!(
            r[&b],
            (
                "failed".into(),
                Some("LAKESPACE_CONSTRAINT_VIOLATION".into()),
                None
            )
        );
        assert_eq!(
            r[&gone],
            ("cancelled".into(), None, Some("disconnected".into()))
        );
        assert_eq!(r[&open].0, "running");
        c.stop().await.unwrap();
        let r = records(&stack, &schema).await;
        assert_eq!(r[&open], ("interrupted".into(), None, Some(STOPPED.into())));
        assert_eq!(c.ready(), Err("draining"));
        // Its late end keeps the stop's outcome.
        still.finish(Outcome::Succeeded);
        c.flush().await;
        assert_eq!(records(&stack, &schema).await[&open].0, "interrupted");
        assert!(live(&stack, &schema, "gw").await.is_empty());
    })
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn the_application_login_cannot_change_the_schema_and_the_migration_reverses() {
    with_schema(|stack, schema| async move {
        let app = connect(&stack.engine_db_config()).await;
        for ddl in [
            format!("DROP TABLE {schema}.gateway_queries"),
            format!("ALTER TABLE {schema}.gateway_instances ADD COLUMN x int"),
            format!("TRUNCATE {schema}.gateway_queries"),
            format!("CREATE TABLE {schema}.extra (x int)"),
            format!("DROP INDEX {schema}.gateway_instances_live"),
        ] {
            assert!(app.batch_execute(&ddl).await.is_err(), "{ddl}");
        }
        // The schema itself refuses a second live instance and a record
        // in a state its kind cannot have.
        let (log, _) = start(&stack, &schema, "gw").await;
        for bad in [
            format!(
                "INSERT INTO {schema}.gateway_instances (instance_id, name, epoch, state)
                 VALUES (gen_random_uuid(), 'gw', 99, 'running')"
            ),
            format!(
                "INSERT INTO {schema}.gateway_instances (instance_id, name, epoch, state)
                 VALUES (gen_random_uuid(), 'Bad Name', 1, 'running')"
            ),
            format!(
                "INSERT INTO {schema}.gateway_queries
                   (query_id, instance_id, session_id, principal, role, pool, kind, state,
                    finished_at)
                 VALUES (gen_random_uuid(), '{}', 's', 'p', 'r', 'default', 'read',
                         'interrupted', now())",
                log.instance()
            ),
            format!(
                "INSERT INTO {schema}.gateway_queries
                   (query_id, instance_id, session_id, principal, role, pool, kind, state)
                 VALUES (gen_random_uuid(), '{}', 's', 'p', 'r', 'default', 'read',
                         'succeeded')",
                log.instance()
            ),
        ] {
            assert!(app.batch_execute(&bad).await.is_err(), "{bad}");
        }

        // Down, then up again, as the owner; the log works afterwards.
        let admin = connect(&stack.engine_db_owner_config()).await;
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
        let (again, _) = start(&stack, &schema, "gw").await;
        assert_eq!(again.epoch(), 1);
    })
    .await;
}

/// What one record holds besides its outcome.
async fn who(stack: &CatalogStack, schema: &str, id: Uuid) -> (String, String, String, String) {
    let admin = connect(&stack.engine_db_owner_config()).await;
    let r = admin
        .query_one(
            &format!(
                "SELECT principal, role, pool, kind FROM {schema}.gateway_queries
                 WHERE query_id = $1::text::uuid"
            ),
            &[&id.to_string()],
        )
        .await
        .unwrap();
    (r.get(0), r.get(1), r.get(2), r.get(3))
}

/// Waits until none of `ids` is still `running` (a statement's end is
/// written after its last batch is sent), and returns the records.
async fn settled(
    stack: &CatalogStack,
    schema: &str,
    coordinator: &Coordinator,
    ids: &[Uuid],
) -> std::collections::BTreeMap<Uuid, (String, Option<String>, Option<String>)> {
    for _ in 0..100 {
        coordinator.flush().await;
        let r = records(stack, schema).await;
        if ids
            .iter()
            .all(|id| r.get(id).is_some_and(|v| v.0 != "running"))
        {
            return r;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!(
        "statements still recorded running: {:?}",
        records(stack, schema).await
    );
}

fn query_id_of(info: &arrow_flight::FlightInfo) -> Uuid {
    std::str::from_utf8(&info.app_metadata)
        .unwrap()
        .parse()
        .unwrap()
}

/// Statements run through the Flight SQL gateway are recorded under the
/// query ID their client sees, with who ran them, their kind and how
/// they ended.
#[test]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
fn statements_through_the_gateway_are_recorded() {
    use crate::flight_sql::{factory, on_large_stack, raw_info, read, rows, serve, signed_in};
    use futures::TryStreamExt;
    use lakespace_gateway::Sessions;

    on_large_stack(|| {
        with_schema(|stack, schema| async move {
            let (log, _) = start(&stack, &schema, "gw").await;
            let c = Coordinator::new(
                Some(log),
                Duration::from_secs(60),
                Duration::from_secs(3600),
            );
            let channel = serve(
                Arc::new(Sessions::new(Duration::from_secs(60))),
                factory,
                c.clone(),
            )
            .await;
            let mut alice = signed_in(&channel, "alice", "alice-pw").await;
            let token = alice.token().unwrap().clone();

            let ok = alice.execute("select v from t".into(), None).await.unwrap();
            assert_eq!(rows(&read(&mut alice, &ok).await), ["1", "2", "3"]);

            let bad = alice
                .execute("select 1 / (v - v) from t".into(), None)
                .await
                .unwrap();
            let ticket = bad.endpoint[0].ticket.clone().unwrap();
            let rows_ran: Result<Vec<_>, _> = match alice.do_get(ticket).await {
                Ok(stream) => stream.try_collect().await,
                Err(e) => Err(e),
            };
            assert!(rows_ran.is_err());

            let e = raw_info(&channel, Some(&token), "select v from nope")
                .await
                .unwrap_err();
            let unplanned: Uuid = e
                .metadata()
                .get("lakespace-query-id")
                .unwrap()
                .to_str()
                .unwrap()
                .parse()
                .unwrap();

            let write = Uuid::now_v7();
            let _ = alice
                .execute_update("insert into t values (4)".into(), None)
                .await;

            let ids = [query_id_of(&ok), query_id_of(&bad), unplanned];
            let r = settled(&stack, &schema, &c, &ids).await;
            assert_eq!(r[&ids[0]], ("succeeded".into(), None, None));
            assert_eq!(
                r[&ids[1]],
                (
                    "failed".into(),
                    Some("LAKESPACE_DIVISION_BY_ZERO".into()),
                    None
                )
            );
            assert_eq!(
                r[&ids[2]],
                (
                    "failed".into(),
                    Some("LAKESPACE_OBJECT_NOT_FOUND".into()),
                    None
                )
            );
            assert_eq!(
                who(&stack, &schema, ids[0]).await,
                (
                    "alice".into(),
                    "analyst".into(),
                    "default".into(),
                    "read".into()
                )
            );
            // The insert is the one record made after `write` was taken.
            let inserted: Vec<_> = r.keys().filter(|id| **id > write).copied().collect();
            assert_eq!(inserted.len(), 1, "{r:?}");
            assert_eq!(who(&stack, &schema, inserted[0]).await.3, "write");
            assert_ne!(r[&inserted[0]].0, "running");

            // A result kept unread when the gateway stops is closed by the
            // stop: a read, so `failed`, never replayed.
            let kept = alice.execute("select v from t".into(), None).await.unwrap();
            c.stop().await.unwrap();
            let r = records(&stack, &schema).await;
            assert_eq!(
                r[&query_id_of(&kept)],
                ("failed".into(), None, Some(STOPPED.into()))
            );
        })
    });
}

/// A dropped connection (the database restarted) is made again: the
/// instance lives in its rows, so it keeps its name and epoch.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn a_dropped_connection_is_made_again() {
    with_schema(|stack, schema| async move {
        let (log, _) = start(&stack, &schema, "gw").await;
        assert_eq!(log.heartbeat().await.unwrap(), Liveness::Live);
        // The log's own backend: its last statement named this schema. A
        // login may end its own role's backends.
        let app = connect(&stack.engine_db_config()).await;
        let ended: i64 = app
            .query_one(
                "SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity
                 WHERE usename = 'lakespace_engine_app' AND datname = current_database()
                   AND pid <> pg_backend_pid() AND query LIKE '%' || $1 || '%'",
                &[&schema],
            )
            .await
            .unwrap()
            .get(0);
        assert_eq!(ended, 1);
        let mut reconnected = false;
        for _ in 0..50 {
            if log.heartbeat().await.ok() == Some(Liveness::Live) {
                reconnected = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert!(reconnected, "the log did not reconnect");
        let id = Uuid::now_v7();
        log.begin(&begin(id, Kind::Read)).await.unwrap();
        log.finish(id, Outcome::Succeeded).await.unwrap();
        assert_eq!(records(&stack, &schema).await[&id].0, "succeeded");
        assert_eq!(live(&stack, &schema, "gw").await, [1]);
    })
    .await;
}

/// `SHOW QUERIES` and `DESCRIBE QUERY` read the records through the
/// gateway: a user sees their own statements, newest first, and
/// `accountadmin` sees everyone's; a failed statement shows its code.
#[test]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
fn the_inspector_reads_the_records_through_the_gateway() {
    use crate::flight_sql::{factory, on_large_stack, query, raw_info, serve, signed_in};
    use lakespace_gateway::Sessions;

    on_large_stack(|| {
        with_schema(|stack, schema| async move {
            let (log, _) = start(&stack, &schema, "gw").await;
            let c = Coordinator::new(
                Some(log),
                Duration::from_secs(60),
                Duration::from_secs(3600),
            );
            let channel = serve(
                Arc::new(Sessions::new(Duration::from_secs(60))),
                factory,
                c.clone(),
            )
            .await;
            let mut alice = signed_in(&channel, "alice", "alice-pw").await;
            let mut bob = signed_in(&channel, "bob", "bob-pw").await;
            let mut root = signed_in(&channel, "root", "root-pw").await;

            let ok = alice.execute("select v from t".into(), None).await.unwrap();
            let ok = query_id_of(&ok).to_string();
            let e = raw_info(
                &channel,
                alice.token().map(String::as_str),
                "select v from nope",
            )
            .await
            .unwrap_err();
            let failed = e
                .metadata()
                .get("lakespace-query-id")
                .unwrap()
                .to_str()
                .unwrap()
                .to_owned();
            query(&mut bob, "select v from t").await;

            // query_id|user_name|role_name|pool|kind|state|error_code|...
            let shown = query(&mut alice, "show queries").await;
            let fields: Vec<Vec<&str>> = shown.iter().map(|l| l.split('|').collect()).collect();
            // The SHOW itself is running while it reads; then the two others.
            assert_eq!(fields.len(), 3, "{shown:?}");
            assert_eq!(fields[0][5], "running");
            assert_eq!(
                &fields[1][..7],
                [
                    failed.as_str(),
                    "alice",
                    "analyst",
                    "default",
                    "read",
                    "failed",
                    "LAKESPACE_OBJECT_NOT_FOUND"
                ]
            );
            assert_eq!(fields[2][0], ok);
            assert!(fields.iter().all(|f| f[1] == "alice"));

            let all = query(&mut root, "show queries limit 10").await;
            let users: std::collections::BTreeSet<&str> =
                all.iter().map(|l| l.split('|').nth(1).unwrap()).collect();
            assert_eq!(users, ["alice", "bob", "root"].into_iter().collect());

            let described = query(&mut alice, &format!("describe query '{failed}'")).await;
            assert_eq!(described.len(), 1);
            assert!(described[0].starts_with(&format!("{failed}|alice|")));
            let e = raw_info(
                &channel,
                bob.token().map(String::as_str),
                &format!("describe query '{failed}'"),
            )
            .await
            .unwrap_err();
            assert_eq!(e.code(), tonic::Code::NotFound);
            c.stop().await.unwrap();
        })
    });
}

/// A query's record keeps its counts: rows its scan produced, bytes read,
/// the scan's estimate and its peak memory; `SHOW QUERIES` and `DESCRIBE
/// QUERY` show them.
#[test]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
fn a_querys_counts_are_recorded_and_shown() {
    use crate::flight_sql::{factory, on_large_stack, query, read, rows, serve, signed_in};
    use lakespace_gateway::Sessions;

    on_large_stack(|| {
        with_schema(|stack, schema| async move {
            let (log, _) = start(&stack, &schema, "gw").await;
            let c = Coordinator::new(
                Some(log),
                Duration::from_secs(60),
                Duration::from_secs(3600),
            );
            let channel = serve(
                Arc::new(Sessions::new(Duration::from_secs(60))),
                factory,
                c.clone(),
            )
            .await;
            let mut alice = signed_in(&channel, "alice", "alice-pw").await;

            let info = alice
                .execute("select v from t where v > 1 order by v desc".into(), None)
                .await
                .unwrap();
            let id = query_id_of(&info);
            // Planned, not read yet: running, with its estimate and nothing
            // scanned.
            let live = c.live_statistics(id).expect("a running query's counts");
            assert_eq!((live.rows_scanned, live.estimated_rows), (0, Some(3)));
            assert_eq!(rows(&read(&mut alice, &info).await), ["3", "2"]);
            settled(&stack, &schema, &c, &[id]).await;
            assert!(
                c.live_statistics(id).is_none(),
                "an ended query leaves the registry"
            );

            // ...|started_at|finished_at|rows_scanned|bytes_read|estimated_rows|peak_memory_bytes
            let described = query(&mut alice, &format!("describe query '{id}'")).await;
            let fields: Vec<&str> = described[0].split('|').collect();
            assert_eq!(fields[5], "succeeded");
            // The test table is in memory: it reports no rows or bytes
            // scanned (file and Iceberg scans do); its estimate is exact.
            assert_eq!(&fields[10..13], ["0", "0", "3"], "{described:?}");
            assert!(fields[13].parse::<i64>().unwrap() >= 0);
            // NSQL-SHOW-009: its CPU time is counted once it ended.
            assert!(fields[14].parse::<i64>().unwrap() >= 0, "{described:?}");
            // NSQL-SHOW-010: the rows it returned, beside the rows scanned.
            assert_eq!(fields[15], "2", "{described:?}");

            let shown = query(&mut alice, "show queries").await;
            let row = shown
                .iter()
                .map(|l| l.split('|').collect::<Vec<_>>())
                .find(|f| f[0] == id.to_string())
                .expect("the query's record");
            assert_eq!(&row[10..13], ["0", "0", "3"], "{shown:?}");
            c.stop().await.unwrap();
        })
    });
}

/// A session of [`crate::flight_sql::factory`] with the user function
/// `sales.double`.
fn with_user_function(p: &lakespace_gateway::Principal) -> lakespace_sql::plan::LakeSpaceSession {
    use arrow::datatypes::DataType;
    use datafusion::logical_expr::{ColumnarValue, Volatility, create_udf};
    let mut s = crate::flight_sql::factory(p);
    let double = create_udf(
        "double",
        vec![DataType::Int32],
        DataType::Int32,
        Volatility::Immutable,
        Arc::new(
            |args: &[ColumnarValue]| -> datafusion::error::Result<ColumnarValue> {
                let a = ColumnarValue::values_to_arrays(args)?;
                Ok(ColumnarValue::Array(arrow::compute::kernels::numeric::add(
                    &a[0], &a[0],
                )?))
            },
        ),
    );
    s.register_user_function("sales.double", double);
    s
}

/// NSQL-SHOW-008: a query's record keeps the rows each user function
/// evaluated; `DESCRIBE QUERY` shows them as `function_calls` (golden:
/// `tests/fixtures/describe-query-function-calls.txt`), `{}` when only
/// built-in functions ran and `NULL` for a statement without a query plan.
#[test]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
fn a_querys_function_calls_are_recorded_and_described() {
    use crate::flight_sql::{on_large_stack, query, read, rows, serve, signed_in};
    use lakespace_gateway::Sessions;

    on_large_stack(|| {
        with_schema(|stack, schema| async move {
            let (log, _) = start(&stack, &schema, "gw").await;
            let c = Coordinator::new(
                Some(log),
                Duration::from_secs(60),
                Duration::from_secs(3600),
            );
            let channel = serve(
                Arc::new(Sessions::new(Duration::from_secs(60))),
                with_user_function,
                c.clone(),
            )
            .await;
            let mut alice = signed_in(&channel, "alice", "alice-pw").await;

            let mut ids = vec![];
            for (sql, want) in [
                (
                    "select double(v) from t where v > 1 order by v",
                    vec!["4", "6"],
                ),
                ("select abs(v) from t where v = 1", vec!["1"]),
            ] {
                let info = alice.execute(sql.into(), None).await.unwrap();
                assert_eq!(rows(&read(&mut alice, &info).await), want, "{sql}");
                ids.push(query_id_of(&info));
            }
            let (udf, builtin) = (ids[0], ids[1]);
            settled(&stack, &schema, &c, &[udf, builtin]).await;

            // ...|peak_memory_bytes|cpu_time_ms|rows_produced|function_calls
            let described = query(&mut alice, &format!("describe query '{udf}'")).await;
            let fields: Vec<&str> = described[0].split('|').collect();
            let golden = include_str!("../fixtures/describe-query-function-calls.txt");
            let expected: Vec<&str> = golden.trim_end().split('|').collect();
            assert_eq!(fields.len(), expected.len(), "{described:?}");
            for (i, (got, want)) in fields.iter().zip(&expected).enumerate() {
                if !want.starts_with('<') {
                    assert_eq!(got, want, "column {i}: {described:?}");
                }
            }
            assert_eq!(fields[0], udf.to_string());

            let described = query(&mut alice, &format!("describe query '{builtin}'")).await;
            assert!(described[0].ends_with("|{}"), "{described:?}");
            let shown = query(&mut alice, "show queries").await;
            assert!(
                shown.iter().all(|l| l.split('|').count() == 16),
                "SHOW QUERIES keeps its columns: {shown:?}"
            );
            c.stop().await.unwrap();
        })
    });
}
