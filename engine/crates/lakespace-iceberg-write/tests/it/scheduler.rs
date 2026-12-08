//! Durable maintenance scheduler (M4-003) against the catalog stack's
//! engine database.
//!
//! - Deduplication by key, pool quotas, one leased job per table.
//! - Fenced leases: a lapsed lease is taken over and the old worker's
//!   heartbeat and finish are refused; attempts run out into FAILED.
//! - Retries with backoff, operator hold and release, cancel.
//! - A worker heartbeats a job that outlives its lease TTL.
//! - Several scheduler processes race over shared pools: no pool exceeds its
//!   quota, no table runs two jobs at once, every job finishes once.
//!
//! Run with `cargo test -p lakespace-iceberg-write --test it -- --ignored scheduler::`
//! after setting up `engine/catalog-stack/`.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use iceberg::{Error, ErrorKind, Result};
use lakespace_iceberg_write::scheduler::{
    Backoff, Enqueued, JOB_FENCED, Job, JobKind, JobResult, JobRunner, JobSpec, JobState,
    LeaseWatch, MaintenanceScheduler, RETRYABLE, UNKNOWN_POOL, run_next,
};
use lakespace_testkit::catalog_stack::CatalogStack;

fn unique(prefix: &str) -> String {
    format!("{prefix}_{}", uuid::Uuid::now_v7().simple())
}

async fn scheduler(stack: &CatalogStack) -> MaintenanceScheduler {
    MaintenanceScheduler::connect(&stack.engine_db_config())
        .await
        .unwrap()
}

fn has(e: &Error, marker: &str) -> bool {
    e.to_string().contains(marker)
}

#[tokio::test]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn dedup_quota_and_one_job_per_table() {
    let stack = CatalogStack::load();
    let s = scheduler(&stack).await;
    let pool = unique("pool");
    s.set_pool(&pool, 2).await.unwrap();
    let ns = unique("sched");
    let t = |i: u32| format!("{ns}.t{i}");

    let compact = |i| JobSpec::new(t(i), JobKind::RewriteDataFiles, &pool);
    let first = s.enqueue(&compact(1)).await.unwrap();
    assert!(matches!(first, Enqueued::New(_)));
    // The same key while the job is open: the open job.
    assert_eq!(
        s.enqueue(&compact(1)).await.unwrap(),
        Enqueued::Duplicate(first.job_id().into())
    );
    let expire1 = s
        .enqueue(&JobSpec::new(t(1), JobKind::ExpireSnapshots, &pool))
        .await
        .unwrap();
    let c2 = s.enqueue(&compact(2)).await.unwrap();
    s.enqueue(&compact(3)).await.unwrap();

    // Two leases fill the pool; the second skips t1, which already runs.
    let a = s.claim(&pool, "w-a").await.unwrap().unwrap();
    assert_eq!(a.job.job_id, first.job_id());
    assert_eq!((a.job.attempts, a.fence), (1, 1));
    let b = s.claim(&pool, "w-b").await.unwrap().unwrap();
    assert_eq!(b.job.job_id, c2.job_id());
    assert!(s.claim(&pool, "w-c").await.unwrap().is_none());

    // A finished job frees its slot and its table; its key opens again.
    s.succeed(&a, Some("run-1")).await.unwrap();
    let c = s.claim(&pool, "w-c").await.unwrap().unwrap();
    assert_eq!(c.job.job_id, expire1.job_id());
    let done = s.job(first.job_id()).await.unwrap();
    assert_eq!(done.state, JobState::Succeeded);
    assert_eq!(done.run_id.as_deref(), Some("run-1"));
    assert!(matches!(
        s.enqueue(&compact(1)).await.unwrap(),
        Enqueued::New(_)
    ));

    // A finished lease cannot finish again.
    assert!(has(&s.succeed(&a, None).await.unwrap_err(), JOB_FENCED));

    // A pool with quota 0 is paused.
    s.skip(&b, "nothing to do").await.unwrap();
    s.set_pool(&pool, 0).await.unwrap();
    assert!(s.claim(&pool, "w-d").await.unwrap().is_none());
    assert_eq!(
        s.job(b.job.job_id.as_str()).await.unwrap().state,
        JobState::Skipped
    );

    // Unknown pools are refused.
    let missing = unique("nopool");
    let e = s
        .enqueue(&JobSpec::new(t(9), JobKind::RowTtl, &missing))
        .await
        .unwrap_err();
    assert!(has(&e, UNKNOWN_POOL), "{e}");
    assert!(has(
        &s.claim(&missing, "w").await.unwrap_err(),
        UNKNOWN_POOL
    ));

    // A table's history, newest first.
    let jobs = s.jobs(&t(1)).await.unwrap();
    assert_eq!(jobs.len(), 3);
    assert_eq!(jobs[2].job_id, first.job_id());
    s.succeed(&c, None).await.unwrap();
}

#[tokio::test]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn lapsed_leases_are_fenced_and_attempts_run_out() {
    let stack = CatalogStack::load();
    let s = scheduler(&stack)
        .await
        .with_lease_ttl(Duration::from_secs(1));
    let other = scheduler(&stack)
        .await
        .with_lease_ttl(Duration::from_secs(1));
    let pool = unique("pool");
    s.set_pool(&pool, 4).await.unwrap();
    let table = unique("sched.lapse");

    let mut spec = JobSpec::new(&table, JobKind::RemoveOrphans, &pool);
    spec.max_attempts = 2;
    let id = s.enqueue(&spec).await.unwrap().job_id().to_string();
    let a = s.claim(&pool, "w-a").await.unwrap().unwrap();
    s.heartbeat(&a).await.unwrap();
    tokio::time::sleep(Duration::from_millis(1500)).await;

    // The lease lapsed: the next claim takes the job over with a new fence.
    let b = other.claim(&pool, "w-b").await.unwrap().unwrap();
    assert_eq!(b.job.job_id, id);
    assert_eq!((b.job.attempts, b.fence), (2, a.fence + 1));
    assert!(
        b.job
            .last_error
            .as_deref()
            .unwrap_or("")
            .contains("expired"),
        "{:?}",
        b.job.last_error
    );
    // The old worker can neither keep nor finish it.
    assert!(has(&s.heartbeat(&a).await.unwrap_err(), JOB_FENCED));
    assert!(has(&s.succeed(&a, None).await.unwrap_err(), JOB_FENCED));
    assert!(has(
        &s.fail(&a, "late", true).await.unwrap_err(),
        JOB_FENCED
    ));
    // Its last attempt fails for good, even when retryable.
    assert_eq!(
        other.fail(&b, "lost the catalog", true).await.unwrap(),
        JobState::Failed
    );

    // A lapsed lease on the last attempt fails the job instead of requeuing.
    let mut once = JobSpec::new(&table, JobKind::RemoveOrphans, &pool);
    once.max_attempts = 1;
    let id1 = s.enqueue(&once).await.unwrap().job_id().to_string();
    let _lost = s.claim(&pool, "w-a").await.unwrap().unwrap();
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert!(other.claim(&pool, "w-b").await.unwrap().is_none());
    let j = s.job(&id1).await.unwrap();
    assert_eq!(j.state, JobState::Failed);
    assert!(j.last_error.unwrap().contains("w-a"));
}

#[tokio::test]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn retries_back_off_and_holds_wait_for_an_operator() {
    let stack = CatalogStack::load();
    let s = scheduler(&stack).await.with_backoff(Backoff {
        base: Duration::from_secs(2),
        max: Duration::from_secs(10),
    });
    let pool = unique("pool");
    s.set_pool(&pool, 4).await.unwrap();
    let table = unique("sched.retry");

    let id = s
        .enqueue(&JobSpec::new(&table, JobKind::RewriteManifests, &pool))
        .await
        .unwrap()
        .job_id()
        .to_string();
    let a = s.claim(&pool, "w").await.unwrap().unwrap();
    assert_eq!(
        s.fail(&a, "commit conflict", true).await.unwrap(),
        JobState::Pending
    );
    // Not before the backoff (1.6 s to 2.4 s).
    assert!(s.claim(&pool, "w").await.unwrap().is_none());
    tokio::time::sleep(Duration::from_millis(2600)).await;
    let b = s.claim(&pool, "w").await.unwrap().unwrap();
    assert_eq!((b.job.job_id.as_str(), b.job.attempts), (id.as_str(), 2));
    assert_eq!(b.job.last_error.as_deref(), Some("commit conflict"));

    // A non-retryable error fails at once.
    assert_eq!(
        s.fail(&b, "invalid policy", false).await.unwrap(),
        JobState::Failed
    );

    // A held job blocks its key and is not claimed until released.
    let spec = JobSpec::new(&table, JobKind::RewriteDataFiles, &pool);
    let held = s.enqueue(&spec).await.unwrap().job_id().to_string();
    let h = s.claim(&pool, "w").await.unwrap().unwrap();
    s.hold(&h, "commit outcome unknown").await.unwrap();
    assert_eq!(
        s.enqueue(&spec).await.unwrap(),
        Enqueued::Duplicate(held.clone())
    );
    assert!(s.claim(&pool, "w").await.unwrap().is_none());
    assert!(s.release_hold(&held).await.unwrap());
    assert!(!s.release_hold(&held).await.unwrap());
    let h2 = s.claim(&pool, "w").await.unwrap().unwrap();
    assert_eq!(
        (h2.job.job_id.as_str(), h2.job.attempts),
        (held.as_str(), 2)
    );
    s.succeed(&h2, None).await.unwrap();

    // Cancel: pending yes, finished no.
    let c = s
        .enqueue(&JobSpec::new(&table, JobKind::RowTtl, &pool))
        .await
        .unwrap()
        .job_id()
        .to_string();
    assert!(s.cancel(&c).await.unwrap());
    assert_eq!(s.job(&c).await.unwrap().state, JobState::Cancelled);
    assert!(!s.cancel(&held).await.unwrap());
}

/// Runs until the test lets it finish, past the lease TTL; the heartbeat
/// must keep the lease all along.
struct Slow(Arc<tokio::sync::Notify>);

impl Slow {
    fn new() -> (Self, Arc<tokio::sync::Notify>) {
        let done = Arc::new(tokio::sync::Notify::new());
        (Self(done.clone()), done)
    }
}

#[async_trait]
impl JobRunner for Slow {
    async fn run(&self, _job: &Job, lease: &LeaseWatch) -> Result<JobResult> {
        self.0.notified().await;
        assert!(!lease.is_fenced());
        Ok(JobResult::Succeeded {
            run_id: Some("slow".into()),
        })
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn a_worker_heartbeats_a_long_job() {
    let stack = CatalogStack::load();
    let s = Arc::new(
        scheduler(&stack)
            .await
            .with_lease_ttl(Duration::from_secs(1)),
    );
    let other = scheduler(&stack)
        .await
        .with_lease_ttl(Duration::from_secs(1));
    let pool = unique("pool");
    s.set_pool(&pool, 2).await.unwrap();
    let table = unique("sched.long");
    let id = s
        .enqueue(&JobSpec::new(&table, JobKind::RewriteDataFiles, &pool))
        .await
        .unwrap()
        .job_id()
        .to_string();
    s.enqueue(&JobSpec::new(&table, JobKind::ExpireSnapshots, &pool))
        .await
        .unwrap();

    let (slow, done) = Slow::new();
    let worker = {
        let s = s.clone();
        let pool = pool.clone();
        tokio::spawn(async move { run_next(&s, &pool, "w-long", &slow).await })
    };
    // Twice past the TTL, the table is still leased by the long job, which
    // runs until it is let finish.
    for _ in 0..4 {
        tokio::time::sleep(Duration::from_millis(600)).await;
        assert!(other.claim(&pool, "w-other").await.unwrap().is_none());
    }
    done.notify_one();
    let ran = worker.await.unwrap().unwrap().unwrap();
    assert_eq!(
        (ran.job_id.as_str(), ran.state),
        (id.as_str(), JobState::Succeeded)
    );
    let j = s.job(&id).await.unwrap();
    assert_eq!((j.attempts, j.run_id.as_deref()), (1, Some("slow")));
    // Now the table's other job runs.
    let next = other.claim(&pool, "w-other").await.unwrap().unwrap();
    assert_eq!(next.job.kind, JobKind::ExpireSnapshots);
    other.succeed(&next, None).await.unwrap();
}

/// A claim that waits (here on the pool's row, under load on its sweep)
/// still grants a lease of the full TTL from when it is granted: the
/// heartbeat keeps the job, and no other worker takes it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn a_slow_claim_still_grants_the_full_lease() {
    let stack = CatalogStack::load();
    let ttl = Duration::from_secs(1);
    let s = Arc::new(scheduler(&stack).await.with_lease_ttl(ttl));
    let other = scheduler(&stack).await.with_lease_ttl(ttl);
    let pool = unique("pool");
    s.set_pool(&pool, 2).await.unwrap();
    let table = unique("sched.slow_claim");
    let id = s
        .enqueue(&JobSpec::new(&table, JobKind::RewriteDataFiles, &pool))
        .await
        .unwrap()
        .job_id()
        .to_string();

    // Another session holds the pool's row for 800 ms while the worker's
    // claim begins.
    let (mut holder, connection) =
        tokio_postgres::connect(&stack.engine_db_config(), tokio_postgres::NoTls)
            .await
            .unwrap();
    let connection = tokio::spawn(connection);
    let tx = holder.transaction().await.unwrap();
    tx.query_one(
        "SELECT max_running FROM lakespace_engine.maintenance_pools WHERE pool = $1 FOR UPDATE",
        &[&pool],
    )
    .await
    .unwrap();
    let (slow, done) = Slow::new();
    let worker = {
        let s = s.clone();
        let pool = pool.clone();
        tokio::spawn(async move { run_next(&s, &pool, "w-slow", &slow).await })
    };
    tokio::time::sleep(Duration::from_millis(800)).await;
    tx.rollback().await.unwrap();

    // From the grant on, the lease and its heartbeats hold the job.
    for _ in 0..5 {
        tokio::time::sleep(Duration::from_millis(250)).await;
        assert!(other.claim(&pool, "w-other").await.unwrap().is_none());
    }
    done.notify_one();
    let ran = worker.await.unwrap().unwrap().unwrap();
    assert_eq!(
        (ran.job_id.as_str(), ran.state),
        (id.as_str(), JobState::Succeeded)
    );
    assert_eq!(s.job(&id).await.unwrap().attempts, 1);
    drop(holder);
    connection.await.ok();
}

/// Records concurrency per pool and per table; fails some jobs once.
struct Probe {
    quotas: HashMap<String, usize>,
    running: Mutex<(HashMap<String, usize>, HashSet<String>)>,
    peak: Mutex<HashMap<String, usize>>,
    flaky: Mutex<HashSet<String>>,
    succeeded: Mutex<Vec<String>>,
    overlaps: AtomicUsize,
}

#[async_trait]
impl JobRunner for Probe {
    async fn run(&self, job: &Job, lease: &LeaseWatch) -> Result<JobResult> {
        {
            let mut g = self.running.lock().unwrap();
            let n = g.0.entry(job.pool.clone()).or_default();
            *n += 1;
            assert!(*n <= self.quotas[&job.pool], "pool {} over quota", job.pool);
            let n = *n;
            if !g.1.insert(job.table.clone()) {
                self.overlaps.fetch_add(1, Ordering::SeqCst);
            }
            let mut p = self.peak.lock().unwrap();
            let peak = p.entry(job.pool.clone()).or_default();
            *peak = (*peak).max(n);
        }
        let ms = 20 + u64::from(uuid::Uuid::new_v4().as_bytes()[0] % 40);
        tokio::time::sleep(Duration::from_millis(ms)).await;
        {
            let mut g = self.running.lock().unwrap();
            *g.0.get_mut(&job.pool).unwrap() -= 1;
            g.1.remove(&job.table);
        }
        assert!(!lease.is_fenced());
        // Every third job fails once with a retryable error.
        if job.attempts == 1 && self.flaky.lock().unwrap().remove(&job.job_id) {
            return Err(Error::new(
                ErrorKind::Unexpected,
                format!("{RETRYABLE}: commit conflict"),
            ));
        }
        self.succeeded.lock().unwrap().push(job.job_id.clone());
        Ok(JobResult::Succeeded { run_id: None })
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn controllers_race_within_quotas() {
    let stack = CatalogStack::load();
    let backoff = Backoff {
        base: Duration::from_millis(50),
        max: Duration::from_millis(200),
    };
    let mut schedulers = Vec::new();
    for _ in 0..4 {
        schedulers.push(Arc::new(scheduler(&stack).await.with_backoff(backoff)));
    }
    let pools = [(unique("pool"), 2_usize), (unique("pool"), 3)];
    for (p, q) in &pools {
        schedulers[0].set_pool(p, *q as i32).await.unwrap();
    }
    let ns = unique("race");
    let kinds = [
        JobKind::RewriteDataFiles,
        JobKind::RewriteManifests,
        JobKind::ExpireSnapshots,
    ];
    let mut ids = Vec::new();
    let mut tables = Vec::new();
    for t in 0..8 {
        let table = format!("{ns}.t{t}");
        tables.push(table.clone());
        for (k, kind) in kinds.iter().enumerate() {
            let pool = &pools[(t + k) % 2].0;
            let e = schedulers[t % 4]
                .enqueue(&JobSpec::new(&table, *kind, pool))
                .await
                .unwrap();
            ids.push(e.job_id().to_string());
        }
    }
    let probe = Arc::new(Probe {
        quotas: pools.iter().cloned().collect(),
        running: Mutex::new((HashMap::new(), HashSet::new())),
        peak: Mutex::new(HashMap::new()),
        flaky: Mutex::new(ids.iter().step_by(3).cloned().collect()),
        succeeded: Mutex::new(Vec::new()),
        overlaps: AtomicUsize::new(0),
    });

    let mut workers = Vec::new();
    for w in 0..12 {
        let s = schedulers[w % 4].clone();
        let pool = pools[w % 2].0.clone();
        let (probe, tables) = (probe.clone(), tables.clone());
        workers.push(tokio::spawn(async move {
            let owner = format!("w{w}");
            loop {
                if run_next(&s, &pool, &owner, probe.as_ref())
                    .await
                    .unwrap()
                    .is_some()
                {
                    continue;
                }
                let mut open = 0;
                for t in &tables {
                    open += s
                        .jobs(t)
                        .await
                        .unwrap()
                        .iter()
                        .filter(|j| j.pool == pool && !j.state.is_terminal())
                        .count();
                }
                if open == 0 {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }));
    }
    tokio::time::timeout(Duration::from_secs(120), futures::future::join_all(workers))
        .await
        .expect("workers finish")
        .into_iter()
        .for_each(|r| r.unwrap());

    assert_eq!(
        probe.overlaps.load(Ordering::SeqCst),
        0,
        "a table ran two jobs"
    );
    let mut done = probe.succeeded.lock().unwrap().clone();
    done.sort();
    let mut want = ids.clone();
    want.sort();
    assert_eq!(done, want, "every job succeeds exactly once");
    for id in &ids {
        let j = schedulers[0].job(id).await.unwrap();
        assert_eq!(j.state, JobState::Succeeded, "{j:?}");
    }
    let peak = probe.peak.lock().unwrap().clone();
    for (p, q) in &pools {
        assert!(
            peak[p] <= *q && peak[p] >= 2,
            "pool {p}: peak {} quota {q}",
            peak[p]
        );
    }
}

/// A process that stalls while it holds a pool's row (a claim in progress)
/// blocks no other scheduler for long: a quota that is already set is left
/// alone without the lock, and a change or a claim gives up after the
/// session's `lock_timeout` as retryable instead of queueing behind it.
#[tokio::test]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn a_stalled_pool_holder_does_not_block_other_schedulers() {
    let stack = CatalogStack::load();
    let s = scheduler(&stack).await;
    let pool = unique("pool");
    s.set_pool(&pool, 1).await.unwrap();

    let (mut holder, connection) =
        tokio_postgres::connect(&stack.engine_db_config(), tokio_postgres::NoTls)
            .await
            .unwrap();
    let connection = tokio::spawn(connection);
    let tx = holder.transaction().await.unwrap();
    tx.query_one(
        "SELECT max_running FROM lakespace_engine.maintenance_pools WHERE pool = $1 FOR UPDATE",
        &[&pool],
    )
    .await
    .unwrap();

    let started = std::time::Instant::now();
    s.set_pool(&pool, 1).await.unwrap();
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "{:?}",
        started.elapsed()
    );

    let bounded = Duration::from_secs(20);
    let changed = tokio::time::timeout(bounded, s.set_pool(&pool, 2))
        .await
        .expect("a quota change waited past its lock timeout")
        .unwrap_err();
    assert!(changed.retryable(), "{changed}");
    assert!(has(&changed, "try again"), "{changed}");
    let claimed = tokio::time::timeout(bounded, s.claim(&pool, "w-a"))
        .await
        .expect("a claim waited past its lock timeout")
        .unwrap_err();
    assert!(claimed.retryable(), "{claimed}");

    // Once the holder lets go, the same scheduler goes on.
    tx.rollback().await.unwrap();
    s.set_pool(&pool, 2).await.unwrap();
    assert!(s.claim(&pool, "w-a").await.unwrap().is_none());
    drop(holder);
    connection.await.ok();
}
