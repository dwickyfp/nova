//! The gateway runs reads on a cluster of `lakespace-worker` processes.
//!
//! Against the catalog stack: a scheduler process (planner principal) and
//! executor processes (executor principal) from the `lakespace-worker`
//! binary, and a gateway configured with `distributed`. Through Flight SQL:
//! - an aggregation over a managed Iceberg table returns the expected rows
//!   and its scan tasks run on the executors, not the gateway;
//! - a role's row filter and mask still apply (they are part of the plan the
//!   cluster receives);
//! - an executor started while the cluster serves queries takes tasks of
//!   the next ones, and no running process restarts (a query here finishes
//!   in well under the 200 ms before the executor starts, so joining in the
//!   middle of one is covered by `lakespace-iceberg-write`'s
//!   `ballista_scaling`, not here);
//! - with the scheduler stopped, the same query runs on the gateway and
//!   returns the same rows;
//! - timings against a gateway without `distributed`, same table and host.
//!
//! Build the worker first: `cargo build --release -p lakespace-worker`, then
//! `cargo test --release -p lakespace-gateway --test it -- --ignored --nocapture binary::distributed::`.

use std::collections::BTreeSet;
use std::time::{Duration, Instant};

use super::transactions::client;
use super::*;
use iceberg::spec::FormatVersion;
use iceberg::{Catalog, NamespaceIdent};
use lakespace_iceberg::StorageProfiles;
use lakespace_iceberg_write::intent::{IntentStore, TxnState};
use lakespace_iceberg_write::producer::Change;
use lakespace_iceberg_write::rest::RestCommitPort;
use lakespace_iceberg_write::txn::Coordinator;
use lakespace_testkit::catalog_stack::{CatalogStack, EXECUTOR, PLANNER, WRITER};
use lakespace_testkit::write_support::{WRITE_NS, fresh_table, orders};
use serde_json::json;

const FILES: i64 = 32;
const ROWS: i64 = 8_000_000;
const REPS: usize = 3;

/// Worker processes, stopped however the test ends.
struct Workers(Vec<(String, Child)>);

impl Drop for Workers {
    fn drop(&mut self) {
        for (_, c) in &mut self.0 {
            let _ = c.kill();
            let _ = c.wait();
        }
    }
}

impl Workers {
    fn running(&mut self, name: &str) -> bool {
        self.0
            .iter_mut()
            .find(|(n, _)| n == name)
            .is_some_and(|(_, c)| matches!(c.try_wait(), Ok(None)))
    }
    fn stop(&mut self, name: &str) {
        if let Some((_, c)) = self.0.iter_mut().find(|(n, _)| n == name) {
            let _ = c.kill();
            let _ = c.wait();
        }
    }
}

fn worker_binary() -> PathBuf {
    let path =
        Path::new(env!("CARGO_BIN_EXE_lakespace-gateway")).with_file_name("lakespace-worker");
    assert!(
        path.exists(),
        "build the worker first: cargo build -p lakespace-worker (same profile)"
    );
    path
}

fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

/// Mode 600: a worker configuration holds a catalog credential.
fn write_private(path: &Path, text: &str) {
    use std::os::unix::fs::OpenOptionsExt;
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(path)
        .unwrap();
    std::io::Write::write_all(&mut f, text.as_bytes()).unwrap();
}

fn spawn_worker(role: &str, config: &Path, log: &Path) -> Child {
    let mut child = Command::new(worker_binary())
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

fn clear_evidence(dir: &Path) {
    for e in std::fs::read_dir(dir).unwrap().filter_map(|e| e.ok()) {
        if e.path().extension().is_some_and(|x| x == "jsonl") {
            let _ = std::fs::remove_file(e.path());
        }
    }
}

/// `region|count|sum(id)|sum(qty)` per region of `orders(0..ROWS)`, for the
/// regions `keep` selects, with qty read as `qty_as`.
fn expected(keep: impl Fn(&str) -> bool, qty_masked: bool) -> Vec<String> {
    let regions = ["north", "south", "east", "west"];
    let mut out: Vec<(String, i64, i128, i64)> =
        regions.iter().map(|r| (r.to_string(), 0, 0, 0)).collect();
    for id in 0..ROWS {
        let e = &mut out[(id % 4) as usize];
        e.1 += 1;
        e.2 += id as i128;
        if !qty_masked {
            e.3 += id % 100;
        }
    }
    let mut rows: Vec<String> = out
        .into_iter()
        .filter(|(r, ..)| keep(r))
        .map(|(r, n, s, q)| format!("{r}|{n}|{s}|{q}"))
        .collect();
    rows.sort();
    rows
}

async fn timed(c: &mut FlightSqlServiceClient<Channel>, sql: &str) -> (f64, Vec<String>) {
    let started = Instant::now();
    let rows = query(c, sql).await.unwrap();
    (started.elapsed().as_secs_f64() * 1000.0, rows)
}

fn median(mut v: Vec<f64>) -> f64 {
    v.sort_by(|a, b| a.total_cmp(b));
    v[v.len() / 2]
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the catalog stack (engine/catalog-stack) and the lakespace-worker binary"]
async fn reads_run_on_a_cluster_of_worker_processes() {
    let stack = CatalogStack::load();
    let writer = lakespace_iceberg::catalog::connect(&stack.catalog_config(WRITER))
        .await
        .unwrap();
    let ns = NamespaceIdent::new(WRITE_NS.into());
    if !writer.namespace_exists(&ns).await.unwrap() {
        writer
            .create_namespace(&ns, Default::default())
            .await
            .unwrap();
    }
    let suffix = uuid::Uuid::now_v7().simple();
    let name = format!("distributed_{suffix}");
    fresh_table(&writer, &name, FormatVersion::V2).await;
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
            .with_profile("lake_write", stack.vended_profile(WRITER, None)),
        profile: "lake_write".into(),
    };
    let ident = format!("{WRITE_NS}.{name}");
    let mut txn = c.begin(&ident, "append").await.unwrap();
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

    // Workers: the scheduler as the planner principal, executors as the
    // executor principal, under the gateway's profile name for the database.
    let db = format!("dist_{suffix}");
    let table = format!("{db}.{ident}");
    let dir = dir();
    let evidence = dir.join("evidence");
    std::fs::create_dir_all(&evidence).unwrap();
    let profile = |principal: &str| {
        let rest = stack.catalog_config(principal);
        json!({ format!("lake.{db}"): {
            "uri": rest.uri, "warehouse": rest.warehouse, "credential": rest.credential,
            "scope": rest.scope, "lake_root": stack.lake_root(),
            "storage": {"s3.region": "us-east-1", "s3.path-style-access": "true"},
        }})
    };
    let scheduler_port = free_port();
    let scheduler_config = dir.join("scheduler.json");
    write_private(
        &scheduler_config,
        &json!({"bind_host": "127.0.0.1", "external_host": "127.0.0.1",
                "port": scheduler_port, "profiles": profile(PLANNER)})
        .to_string(),
    );
    let mut workers = Workers(vec![(
        "scheduler".into(),
        spawn_worker("scheduler", &scheduler_config, &dir.join("scheduler.log")),
    )]);
    let start_executor = |workers: &mut Workers, i: usize| {
        let path = dir.join(format!("exec-{i}.json"));
        let work = dir.join(format!("work-{i}"));
        std::fs::create_dir_all(&work).unwrap();
        write_private(
            &path,
            &json!({"bind_host": "127.0.0.1", "external_host": "127.0.0.1",
                    "port": free_port(), "grpc_port": free_port(),
                    "scheduler": format!("127.0.0.1:{scheduler_port}"),
                    "executor_id": format!("exec-{i}"), "vcores": 2, "work_dir": work,
                    "evidence_file": evidence.join(format!("exec-{i}.jsonl")),
                    "profiles": profile(EXECUTOR)})
            .to_string(),
        );
        let child = spawn_worker("executor", &path, &dir.join(format!("exec-{i}.log")));
        workers.0.push((format!("exec-{i}"), child));
    };
    start_executor(&mut workers, 0);
    start_executor(&mut workers, 1);

    // Two gateways on the same table: one with the cluster, one without.
    let read = stack.catalog_config(PLANNER);
    let gateway_config = |distributed: bool, file: &str| {
        let mut settings = json!({
            "listen": "127.0.0.1:0",
            "databases": [{"name": db, "iceberg": {
                "uri": read.uri, "warehouse": read.warehouse, "credential": read.credential,
                "scope": read.scope, "lake_root": stack.lake_root(),
                "storage": {"s3.region": "us-east-1", "s3.path-style-access": "true"}}}],
            "users": [
                {"name": "full", "salt": "0a0b", "password_sha256": password_hash("0a0b", "pw"),
                 "default_role": "everything", "roles": ["everything"]},
                {"name": "ana", "salt": "0c0d", "password_sha256": password_hash("0c0d", "pw"),
                 "default_role": "north", "roles": ["north"]}],
            "roles": [
                {"name": "everything", "grants": [{"table": table}]},
                {"name": "north", "grants": [{"table": table,
                  "row_filter": "region = 'north'", "masks": {"qty": "0"}}]}]
        });
        if distributed {
            settings["distributed"] = json!({"scheduler": format!("127.0.0.1:{scheduler_port}"), "partitions": 8,
                       "databases": [db]});
        }
        let path = dir.join(file);
        write_private(&path, &settings.to_string());
        path
    };
    let (mut gateway, address) = start(&gateway_config(true, "distributed.json"));
    let (_local_gateway, local_address) = start(&gateway_config(false, "local.json"));
    let mut full = client(&address).await;
    full.handshake("full", "pw").await.unwrap();
    let mut ana = client(&address).await;
    ana.handshake("ana", "pw").await.unwrap();
    let mut local = client(&local_address).await;
    local.handshake("full", "pw").await.unwrap();

    // Each statement has its own text (`id > -n` keeps every row), so the
    // gateway's result cache never answers one: every run reads the table.
    let runs = std::sync::atomic::AtomicI64::new(1);
    let sql = || {
        let n = runs.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        format!(
            "SELECT region, COUNT(*), SUM(id), SUM(qty) FROM {table} WHERE id > -{n} \
             GROUP BY region ORDER BY region"
        )
    };
    let all = expected(|_| true, false);

    // The cluster runs the read.
    clear_evidence(&evidence);
    assert_eq!(query(&mut full, &sql()).await.unwrap(), all);
    let ran = executors_in(&evidence);
    assert!(
        ran.contains("exec-0") || ran.contains("exec-1"),
        "the executors ran the scan: {ran:?}"
    );

    // Row filter and mask apply on the cluster too.
    clear_evidence(&evidence);
    assert_eq!(
        query(&mut ana, &sql()).await.unwrap(),
        expected(|r| r == "north", true)
    );
    assert!(
        !executors_in(&evidence).is_empty(),
        "the filtered read ran on the cluster"
    );

    // Timings: the same query on the gateway alone and on two executors.
    assert_eq!(query(&mut local, &sql()).await.unwrap(), all);
    let (mut local_ms, mut two_ms) = (vec![], vec![]);
    for _ in 0..REPS {
        let (ms, rows) = timed(&mut local, &sql()).await;
        assert_eq!(rows, all);
        local_ms.push(ms);
        let (ms, rows) = timed(&mut full, &sql()).await;
        assert_eq!(rows, all);
        two_ms.push(ms);
    }

    // A third executor starts while a query is submitted; later queries use it.
    let running = {
        let address = address.clone();
        let sql = sql();
        tokio::spawn(async move {
            let mut c = client(&address).await;
            c.handshake("full", "pw").await.unwrap();
            query(&mut c, &sql).await.unwrap()
        })
    };
    tokio::time::sleep(Duration::from_millis(200)).await;
    start_executor(&mut workers, 2);
    assert_eq!(
        running.await.unwrap(),
        all,
        "the query submitted as exec-2 started"
    );
    // A joining executor registers on its own schedule (process start, then
    // its first heartbeat). Ballista's default task distribution (bias) binds
    // tasks to the executors with the most free slots, ties in the order of
    // its executor map, which is fixed for the scheduler's life: one query
    // whose stages fit in exec-0 and exec-1's four slots may never reach
    // exec-2. Three queries at once need more slots than the first two
    // executors have, so a registered exec-2 must take tasks; they run until
    // it does, within a bound.
    let mut more = [client(&address).await, client(&address).await];
    for c in &mut more {
        c.handshake("full", "pw").await.unwrap();
    }
    let joined = Instant::now();
    let mut ran = BTreeSet::new();
    while !ran.contains("exec-2") && joined.elapsed() < Duration::from_secs(60) {
        clear_evidence(&evidence);
        let (a, b, c) = (sql(), sql(), sql());
        let [m1, m2] = &mut more;
        let (r0, r1, r2) = tokio::join!(query(&mut full, &a), query(m1, &b), query(m2, &c));
        for rows in [r0, r1, r2] {
            assert_eq!(rows.unwrap(), all);
        }
        ran = executors_in(&evidence);
    }
    if !ran.contains("exec-2") {
        // Name the cause: the joining executor's and the scheduler's own logs.
        let tail = |name: &str| {
            let log = std::fs::read_to_string(dir.join(name)).unwrap_or_default();
            let lines: Vec<&str> = log.lines().collect();
            lines[lines.len().saturating_sub(40)..].join("\n")
        };
        let alive = workers
            .0
            .iter_mut()
            .find(|(name, _)| name == "exec-2")
            .map(|(_, child)| format!("{:?}", child.try_wait()));
        panic!(
            "the new executor took tasks within 60 s: {ran:?}; exec-2 exit status: {alive:?}\n--- exec-2.log\n{}\n--- scheduler.log\n{}",
            tail("exec-2.log"),
            tail("scheduler.log")
        );
    }
    let mut three_ms = vec![];
    for _ in 0..REPS {
        let (ms, rows) = timed(&mut full, &sql()).await;
        assert_eq!(rows, all);
        three_ms.push(ms);
    }
    for name in ["scheduler", "exec-0", "exec-1", "exec-2"] {
        assert!(workers.running(name), "{name} kept running");
    }
    assert!(
        matches!(gateway.try_wait(), Ok(None)),
        "the gateway kept running"
    );

    // Without the scheduler the gateway runs the read itself.
    workers.stop("scheduler");
    clear_evidence(&evidence);
    assert_eq!(query(&mut full, &sql()).await.unwrap(), all);
    assert!(
        executors_in(&evidence).is_empty(),
        "no executor ran it after the scheduler stopped"
    );

    println!(
        "{}",
        json!({"measurement": "gateway_cluster", "rows": ROWS, "files": FILES, "reps": REPS,
               "gateway_only_ms": {"runs": local_ms, "median": median(local_ms.clone())},
               "two_executors_ms": {"runs": two_ms, "median": median(two_ms.clone())},
               "three_executors_ms": {"runs": three_ms, "median": median(three_ms.clone())},
               "executors_after_join": ran})
    );
    drop(workers);
    // The configurations hold credentials.
    let _ = std::fs::remove_dir_all(&dir);
}
