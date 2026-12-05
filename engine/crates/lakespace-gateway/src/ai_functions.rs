//! The AI functions' provider: the app's internal AI function API
//! (grammar/ai_functions.md).
//!
//! **What.** [`AppAiProvider`] answers `AI_COMPLETE` and the other AI
//! functions by sending each batch of rows to the app:
//! `POST {endpoint}/api/v1/internal/llm/functions/{type}` with the caller's
//! user, active role and query ID.
//!
//! **Why.** The app owns the provider configuration that administrators
//! set in LakeStudio, the provider keys, the prompts and the usage
//! records. The gateway never holds a provider key; it holds the app's
//! internal service token, read from a file or an environment variable at
//! start, and sends it in `X-LakeSpace-Internal-Token`.
//!
//! **How.** A `200` answer is `{"results": [...], "usage":
//! {"total_tokens": n}}` with one result (a string or `null`) per row. A
//! busy or timed-out app (`408`, `429`, `503`) is
//! `LAKESPACE_RESOURCE_EXHAUSTED`; a function no administrator configured
//! (`404`) is `LAKESPACE_FEATURE_UNSUPPORTED`; anything else is
//! `LAKESPACE_INTERNAL_ERROR`. An error never quotes the app's answer,
//! which can echo a row.

use std::fmt;
use std::time::Duration;

use async_trait::async_trait;
use lakespace_sql::plan::ai_functions::{AiAnswer, AiProvider, AiRequest};
use lakespace_sql::{ErrorCode, LakeSpaceError};
use serde::Deserialize;

use crate::config::AiFunctionsConfig;

/// The header the app's internal API reads the service token from.
pub const TOKEN_HEADER: &str = "X-LakeSpace-Internal-Token";

/// The path of one function type's API, under the app's base URL.
pub fn path(kind: &str) -> String {
    format!("/api/v1/internal/llm/functions/{kind}")
}

/// Calls the app's internal AI function API.
pub struct AppAiProvider {
    client: reqwest::Client,
    base: String,
    token: String,
}

impl fmt::Debug for AppAiProvider {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AppAiProvider")
            .field("base", &self.base)
            .finish_non_exhaustive()
    }
}

impl AppAiProvider {
    /// Reads the token and builds the client. Errors name the token's
    /// source, never its value.
    pub fn open(config: &AiFunctionsConfig) -> Result<Self, String> {
        let token = config
            .token
            .read()
            .map_err(|e| format!("ai_functions token: {e}"))?;
        let client = reqwest::Client::builder()
            // One request never outlives the statement's own timeout; this
            // bounds a connection that stops answering.
            .timeout(Duration::from_secs(config.timeout_secs.saturating_add(5)))
            .connect_timeout(Duration::from_secs(10))
            .build()
            .map_err(|_| "ai_functions: the HTTP client could not be built".to_owned())?;
        Ok(AppAiProvider {
            client,
            base: config.endpoint.trim_end_matches('/').to_owned(),
            token,
        })
    }
}

#[derive(Deserialize)]
struct Answer {
    results: Vec<Option<String>>,
    #[serde(default)]
    usage: Usage,
}

#[derive(Deserialize, Default)]
struct Usage {
    #[serde(default)]
    total_tokens: u64,
}

#[derive(serde::Serialize)]
struct Body<'a> {
    user: &'a str,
    role: &'a str,
    query_id: &'a str,
    rows: &'a [Vec<String>],
}

fn failed(code: ErrorCode, message: String) -> LakeSpaceError {
    LakeSpaceError::new(code, message)
}

#[async_trait]
impl AiProvider for AppAiProvider {
    async fn invoke(&self, request: AiRequest) -> Result<AiAnswer, LakeSpaceError> {
        let name = request.function.sql_name();
        let body = Body {
            user: &request.caller.user,
            role: &request.caller.role,
            query_id: &request.caller.query_id,
            rows: &request.rows,
        };
        let response = self
            .client
            .post(format!("{}{}", self.base, path(request.function.kind())))
            .header(TOKEN_HEADER, &self.token)
            .json(&body)
            .send()
            .await
            .map_err(|e| {
                if e.is_timeout() {
                    failed(
                        ErrorCode::ResourceExhausted,
                        format!("the AI service did not answer {name} in time"),
                    )
                } else {
                    failed(
                        ErrorCode::ResourceExhausted,
                        format!("the AI service is unavailable for {name}"),
                    )
                }
            })?;
        let status = response.status().as_u16();
        match status {
            200 => {}
            404 => {
                return Err(failed(
                    ErrorCode::FeatureUnsupported,
                    format!("{name} has no AI model configured"),
                )
                .with_hint(
                    "an administrator selects a model for it in LakeStudio's AI providers",
                ));
            }
            408 | 429 | 503 => {
                return Err(failed(
                    ErrorCode::ResourceExhausted,
                    format!("the AI service is busy and refused {name}"),
                )
                .with_hint("try again later, or with fewer rows"));
            }
            _ => {
                return Err(failed(
                    ErrorCode::Internal,
                    format!("the AI service failed {name} ({status})"),
                ));
            }
        }
        let answer: Answer = response.json().await.map_err(|_| {
            failed(
                ErrorCode::Internal,
                format!("the AI service answered {name} in an unexpected form"),
            )
        })?;
        Ok(AiAnswer {
            results: answer.results,
            tokens: answer.usage.total_tokens,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_token_is_never_printed() {
        let provider = AppAiProvider {
            client: reqwest::Client::new(),
            base: "http://app:8000".into(),
            token: "service-token-value".into(),
        };
        let printed = format!("{provider:?}");
        assert!(printed.contains("http://app:8000"));
        assert!(!printed.contains("service-token-value"));
        assert_eq!(path("filter"), "/api/v1/internal/llm/functions/filter");
    }

    use lakespace_sql::plan::ai_functions::{AiCaller, AiFunction};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    /// Serves one request with `status` and `body`; returns the base URL
    /// and the request it read.
    async fn app(status: u16, body: &'static str) -> (String, tokio::task::JoinHandle<String>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let served = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut seen = Vec::new();
            let mut buf = [0u8; 4096];
            loop {
                let n = socket.read(&mut buf).await.unwrap();
                seen.extend_from_slice(&buf[..n]);
                let text = String::from_utf8_lossy(&seen).to_string();
                if let Some(end) = text.find("\r\n\r\n") {
                    let length = text[..end]
                        .lines()
                        .find_map(|l| {
                            l.to_ascii_lowercase()
                                .strip_prefix("content-length:")
                                .map(|v| v.trim().parse::<usize>().unwrap())
                        })
                        .unwrap_or(0);
                    if seen.len() >= end + 4 + length {
                        break;
                    }
                }
                if n == 0 {
                    break;
                }
            }
            let reply = format!(
                "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            );
            socket.write_all(reply.as_bytes()).await.unwrap();
            String::from_utf8_lossy(&seen).to_string()
        });
        (base, served)
    }

    fn provider(base: String) -> AppAiProvider {
        AppAiProvider {
            client: reqwest::Client::new(),
            base,
            token: "service-token-value".into(),
        }
    }

    fn request() -> AiRequest {
        AiRequest {
            function: AiFunction::Classify,
            caller: AiCaller {
                user: "alice".into(),
                role: "analyst".into(),
                query_id: "q-1".into(),
            },
            rows: vec![vec!["great".into(), "good,bad".into()]],
        }
    }

    #[tokio::test]
    async fn a_batch_goes_to_the_app_with_the_caller() {
        let (base, served) = app(
            200,
            r#"{"results": ["good"], "usage": {"total_tokens": 12}}"#,
        )
        .await;
        let answer = provider(base).invoke(request()).await.unwrap();
        assert_eq!(answer.results, vec![Some("good".to_owned())]);
        assert_eq!(answer.tokens, 12);
        let seen = served.await.unwrap();
        assert!(seen.starts_with("POST /api/v1/internal/llm/functions/classify "));
        assert!(
            seen.to_ascii_lowercase()
                .contains("x-lakespace-internal-token: service-token-value")
        );
        let body: serde_json::Value =
            serde_json::from_str(&seen[seen.find("\r\n\r\n").unwrap() + 4..]).unwrap();
        assert_eq!(
            body,
            serde_json::json!({"user": "alice", "role": "analyst", "query_id": "q-1",
                               "rows": [["great", "good,bad"]]})
        );
    }

    #[tokio::test]
    async fn the_apps_refusals_keep_their_meaning_and_never_its_text() {
        for (status, code) in [
            (404, ErrorCode::FeatureUnsupported),
            (429, ErrorCode::ResourceExhausted),
            (503, ErrorCode::ResourceExhausted),
            (500, ErrorCode::Internal),
        ] {
            let (base, _served) = app(status, r#"{"detail": "row text great"}"#).await;
            let err = provider(base).invoke(request()).await.unwrap_err();
            assert_eq!(err.code, code, "{status}");
            assert!(!err.message.contains("great"), "{}", err.message);
        }
        let (base, _served) = app(200, r#"{"answer": 1}"#).await;
        let err = provider(base).invoke(request()).await.unwrap_err();
        assert_eq!(err.code, ErrorCode::Internal);
    }
}
