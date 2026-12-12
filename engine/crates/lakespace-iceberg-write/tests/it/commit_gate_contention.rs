//! Writers against the commit gate (a measurement).
//!
//! N coordinators append to one table at the same time. Each writes its data
//! files outside the gate, then commits through it. Per transaction this
//! records the time writing files and the time in `commit` (staging, waiting
//! for the gate and the catalog round trip), with p50/p95 per N and the wall
//! time, so the cost of serialized commits shows apart from the writes that
//! run in parallel. Every append must land exactly once.
//!
//! Run against the catalog stack (`engine/catalog-stack/`):
//! `cargo test -p lakespace-iceberg-write --test it -- --ignored --nocapture commit_gate_contention::`

use std::sync::Arc;
use std::time::Instant;

use iceberg::spec::FormatVersion;
use iceberg::{Catalog, NamespaceIdent};
use lakespace_iceberg::{StorageProfiles, catalog};
use lakespace_iceberg_write::intent::{IntentStore, TxnState};
use lakespace_iceberg_write::producer::Change;
use lakespace_iceberg_write::rest::RestCommitPort;
use lakespace_iceberg_write::txn::Coordinator;
use lakespace_testkit::catalog_stack::{CatalogStack, WRITER};
use lakespace_testkit::write_support::*;

const LAKE_WRITE: &str = "lake_write";
const ROWS_PER_WRITER: i64 = 50_000;
const ROUNDS: usize = 3;

fn percentile(mut v: Vec<f64>, q: f64) -> f64 {
    v.sort_by(|a, b| a.total_cmp(b));
    v[((q * v.len() as f64).ceil() as usize).max(1) - 1]
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "a measurement: needs the catalog stack (engine/catalog-stack)"]
async fn writers_against_the_commit_gate() {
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
    let c = Arc::new(Coordinator {
        port: Arc::new(
            RestCommitPort::connect(&stack.catalog_config(WRITER))
                .await
                .unwrap(),
        ),
        store: IntentStore::postgres(&stack.engine_db_config())
            .await
            .unwrap(),
        profiles: StorageProfiles::new()
            .with_profile(LAKE_WRITE, stack.vended_profile(WRITER, None)),
        profile: LAKE_WRITE.into(),
    });
    let mut results = Vec::new();
    for n in [1_i64, 2, 4, 8] {
        let (mut write_ms, mut commit_ms, mut walls, mut attempts) =
            (vec![], vec![], vec![], vec![]);
        for _ in 0..ROUNDS {
            let name = format!("gate_contention_{}", uuid::Uuid::now_v7().simple());
            fresh_table(&writer, &name, FormatVersion::V3).await;
            let table = format!("{WRITE_NS}.{name}");
            let started = Instant::now();
            let tasks: Vec<_> = (0..n)
                .map(|i| {
                    let (c, table) = (c.clone(), table.clone());
                    tokio::spawn(async move {
                        let mut txn = c.begin(&table, "append").await.unwrap();
                        let t0 = Instant::now();
                        let rows = i * ROWS_PER_WRITER..(i + 1) * ROWS_PER_WRITER;
                        let files = c
                            .write_local(&txn, "w", false, vec![orders(rows)])
                            .await
                            .unwrap();
                        let wrote = t0.elapsed();
                        let t1 = Instant::now();
                        let r = c
                            .commit(
                                &mut txn,
                                Change {
                                    added_data: files,
                                    ..Default::default()
                                },
                            )
                            .await
                            .unwrap();
                        assert_eq!(r.state, TxnState::Done);
                        (
                            wrote.as_secs_f64() * 1000.0,
                            t1.elapsed().as_secs_f64() * 1000.0,
                            r.attempts.len(),
                        )
                    })
                })
                .collect();
            for t in tasks {
                let (w, cm, a) = t.await.unwrap();
                write_ms.push(w);
                commit_ms.push(cm);
                attempts.push(a);
            }
            walls.push(started.elapsed().as_secs_f64() * 1000.0);
            let t = c.load(&parse_ident(&table)).await.unwrap();
            let total: i64 = t
                .metadata()
                .current_snapshot()
                .unwrap()
                .summary()
                .additional_properties
                .get("total-records")
                .unwrap()
                .parse()
                .unwrap();
            assert_eq!(total, n * ROWS_PER_WRITER, "every append lands once");
            assert_eq!(t.metadata().snapshots().count(), n as usize);
        }
        let row = serde_json::json!({
            "writers": n, "rounds": ROUNDS, "rows_per_writer": ROWS_PER_WRITER,
            "write_p50_ms": percentile(write_ms.clone(), 0.5),
            "write_p95_ms": percentile(write_ms, 0.95),
            "commit_p50_ms": percentile(commit_ms.clone(), 0.5),
            "commit_p95_ms": percentile(commit_ms, 0.95),
            "wall_p50_ms": percentile(walls, 0.5),
            "max_attempts": attempts.iter().max(),
        });
        println!("{row}");
        results.push(row);
    }
    println!(
        "{}",
        serde_json::json!({"measurement": "commit_gate_contention", "results": results})
    );
}

fn parse_ident(table: &str) -> iceberg::TableIdent {
    lakespace_iceberg_write::txn::parse_ident(table).unwrap()
}
