//! NSQL-QRY-016: `ASOF JOIN` with each `MATCH_CONDITION` operator, against
//! results computed by hand; NULL keys and match values never match; the
//! join holds its right input in the session's memory pool, fails with
//! `LAKESPACE_RESOURCE_EXHAUSTED` past the pool's cap, and gives the memory back
//! when its rows are dropped unread (cancellation).

use std::sync::Arc;

use arrow::array::{ArrayRef, Int32Array, Int64Array, RecordBatch, StringArray};
use arrow::datatypes::{DataType, Field, Schema};
use arrow::util::display::{ArrayFormatter, FormatOptions};
use datafusion::datasource::MemTable;
use datafusion::execution::SessionStateBuilder;
use datafusion::execution::memory_pool::{GreedyMemoryPool, MemoryPool};
use datafusion::execution::runtime_env::RuntimeEnvBuilder;
use datafusion::physical_plan::displayable;
use datafusion::prelude::col;
use futures::StreamExt;
use lakespace_sql::ErrorCode;
use lakespace_sql::plan::{LakeSpaceSession, Output};

fn register(s: &LakeSpaceSession, name: &str, schema: Arc<Schema>, cols: Vec<ArrayRef>) {
    let batch = RecordBatch::try_new(schema.clone(), cols).unwrap();
    let table = MemTable::try_new(schema, vec![vec![batch]]).unwrap();
    s.context().register_table(name, Arc::new(table)).unwrap();
}

/// `trades(sym, ts, qty)` and `quotes(sym, ts, px)`, with NULL keys and
/// times on both sides and a key (`C`) that has no quotes.
fn session() -> LakeSpaceSession {
    let s = LakeSpaceSession::new();
    let trades = Arc::new(Schema::new(vec![
        Field::new("sym", DataType::Utf8, true),
        Field::new("ts", DataType::Int32, true),
        Field::new("qty", DataType::Int32, false),
    ]));
    register(
        &s,
        "trades",
        trades,
        vec![
            Arc::new(StringArray::from(vec![
                Some("A"),
                Some("A"),
                Some("A"),
                Some("B"),
                None,
                Some("A"),
                Some("C"),
            ])),
            Arc::new(Int32Array::from(vec![
                Some(10),
                Some(20),
                Some(5),
                Some(15),
                Some(12),
                None,
                Some(30),
            ])),
            Arc::new(Int32Array::from(vec![1, 2, 3, 4, 5, 6, 7])),
        ],
    );
    let quotes = Arc::new(Schema::new(vec![
        Field::new("sym", DataType::Utf8, true),
        Field::new("ts", DataType::Int32, true),
        Field::new("px", DataType::Int32, false),
    ]));
    register(
        &s,
        "quotes",
        quotes,
        vec![
            Arc::new(StringArray::from(vec![
                Some("A"),
                Some("A"),
                Some("A"),
                Some("B"),
                Some("B"),
                None,
            ])),
            Arc::new(Int32Array::from(vec![
                Some(5),
                Some(12),
                Some(20),
                Some(15),
                None,
                Some(8),
            ])),
            Arc::new(Int32Array::from(vec![100, 101, 102, 200, 201, 300])),
        ],
    );
    s
}

fn on_thread<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> T {
    std::thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(f)
        .unwrap()
        .join()
        .unwrap()
}

fn runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_current_thread()
        .build()
        .unwrap()
}

fn show(batches: &[RecordBatch]) -> Vec<String> {
    let options = FormatOptions::default().with_null("NULL");
    let mut rows = Vec::new();
    for b in batches {
        let fmts: Vec<_> = b
            .columns()
            .iter()
            .map(|c| ArrayFormatter::try_new(c.as_ref(), &options).unwrap())
            .collect();
        for r in 0..b.num_rows() {
            rows.push(
                fmts.iter()
                    .map(|f| f.value(r).to_string())
                    .collect::<Vec<_>>()
                    .join("|"),
            );
        }
    }
    rows
}

fn run(sql: &str) -> Result<Vec<String>, ErrorCode> {
    let sql = sql.to_owned();
    on_thread(move || {
        runtime()
            .block_on(session().collect(&sql))
            .map(|b| show(&b))
            .map_err(|e| e.code)
    })
}

fn rows(sql: &str) -> Vec<String> {
    run(sql).unwrap_or_else(|e| panic!("{sql}: {e:?}"))
}

/// `qty|px` per trade, in trade order, for one operator.
fn matched(op: &str) -> Vec<String> {
    rows(&format!(
        "select t.qty, q.px from trades t asof join quotes q \
         match_condition (t.ts {op} q.ts) on t.sym = q.sym order by t.qty"
    ))
}

#[test]
fn nsql_qry_016_each_match_condition_operator() {
    // Trades: (A,10) (A,20) (A,5) (B,15) (NULL,12) (A,NULL) (C,30).
    // Quotes: A at 5, 12, 20; B at 15 and NULL; NULL key at 8.
    // `>=`: the latest quote at or before the trade.
    assert_eq!(
        matched(">="),
        [
            "1|100", "2|102", "3|100", "4|200", "5|NULL", "6|NULL", "7|NULL"
        ]
    );
    // `>`: strictly before.
    assert_eq!(
        matched(">"),
        [
            "1|100", "2|101", "3|NULL", "4|NULL", "5|NULL", "6|NULL", "7|NULL"
        ]
    );
    // `<=`: the earliest quote at or after the trade.
    assert_eq!(
        matched("<="),
        [
            "1|101", "2|102", "3|100", "4|200", "5|NULL", "6|NULL", "7|NULL"
        ]
    );
    // `<`: strictly after.
    assert_eq!(
        matched("<"),
        [
            "1|101", "2|NULL", "3|101", "4|NULL", "5|NULL", "6|NULL", "7|NULL"
        ]
    );
}

/// The point-in-time training set of the Feature Store (W5 R1): one
/// `ASOF JOIN` per Feature View, chained on the label rows, each matching the
/// latest observation at or before the label time on every entity key, with
/// the quoted, folded names the app writes. Every label row is kept.
#[test]
fn chained_asof_joins_build_a_point_in_time_training_set() {
    assert_eq!(
        rows(
            "select l.\"sym\" as \"sym\", l.\"ts\" as \"ts\", l.\"qty\" as \"qty\", \
             f1.\"px\" as \"px\", f2.\"px\" as \"px_before_102\" \
             from (select sym, sym as sym2, ts, qty from trades) as l \
             asof join (select sym, sym as sym2, ts, px from quotes) as f1 \
             match_condition (l.\"ts\" >= f1.\"ts\") \
             on l.\"sym\" = f1.\"sym\" and l.\"sym2\" = f1.\"sym2\" \
             asof join (select sym, ts, px from quotes where px < 102) as f2 \
             match_condition (l.\"ts\" >= f2.\"ts\") on l.\"sym\" = f2.\"sym\" \
             order by l.\"qty\""
        ),
        [
            "A|10|1|100|100",
            "A|20|2|102|101",
            "A|5|3|100|100",
            "B|15|4|200|NULL",
            "NULL|12|5|NULL|NULL",
            "A|NULL|6|NULL|NULL",
            "C|30|7|NULL|NULL"
        ]
    );
}

#[test]
fn asof_join_forms() {
    // USING names the key once; every trade is kept, with its own columns.
    assert_eq!(
        rows(
            "select sym, t.ts, px from trades t asof join quotes q \
             match_condition (t.ts >= q.ts) using (sym) order by qty"
        ),
        [
            "A|10|100",
            "A|20|102",
            "A|5|100",
            "B|15|200",
            "NULL|12|NULL",
            "A|NULL|NULL",
            "C|30|NULL"
        ]
    );
    // Without ON, every quote with a time is a candidate: the NULL-key
    // quote at 8 now matches the trade at 10.
    assert_eq!(
        rows(
            "select t.qty, q.px from trades t asof join quotes q \
             match_condition (t.ts >= q.ts) order by t.qty"
        ),
        [
            "1|300", "2|102", "3|100", "4|200", "5|101", "6|NULL", "7|102"
        ]
    );
    // The right side may be a subquery, and the join composes with others.
    assert_eq!(
        rows(
            "select t.qty, q.px, n.c from trades t \
             asof join (select sym, ts, px from quotes where px < 200) q \
             match_condition (t.ts > q.ts) on t.sym = q.sym \
             join (select 1 as c) n on true where t.sym = 'A' order by t.qty"
        ),
        ["1|100|1", "2|101|1", "3|NULL|1", "6|NULL|1"]
    );
    // The nearest quote may come from either input partition.
    assert_eq!(
        rows(
            "with q as (select * from quotes where px < 101 union all \
                        select * from quotes where px >= 101), \
                  t as (select * from trades where qty <= 3 union all \
                        select * from trades where qty > 3) \
             select t.qty, q.px from t asof join q \
             match_condition (t.ts >= q.ts) on t.sym = q.sym order by t.qty"
        ),
        [
            "1|100", "2|102", "3|100", "4|200", "5|NULL", "6|NULL", "7|NULL"
        ]
    );
    // The match condition compares the left input with the right one, in
    // that order; anything but one comparison is a syntax error.
    assert!(run(
        "select * from trades t asof join quotes q match_condition (q.ts <= t.ts) on t.sym = q.sym"
    )
    .is_err());
    for bad in [
        "select * from trades t asof join quotes q match_condition (t.ts = q.ts) on t.sym = q.sym",
        "select * from trades t asof join quotes q match_condition (t.ts >= q.ts and t.qty > 0)",
    ] {
        assert_eq!(run(bad), Err(ErrorCode::SyntaxError), "{bad}");
    }
}

/// Both inputs advertise their actual order so a sort cannot account for a
/// pool refusal or a reservation observed during these tests.
fn sorted_session(probes: i64, quotes: i64, cap: usize) -> (LakeSpaceSession, Arc<dyn MemoryPool>) {
    let mut session = LakeSpaceSession::new();
    let schema = Arc::new(Schema::new(vec![Field::new("ts", DataType::Int64, false)]));
    for (name, size) in [("probe", probes), ("big", quotes)] {
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![Arc::new(Int64Array::from_iter_values(0..size))],
        )
        .unwrap();
        let table = MemTable::try_new(schema.clone(), vec![vec![batch]])
            .unwrap()
            .with_sort_order(vec![vec![col("ts").sort(true, true)]]);
        session
            .context()
            .register_table(name, Arc::new(table))
            .unwrap();
    }
    let pool: Arc<dyn MemoryPool> = Arc::new(GreedyMemoryPool::new(cap));
    let env = RuntimeEnvBuilder::new()
        .with_memory_pool(pool.clone())
        .build_arc()
        .unwrap();
    session
        .with_state(|state| {
            Ok(SessionStateBuilder::new_from_existing(state)
                .with_runtime_env(env)
                .build())
        })
        .unwrap();
    (session, pool)
}

const SORTED_JOIN: &str =
    "select p.ts, b.ts from probe p asof join big b match_condition (p.ts >= b.ts)";

#[test]
fn asof_join_takes_its_memory_from_the_session_pool() {
    let outcome = |cap| {
        on_thread(move || {
            let (session, pool) = sorted_session(2, 50_000, cap);
            let result = runtime()
                .block_on(session.collect(SORTED_JOIN))
                .map(|b| show(&b))
                .map_err(|e| e.code);
            assert_eq!(pool.reserved(), 0);
            result
        })
    };
    assert_eq!(
        outcome(64 << 20),
        Ok(vec!["0|0".to_owned(), "1|1".to_owned()])
    );
    assert_eq!(outcome(64 << 10), Err(ErrorCode::ResourceExhausted));
}

#[test]
fn a_dropped_asof_join_gives_its_memory_back() {
    on_thread(|| {
        let (mut s, pool) = sorted_session(200_000, 200_000, 64 << 20);
        let rt = runtime();
        let sql = SORTED_JOIN;
        let Output::Rows { mut stream, .. } = rt.block_on(s.execute_stream(sql)).unwrap() else {
            panic!("rows expected");
        };
        let first = rt.block_on(stream.next()).unwrap().unwrap();
        assert!(first.num_rows() > 0);
        assert!(pool.reserved() > 0, "the right input is held in the pool");
        drop(stream);
        assert_eq!(pool.reserved(), 0);

        // A retained physical plan must neither pin the cancelled build nor
        // reuse its reservation on a subsequent execution.
        rt.block_on(async {
            let plan = s
                .sql(sql)
                .await
                .unwrap()
                .create_physical_plan()
                .await
                .unwrap();
            let shown = displayable(plan.as_ref()).indent(false).to_string();
            assert!(shown.contains("LakeSpaceAsOfExec"), "{shown}");
            for _ in 0..2 {
                let mut stream = plan.execute(0, s.context().task_ctx()).unwrap();
                assert!(stream.next().await.unwrap().unwrap().num_rows() > 0);
                assert!(pool.reserved() > 0);
                drop(stream);
                assert_eq!(pool.reserved(), 0);
            }
        });
    });
}
