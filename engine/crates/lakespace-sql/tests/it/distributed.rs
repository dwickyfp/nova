//! LakeSpace sessions on Ballista: a scheduler and two executors in this process,
//! reading Parquet files, against the same session run locally.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use arrow::array::{Int32Array, Int64Array, RecordBatch, StringArray};
use arrow::datatypes::{DataType, Field, Schema};
use arrow::util::display::{ArrayFormatter, FormatOptions};
use ballista::extension::{SessionConfigExt, SessionStateExt};
use ballista_core::serde::protobuf::scheduler_grpc_client::SchedulerGrpcClient;
use ballista_core::serde::{BallistaLogicalExtensionCodec, BallistaPhysicalExtensionCodec};
use datafusion::execution::{SessionState, SessionStateBuilder};
use datafusion::parquet::arrow::ArrowWriter;
use datafusion::physical_plan::displayable;
use datafusion::prelude::{ParquetReadOptions, SessionConfig};
use lakespace_sql::ErrorCode;
use lakespace_sql::plan::LakeSpaceSession;
use lakespace_sql::plan::distributed::{LakeSpaceLogicalCodec, LakeSpacePhysicalCodec};

/// Ballista settings with the LakeSpace codecs over Ballista's own.
fn config(base: SessionConfig) -> SessionConfig {
    base.with_ballista_logical_extension_codec(Arc::new(LakeSpaceLogicalCodec::new(Arc::new(
        BallistaLogicalExtensionCodec::default(),
    ))))
    .with_ballista_physical_extension_codec(Arc::new(LakeSpacePhysicalCodec::new(Arc::new(
        BallistaPhysicalExtensionCodec::default(),
    ))))
    .with_target_partitions(4)
}

/// A plain worker state: DataFusion's functions only. LakeSpace functions arrive
/// in the plans.
fn worker_state() -> SessionState {
    SessionStateBuilder::new()
        .with_default_features()
        .with_config(config(SessionConfig::new_with_ballista()))
        .build()
}

async fn start_cluster(executors: usize) -> String {
    let addr = ballista_scheduler::standalone::new_standalone_scheduler_from_state(&worker_state())
        .await
        .unwrap();
    let url = format!("http://localhost:{}", addr.port());
    for _ in 0..executors {
        let client = loop {
            match SchedulerGrpcClient::connect(url.clone()).await {
                Ok(c) => break c,
                Err(_) => tokio::time::sleep(Duration::from_millis(50)).await,
            }
        };
        ballista_executor::new_standalone_executor_from_state(client, 2, &worker_state())
            .await
            .unwrap();
    }
    url
}

/// `sales` in four Parquet files of three rows each.
fn write_sales(dir: &Path) {
    std::fs::create_dir_all(dir).unwrap();
    let schema = Arc::new(Schema::new(vec![
        Field::new("id", DataType::Int32, false),
        Field::new("region", DataType::Utf8, false),
        Field::new("amount", DataType::Int64, true),
        Field::new("doc", DataType::Utf8, true),
    ]));
    let regions = ["east", "west", "north"];
    for file in 0..4 {
        let ids: Vec<i32> = (0..3).map(|r| file * 3 + r + 1).collect();
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(Int32Array::from(ids.clone())),
                Arc::new(StringArray::from(
                    ids.iter()
                        .map(|i| regions[*i as usize % 3])
                        .collect::<Vec<_>>(),
                )),
                Arc::new(Int64Array::from(
                    ids.iter()
                        .map(|i| (*i != 5).then_some(*i as i64 * 10))
                        .collect::<Vec<_>>(),
                )),
                Arc::new(StringArray::from(
                    ids.iter()
                        .map(|i| format!(r#"{{"qty": {i}, "tags": ["a{i}", "b{i}"]}}"#))
                        .collect::<Vec<_>>(),
                )),
            ],
        )
        .unwrap();
        let out = std::fs::File::create(dir.join(format!("part-{file}.parquet"))).unwrap();
        let mut w = ArrowWriter::try_new(out, schema.clone(), None).unwrap();
        w.write(&batch).unwrap();
        w.close().unwrap();
    }
}

fn data_dir() -> PathBuf {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../target/test-evidence/lakespace-sql-distributed")
        .join(uuid::Uuid::new_v4().simple().to_string());
    write_sales(&dir);
    dir.canonicalize().unwrap()
}

async fn session(data: &Path) -> LakeSpaceSession {
    let mut s = LakeSpaceSession::new();
    s.set_user("alice");
    s.set_role("analyst");
    s.context()
        .register_parquet(
            "sales",
            data.to_str().unwrap(),
            ParquetReadOptions::default(),
        )
        .await
        .unwrap();
    s
}

/// A local session and the same session on a two-executor cluster.
async fn sessions(data: &Path) -> (LakeSpaceSession, LakeSpaceSession) {
    let url = start_cluster(2).await;
    let local = session(data).await;
    let mut distributed = session(data).await;
    distributed
        .with_state(|state| {
            let cfg = config(state.config().clone());
            SessionStateBuilder::new_from_existing(state)
                .with_config(cfg)
                .build()
                .upgrade_for_ballista(url)
        })
        .unwrap();
    (local, distributed)
}

fn rows(batches: &[RecordBatch]) -> Vec<String> {
    let options = FormatOptions::default().with_null("NULL");
    let mut out = vec![];
    for b in batches {
        let fmts: Vec<_> = b
            .columns()
            .iter()
            .map(|c| ArrayFormatter::try_new(c.as_ref(), &options).unwrap())
            .collect();
        for r in 0..b.num_rows() {
            out.push(
                fmts.iter()
                    .map(|f| f.value(r).to_string())
                    .collect::<Vec<_>>()
                    .join("|"),
            );
        }
    }
    out
}

/// The outcome of a statement: its rows, or its error code.
async fn outcome(s: &mut LakeSpaceSession, sql: &str) -> Result<Vec<String>, ErrorCode> {
    s.execute(sql).await.map(|b| rows(&b)).map_err(|e| e.code)
}

fn with_runtime<F, Fut>(body: F)
where
    F: FnOnce() -> Fut + Send + 'static,
    Fut: Future<Output = ()>,
{
    std::thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(move || {
            tokio::runtime::Builder::new_multi_thread()
                .worker_threads(4)
                .thread_stack_size(16 << 20)
                .enable_all()
                .build()
                .unwrap()
                .block_on(body());
        })
        .unwrap()
        .join()
        .unwrap();
}

/// Statements whose outcome must not depend on where the plan runs. Each
/// result is ordered so the rows compare.
const PARITY: &[&str] = &[
    // Scans, aggregation across partitions and shuffles.
    "select region, count(*), sum(amount)::bigint from sales group by region order by region",
    "select id, amount from sales where amount > 50 order by id",
    // Null-strict GREATEST and LEAST: a NULL argument gives NULL.
    "select id, greatest(amount, 25), least(amount, 25) from sales order by id",
    // Checked integer arithmetic, and its overflow.
    "select id, amount * 3 - 1 from sales order by id",
    "select 9223372036854775807 + amount from sales",
    // Variant paths and casts from VARIANT keep their target type.
    "select id, parse_json(doc):qty::int + 1, parse_json(doc):tags[1]::varchar from sales order by id",
    "select try_cast(parse_json(doc):tags[0] as int) from sales order by id",
    "select id, typeof(parse_json(doc):qty) from sales where id < 3 order by id",
    // LakeSpace date and object functions.
    "select id, dateadd(day, id, '2024-01-30'::date), last_day('2024-02-10'::date) from sales order by id",
    "select region, object_keys(object_construct('n', count(*))) from sales group by region order by region",
    // A variant made on an executor, passed to another function there.
    "select id, object_construct('doc', parse_json(doc), 'tags', parse_json(doc):tags)::varchar from sales order by id",
    "select id, object_insert(parse_json(doc), 'more', parse_json(doc):tags[0])::varchar from sales where id < 4 order by id",
    // A seeded sample keeps the same rows wherever it runs.
    "select id from sales sample bernoulli (50) seed (7) order by id",
    // FLATTEN expands each row's array.
    "select s.id, f.value::varchar from sales s, lateral flatten(input => parse_json(s.doc):tags) f where s.id < 4 order by 1, 2",
    // Session values are the client's.
    "select distinct current_user(), current_role() from sales",
    // Rejected before planning, or while planning.
    "select from where",
    "select v from nope",
    "select '1' + 1",
    "select lpad(id, 3) from sales",
    "select frobnicate(id) from sales",
];

/// NSQL-VAL-009: the validator and planner accept and reject the same
/// statements, and accepted statements return the same rows, whether the
/// plan runs locally or on executors.
#[test]
fn nsql_val_009_local_and_distributed_parity() {
    with_runtime(|| async {
        let data = data_dir();
        let (mut local, mut distributed) = sessions(&data).await;
        // The distributed session really plans for the cluster.
        let df = distributed
            .context()
            .sql("select count(*) from sales")
            .await
            .unwrap();
        let plan = df.create_physical_plan().await.unwrap();
        let shown = displayable(plan.as_ref()).indent(false).to_string();
        assert!(shown.contains("DistributedQueryExec"), "{shown}");

        // NSQL-QRY-018: even a nested ASOF is refused before dispatch.
        let err = distributed
            .execute(
                "select * from (select a.id from sales a asof join sales b \
             match_condition (a.id >= b.id) on a.region = b.region) q",
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::FeatureUnsupported);
        assert_eq!(err.feature_id.as_deref(), Some("query.asof_join"));

        for sql in PARITY {
            let here = outcome(&mut local, sql).await;
            let there = outcome(&mut distributed, sql).await;
            assert_eq!(here, there, "{sql}");
        }
        // The overflow is a runtime error on an executor, not a wrap.
        assert_eq!(
            outcome(
                &mut distributed,
                "select 9223372036854775807 + amount from sales"
            )
            .await,
            Err(ErrorCode::NumericOutOfRange)
        );
        std::fs::remove_dir_all(&data).ok();
    });
}

/// NSQL-FN-005: `CURRENT_TIMESTAMP` is one value per statement, on every
/// partition of every executor.
#[test]
fn nsql_fn_005_one_current_timestamp_across_workers() {
    with_runtime(|| async {
        let data = data_dir();
        let (_, mut distributed) = sessions(&data).await;
        for sql in [
            "select count(distinct current_timestamp) from sales",
            "select count(distinct t) from (select id, current_timestamp() as t from sales)",
            "select count(distinct t) from (select region, max(current_timestamp) as t from sales group by region)",
            "select count(distinct current_date) from sales",
        ] {
            assert_eq!(
                outcome(&mut distributed, sql).await,
                Ok(vec!["1".into()]),
                "{sql}"
            );
        }
        std::fs::remove_dir_all(&data).ok();
    });
}

/// NSQL-TYPE-007 on executors: casts between `TIMESTAMPTZ` and wall-clock
/// values use the session time zone on every executor, and a DST gap fails
/// there as it does locally.
#[test]
fn session_zone_casts_hold_on_executors() {
    with_runtime(|| async {
        let data = data_dir();
        let (mut local, mut distributed) = sessions(&data).await;
        let sql = "select id, \
             date_add(hour, id, timestamp '2024-07-01 12:00:00')::timestamptz::varchar, \
             date_add(hour, id, timestamptz '2024-07-01 12:00:00+00:00')::date::varchar \
             from sales order by id";
        let gap = "select date_add(minute, 150 + id * 0, timestamp '2024-03-31 00:00:00')::timestamptz from sales";
        for s in [&mut local, &mut distributed] {
            outcome(s, "alter session set timezone = 'Asia/Jakarta'")
                .await
                .unwrap();
        }
        let want = outcome(&mut local, sql).await.unwrap();
        assert!(want[0].contains("2024-07-01T13:00:00+07:00"), "{want:?}");
        assert!(want[11].contains("2024-07-02"), "{want:?}");
        assert_eq!(outcome(&mut distributed, sql).await.unwrap(), want);
        for s in [&mut local, &mut distributed] {
            outcome(s, "alter session set timezone = 'Europe/Berlin'")
                .await
                .unwrap();
            assert_eq!(outcome(s, gap).await, Err(ErrorCode::InvalidCast));
        }
        std::fs::remove_dir_all(&data).ok();
    });
}

/// NSQL-EXPR-003 on executors: a table file that is gone is a storage
/// error, locally and distributed, never `NULL`s from `TRY_CAST`.
#[test]
fn storage_errors_keep_their_code_on_executors() {
    with_runtime(|| async {
        let data = data_dir();
        let (mut local, mut distributed) = sessions(&data).await;
        let sql = "select try_cast(region as int) from sales";
        // Both sessions have listed the table's files.
        for s in [&mut local, &mut distributed] {
            assert_eq!(outcome(s, sql).await.unwrap().len(), 12);
        }
        std::fs::remove_file(data.join("part-2.parquet")).unwrap();
        // The reader reports a vanished file in more than one form, so ask
        // several times.
        for _ in 0..8 {
            assert_eq!(
                outcome(&mut local, sql).await,
                Err(ErrorCode::StorageUnavailable)
            );
            assert_eq!(
                outcome(&mut distributed, sql).await,
                Err(ErrorCode::StorageUnavailable)
            );
        }
        std::fs::remove_dir_all(&data).ok();
    });
}
