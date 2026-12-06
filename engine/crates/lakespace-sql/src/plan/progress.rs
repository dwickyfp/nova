//! A query's progress while it runs and its statistics once it ends.
//!
//! A session with a [`StatementObserver`] gives it each query's physical
//! plan before the rows run, with the memory the query reserves tracked on
//! its own ([`TrackedMemory`], over the session's pool, which still decides
//! every reservation). [`StatementPlan::progress`] reads the plan's metrics
//! at any time: while the rows run it is the query's progress, after they
//! end its statistics. Only counts leave the plan; never its text, a
//! literal or a value it read.

use std::collections::BTreeMap;
use std::fmt::{self, Debug};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use datafusion::common::stats::Precision;
use datafusion::error::Result as DfResult;
use datafusion::execution::memory_pool::{
    MemoryConsumer, MemoryLimit, MemoryPool, MemoryReservation,
};
use datafusion::physical_plan::{ExecutionPlan, StatisticsArgs, StatisticsContext};

use super::function_calls::FunctionCalls;

/// The name of the counter scans add the bytes they read to.
pub const BYTES_SCANNED: &str = "bytes_scanned";

/// Counts of one query; see [`StatementPlan::progress`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Progress {
    /// Rows the plan's scans produced so far.
    pub rows_scanned: u64,
    /// Bytes the scans read so far.
    pub bytes_read: u64,
    /// Rows the scans are expected to produce in all, from their statistics
    /// (table metadata); `None` when a scan has no estimate.
    pub estimated_rows: Option<u64>,
    /// The most memory the query held at once.
    pub peak_memory_bytes: u64,
    /// Time the plan's operators spent computing, summed over every
    /// operator and partition (DataFusion's `elapsed_compute`): the query's
    /// CPU time, in nanoseconds. Waiting for input, for storage or in a
    /// queue is not counted.
    pub cpu_time_ns: u64,
    /// Rows the plan's root produced so far: the rows the statement
    /// returned, or will have returned once its result is read. `None`
    /// when the plan reports no output count.
    pub rows_produced: Option<u64>,
}

/// Receives each query's plan as it starts running.
pub trait StatementObserver: Debug + Send + Sync {
    /// `query_id`'s physical plan, before its rows run.
    fn planned(&self, query_id: &str, plan: StatementPlan);
}

/// A query's physical plan and the memory it reserves.
#[derive(Clone)]
pub struct StatementPlan {
    plan: Arc<dyn ExecutionPlan>,
    memory: Arc<TrackedMemory>,
    calls: Option<Arc<FunctionCalls>>,
}

impl Debug for StatementPlan {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("StatementPlan")
            .field("plan", &self.plan.name())
            .finish_non_exhaustive()
    }
}

impl StatementPlan {
    pub fn new(plan: Arc<dyn ExecutionPlan>, memory: Arc<TrackedMemory>) -> Self {
        StatementPlan {
            plan,
            memory,
            calls: None,
        }
    }

    /// The plan counting its user functions' evaluations in `calls`.
    pub fn with_calls(mut self, calls: Arc<FunctionCalls>) -> Self {
        self.calls = Some(calls);
        self
    }

    /// The rows each user function was evaluated for so far, by qualified
    /// name; empty when none ran, `None` for a plan that does not count.
    pub fn function_calls(&self) -> Option<BTreeMap<String, u64>> {
        self.calls.as_ref().map(|c| c.counts())
    }

    /// The query's counts now. Scans are the plan's leaves: their output
    /// rows are the rows scanned (after any filter a scan applies itself),
    /// and any node's `bytes_scanned` counter is data read. File and
    /// Iceberg scans report both; an in-memory source reports neither and
    /// counts as nothing read.
    pub fn progress(&self) -> Progress {
        let mut progress = Progress {
            estimated_rows: Some(0),
            peak_memory_bytes: self.memory.peak() as u64,
            ..Progress::default()
        };
        visit(&self.plan, &mut progress);
        progress.rows_produced = produced(&self.plan);
        progress
    }
}

/// The output rows of the first node from the root that counts them,
/// following only single-child nodes: a node that reports no count (a
/// wrapper) passes on its child's rows unchanged. Rows several children
/// produce together are not a result, so they are not counted.
fn produced(plan: &Arc<dyn ExecutionPlan>) -> Option<u64> {
    let mut node = plan;
    loop {
        if let Some(rows) = node.metrics().and_then(|m| m.output_rows()) {
            return Some(rows as u64);
        }
        match node.children().as_slice() {
            [child] => node = child,
            _ => return None,
        }
    }
}

fn visit(plan: &Arc<dyn ExecutionPlan>, progress: &mut Progress) {
    if let Some(metrics) = plan.metrics() {
        progress.bytes_read += metrics
            .sum_by_name(BYTES_SCANNED)
            .map_or(0, |v| v.as_usize()) as u64;
        progress.cpu_time_ns = progress
            .cpu_time_ns
            .saturating_add(metrics.elapsed_compute().unwrap_or(0) as u64);
    }
    let children = plan.children();
    if children.is_empty() {
        if let Some(rows) = plan.metrics().and_then(|m| m.output_rows()) {
            progress.rows_scanned += rows as u64;
        }
        let estimate = StatisticsContext::new()
            .compute(plan.as_ref(), &StatisticsArgs::new())
            .ok()
            .and_then(|s| match s.num_rows {
                Precision::Exact(n) | Precision::Inexact(n) => Some(n as u64),
                Precision::Absent => None,
            });
        progress.estimated_rows = match (progress.estimated_rows, estimate) {
            (Some(total), Some(n)) => Some(total + n),
            _ => None,
        };
    }
    for child in children {
        visit(child, progress);
    }
}

/// A query's view of its session's memory pool: every call goes to the
/// pool, which alone decides, and the query's own reservations are counted
/// with their peak.
pub struct TrackedMemory {
    pool: Arc<dyn MemoryPool>,
    held: AtomicUsize,
    peak: AtomicUsize,
}

impl Debug for TrackedMemory {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TrackedMemory")
            .field("held", &self.held.load(Ordering::Relaxed))
            .field("peak", &self.peak.load(Ordering::Relaxed))
            .finish()
    }
}

impl fmt::Display for TrackedMemory {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "tracked({})", self.pool)
    }
}

impl TrackedMemory {
    pub fn new(pool: Arc<dyn MemoryPool>) -> Self {
        TrackedMemory {
            pool,
            held: AtomicUsize::new(0),
            peak: AtomicUsize::new(0),
        }
    }

    /// The most this query held at once.
    pub fn peak(&self) -> usize {
        self.peak.load(Ordering::Relaxed)
    }

    fn grew(&self, additional: usize) {
        let held = self.held.fetch_add(additional, Ordering::Relaxed) + additional;
        self.peak.fetch_max(held, Ordering::Relaxed);
    }
}

impl MemoryPool for TrackedMemory {
    fn name(&self) -> &str {
        self.pool.name()
    }

    fn register(&self, consumer: &MemoryConsumer) {
        self.pool.register(consumer);
    }

    fn unregister(&self, consumer: &MemoryConsumer) {
        self.pool.unregister(consumer);
    }

    fn grow(&self, reservation: &MemoryReservation, additional: usize) {
        self.pool.grow(reservation, additional);
        self.grew(additional);
    }

    fn shrink(&self, reservation: &MemoryReservation, shrink: usize) {
        self.pool.shrink(reservation, shrink);
        // Never below zero, whatever the order of concurrent calls.
        let _ = self
            .held
            .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |held| {
                Some(held.saturating_sub(shrink))
            });
    }

    fn try_grow(&self, reservation: &MemoryReservation, additional: usize) -> DfResult<()> {
        self.pool.try_grow(reservation, additional)?;
        self.grew(additional);
        Ok(())
    }

    fn reserved(&self) -> usize {
        self.pool.reserved()
    }

    fn memory_limit(&self) -> MemoryLimit {
        self.pool.memory_limit()
    }
}
