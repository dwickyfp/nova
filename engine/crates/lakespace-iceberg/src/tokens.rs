//! OAuth2 client-credentials tokens for one catalog principal.
//!
//! iceberg-rust's own OAuth2 session fetches a token once and keeps it for
//! the life of the catalog, so a long-running process starts failing with
//! 401 when the token expires. [`CatalogTokens`] refreshes a token shortly
//! before the `expires_in` the server announced, and a caller that still
//! receives a 401 (for example after the catalog restarted with new signing
//! keys) drops the rejected token with [`CatalogTokens::invalidate`] and
//! retries once. The catalog client and LakeSpace's commit port share one
//! instance, so they never hold different tokens for long.

use std::fmt;
use std::sync::Arc;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use iceberg::{Error, ErrorKind, Result};
use iceberg_catalog_rest::{AuthManager, AuthSession, HttpClient, HttpRequest};
use reqwest::header::{AUTHORIZATION, HeaderValue};
use serde::Deserialize;
use tokio::sync::Mutex;

use crate::catalog::RestCatalogConfig;

/// How long before the announced expiry a token is replaced.
const REFRESH_MARGIN: Duration = Duration::from_secs(60);

/// Tokens for the principal in a [`RestCatalogConfig`]. The credential stays
/// in this process and is never printed.
pub struct CatalogTokens {
    http: reqwest::Client,
    endpoint: String,
    credential: String,
    scope: String,
    cached: Mutex<Option<Cached>>,
}

struct Cached {
    token: String,
    /// When to fetch a new token; `None` when the server gave no expiry.
    refresh_at: Option<Instant>,
}

#[derive(Deserialize)]
struct TokenResponse {
    access_token: String,
    #[serde(default)]
    expires_in: Option<u64>,
}

impl fmt::Debug for CatalogTokens {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CatalogTokens")
            .field("endpoint", &self.endpoint)
            .field("scope", &self.scope)
            .finish_non_exhaustive()
    }
}

fn err(msg: impl Into<String>) -> Error {
    Error::new(ErrorKind::Unexpected, msg.into())
}

/// When a token that lives `expires_in` seconds from `now` should be replaced:
/// `REFRESH_MARGIN` early, or halfway through a lifetime shorter than twice
/// the margin.
fn refresh_at(now: Instant, expires_in: Option<u64>) -> Option<Instant> {
    expires_in.map(|secs| {
        let life = Duration::from_secs(secs);
        now + life.saturating_sub(REFRESH_MARGIN.min(life / 2))
    })
}

/// True when `e` reports an HTTP 401 from the catalog.
pub fn is_unauthorized(e: &Error) -> bool {
    e.to_string().contains("401 Unauthorized")
}

impl CatalogTokens {
    pub fn new(config: &RestCatalogConfig) -> Result<Arc<Self>> {
        if !config.credential.contains(':') {
            return Err(err("credential must be client_id:client_secret"));
        }
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(|e| err(e.to_string()))?;
        Ok(Arc::new(Self {
            http,
            endpoint: format!("{}/v1/oauth/tokens", config.uri),
            credential: config.credential.clone(),
            scope: config.scope.clone(),
            cached: Mutex::new(None),
        }))
    }

    /// A token that is not due for refresh, fetching one when needed.
    pub async fn token(&self) -> Result<String> {
        let mut cached = self.cached.lock().await;
        if let Some(c) = cached.as_ref()
            && c.refresh_at.is_none_or(|at| Instant::now() < at)
        {
            return Ok(c.token.clone());
        }
        let (token, expires_in) = self.fetch().await?;
        *cached = Some(Cached {
            token: token.clone(),
            refresh_at: refresh_at(Instant::now(), expires_in),
        });
        Ok(token)
    }

    /// Drops `rejected` so the next [`Self::token`] fetches a new one. A token
    /// another caller already replaced is left alone.
    pub async fn invalidate(&self, rejected: &str) {
        let mut cached = self.cached.lock().await;
        if cached.as_ref().is_some_and(|c| c.token == rejected) {
            *cached = None;
        }
    }

    /// Caches `token` as if the catalog had issued it, with no expiry. Tests
    /// use it to stand for a token the catalog no longer accepts.
    #[doc(hidden)]
    pub async fn force(&self, token: &str) {
        *self.cached.lock().await = Some(Cached {
            token: token.to_string(),
            refresh_at: None,
        });
    }

    async fn fetch(&self) -> Result<(String, Option<u64>)> {
        let (id, secret) = self
            .credential
            .split_once(':')
            .ok_or_else(|| err("credential must be client_id:client_secret"))?;
        let resp: TokenResponse = self
            .http
            .post(&self.endpoint)
            .form(&[
                ("grant_type", "client_credentials"),
                ("client_id", id),
                ("client_secret", secret),
                ("scope", self.scope.as_str()),
            ])
            .send()
            .await
            .and_then(|r| r.error_for_status())
            // Never echo the request: it carries the secret.
            .map_err(|e| err(format!("token request failed: {:?}", e.status())))?
            .json()
            .await
            .map_err(|_| err("token response is not JSON"))?;
        Ok((resp.access_token, resp.expires_in))
    }
}

/// Authenticates iceberg-rust catalog requests with [`CatalogTokens`].
#[derive(Debug, Clone)]
pub struct TokenAuth(pub Arc<CatalogTokens>);

#[async_trait]
impl AuthManager for TokenAuth {
    async fn init_session(
        &self,
        _client: &HttpClient,
        _props: &std::collections::HashMap<String, String>,
    ) -> Result<Box<dyn AuthSession>> {
        Ok(Box::new(self.clone()))
    }

    async fn catalog_session(
        &self,
        _client: &HttpClient,
        _props: &std::collections::HashMap<String, String>,
    ) -> Result<Arc<dyn AuthSession>> {
        Ok(Arc::new(self.clone()))
    }
}

#[async_trait]
impl AuthSession for TokenAuth {
    async fn authenticate(&self, request: &mut HttpRequest) -> Result<()> {
        let token = self.0.token().await?;
        let mut value = HeaderValue::from_str(&format!("Bearer {token}"))
            .map_err(|_| Error::new(ErrorKind::DataInvalid, "catalog token is not a header"))?;
        value.set_sensitive(true);
        request.headers_mut().insert(AUTHORIZATION, value);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokens_refresh_before_they_expire() {
        let now = Instant::now();
        // A one-hour token is replaced a minute early.
        assert_eq!(
            refresh_at(now, Some(3600)),
            Some(now + Duration::from_secs(3540))
        );
        // A short token is replaced halfway through its life.
        assert_eq!(
            refresh_at(now, Some(60)),
            Some(now + Duration::from_secs(30))
        );
        assert_eq!(refresh_at(now, Some(0)), Some(now));
        // Without an announced expiry the token lives until a 401.
        assert_eq!(refresh_at(now, None), None);
    }

    #[test]
    fn unauthorized_errors_are_recognised() {
        let e = Error::new(
            ErrorKind::Unexpected,
            "Received response with unexpected status code",
        )
        .with_context("status", "401 Unauthorized");
        assert!(is_unauthorized(&e));
        let e = Error::new(ErrorKind::Unexpected, "x").with_context("status", "403 Forbidden");
        assert!(!is_unauthorized(&e));
    }

    #[tokio::test]
    async fn invalidate_drops_only_the_rejected_token() {
        let config = RestCatalogConfig {
            uri: "http://127.0.0.1:9".into(),
            warehouse: "w".into(),
            credential: "id:secret".into(),
            scope: "PRINCIPAL_ROLE:ALL".into(),
        };
        let tokens = CatalogTokens::new(&config).unwrap();
        tokens.force("current").await;
        tokens.invalidate("older").await;
        assert_eq!(tokens.token().await.unwrap(), "current");
        tokens.invalidate("current").await;
        assert!(tokens.cached.lock().await.is_none());
    }
}
