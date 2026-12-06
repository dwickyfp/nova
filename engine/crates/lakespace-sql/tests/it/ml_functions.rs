//! `FORECAST` and `PREDICT` (grammar/query.md §2.6): answered by the
//! session's ML provider with the caller's identity and current database;
//! `PREDICT` sends the rows its input query returns under the caller's
//! role, in batches, within the statement's row limit.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use arrow::array::{Array, Float64Array, Int64Array, RecordBatch};
use arrow::datatypes::{DataType, Field, Schema};
use async_trait::async_trait;
use futures::TryStreamExt;
use lakespace_sql::plan::ml_functions::{
    ForecastRequest, ForecastRow, MlLimits, MlProvider, PredictRequest,
};
use lakespace_sql::plan::{LakeSpaceSession, Output};
use lakespace_sql::{ErrorCode, LakeSpaceError};

/// Forecasts two days and predicts `1.5` for every row.
#[derive(Debug, Default)]
struct Models {
    forecasts: Mutex<Vec<ForecastRequest>>,
    predictions: Mutex<Vec<PredictRequest>>,
}

#[async_trait]
impl MlProvider for Models {
    async fn forecast(&self, request: ForecastRequest) -> Result<Vec<ForecastRow>, LakeSpaceError> {
        self.forecasts.lock().unwrap().push(request);
        Ok(vec![
            ForecastRow {
                timestamp: Some("2026-01-02T00:00:00".into()),
                series: None,
                prediction: Some(10.0),
                lower: Some(8.0),
                upper: Some(12.0),
            },
            ForecastRow {
                timestamp: Some("2026-01-03T00:00:00".into()),
                series: None,
                prediction: Some(11.0),
                lower: Some(9.0),
                upper: Some(13.0),
            },
        ])
    }

    async fn predict(
        &self,
        request: PredictRequest,
    ) -> Result<Vec<Option<String>>, LakeSpaceError> {
        let rows = request.rows;
        self.predictions.lock().unwrap().push(request);
        Ok(vec![Some("1.5".into()); rows])
    }
}

/// A session as `alice` in role `analyst`, over `customers(id, visits,
/// spend)` with five rows; the last spend is NULL.
fn session(models: Option<Arc<Models>>, limits: MlLimits) -> LakeSpaceSession {
    let mut s = LakeSpaceSession::new();
    s.set_user("alice");
    s.set_role("analyst");
    let schema = Arc::new(Schema::new(vec![
        Field::new("id", DataType::Int64, false),
        Field::new("visits", DataType::Int64, false),
        Field::new("spend", DataType::Float64, true),
    ]));
    let batch = RecordBatch::try_new(
        schema,
        vec![
            Arc::new(Int64Array::from(vec![1, 2, 3, 4, 5])),
            Arc::new(Int64Array::from(vec![3, 1, 4, 1, 5])),
            Arc::new(Float64Array::from(vec![
                Some(10.5),
                Some(2.0),
                Some(7.25),
                Some(1.0),
                None,
            ])),
        ],
    )
    .unwrap();
    s.context().register_batch("customers", batch).unwrap();
    if let Some(m) = models {
        s.set_ml_functions(m, limits);
    }
    s
}

async fn rows(s: &mut LakeSpaceSession, sql: &str) -> Result<Vec<RecordBatch>, LakeSpaceError> {
    let Output::Rows { stream, .. } = s.execute_stream(sql).await? else {
        panic!("a query has rows");
    };
    stream.try_collect().await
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

fn count(batches: &[RecordBatch]) -> usize {
    batches.iter().map(RecordBatch::num_rows).sum()
}

/// NSQL-ML-001: `TABLE(FORECAST(...))` returns the model's forecast rows
/// with its five columns, asked as the caller in the current database.
#[test]
fn forecast_returns_the_models_rows_as_the_caller() {
    on_large_stack(|| async move {
        let models = Arc::new(Models::default());
        let mut s = session(Some(models.clone()), MlLimits::default());
        let out = rows(
            &mut s,
            "SELECT f.\"timestamp\", prediction, lower, upper FROM \
             TABLE(FORECAST(MODEL => Demand, HORIZON => 2, LEVEL => 80)) AS f \
             ORDER BY prediction",
        )
        .await
        .unwrap();
        assert_eq!(count(&out), 2);
        let prediction = out[0]
            .column(1)
            .as_any()
            .downcast_ref::<Float64Array>()
            .unwrap();
        assert_eq!(prediction.value(0), 10.0);
        let asked = models.forecasts.lock().unwrap();
        assert_eq!(asked.len(), 1);
        let r = &asked[0];
        assert_eq!((r.model.as_str(), r.horizon, r.level), ("demand", 2, 80));
        assert_eq!(r.series, None);
        assert_eq!(
            (r.caller.user.as_str(), r.caller.role.as_str()),
            ("alice", "analyst")
        );
        assert!(!r.caller.query_id.is_empty());
    });
}

/// NSQL-ML-002: `TABLE(PREDICT(...))` returns the input's rows with a
/// `prediction` column, sending the rows the input query returns, a `NULL`
/// column left out of its row, in batches of the session's size.
#[test]
fn predict_scores_the_input_rows_in_batches() {
    on_large_stack(|| async move {
        let models = Arc::new(Models::default());
        let limits = MlLimits {
            batch_rows: 2,
            ..MlLimits::default()
        };
        let mut s = session(Some(models.clone()), limits);
        let out = rows(
            &mut s,
            "SELECT id, visits, prediction FROM TABLE(PREDICT(MODEL => churn, \
             INPUT => (SELECT id, visits, spend FROM customers WHERE id > 1))) AS p \
             WHERE prediction IS NOT NULL ORDER BY id",
        )
        .await
        .unwrap();
        assert_eq!(count(&out), 4);
        assert_eq!(out[0].schema().field(2).name(), "prediction");
        let sent = models.predictions.lock().unwrap();
        assert_eq!(sent.iter().map(|r| r.rows).sum::<usize>(), 4);
        assert!(sent.iter().all(|r| r.rows <= 2 && r.model == "churn"));
        let all: String = sent.iter().map(|r| r.rows_json.clone()).collect();
        assert!(all.contains(r#""visits":4"#), "{all}");
        assert!(
            !all.contains(r#""id":1,"#),
            "the filtered row is not sent: {all}"
        );
        assert!(all.contains(r#"{"id":5,"visits":5}"#), "{all}");
    });
}

/// NSQL-ML-003: past the statement's row limit `PREDICT` fails with
/// `LAKESPACE_RESOURCE_EXHAUSTED`.
#[test]
fn predict_stops_at_the_row_limit() {
    on_large_stack(|| async move {
        let models = Arc::new(Models::default());
        let limits = MlLimits {
            batch_rows: 2,
            max_rows: 3,
            timeout: Duration::from_secs(5),
            ..MlLimits::default()
        };
        let mut s = session(Some(models), limits);
        let e = rows(
            &mut s,
            "SELECT * FROM TABLE(PREDICT(MODEL => churn, INPUT => (SELECT visits FROM customers)))",
        )
        .await
        .unwrap_err();
        assert_eq!(e.code, ErrorCode::ResourceExhausted, "{e:?}");
    });
}

/// NSQL-ML-004: a session without the ML service refuses both forms with
/// `LAKESPACE_FEATURE_UNSUPPORTED`, and a malformed call is a syntax error
/// before anything runs.
#[test]
fn without_the_service_or_with_bad_arguments_nothing_runs() {
    on_large_stack(|| async move {
        let mut s = session(None, MlLimits::default());
        for sql in [
            "SELECT * FROM TABLE(FORECAST(MODEL => m, HORIZON => 3))",
            "SELECT * FROM TABLE(PREDICT(MODEL => m, INPUT => (SELECT visits FROM customers)))",
        ] {
            let e = rows(&mut s, sql).await.unwrap_err();
            assert_eq!(e.code, ErrorCode::FeatureUnsupported, "{sql}: {e:?}");
        }
        let models = Arc::new(Models::default());
        let mut s = session(Some(models.clone()), MlLimits::default());
        let e = rows(
            &mut s,
            "SELECT * FROM TABLE(FORECAST(MODEL => m, HORIZON => 0))",
        )
        .await
        .unwrap_err();
        assert_eq!(e.code, ErrorCode::SyntaxError);
        assert!(models.forecasts.lock().unwrap().is_empty());
    });
}
