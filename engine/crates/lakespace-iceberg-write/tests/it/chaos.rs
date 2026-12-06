//! M4-010: automatic maintenance under chaos, against the catalog stack.
//!
//! One v3 table. For `LAKESPACE_CHAOS_SECS` seconds (default 30) these run at
//! once:
//! - **Active LakeSpace writers** (2) append disjoint id ranges through the
//!   coordinator. Their port loses responses, drops requests, or lands a
//!   commit and hangs; a hung append is abandoned, as if its process died.
//! - **An external writer** writes data files under `data/` with
//!   iceberg-rust's writer and commits a fast append straight to the
//!   catalog, with no LakeSpace intent, commit gate or transaction prefix. It
//!   also races maintenance commits (the fault port's `RaceBefore`).
//! - **Long queries** (2) pin the current snapshot, read it, hold it for up
//!   to 3 s while maintenance runs, and read it again from the metadata they
//!   bound.
//! - **Maintenance**: OPTIMIZE, EXPIRE SNAPSHOTS (retain 2, no age floor),
//!   REMOVE ORPHAN FILES (15 s grace) and REWRITE MANIFESTS are queued as
//!   jobs. Two workers run them as the maintenance principal, whose port
//!   loses responses, drops requests, races the external writer, or lands a
//!   commit and hangs. A hung worker is abandoned; its lease lapses and
//!   another worker runs the job.
//! - **Recovery** resumes unfinished transactions every 2 s, as the engine's
//!   recovery sweep does.
//!
//! Then the load stops, the faults stop and everything settles. Checked:
//! - each long query read the same ids twice, none of them twice over;
//! - every append is all or nothing: a LakeSpace append is on the table exactly
//!   when its transaction is DONE, and none is in doubt after recovery; an
//!   external append is there at most once, and always when its commit
//!   returned;
//! - every file of every retained snapshot, and every metadata file of the
//!   metadata log, exists, and so does an object of unknown ownership
//!   outside `data/` and `metadata/`;
//! - every job ends SUCCEEDED or SKIPPED. SAFE_HOLD is accepted only for an
//!   orphan sweep that aborted safely, and FAILED only after the retries
//!   ran out on a retryable error.
//!
//! The fault scripts come from a seed, printed with the summary;
//! `LAKESPACE_CHAOS_SEED` replays them (thread timing still varies).
//!
//! Run with `cargo test -p lakespace-iceberg-write --test it -- --ignored chaos::`
//! after setting up `engine/catalog-stack/`.

use std::collections::{BTreeMap, BTreeSet};
use std::ops::Range;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use datafusion::arrow::array::AsArray;
use datafusion::arrow::datatypes::Int64Type;
use datafusion::arrow::record_batch::RecordBatch;
use iceberg::spec::FormatVersion;
use iceberg::table::Table;
use iceberg::transaction::{ApplyTransactionAction, Transaction};
use iceberg::{Catalog, NamespaceIdent, TableIdent};
use iceberg_catalog_rest::RestCatalog;
use lakespace_iceberg::{StorageProfiles, catalog};
use lakespace_iceberg_write::files;
use lakespace_iceberg_write::intent::{IntentStore, TxnState};
use lakespace_iceberg_write::maintenance::{Action, Maintenance, drain};
use lakespace_iceberg_write::orphan::ORPHAN_ABORTED;
use lakespace_iceberg_write::pins::SnapshotPins;
use lakespace_iceberg_write::policy::{AppliedPolicy, PolicySource, SafetyFloors};
use lakespace_iceberg_write::producer::Change;
use lakespace_iceberg_write::rest::{CommitPort, Fault, FaultyPort, RestCommitPort};
use lakespace_iceberg_write::scheduler::{Backoff, JobKind, JobState, MaintenanceScheduler};
use lakespace_iceberg_write::txn::Coordinator;
use lakespace_testkit::catalog_stack::{CatalogStack, MAINTENANCE, WRITER};
use lakespace_testkit::write_support::*;

const LAKE: &str = "lake";
/// Rows per append.
const BATCH: i64 = 10;
/// The orphan grace of the run: longer than any write-to-commit pause.
const GRACE: Duration = Duration::from_secs(15);

/// splitmix64: a small seeded generator, so a run's fault script replays.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }

    fn millis(&mut self, max: u64) -> Duration {
        Duration::from_millis(self.below(max + 1))
    }
}

/// `n` scripted faults drawn by weight.
fn script(rng: &mut Rng, n: usize, weights: &[(Option<Fault>, u64)]) -> Vec<Option<Fault>> {
    let total: u64 = weights.iter().map(|(_, w)| w).sum();
    (0..n)
        .map(|_| {
            let mut pick = rng.below(total);
            for (f, w) in weights {
                if pick < *w {
                    return *f;
                }
                pick -= w;
            }
            None
        })
        .collect()
}

/// Fixed applicable policies (Polaris resolution is covered by `policy::`).
struct Fixed;

#[async_trait::async_trait]
impl PolicySource for Fixed {
    async fn applicable_policies(&self, _: &TableIdent) -> iceberg::Result<Vec<AppliedPolicy>> {
        Ok(vec![])
    }
}

fn coordinator(
    stack: &CatalogStack,
    store: &IntentStore,
    port: Arc<dyn CommitPort>,
    principal: &str,
) -> Coordinator {
    Coordinator {
        port,
        store: store.clone(),
        profiles: StorageProfiles::new().with_profile(LAKE, stack.vended_profile(principal, None)),
        profile: LAKE.into(),
    }
}

/// What the writers attempted.
#[derive(Default)]
struct Ledger {
    /// LakeSpace appends: transaction id and ids.
    lakespace: Vec<(String, Range<i64>)>,
    /// External appends: ids, and whether the commit returned.
    external: Vec<(Range<i64>, bool)>,
}

/// Shared state of one run.
struct Run {
    table: String,
    ident: TableIdent,
    catalog: Arc<RestCatalog>,
    /// File I/O for the external writer (a plain coordinator, never faulted).
    io: Coordinator,
    ledger: Mutex<Ledger>,
    next_id: AtomicI64,
    violations: Mutex<Vec<String>>,
    stop: AtomicBool,
    reads: AtomicUsize,
    /// The last refused external commit, for the summary.
    external_error: Mutex<Option<String>>,
}

impl Run {
    fn ids(&self) -> Range<i64> {
        let start = self.next_id.fetch_add(BATCH, Ordering::SeqCst);
        start..start + BATCH
    }

    fn violation(&self, v: String) {
        self.violations.lock().unwrap().push(v);
    }

    fn stopped(&self) -> bool {
        self.stop.load(Ordering::SeqCst)
    }
}

/// A LakeSpace append. The transaction is in the ledger before it commits, so an
/// abandoned one is judged by its intent after recovery.
async fn lakespace_append(run: &Run, c: &Coordinator) {
    let ids = run.ids();
    let Ok(mut txn) = c.begin(&run.table, "append").await else {
        return;
    };
    let files = match c
        .write_local(&txn, "a", false, vec![orders(ids.clone())])
        .await
    {
        Ok(f) => f,
        Err(e) => return run.violation(format!("writing an append failed: {e}")),
    };
    run.ledger
        .lock()
        .unwrap()
        .lakespace
        .push((txn.intent.txn_id.clone(), ids));
    let commit = c.commit(
        &mut txn,
        Change {
            added_data: files,
            ..Default::default()
        },
    );
    // A hung commit is abandoned: the writer "crashed".
    let _ = tokio::time::timeout(Duration::from_secs(15), commit).await;
}

/// An external engine's append: data files under `data/`, committed by a
/// fast append straight to the catalog, after `pause`.
async fn external_append(run: &Run, pause: Duration) {
    let ids = run.ids();
    let Ok(t) = run.catalog.load_table(&run.ident).await else {
        return;
    };
    let md = t.metadata();
    let dir = format!(
        "{}/data/ext-{}",
        md.location().trim_end_matches('/'),
        uuid::Uuid::now_v7().simple()
    );
    let written = async {
        let schema = files::write_schema(md.current_schema(), false)?;
        let io = run.io.file_io(&run.table, &dir).await?;
        let mut w = files::DataWriter::new(&io, schema, &dir, "ext").await?;
        w.write(&orders(ids.clone())).await?;
        w.close().await
    }
    .await;
    let written = match written {
        Ok(w) => w,
        Err(e) => return run.violation(format!("external write failed: {e}")),
    };
    tokio::time::sleep(pause).await;
    let mut committed = false;
    for _ in 0..5 {
        let Ok(t) = run.catalog.load_table(&run.ident).await else {
            continue;
        };
        let tx = Transaction::new(&t);
        let Ok(tx) = tx.fast_append().add_data_files(written.clone()).apply(tx) else {
            break;
        };
        match tx.commit(run.catalog.as_ref()).await {
            Ok(_) => {
                committed = true;
                break;
            }
            Err(e) => *run.external_error.lock().unwrap() = Some(e.to_string()),
        }
    }
    run.ledger.lock().unwrap().external.push((ids, committed));
}

/// The ids a snapshot holds, read through the given table metadata.
async fn ids_at(t: &Table, snapshot: i64) -> Result<Vec<i64>, String> {
    let scan = t
        .scan()
        .snapshot_id(snapshot)
        .select(["id"])
        .build()
        .map_err(|e| e.to_string())?;
    let stream = scan
        .to_arrow(iceberg::arrow::ArrowReaderOptions::builder().build())
        .await
        .map_err(|e| e.to_string())?;
    let batches: Vec<RecordBatch> = futures::TryStreamExt::try_collect(stream)
        .await
        .map_err(|e| e.to_string())?;
    let mut ids: Vec<i64> = batches
        .iter()
        .flat_map(|b| b.column(0).as_primitive::<Int64Type>().values().to_vec())
        .collect();
    ids.sort_unstable();
    Ok(ids)
}

/// A long query: pin the current snapshot, read it, hold it, read it again.
async fn long_query(run: &Run, c: &Coordinator, pins: &SnapshotPins, hold: Duration) {
    let Ok(t) = c.load(&run.ident).await else {
        return;
    };
    let (Some(snapshot), Some(metadata)) =
        (t.metadata().current_snapshot_id(), t.metadata_location())
    else {
        return;
    };
    // A snapshot being expired is refused; the next query binds again.
    let Ok(pin) = pins
        .pin(
            &run.table,
            &t.metadata().uuid().to_string(),
            snapshot,
            metadata,
            "chaos-reader",
        )
        .await
    else {
        return;
    };
    let first = ids_at(&t, snapshot).await;
    tokio::time::sleep(hold).await;
    let second = ids_at(&t, snapshot).await;
    if let Err(e) = pins.release(&pin).await {
        run.violation(format!("releasing a pin failed: {e}"));
    }
    match (first, second) {
        (Ok(a), Ok(b)) => {
            if a != b {
                run.violation(format!(
                    "snapshot {snapshot} read {} ids, then {}",
                    a.len(),
                    b.len()
                ));
            }
            if a.windows(2).any(|w| w[0] == w[1]) {
                run.violation(format!("snapshot {snapshot} holds an id twice"));
            }
            run.reads.fetch_add(1, Ordering::SeqCst);
        }
        (a, b) => run.violation(format!(
            "pinned snapshot {snapshot} did not read: {:?} / {:?}",
            a.err(),
            b.err()
        )),
    }
}

/// Every location `t` needs: metadata, its log, and every snapshot's files.
async fn referenced(t: &Table) -> Result<BTreeSet<String>, String> {
    let mut out = BTreeSet::new();
    out.insert(t.metadata_location().unwrap_or_default().to_string());
    for l in t.metadata().metadata_log() {
        out.insert(l.metadata_file.clone());
    }
    for s in t.metadata().snapshots() {
        out.insert(s.manifest_list().to_string());
        let list = t
            .manifest_list_reader(s)
            .load()
            .await
            .map_err(|e| format!("manifest list of {}: {e}", s.snapshot_id()))?;
        for mf in list.entries() {
            out.insert(mf.manifest_path.clone());
            let m = t
                .manifest_reader()
                .read(mf)
                .await
                .map_err(|e| format!("manifest {}: {e}", mf.manifest_path))?;
            for e in m.entries() {
                if e.is_alive() {
                    out.insert(e.data_file().file_path().to_string());
                }
            }
        }
    }
    Ok(out)
}

/// The recovery sweep for this table only: clears dispatches of finished
/// transactions, then resumes this table's transactions idle for `idle`.
async fn recover(
    c: &Coordinator,
    store: &IntentStore,
    table: &str,
    idle: Duration,
    open_too: bool,
) -> Vec<String> {
    let _ = store.unfreeze_terminal().await;
    let mut errors = vec![];
    for i in store.unfinished(idle).await.unwrap_or_default() {
        if i.table == table
            && (open_too || i.state != TxnState::Open)
            && let Err(e) = c.recover(&i.txn_id).await
        {
            errors.push(format!("{} ({}): {e}", i.txn_id, i.operation));
        }
    }
    errors
}

async fn exists(c: &Coordinator, table: &str, location: &str) -> bool {
    match c.file_io(table, location).await {
        Ok(io) => io.exists(location).await.unwrap_or(false),
        Err(_) => false,
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn maintenance_under_chaos_keeps_every_needed_file_and_every_row() {
    let seed: u64 = std::env::var("LAKESPACE_CHAOS_SEED")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or_else(|| {
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos() as u64
        });
    let secs: u64 = std::env::var("LAKESPACE_CHAOS_SECS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(30);
    eprintln!("chaos seed {seed} ({secs} s); replay with LAKESPACE_CHAOS_SEED={seed}");
    let mut rng = Rng(seed);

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
    let name = format!("chaos_{}", uuid::Uuid::now_v7().simple());
    let ident = fresh_table(&writer, &name, FormatVersion::V3).await;
    let table = format!("{WRITE_NS}.{name}");
    // A short commit-gate lease, so a crashed committer frees the gate (or
    // freezes it for recovery) within seconds.
    let store = IntentStore::postgres(&stack.engine_db_config())
        .await
        .unwrap()
        .with_gate_ttl(Duration::from_secs(5));
    let pins = Arc::new(store.snapshot_pins().unwrap());
    let rest = |principal: &str| {
        let config = stack.catalog_config(principal);
        async move { RestCommitPort::connect(&config).await.unwrap() }
    };
    let plain_writer = coordinator(&stack, &store, Arc::new(rest(WRITER).await), WRITER);
    let plain_maintenance = coordinator(
        &stack,
        &store,
        Arc::new(rest(MAINTENANCE).await),
        MAINTENANCE,
    );

    // The external engine asks the catalog for vended credentials, as Spark
    // or Trino would.
    let external = catalog::connect_vending(&stack.catalog_config(WRITER))
        .await
        .unwrap();
    let run = Arc::new(Run {
        table: table.clone(),
        ident: ident.clone(),
        catalog: external,
        io: coordinator(&stack, &store, Arc::new(rest(WRITER).await), WRITER),
        ledger: Mutex::new(Ledger::default()),
        next_id: AtomicI64::new(0),
        violations: Mutex::new(vec![]),
        stop: AtomicBool::new(false),
        reads: AtomicUsize::new(0),
        external_error: Mutex::new(None),
    });

    // A starting history, and an object of unknown ownership.
    for _ in 0..4 {
        lakespace_append(&run, &plain_writer).await;
    }
    let location = plain_writer
        .load(&ident)
        .await
        .unwrap()
        .metadata()
        .location()
        .trim_end_matches('/')
        .to_string();
    let stray = format!(
        "{location}/other/stray-{}.bin",
        uuid::Uuid::now_v7().simple()
    );
    plain_writer
        .file_io(&table, &stray)
        .await
        .unwrap()
        .new_output(&stray)
        .unwrap()
        .write(b"not iceberg".to_vec().into())
        .await
        .unwrap();

    // Fault ports.
    let writer_port = Arc::new(FaultyPort::new(rest(WRITER).await));
    writer_port.script(script(
        &mut rng,
        400,
        &[
            (None, 80),
            (Some(Fault::LoseResponse), 8),
            (Some(Fault::DropRequest), 8),
            (Some(Fault::LandThenHang), 4),
        ],
    ));
    let maintenance_port = Arc::new(FaultyPort::new(rest(MAINTENANCE).await));
    maintenance_port.script(script(
        &mut rng,
        400,
        &[
            (None, 64),
            (Some(Fault::LoseResponse), 10),
            (Some(Fault::DropRequest), 10),
            (Some(Fault::RaceBefore), 12),
            (Some(Fault::LandThenHang), 4),
        ],
    ));
    {
        let run = run.clone();
        maintenance_port.set_hook(Arc::new(move || {
            let run = run.clone();
            futures::FutureExt::boxed(async move { external_append(&run, Duration::ZERO).await })
        }));
    }

    let scheduler = Arc::new(
        MaintenanceScheduler::connect(&stack.engine_db_config())
            .await
            .unwrap()
            .with_lease_ttl(Duration::from_secs(3))
            // Scaled to the 5 s gate lease as the defaults (30 s, three
            // attempts) are to the 60 s one: a retry outlives a frozen gate
            // until recovery frees it.
            .with_backoff(Backoff {
                base: Duration::from_secs(5),
                max: Duration::from_secs(10),
            }),
    );
    let pool = format!("chaos_{}", uuid::Uuid::now_v7().simple());
    scheduler.set_pool(&pool, 2).await.unwrap();
    let m = Arc::new(Maintenance {
        coordinator: coordinator(&stack, &store, maintenance_port.clone(), MAINTENANCE),
        pins: (*pins).clone(),
        policies: Arc::new(Fixed),
        floors: SafetyFloors {
            min_snapshot_age: Duration::ZERO,
            min_orphan_age: GRACE,
            ..Default::default()
        },
        scheduler: scheduler.clone(),
        pool,
        streams: None,
    });

    let mut tasks = Vec::new();
    // LakeSpace writers.
    for w in 0..2u64 {
        let (run, c) = (
            run.clone(),
            coordinator(&stack, &store, writer_port.clone(), WRITER),
        );
        let mut rng = Rng(seed ^ (0x100 + w));
        tasks.push(tokio::spawn(async move {
            while !run.stopped() {
                lakespace_append(&run, &c).await;
                tokio::time::sleep(rng.millis(300)).await;
            }
        }));
    }
    // The external writer.
    {
        let run = run.clone();
        let mut rng = Rng(seed ^ 0x200);
        tasks.push(tokio::spawn(async move {
            while !run.stopped() {
                external_append(&run, rng.millis(500)).await;
                tokio::time::sleep(rng.millis(400)).await;
            }
        }));
    }
    // Long queries.
    for r in 0..2u64 {
        let (run, pins) = (run.clone(), pins.clone());
        let c = coordinator(&stack, &store, Arc::new(rest(WRITER).await), WRITER);
        let mut rng = Rng(seed ^ (0x300 + r));
        tasks.push(tokio::spawn(async move {
            while !run.stopped() {
                long_query(&run, &c, &pins, rng.millis(3_000)).await;
            }
        }));
    }
    // The submitter.
    {
        let (run, m) = (run.clone(), m.clone());
        let mut rng = Rng(seed ^ 0x400);
        tasks.push(tokio::spawn(async move {
            while !run.stopped() {
                let action = match rng.below(4) {
                    0 => Action::default_for(JobKind::RewriteDataFiles),
                    1 => Action::ExpireSnapshots {
                        older_than: Some(Duration::ZERO),
                        retain_last: Some(2),
                    },
                    2 => Action::RemoveOrphanFiles {
                        older_than: Some(GRACE),
                    },
                    _ => Action::RewriteManifests,
                };
                if let Err(e) = m.submit(&run.table, &action, false).await {
                    run.violation(format!("submitting {action:?} failed: {e}"));
                }
                tokio::time::sleep(Duration::from_millis(300) + rng.millis(700)).await;
            }
        }));
    }
    // Workers: a drain that hangs is abandoned and its lease lapses.
    for w in 0..2 {
        let (run, m) = (run.clone(), m.clone());
        tasks.push(tokio::spawn(async move {
            let mut round = 0;
            while !run.stopped() {
                round += 1;
                let owner = format!("chaos-w{w}-{round}");
                let _ = tokio::time::timeout(Duration::from_secs(12), drain(&m, &owner)).await;
                tokio::time::sleep(Duration::from_millis(300)).await;
            }
        }));
    }
    // Recovery, as the engine's sweep (scoped to this table).
    {
        let (run, store) = (run.clone(), store.clone());
        let rc = coordinator(
            &stack,
            &store,
            Arc::new(rest(MAINTENANCE).await),
            MAINTENANCE,
        );
        tasks.push(tokio::spawn(async move {
            while !run.stopped() {
                let _ = recover(&rc, &store, &run.table, Duration::from_secs(4), false).await;
                tokio::time::sleep(Duration::from_secs(2)).await;
            }
        }));
    }

    tokio::time::sleep(Duration::from_secs(secs)).await;
    run.stop.store(true, Ordering::SeqCst);
    for t in tasks {
        if let Err(e) = t.await {
            run.violation(format!("a chaos task panicked: {e}"));
        }
    }

    // Settle: no more faults; recover every unfinished transaction and run
    // every open job to its end.
    writer_port.clear();
    maintenance_port.clear();
    let deadline = Instant::now() + Duration::from_secs(180);
    loop {
        // Abandoned leases lapse first.
        tokio::time::sleep(Duration::from_secs(4)).await;
        let refused = recover(&plain_maintenance, &store, &table, Duration::ZERO, true).await;
        let _ = tokio::time::timeout(Duration::from_secs(60), drain(&m, "chaos-settle")).await;
        let open_jobs: Vec<_> = scheduler
            .jobs(&table)
            .await
            .unwrap()
            .into_iter()
            .filter(|j| !j.state.is_terminal() && j.state != JobState::SafeHold)
            .collect();
        let in_doubt: Vec<_> = store
            .unfinished(Duration::ZERO)
            .await
            .unwrap()
            .into_iter()
            .filter(|i| i.table == table)
            .collect();
        if open_jobs.is_empty() && in_doubt.is_empty() {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "seed {seed} did not settle: jobs {open_jobs:?}, transactions {:?}, recovery: {refused:?}",
            in_doubt
                .iter()
                .map(|i| (
                    &i.txn_id,
                    &i.operation,
                    i.state,
                    i.history.iter().rev().take(6).collect::<Vec<_>>()
                ))
                .collect::<Vec<_>>()
        );
    }

    // Rows: every append all or nothing, each id at most once.
    let t = plain_writer.load(&ident).await.unwrap();
    let current = match t.metadata().current_snapshot_id() {
        Some(s) => ids_at(&t, s).await.unwrap(),
        None => vec![],
    };
    let mut counts: BTreeMap<i64, usize> = BTreeMap::new();
    for id in &current {
        *counts.entry(*id).or_default() += 1;
    }
    let twice: Vec<_> = counts.iter().filter(|(_, n)| **n > 1).collect();
    if !twice.is_empty() {
        run.violation(format!("ids on the table more than once: {twice:?}"));
    }
    let present = |ids: &Range<i64>| ids.clone().filter(|i| counts.contains_key(i)).count();
    let ledger = std::mem::take(&mut *run.ledger.lock().unwrap());
    let (mut lakespace_done, mut lakespace_aborted) = (0, 0);
    let mut accounted = BTreeSet::new();
    for (txn_id, ids) in &ledger.lakespace {
        let state = store.get(txn_id).await.map(|i| i.state);
        let n = present(ids);
        match state {
            Ok(TxnState::Done | TxnState::Committed) if n == (ids.end - ids.start) as usize => {
                lakespace_done += 1
            }
            Ok(TxnState::Aborted) if n == 0 => lakespace_aborted += 1,
            other => run.violation(format!(
                "LakeSpace append {txn_id} ({ids:?}) ended {other:?} with {n} of {} rows",
                (ids.end - ids.start) as usize
            )),
        }
        accounted.extend(ids.clone());
    }
    let (mut external_in, mut external_out) = (0, 0);
    for (ids, committed) in &ledger.external {
        match (present(ids), committed) {
            (n, _) if n == (ids.end - ids.start) as usize => external_in += 1,
            (0, false) => external_out += 1,
            (n, c) => run.violation(format!(
                "external append {ids:?} (commit returned: {c}) has {n} of {} rows",
                (ids.end - ids.start) as usize
            )),
        }
        accounted.extend(ids.clone());
    }
    let strangers: Vec<_> = counts.keys().filter(|i| !accounted.contains(*i)).collect();
    if !strangers.is_empty() {
        run.violation(format!("ids no writer appended: {strangers:?}"));
    }

    // Files: everything a retained snapshot or the metadata log needs.
    match referenced(&t).await {
        Ok(needed) => {
            for f in &needed {
                if !exists(&plain_writer, &table, f).await {
                    run.violation(format!("{f} is needed but gone"));
                }
            }
        }
        Err(e) => run.violation(format!("the table does not read: {e}")),
    }
    if !exists(&plain_writer, &table, &stray).await {
        run.violation(format!(
            "the object of unknown ownership {stray} was deleted"
        ));
    }

    // Jobs.
    let jobs = scheduler.jobs(&table).await.unwrap();
    let mut by_state: BTreeMap<String, usize> = BTreeMap::new();
    for j in &jobs {
        *by_state
            .entry(format!("{} {}", j.kind.as_str(), j.state.as_str()))
            .or_default() += 1;
        let error = j.last_error.clone().unwrap_or_default();
        let ok = match j.state {
            JobState::Succeeded | JobState::Skipped => true,
            JobState::SafeHold => {
                j.kind == JobKind::RemoveOrphans && error.contains(ORPHAN_ABORTED)
            }
            JobState::Failed => j.attempts >= j.max_attempts,
            _ => false,
        };
        if !ok {
            run.violation(format!(
                "job {} ({}) ended {} after {} attempts: {error}",
                j.job_id,
                j.kind.as_str(),
                j.state.as_str(),
                j.attempts
            ));
        }
    }
    let failed: Vec<String> = jobs
        .iter()
        .filter(|j| j.state == JobState::Failed)
        .map(|j| {
            let e = j.last_error.clone().unwrap_or_default();
            format!(
                "{}: {}",
                j.kind.as_str(),
                e.chars().take(160).collect::<String>()
            )
        })
        .collect();
    // What the orphan sweeps did, from the audit.
    let sweeps: Vec<serde_json::Value> = store
        .maintenance_runs(&table)
        .await
        .unwrap()
        .into_iter()
        .filter(|r| r.kind == "REMOVE_ORPHANS" && r.outcome == "DONE")
        .map(|r| r.stats)
        .collect();
    let total = |key: &str| -> u64 { sweeps.iter().filter_map(|s| s[key].as_u64()).sum() };
    let faults = |p: &FaultyPort<RestCommitPort>| p.calls.lock().unwrap().len();
    let summary = serde_json::json!({
        "seed": seed,
        "seconds": secs,
        "lakespace_appends": {"done": lakespace_done, "aborted": lakespace_aborted},
        "external_appends": {"on_table": external_in, "not_committed": external_out},
        "last_external_refusal": run.external_error.lock().unwrap().clone(),
        "long_queries": run.reads.load(Ordering::SeqCst),
        "rows": current.len(),
        "snapshots_retained": t.metadata().snapshots().count(),
        "jobs": by_state,
        "orphan_sweeps": {
            "runs": sweeps.len(),
            "deleted": total("deleted"),
            "too_young": total("too_young"),
            "protected_by_writers": total("protected_by_writers"),
            "outside_layout": total("outside_layout"),
        },
        "failed_jobs": failed,
        "responses_lost_or_hung": {"writer": faults(&writer_port), "maintenance": faults(&maintenance_port)},
    });
    eprintln!("chaos summary: {summary}");
    let violations = run.violations.lock().unwrap().clone();
    assert!(
        violations.is_empty(),
        "seed {seed}: {} violations:\n{}",
        violations.len(),
        violations.join("\n")
    );
    // The run did something of each kind.
    assert!(lakespace_done > 0 && external_in > 0, "{summary}");
    assert!(run.reads.load(Ordering::SeqCst) > 0, "{summary}");
    assert!(
        jobs.iter().any(|j| j.state == JobState::Succeeded),
        "{summary}"
    );
}
