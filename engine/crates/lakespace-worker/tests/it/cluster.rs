//! Executors join a running cluster of separate processes.
//!
//! A scheduler process and one executor process start from the
//! `lakespace-worker` binary, the scheduler as the planner principal and every
//! executor as the executor principal, each with its own credential cache.
//! A client submits one aggregation with a shuffle over an Iceberg table.
//! Executors 2, 3 and 4 then join one at a time, the third while a query
//! runs, without restarting the scheduler or any executor. After each join
//! the query runs again and must return the rows the local engine returns,
//! and the newest executor must have run scan tasks.
//!
//! All processes share this host's CPUs, memory and disk, so the timings show
//! how work spreads over executor processes, not cross-host scaling.

use std::collections::BTreeSet;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};

use ballista::prelude::SessionContextExt;
use datafusion::execution::SessionStateBuilder;
use datafusion::prelude::{SessionConfig, SessionContext};
use iceberg::spec::FormatVersion;
use iceberg::{Catalog, NamespaceIdent};
use lakespace_iceberg::{BindOptions, LakeSpaceIcebergTableProvider, StorageProfiles, catalog};
use lakespace_iceberg_write::intent::{IntentStore, TxnState};
use lakespace_iceberg_write::producer::Change;
use lakespace_iceberg_write::rest::RestCommitPort;
use lakespace_iceberg_write::txn::Coordinator;
use lakespace_testkit::canonical;
use lakespace_testkit::catalog_stack::{CatalogStack, EXECUTOR, PLANNER, WRITER};
use lakespace_testkit::write_support::*;

const LAKE: &str = "lake";
const LAKE_WRITE: &str = "lake_write";
const FILES: i64 = 64;
const ROWS: i64 = 16_000_000;
const SLOTS: usize = 2;
const REPS: usize = 3;
const QUERY: &str = "SELECT region, qty % 10 AS bucket, COUNT(*) AS n, SUM(id) AS s, \
     AVG(qty) AS a, COUNT(DISTINCT id % 200000) AS d \
     FROM t GROUP BY region, qty % 10 ORDER BY region, bucket";

/// Child processes, stopped when the test ends however it ends.
struct Processes(Vec<(String, Child)>);

impl Drop for Processes {
    fn drop(&mut self) {
        for (_, c) in &mut self.0 {
            let _ = c.kill();
            let _ = c.wait();
        }
    }
}

impl Processes {
    /// Names of processes that are no longer running.
    fn exited(&mut self) -> Vec<String> {
        self.0
            .iter_mut()
            .filter_map(|(n, c)| (!matches!(c.try_wait(), Ok(None))).then(|| n.clone()))
            .collect()
    }
}

fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

/// Writes a worker configuration (mode 600: it holds a catalog credential).
fn write_config(dir: &Path, name: &str, config: serde_json::Value) -> PathBuf {
    use std::os::unix::fs::OpenOptionsExt;
    let path = dir.join(format!("{name}.json"));
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(&path)
        .unwrap();
    std::io::Write::write_all(&mut f, config.to_string().as_bytes()).unwrap();
    path
}

/// Starts `lakespace-worker <role>` and waits for its start line.
fn spawn(role: &str, config: &Path, log: &Path) -> Child {
    let mut child = Command::new(env!("CARGO_BIN_EXE_lakespace-worker"))
        .args([role, "--config", config.to_str().unwrap()])
        .stdout(Stdio::piped())
        .stderr(std::fs::File::create(log).unwrap())
        .spawn()
        .unwrap();
    let mut line = String::new();
    BufReader::new(child.stdout.take().unwrap())
        .read_line(&mut line)
        .unwrap();
    assert!(line.starts_with("lakespace-worker"), "{role} did not start");
    child
}

fn executors_in(dir: &Path) -> BTreeSet<String> {
    std::fs::read_dir(dir)
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.path().extension().is_some_and(|x| x == "jsonl"))
        .flat_map(|e| {
            std::fs::read_to_string(e.path())
                .unwrap_or_default()
                .lines()
                .filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
                .filter_map(|v| v["executor"].as_str().map(str::to_string))
                .collect::<Vec<_>>()
        })
        .collect()
}

fn clear(dir: &Path) {
    for e in std::fs::read_dir(dir).unwrap().filter_map(|e| e.ok()) {
        if e.path().extension().is_some_and(|x| x == "jsonl") {
            let _ = std::fs::remove_file(e.path());
        }
    }
}

async fn timed(ctx: &SessionContext) -> (f64, Vec<String>) {
    let started = Instant::now();
    let batches = tokio::time::timeout(
        Duration::from_secs(300),
        ctx.sql(QUERY).await.unwrap().collect(),
    )
    .await
    .expect("the query finished in time")
    .unwrap();
    (
        started.elapsed().as_secs_f64() * 1000.0,
        canonical::rows(&batches),
    )
}

fn median(mut v: Vec<f64>) -> f64 {
    v.sort_by(|a, b| a.total_cmp(b));
    v[v.len() / 2]
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the catalog stack (engine/catalog-stack); run in release"]
async fn executors_join_a_running_cluster() {
    let stack = CatalogStack::load();

    // The table, written by the writer principal.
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
    let name = format!("worker_cluster_{}", uuid::Uuid::now_v7().simple());
    fresh_table(&writer, &name, FormatVersion::V2).await;
    let table = format!("{WRITE_NS}.{name}");
    let c = Coordinator {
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
    };
    let mut txn = c.begin(&table, "append").await.unwrap();
    let mut files = Vec::new();
    let per_file = ROWS / FILES;
    for f in 0..FILES {
        let from = f * per_file;
        let batches: Vec<_> = (from..from + per_file)
            .step_by(50_000)
            .map(|b| orders(b..(b + 50_000).min(from + per_file)))
            .collect();
        files.extend(
            c.write_local(&txn, &format!("f{f}"), false, batches)
                .await
                .unwrap(),
        );
    }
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

    // Worker configurations: one principal per role, no storage key.
    let dir = lakespace_testkit::cluster::evidence_dir().join(format!("worker-cluster-{name}"));
    std::fs::create_dir_all(&dir).unwrap();
    let profile = |principal: &str| {
        let rest = stack.catalog_config(principal);
        serde_json::json!({ LAKE: {
            "uri": rest.uri, "warehouse": rest.warehouse, "credential": rest.credential,
            "scope": rest.scope, "lake_root": stack.lake_root(),
            "storage": {"s3.region": "us-east-1", "s3.path-style-access": "true"},
        }})
    };
    let scheduler_port = free_port();
    let scheduler = write_config(
        &dir,
        "scheduler",
        serde_json::json!({
            "bind_host": "127.0.0.1", "external_host": "127.0.0.1",
            "port": scheduler_port, "profiles": profile(PLANNER),
        }),
    );
    let mut processes = Processes(vec![(
        "scheduler".into(),
        spawn("scheduler", &scheduler, &dir.join("scheduler.log")),
    )]);
    let executor_config = |i: usize| {
        write_config(
            &dir,
            &format!("exec-{i}"),
            serde_json::json!({
                "bind_host": "127.0.0.1", "external_host": "127.0.0.1",
                "port": free_port(), "grpc_port": free_port(),
                "scheduler": format!("127.0.0.1:{scheduler_port}"),
                "executor_id": format!("exec-{i}"), "vcores": SLOTS,
                "work_dir": dir.join(format!("work-{i}")),
                "evidence_file": dir.join(format!("exec-{i}.jsonl")),
                "profiles": profile(EXECUTOR),
            }),
        )
    };
    let start_executor = |processes: &mut Processes, i: usize| {
        std::fs::create_dir_all(dir.join(format!("work-{i}"))).unwrap();
        let child = spawn(
            "executor",
            &executor_config(i),
            &dir.join(format!("exec-{i}.log")),
        );
        processes.0.push((format!("exec-{i}"), child));
    };
    start_executor(&mut processes, 0);

    // The client plans as the planner principal; the local reference reads
    // with the executor principal's credentials in this process.
    let planner = StorageProfiles::new().with_profile(LAKE, stack.vended_profile(PLANNER, None));
    let planner_catalog = catalog::connect(&stack.catalog_config(PLANNER))
        .await
        .unwrap();
    let bind = BindOptions {
        target_partitions: 32,
        target_split_bytes: 8 << 20,
        ..BindOptions::default()
    };
    let provider = LakeSpaceIcebergTableProvider::bind_from_catalog(
        planner_catalog.as_ref(),
        &planner,
        LAKE,
        &table,
        &bind,
    )
    .await
    .unwrap();
    let state = SessionStateBuilder::new()
        .with_default_features()
        .with_config(lakespace_worker::session_config(planner.clone()).with_target_partitions(8))
        .build();
    let ctx = SessionContext::remote_with_state(&format!("df://127.0.0.1:{scheduler_port}"), state)
        .await
        .unwrap();
    ctx.register_table("t", Arc::new(provider)).unwrap();
    let reader = StorageProfiles::new().with_profile(LAKE, stack.vended_profile(EXECUTOR, None));
    let local = SessionContext::new_with_config(
        SessionConfig::new()
            .with_target_partitions(8)
            .with_extension(Arc::new(reader.clone())),
    );
    local
        .register_table(
            "t",
            Arc::new(
                LakeSpaceIcebergTableProvider::bind_from_catalog(
                    planner_catalog.as_ref(),
                    &reader,
                    LAKE,
                    &table,
                    &bind,
                )
                .await
                .unwrap(),
            ),
        )
        .unwrap();
    let (_, expected) = timed(&local).await;
    let local_ms = median({
        let mut v = Vec::new();
        for _ in 0..REPS {
            v.push(timed(&local).await.0);
        }
        v
    });

    let mut results = vec![serde_json::json!({"engine": "local", "median_ms": local_ms})];
    let mut one = None;
    for executors in 1..=4usize {
        if executors > 1 {
            if executors == 3 {
                // Join while a query runs; it still returns the local rows.
                let running = {
                    let ctx = ctx.clone();
                    tokio::spawn(async move { timed(&ctx).await })
                };
                tokio::time::sleep(Duration::from_millis(200)).await;
                start_executor(&mut processes, executors - 1);
                let (_, rows) = running.await.unwrap();
                assert_eq!(rows, expected, "the query running while exec-2 joined");
            } else {
                start_executor(&mut processes, executors - 1);
            }
            // Registration is the executor's first heartbeat.
            tokio::time::sleep(Duration::from_secs(2)).await;
        }
        let (_, rows) = timed(&ctx).await; // warm-up, checked
        assert_eq!(rows, expected, "{executors} executor processes");
        clear(&dir);
        let mut runs = Vec::new();
        for _ in 0..REPS {
            let (ms, rows) = timed(&ctx).await;
            assert_eq!(rows, expected);
            runs.push(ms);
        }
        let used = executors_in(&dir);
        let newest = format!("exec-{}", executors - 1);
        assert!(
            used.contains(&newest),
            "{newest} took no scan task: {used:?}"
        );
        let ms = median(runs.clone());
        let base = *one.get_or_insert(ms);
        results.push(serde_json::json!({
            "engine": "ballista-processes", "executors": executors, "slots_per_executor": SLOTS,
            "runs_ms": runs, "median_ms": ms, "speedup_vs_1": base / ms,
            "executors_with_scan_tasks": used,
        }));
        println!("{}", results.last().unwrap());
        assert!(
            processes.exited().is_empty(),
            "a worker stopped: {:?}",
            processes.exited()
        );
    }
    println!(
        "{}",
        serde_json::json!({"measurement": "worker_cluster", "rows": ROWS, "files": FILES,
                           "reps": REPS, "results": results})
    );
    drop(processes);
    // The configurations hold credentials: remove them.
    let _ = std::fs::remove_dir_all(&dir);
}
