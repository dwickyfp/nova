//! Contention in the vended credential cache (a measurement and a check).
//!
//! A vended profile loads each table's short-lived credential from Polaris
//! and caches it per table. This measures cold loads that run at the same
//! time, on one table and on many, with p50/p95 latency, wall time against
//! the same loads one after another, and the number of catalog loads, and
//! checks the contract:
//!
//! - concurrent misses on one table make one catalog load, not one each;
//! - misses on different tables do not wait for each other's catalog round
//!   trip (wall time well under the serial sum);
//! - an expired credential is loaded again, once.
//!
//! Run against the production-shaped catalog stack (`engine/catalog-stack/`):
//! `cargo test -p lakespace-iceberg-write --test it -- --ignored --nocapture vended_contention::`

use std::sync::Arc;
use std::time::{Duration, Instant};

use futures::future::join_all;
use iceberg::spec::FormatVersion;
use iceberg::{Catalog, NamespaceIdent};
use lakespace_iceberg::{StorageProfiles, catalog};
use lakespace_testkit::catalog_stack::{CatalogStack, PLANNER, WRITER};
use lakespace_testkit::write_support::*;

const LAKE: &str = "lake";
const TABLES: usize = 8;
const SAME_TABLE_CALLERS: usize = 16;
const ROUNDS: usize = 5;

fn profiles(stack: &CatalogStack, refresh_before: Option<Duration>) -> StorageProfiles {
    StorageProfiles::new().with_profile(LAKE, stack.vended_profile(PLANNER, refresh_before))
}

fn percentile(samples: &mut [f64], q: f64) -> f64 {
    samples.sort_by(|a, b| a.total_cmp(b));
    samples[((q * samples.len() as f64).ceil() as usize).max(1) - 1]
}

/// Loads every table in `tables` at once through `p`; per-call milliseconds and the wall time.
async fn concurrent(p: &StorageProfiles, tables: &[String]) -> (Vec<f64>, f64) {
    let started = Instant::now();
    let calls = tables.iter().map(|t| async move {
        let began = Instant::now();
        p.table_io(LAKE, t).await.unwrap();
        began.elapsed().as_secs_f64() * 1000.0
    });
    let latencies = join_all(calls).await;
    (latencies, started.elapsed().as_secs_f64() * 1000.0)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn vended_cache_contention() {
    let stack = CatalogStack::load();
    let writer = catalog::connect(&stack.catalog_config(WRITER))
        .await
        .unwrap();
    let ns = NamespaceIdent::new(WRITE_NS.into());
    if !writer.namespace_exists(&ns).await.unwrap() {
        writer
            .create_namespace(&ns, Default::default())
            .await
            .unwrap();
    }
    let run = uuid::Uuid::now_v7().simple().to_string();
    let mut tables = Vec::new();
    // One more table, loaded before each timed many-table run, so the
    // catalog connection and its token (made once per profile set, before
    // any table's load) are not timed: they are serial on both sides and
    // would pull the ratio towards 1 on a slow catalog.
    for i in 0..=TABLES {
        let name = format!("contention_{run}_{i}");
        fresh_table(&writer, &name, FormatVersion::V3).await;
        tables.push(format!("{WRITE_NS}.{name}"));
    }
    let warm = tables.pop().unwrap();

    let mut report = serde_json::Map::new();
    let (mut same_lat, mut same_wall, mut same_loads) = (vec![], vec![], vec![]);
    let (mut many_lat, mut many_wall, mut serial_wall, mut many_loads) =
        (vec![], vec![], vec![], vec![]);
    for _ in 0..ROUNDS {
        // One table, many callers, cold cache.
        let p = profiles(&stack, None);
        let same: Vec<String> = vec![tables[0].clone(); SAME_TABLE_CALLERS];
        let (lat, wall) = concurrent(&p, &same).await;
        same_lat.extend(lat);
        same_wall.push(wall);
        same_loads.push(p.vended_loads(LAKE).unwrap());

        // Many tables at once, cold cache for them, catalog connected.
        let p = profiles(&stack, None);
        p.table_io(LAKE, &warm).await.unwrap();
        let before = p.vended_loads(LAKE).unwrap();
        let (lat, wall) = concurrent(&p, &tables).await;
        many_lat.extend(lat);
        many_wall.push(wall);
        many_loads.push(p.vended_loads(LAKE).unwrap() - before);

        // The same loads one after another, the same way.
        let p = profiles(&stack, None);
        p.table_io(LAKE, &warm).await.unwrap();
        let started = Instant::now();
        for t in &tables {
            p.table_io(LAKE, t).await.unwrap();
        }
        serial_wall.push(started.elapsed().as_secs_f64() * 1000.0);
    }

    // Expiry: a margin longer than any credential's life reloads on every
    // call; concurrent calls on one table still load once per round.
    let p = Arc::new(profiles(&stack, Some(Duration::from_secs(24 * 3600))));
    let same: Vec<String> = vec![tables[1].clone(); SAME_TABLE_CALLERS];
    concurrent(&p, &same).await;
    let first = p.vended_loads(LAKE).unwrap();
    concurrent(&p, &same).await;
    let refresh_loads = p.vended_loads(LAKE).unwrap() - first;

    let median = |v: &mut Vec<f64>| percentile(v, 0.5);
    report.insert("rounds".into(), ROUNDS.into());
    report.insert(
        "same_table".into(),
        serde_json::json!({
            "callers": SAME_TABLE_CALLERS,
            "p50_ms": percentile(&mut same_lat.clone(), 0.5),
            "p95_ms": percentile(&mut same_lat.clone(), 0.95),
            "wall_ms_median": median(&mut same_wall.clone()),
            "catalog_loads_per_round": same_loads,
        }),
    );
    report.insert(
        "many_tables".into(),
        serde_json::json!({
            "tables": TABLES,
            "p50_ms": percentile(&mut many_lat.clone(), 0.5),
            "p95_ms": percentile(&mut many_lat.clone(), 0.95),
            "wall_ms_median": median(&mut many_wall.clone()),
            "serial_wall_ms_median": median(&mut serial_wall.clone()),
            "catalog_loads_per_round": many_loads,
        }),
    );
    report.insert(
        "expired_reload".into(),
        serde_json::json!({"callers": SAME_TABLE_CALLERS, "catalog_loads": refresh_loads}),
    );
    println!("{}", serde_json::Value::Object(report.clone()));

    assert!(
        same_loads.iter().all(|n| *n == 1),
        "one load per table: {same_loads:?}"
    );
    assert!(
        many_loads.iter().all(|n| *n == TABLES as u64),
        "one load per table: {many_loads:?}"
    );
    assert_eq!(
        refresh_loads, 1,
        "an expired credential is loaded again, once"
    );
    let (many, serial) = (median(&mut many_wall), median(&mut serial_wall));
    assert!(
        many < serial * 0.6,
        "loads of different tables waited for each other: {many:.1} ms at once vs \
         {serial:.1} ms one after another"
    );
}
