//! A session's statement observer gets each query's plan; its progress
//! counts the rows scanned, the estimate and the query's peak memory, and
//! its memory view leaves every decision to the session's pool.

use std::sync::{Arc, Mutex};

use arrow::array::{Int64Array, RecordBatch};
use arrow::datatypes::{DataType, Field, Schema};
use datafusion::execution::memory_pool::{GreedyMemoryPool, MemoryConsumer, MemoryPool};
use datafusion::parquet::arrow::ArrowWriter;
use datafusion::prelude::ParquetReadOptions;
use futures::TryStreamExt;
use lakespace_sql::plan::progress::{StatementObserver, StatementPlan, TrackedMemory};
use lakespace_sql::plan::{LakeSpaceSession, Output};

#[derive(Debug, Default)]
struct Plans(Mutex<Vec<(String, StatementPlan)>>);

impl StatementObserver for Plans {
    fn planned(&self, query_id: &str, plan: StatementPlan) {
        self.0.lock().unwrap().push((query_id.to_owned(), plan));
    }
}

/// A session over `t(v)`, a Parquet file of `rows` rows in its own
/// temporary directory (removed when the guard drops). A file scan reports
/// its output rows and bytes; an in-memory table reports neither.
async fn session(rows: i64) -> (LakeSpaceSession, Arc<Plans>, Removed) {
    let dir = std::env::temp_dir().join(format!("nova-progress-{}", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir_all(&dir).unwrap();
    let schema = Arc::new(Schema::new(vec![Field::new("v", DataType::Int64, false)]));
    let batch = RecordBatch::try_new(
        schema.clone(),
        vec![Arc::new(Int64Array::from_iter_values(0..rows))],
    )
    .unwrap();
    let file = std::fs::File::create(dir.join("t.parquet")).unwrap();
    let mut w = ArrowWriter::try_new(file, schema, None).unwrap();
    w.write(&batch).unwrap();
    w.close().unwrap();
    let s = LakeSpaceSession::new();
    s.context()
        .register_parquet("t", dir.to_str().unwrap(), ParquetReadOptions::default())
        .await
        .unwrap();
    (s, Arc::new(Plans::default()), Removed(dir))
}

struct Removed(std::path::PathBuf);

impl Drop for Removed {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Runs `body` on a thread with enough stack for unoptimized DataFusion.
fn on_large_stack<F>(body: impl FnOnce() -> F + Send + 'static)
where
    F: std::future::Future<Output = ()>,
{
    std::thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(move || {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(body());
        })
        .unwrap()
        .join()
        .unwrap();
}

#[test]
fn a_querys_progress_counts_its_scans_estimate_and_peak_memory() {
    on_large_stack(a_querys_progress);
}

#[test]
fn without_an_observer_or_for_a_statement_without_rows_nothing_is_observed() {
    on_large_stack(nothing_observed);
}

async fn a_querys_progress() {
    let (mut s, plans, _dir) = session(1000).await;
    s.set_statement_observer(plans.clone());
    let Output::Rows { stream, .. } = s
        .execute_stream("select v from t where v % 2 = 0 order by v desc")
        .await
        .unwrap()
    else {
        panic!("a query has rows");
    };
    {
        let planned = plans.0.lock().unwrap();
        assert_eq!(planned.len(), 1);
        assert_eq!(Some(planned[0].0.clone()), s.query_id());
        // Before the rows run, nothing is scanned yet; the estimate is known.
        let before = planned[0].1.progress();
        assert_eq!(before.rows_scanned, 0);
        assert_eq!(before.estimated_rows, Some(1000));
    }
    let batches: Vec<RecordBatch> = stream.try_collect().await.unwrap();
    assert_eq!(
        batches.iter().map(RecordBatch::num_rows).sum::<usize>(),
        500
    );
    let after = plans.0.lock().unwrap()[0].1.progress();
    assert_eq!(after.rows_scanned, 1000);
    assert_eq!(after.estimated_rows, Some(1000));
    assert!(
        after.peak_memory_bytes > 0,
        "the sort held memory: {after:?}"
    );
    assert!(after.bytes_read > 0, "the scan read the file: {after:?}");
}

async fn nothing_observed() {
    let (mut s, plans, _dir) = session(10).await;
    let batches = s.execute("select count(*) from t").await.unwrap();
    assert_eq!(batches[0].num_rows(), 1);
    s.set_statement_observer(plans.clone());
    s.execute("alter session set timezone = 'UTC'")
        .await
        .unwrap();
    assert!(plans.0.lock().unwrap().is_empty());
}

#[test]
fn the_tracked_view_leaves_every_decision_to_the_pool() {
    let pool: Arc<dyn MemoryPool> = Arc::new(GreedyMemoryPool::new(100));
    let tracked: Arc<dyn MemoryPool> = Arc::new(TrackedMemory::new(pool.clone()));
    let a = MemoryConsumer::new("a").register(&tracked);
    a.try_grow(60).unwrap();
    // Past the pool's limit: refused by the pool, not counted.
    assert!(a.try_grow(50).is_err());
    a.shrink(40);
    a.grow(30);
    assert_eq!(pool.reserved(), 50);
    assert_eq!(tracked.reserved(), 50);
    drop(a);
    assert_eq!(pool.reserved(), 0);
    let tracked = TrackedMemory::new(pool);
    assert_eq!(tracked.peak(), 0);
}

#[test]
fn the_peak_is_the_most_held_at_once() {
    let pool: Arc<dyn MemoryPool> = Arc::new(GreedyMemoryPool::new(1000));
    let tracked = Arc::new(TrackedMemory::new(pool));
    let view: Arc<dyn MemoryPool> = tracked.clone();
    let a = MemoryConsumer::new("a").register(&view);
    let b = MemoryConsumer::new("b").register(&view);
    a.try_grow(300).unwrap();
    b.try_grow(200).unwrap();
    a.shrink(300);
    b.try_grow(100).unwrap();
    assert_eq!(tracked.peak(), 500);
    drop((a, b));
    assert_eq!(tracked.peak(), 500);
}
