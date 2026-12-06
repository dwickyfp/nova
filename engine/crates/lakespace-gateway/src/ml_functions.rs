//! The ML functions' provider: the app's internal ML function API
//! (grammar/query.md §2.6).
//!
//! **What.** [`AppMlProvider`] answers `FORECAST` and `PREDICT` by asking
//! the app: `POST {endpoint}/api/v1/internal/ml/functions/forecast` and
//! `.../predict`, with the caller's user, active role, current database and
//! query ID.
//!
//! **Why.** The app trains, stores and scores models (`CREATE MODEL`); the
//! gateway never reads a model file. It holds the app's internal service
//! token, read from a file or an environment variable at start, and sends
//! it in `X-LakeSpace-Internal-Token`, as the AI functions do.
//!
//! **How.**
//! - A forecast answers `{"rows": [{"timestamp", "series", "prediction",
//!   "lower", "upper"}]}`; a prediction answers `{"predictions": [...]}`, one
//!   JSON value (or `null`) per row, in order.
//! - A busy or timed-out app (`408`, `429`, `503`) is
//!   `LAKESPACE_RESOURCE_EXHAUSTED`. A model the caller does not own in the
//!   current database (`404`) is `LAKESPACE_OBJECT_NOT_FOUND`, a refusal
//!   (`403`) is `LAKESPACE_PERMISSION_DENIED` and rows the model cannot
//!   score (`400`) are `LAKESPACE_TYPE_MISMATCH`. These repeat the app's
//!   reason when it is its own short refusal form (`{"error": {"type":
//!   "lakespace_ml_function_error", "message": ...}}`). Anything else is
//!   `LAKESPACE_INTERNAL_ERROR`, and an error never quotes another answer,
//!   which can echo a row.

use std::fmt;
use std::time::Duration;

use async_trait::async_trait;
use lakespace_sql::plan::ml_functions::{
    ForecastRequest, ForecastRow, MlCaller, MlProvider, PredictRequest,
};
use lakespace_sql::{ErrorCode, LakeSpaceError};
use serde::{Deserialize, Serialize};

use crate::ai_functions::TOKEN_HEADER;
use crate::config::MlFunctionsConfig;

/// The path of one function's API, under the app's base URL.
pub fn path(function: &str) -> String {
    format!("/api/v1/internal/ml/functions/{function}")
}

/// Calls the app's internal ML function API.
pub struct AppMlProvider {
    client: reqwest::Client,
    base: String,
    token: String,
}

impl fmt::Debug for AppMlProvider {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AppMlProvider")
            .field("base", &self.base)
            .finish_non_exhaustive()
    }
}

impl AppMlProvider {
    /// Reads the token and builds the client. Errors name the token's
    /// source, never its value.
    pub fn open(config: &MlFunctionsConfig) -> Result<Self, String> {
        let token = config
            .token
            .read()
            .map_err(|e| format!("ml_functions token: {e}"))?;
        let client = reqwest::Client::builder()
            // One request never outlives the statement's own timeout; this
            // bounds a connection that stops answering.
            .timeout(Duration::from_secs(config.timeout_secs.saturating_add(5)))
            .connect_timeout(Duration::from_secs(10))
            .build()
            .map_err(|_| "ml_functions: the HTTP client could not be built".to_owned())?;
        Ok(AppMlProvider {
            client,
            base: config.endpoint.trim_end_matches('/').to_owned(),
            token,
        })
    }

    async fn post<B: Serialize + Sync, A: for<'de> Deserialize<'de>>(
        &self,
        function: &str,
        body: &B,
    ) -> Result<A, LakeSpaceError> {
        let name = function.to_uppercase();
        let response = self
            .client
            .post(format!("{}{}", self.base, path(function)))
            .header(TOKEN_HEADER, &self.token)
            .json(body)
            .send()
            .await
            .map_err(|e| {
                failed(
                    ErrorCode::ResourceExhausted,
                    if e.is_timeout() {
                        format!("the ML service did not answer {name} in time")
                    } else {
                        format!("the ML service is unavailable for {name}")
                    },
                )
            })?;
        let status = response.status().as_u16();
        match status {
            200 => {}
            400 | 403 | 404 => {
                let why = reason(&response.text().await.unwrap_or_default());
                let (code, fallback, hint) = match status {
                    404 => (
                        ErrorCode::ObjectNotFound,
                        "the model does not exist in the current database",
                        "train it with CREATE MODEL, or USE the database it belongs to",
                    ),
                    403 => (
                        ErrorCode::PermissionDenied,
                        "the ML service refused the model",
                        "use the role that owns the model",
                    ),
                    _ => (
                        ErrorCode::TypeMismatch,
                        "the model cannot score these rows",
                        "give PREDICT the columns the model was trained on",
                    ),
                };
                return Err(failed(
                    code,
                    format!("{name}: {}", why.as_deref().unwrap_or(fallback)),
                )
                .with_hint(hint));
            }
            408 | 429 | 503 => {
                return Err(failed(
                    ErrorCode::ResourceExhausted,
                    format!("the ML service is busy and refused {name}"),
                )
                .with_hint("try again later, or with fewer rows"));
            }
            _ => {
                return Err(failed(
                    ErrorCode::Internal,
                    format!("the ML service failed {name} ({status})"),
                ));
            }
        }
        response.json().await.map_err(|_| {
            failed(
                ErrorCode::Internal,
                format!("the ML service answered {name} in an unexpected form"),
            )
        })
    }
}

fn failed(code: ErrorCode, message: String) -> LakeSpaceError {
    LakeSpaceError::new(code, message)
}

/// The refusal kind the app's ML function API uses.
const REFUSAL_KIND: &str = "lakespace_ml_function_error";
/// The longest reason repeated; the app's reasons are short fixed sentences.
const MAX_REASON_CHARS: usize = 200;

#[derive(Deserialize)]
struct Refusal {
    error: RefusalError,
}

#[derive(Deserialize)]
struct RefusalError {
    #[serde(rename = "type")]
    kind: String,
    message: String,
}

/// The app's reason for a refusal, when the body is the app's own refusal
/// form with a short, single-line reason. Anything else gives `None` and is
/// never quoted.
fn reason(body: &str) -> Option<String> {
    let refusal: Refusal = serde_json::from_str(body).ok()?;
    let message = refusal.error.message.trim();
    (refusal.error.kind == REFUSAL_KIND
        && !message.is_empty()
        && message.chars().count() <= MAX_REASON_CHARS
        && !message.chars().any(char::is_control))
    .then(|| message.trim_end_matches('.').to_owned())
}

#[derive(Serialize)]
struct Caller<'a> {
    user: &'a str,
    role: &'a str,
    database: &'a str,
    query_id: &'a str,
}

impl<'a> From<&'a MlCaller> for Caller<'a> {
    fn from(c: &'a MlCaller) -> Self {
        Caller {
            user: &c.user,
            role: &c.role,
            database: &c.database,
            query_id: &c.query_id,
        }
    }
}

#[derive(Serialize)]
struct ForecastBody<'a> {
    #[serde(flatten)]
    caller: Caller<'a>,
    model: &'a str,
    horizon: u32,
    series: Option<&'a str>,
    level: u32,
}

#[derive(Deserialize)]
struct ForecastAnswer {
    rows: Vec<ForecastAnswerRow>,
}

#[derive(Deserialize)]
struct ForecastAnswerRow {
    timestamp: Option<String>,
    series: Option<String>,
    prediction: Option<f64>,
    lower: Option<f64>,
    upper: Option<f64>,
}

#[derive(Serialize)]
struct PredictBody<'a> {
    #[serde(flatten)]
    caller: Caller<'a>,
    model: &'a str,
    rows: serde_json::Value,
}

#[derive(Deserialize)]
struct PredictAnswer {
    predictions: Vec<serde_json::Value>,
}

#[async_trait]
impl MlProvider for AppMlProvider {
    async fn forecast(&self, request: ForecastRequest) -> Result<Vec<ForecastRow>, LakeSpaceError> {
        let body = ForecastBody {
            caller: (&request.caller).into(),
            model: &request.model,
            horizon: request.horizon,
            series: request.series.as_deref(),
            level: request.level,
        };
        let answer: ForecastAnswer = self.post("forecast", &body).await?;
        Ok(answer
            .rows
            .into_iter()
            .map(|r| ForecastRow {
                timestamp: r.timestamp,
                series: r.series,
                prediction: r.prediction,
                lower: r.lower,
                upper: r.upper,
            })
            .collect())
    }

    async fn predict(
        &self,
        request: PredictRequest,
    ) -> Result<Vec<Option<String>>, LakeSpaceError> {
        let rows = serde_json::from_str(&request.rows_json)
            .map_err(|_| failed(ErrorCode::Internal, "PREDICT rows".into()))?;
        let body = PredictBody {
            caller: (&request.caller).into(),
            model: &request.model,
            rows,
        };
        let answer: PredictAnswer = self.post("predict", &body).await?;
        Ok(answer
            .predictions
            .into_iter()
            .map(|v| (!v.is_null()).then(|| v.to_string()))
            .collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    /// A one-request app: answers `status` with `body` and returns what it
    /// was sent.
    async fn app(status: u16, body: &'static str) -> (String, tokio::task::JoinHandle<String>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let handle = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut seen = Vec::new();
            let mut buf = [0u8; 8192];
            loop {
                let n = socket.read(&mut buf).await.unwrap();
                seen.extend_from_slice(&buf[..n]);
                let text = String::from_utf8_lossy(&seen).to_string();
                if let Some(head_end) = text.find("\r\n\r\n") {
                    let length = text[..head_end]
                        .lines()
                        .find_map(|l| {
                            l.to_ascii_lowercase()
                                .strip_prefix("content-length:")
                                .map(|v| v.trim().parse::<usize>().unwrap())
                        })
                        .unwrap_or(0);
                    if seen.len() >= head_end + 4 + length {
                        break;
                    }
                }
                if n == 0 {
                    break;
                }
            }
            let response = format!(
                "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            );
            socket.write_all(response.as_bytes()).await.unwrap();
            String::from_utf8_lossy(&seen).to_string()
        });
        (base, handle)
    }

    fn provider(base: String) -> AppMlProvider {
        AppMlProvider {
            client: reqwest::Client::new(),
            base,
            token: "secret-token".into(),
        }
    }

    fn caller() -> MlCaller {
        MlCaller {
            user: "ana".into(),
            role: "analyst".into(),
            database: "sales".into(),
            query_id: "q-1".into(),
        }
    }

    #[test]
    fn the_token_is_never_printed() {
        let p = provider("http://app".into());
        assert!(!format!("{p:?}").contains("secret-token"));
    }

    #[tokio::test]
    async fn a_forecast_goes_to_the_app_as_the_caller() {
        let (base, sent) = app(
            200,
            r#"{"rows": [{"timestamp": "2026-01-02T00:00:00", "series": null, "prediction": 1.5, "lower": 1.0, "upper": 2.0}]}"#,
        )
        .await;
        let rows = provider(base)
            .forecast(ForecastRequest {
                caller: caller(),
                model: "demand".into(),
                horizon: 3,
                series: None,
                level: 95,
            })
            .await
            .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].prediction, Some(1.5));
        let sent = sent.await.unwrap();
        assert!(sent.starts_with("POST /api/v1/internal/ml/functions/forecast "));
        assert!(
            sent.to_ascii_lowercase()
                .contains("x-lakespace-internal-token: secret-token")
        );
        for part in [
            r#""user":"ana""#,
            r#""role":"analyst""#,
            r#""database":"sales""#,
            r#""query_id":"q-1""#,
            r#""model":"demand""#,
            r#""horizon":3"#,
        ] {
            assert!(sent.contains(part), "{part} in {sent}");
        }
    }

    #[tokio::test]
    async fn predictions_come_back_as_json_text_per_row() {
        let (base, sent) = app(200, r#"{"predictions": [1, "gold", null]}"#).await;
        let values = provider(base)
            .predict(PredictRequest {
                caller: caller(),
                model: "churn".into(),
                rows_json: r#"[{"a":1},{"a":2},{}]"#.into(),
                rows: 3,
            })
            .await
            .unwrap();
        assert_eq!(
            values,
            vec![Some("1".into()), Some("\"gold\"".into()), None]
        );
        assert!(
            sent.await
                .unwrap()
                .contains(r#""rows":[{"a":1},{"a":2},{}]"#)
        );
    }

    #[tokio::test]
    async fn the_apps_refusals_keep_their_meaning_and_only_its_own_reason() {
        let refusal = r#"{"error": {"type": "lakespace_ml_function_error", "message": "No model or alias churn in sales"}}"#;
        let (base, _) = app(404, refusal).await;
        let e = provider(base)
            .forecast(ForecastRequest {
                caller: caller(),
                model: "churn".into(),
                horizon: 3,
                series: None,
                level: 95,
            })
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::ObjectNotFound);
        assert!(e.message.contains("No model or alias churn in sales"));
        let (base, _) = app(400, r#"{"detail": "row {\"a\": 42} is bad"}"#).await;
        let e = provider(base)
            .predict(PredictRequest {
                caller: caller(),
                model: "m".into(),
                rows_json: "[]".into(),
                rows: 0,
            })
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::TypeMismatch);
        assert!(!e.message.contains("42"), "{}", e.message);
        let (base, _) = app(503, "{}").await;
        let e = provider(base)
            .predict(PredictRequest {
                caller: caller(),
                model: "m".into(),
                rows_json: "[]".into(),
                rows: 0,
            })
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::ResourceExhausted);
    }
}
