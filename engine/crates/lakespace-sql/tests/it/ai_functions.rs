//! The registered AI functions (grammar/ai_functions.md): answered by the
//! session's AI provider with the caller's identity, in batches, within a
//! statement's row, token, concurrency and time limits, and counted in
//! `function_calls`.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use arrow::array::{Array, BooleanArray, RecordBatch, StringArray};
use arrow::datatypes::{DataType, Field, Schema};
use async_trait::async_trait;
use futures::TryStreamExt;
use lakespace_sql::plan::ai_functions::{
    AiAnswer, AiFunction, AiLimits, AiProvider, AiRequest, verdict,
};
use lakespace_sql::plan::progress::{StatementObserver, StatementPlan};
use lakespace_sql::plan::{LakeSpaceSession, Output};
use lakespace_sql::{ErrorCode, LakeSpaceError};

/// Answers every row at once, after `delay`: `AI_FILTER` says whether
/// the text contains its criteria, the others echo their arguments. Each
/// row costs 10 tokens.
#[derive(Debug, Default)]
struct Echo {
    requests: Mutex<Vec<AiRequest>>,
    in_flight: AtomicUsize,
    most_in_flight: AtomicUsize,
    delay: Duration,
}

#[async_trait]
impl AiProvider for Echo {
    async fn invoke(&self, request: AiRequest) -> Result<AiAnswer, LakeSpaceError> {
        let now = self.in_flight.fetch_add(1, Ordering::SeqCst) + 1;
        self.most_in_flight.fetch_max(now, Ordering::SeqCst);
        if !self.delay.is_zero() {
            tokio::time::sleep(self.delay).await;
        }
        let results = request
            .rows
            .iter()
            .map(|row| {
                Some(match request.function {
                    AiFunction::Filter => {
                        if row[0].contains(&row[1]) {
                            "True.".to_owned()
                        } else {
                            "false".to_owned()
                        }
                    }
                    _ => format!("{}:{}", request.function.kind(), row.join("|")),
                })
            })
            .collect();
        let tokens = 10 * request.rows.len() as u64;
        self.requests.lock().unwrap().push(request);
        self.in_flight.fetch_sub(1, Ordering::SeqCst);
        Ok(AiAnswer { results, tokens })
    }
}

#[derive(Debug, Default)]
struct Plans(Mutex<Vec<StatementPlan>>);

impl StatementObserver for Plans {
    fn planned(&self, _: &str, plan: StatementPlan) {
        self.0.lock().unwrap().push(plan);
    }
}

/// A session as `alice` in role `analyst`, over `notes(id, body)` with
/// `rows` rows; every fifth body is NULL.
fn session(provider: Arc<Echo>, limits: AiLimits, rows: usize) -> (LakeSpaceSession, Arc<Plans>) {
    let mut s = LakeSpaceSession::new();
    s.set_user("alice");
    s.set_role("analyst");
    let schema = Arc::new(Schema::new(vec![
        Field::new("id", DataType::Int64, false),
        Field::new("body", DataType::Utf8, true),
    ]));
    let ids: Vec<i64> = (0..rows as i64).collect();
    let bodies: Vec<Option<String>> = (0..rows)
        .map(|i| (i % 5 != 4).then(|| format!("note {i}")))
        .collect();
    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(arrow::array::Int64Array::from(ids)),
            Arc::new(StringArray::from(bodies)),
        ],
    )
    .unwrap();
    s.context().register_batch("notes", batch).unwrap();
    s.set_ai_functions(provider, limits);
    let plans = Arc::new(Plans::default());
    s.set_statement_observer(plans.clone());
    (s, plans)
}

async fn rows(s: &mut LakeSpaceSession, sql: &str) -> Result<Vec<RecordBatch>, LakeSpaceError> {
    let Output::Rows { stream, .. } = s.execute_stream(sql).await? else {
        panic!("a query has rows");
    };
    stream.try_collect().await
}

fn strings(batches: &[RecordBatch], column: usize) -> Vec<Option<String>> {
    batches
        .iter()
        .flat_map(|b| {
            let a = b
                .column(column)
                .as_any()
                .downcast_ref::<StringArray>()
                .unwrap()
                .clone();
            (0..a.len())
                .map(move |i| a.is_valid(i).then(|| a.value(i).to_owned()))
                .collect::<Vec<_>>()
        })
        .collect()
}

/// Runs `body` on a thread with enough stack for unoptimized DataFusion.
fn on_large_stack<F>(body: impl FnOnce() -> F + Send + 'static)
where
    F: std::future::Future<Output = ()>,
{
    std::thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(move || {
            tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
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
fn ai_functions_answer_in_batches_under_the_caller() {
    on_large_stack(answer_in_batches);
}

async fn answer_in_batches() {
    let echo = Arc::new(Echo::default());
    let limits = AiLimits {
        batch_rows: 4,
        ..AiLimits::default()
    };
    let (mut s, plans) = session(echo.clone(), limits, 10);
    let batches = rows(
        &mut s,
        "select id, ai_translate(body, 'fr') as t from notes order by id",
    )
    .await
    .unwrap();
    let got = strings(&batches, 1);
    assert_eq!(got.len(), 10);
    assert_eq!(got[0].as_deref(), Some("translate:note 0|fr"));
    // A row with a NULL argument is not sent and is NULL.
    assert_eq!(got[4], None);
    assert_eq!(got[9], None);
    let requests = echo.requests.lock().unwrap().clone();
    let sent: usize = requests.iter().map(|r| r.rows.len()).sum();
    assert_eq!(sent, 8);
    assert!(requests.iter().all(|r| r.rows.len() <= 4));
    assert!(echo.most_in_flight.load(Ordering::SeqCst) <= limits.concurrency);
    // Every request carries the caller and the statement's query ID.
    let query_id = s.query_id().unwrap();
    for r in &requests {
        assert_eq!(r.function, AiFunction::Translate);
        assert_eq!(r.caller.user, "alice");
        assert_eq!(r.caller.role, "analyst");
        assert_eq!(r.caller.query_id, query_id);
    }
    // Counted by the rows evaluated, NULL arguments included.
    let calls = plans.0.lock().unwrap().last().unwrap().function_calls();
    assert_eq!(
        calls,
        Some(BTreeMap::from([("lakespace.ai_translate".to_owned(), 10)]))
    );
    // Upper case, one argument, the other functions.
    let batches = rows(
        &mut s,
        "select AI_SUMMARIZE(body), ai_complete('hi') from notes where id = 1",
    )
    .await
    .unwrap();
    assert_eq!(
        strings(&batches, 0),
        vec![Some("summarize:note 1".to_owned())]
    );
    assert_eq!(strings(&batches, 1), vec![Some("complete:hi".to_owned())]);
}

#[test]
fn ai_filter_is_a_boolean_for_where() {
    on_large_stack(filter_in_where);
}

async fn filter_in_where() {
    let echo = Arc::new(Echo::default());
    let (mut s, _) = session(echo, AiLimits::default(), 10);
    let batches = rows(
        &mut s,
        "select id from notes where ai_filter(body, '3') order by id",
    )
    .await
    .unwrap();
    let ids: Vec<i64> = batches
        .iter()
        .flat_map(|b| {
            b.column(0)
                .as_any()
                .downcast_ref::<arrow::array::Int64Array>()
                .unwrap()
                .values()
                .to_vec()
        })
        .collect();
    assert_eq!(ids, vec![3]);
    let batches = rows(
        &mut s,
        "select ai_filter(body, 'note') from notes where id < 2",
    )
    .await
    .unwrap();
    let b = batches[0]
        .column(0)
        .as_any()
        .downcast_ref::<BooleanArray>()
        .unwrap();
    assert!(b.value(0) && b.value(1));
    assert_eq!(verdict(" 'FALSE' "), Some(false));
    assert_eq!(verdict("maybe"), None);
}

#[test]
fn a_statement_stops_at_its_row_and_token_caps() {
    on_large_stack(caps);
}

async fn caps() {
    // 8 rows are sent; the row cap is 5.
    let echo = Arc::new(Echo::default());
    let limits = AiLimits {
        batch_rows: 4,
        max_rows: 5,
        ..AiLimits::default()
    };
    let (mut s, _) = session(echo.clone(), limits, 10);
    let err = rows(&mut s, "select ai_sentiment(body) from notes")
        .await
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::ResourceExhausted);
    assert!(err.message.contains("5 rows"), "{}", err.message);
    // The next statement has a fresh budget.
    rows(&mut s, "select ai_sentiment(body) from notes where id < 3")
        .await
        .unwrap();

    // 10 tokens a row; the cap is 25: the batch that passes it is the last.
    let echo = Arc::new(Echo::default());
    let limits = AiLimits {
        batch_rows: 2,
        max_tokens: 25,
        ..AiLimits::default()
    };
    let (mut s, _) = session(echo.clone(), limits, 10);
    let err = rows(&mut s, "select ai_classify(body, 'a,b') from notes")
        .await
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::ResourceExhausted);
    assert!(err.message.contains("25 AI tokens"), "{}", err.message);
    let sent: usize = echo
        .requests
        .lock()
        .unwrap()
        .iter()
        .map(|r| r.rows.len())
        .sum();
    assert!(sent <= 6, "sent {sent} rows past the cap");
}

#[test]
fn a_request_has_a_timeout() {
    on_large_stack(timeout);
}

async fn timeout() {
    let echo = Arc::new(Echo {
        delay: Duration::from_millis(1500),
        ..Echo::default()
    });
    let limits = AiLimits {
        timeout: Duration::from_secs(1),
        ..AiLimits::default()
    };
    let (mut s, _) = session(echo, limits, 2);
    let err = rows(&mut s, "select ai_extract(body, '{}') from notes")
        .await
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::ResourceExhausted);
    assert!(
        err.message.contains("longer than 1 seconds"),
        "{}",
        err.message
    );
}

#[test]
fn a_caller_without_a_role_is_refused() {
    on_large_stack(no_role);
}

async fn no_role() {
    let echo = Arc::new(Echo::default());
    let mut s = LakeSpaceSession::new();
    s.set_user("alice");
    s.set_ai_functions(echo.clone(), AiLimits::default());
    let err = rows(&mut s, "select ai_complete('hi')").await.unwrap_err();
    assert_eq!(err.code, ErrorCode::PermissionDenied);
    assert!(echo.requests.lock().unwrap().is_empty());
}

#[test]
fn limits_out_of_range_are_refused() {
    let bad = |l: AiLimits| l.check().unwrap_err();
    assert!(
        bad(AiLimits {
            batch_rows: 0,
            ..AiLimits::default()
        })
        .contains("batch_rows")
    );
    assert!(
        bad(AiLimits {
            concurrency: 65,
            ..AiLimits::default()
        })
        .contains("concurrency")
    );
    assert!(
        bad(AiLimits {
            max_tokens: 0,
            ..AiLimits::default()
        })
        .contains("max_tokens")
    );
    assert!(AiLimits::default().check().is_ok());
    assert_eq!(AiFunction::ALL.len(), 7);
    assert_eq!(AiFunction::Classify.arity(), 2);
    assert_eq!(AiFunction::Filter.counted_as(), "lakespace.ai_filter");
}
