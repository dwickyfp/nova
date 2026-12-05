//! LakeSpace's commit path to an Iceberg REST catalog (Polaris).
//!
//! iceberg-rust builds `TableCommit` only inside its own crate, so LakeSpace sends
//! the REST `CommitTableRequest` itself. That also gives the coordinator the
//! raw outcome it needs: 200 is committed, 409 is a requirement conflict, and
//! 5xx or a lost response is *unknown*: the commit may or may not have landed
//! and must be reconciled, never blindly retried. A 401 is different: the
//! catalog refused the token before looking at the request, so the port
//! drops that token and sends the request once more with a fresh one.

use std::collections::VecDeque;
use std::fmt;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use iceberg::io::FileIO;
use iceberg::table::Table;
use iceberg::{Catalog, Error, ErrorKind, Result, TableIdent, TableRequirement, TableUpdate};
use iceberg_catalog_rest::RestCatalog;
use lakespace_iceberg::catalog::RestCatalogConfig;
use lakespace_iceberg::tokens::{CatalogTokens, is_unauthorized};
use serde::Deserialize;

/// What happened to one commit request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CommitOutcome {
    /// The catalog applied the commit.
    Committed,
    /// A requirement failed (the table moved); nothing was applied.
    Conflict(String),
    /// The outcome is unknown (5xx, timeout, lost response).
    Unknown(String),
}

/// Loads tables and sends commits. Implemented by the REST port and by the
/// fault-injecting wrapper used in tests.
#[async_trait]
pub trait CommitPort: Send + Sync {
    /// Loads the table's current metadata, reading files with `file_io`.
    async fn load(&self, ident: &TableIdent, file_io: &FileIO) -> Result<Table>;
    /// Sends one commit. `Err` means the request was rejected (4xx other than 409).
    async fn commit(
        &self,
        ident: &TableIdent,
        requirements: Vec<TableRequirement>,
        updates: Vec<TableUpdate>,
    ) -> Result<CommitOutcome>;
}

/// The REST catalog port.
pub struct RestCommitPort {
    catalog: Arc<RestCatalog>,
    config: RestCatalogConfig,
    http: reqwest::Client,
    prefix: String,
    tokens: Arc<CatalogTokens>,
}

impl fmt::Debug for RestCommitPort {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RestCommitPort")
            .field("config", &self.config)
            .field("prefix", &self.prefix)
            .finish_non_exhaustive()
    }
}

#[derive(Deserialize)]
struct ConfigResponse {
    #[serde(default)]
    overrides: std::collections::HashMap<String, String>,
    #[serde(default)]
    defaults: std::collections::HashMap<String, String>,
}

fn rest_err(msg: impl Into<String>) -> Error {
    Error::new(ErrorKind::Unexpected, msg.into())
}

impl RestCommitPort {
    pub async fn connect(config: &RestCatalogConfig) -> Result<Self> {
        let tokens = CatalogTokens::new(config)?;
        let catalog = lakespace_iceberg::catalog::connect_with_tokens(config, tokens.clone())
            .await
            .map_err(|e| rest_err(e.to_string()))?;
        let http = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(30))
            .build()
            .map_err(|e| rest_err(e.to_string()))?;
        let mut port = Self {
            catalog,
            config: config.clone(),
            http,
            prefix: String::new(),
            tokens,
        };
        let url = format!("{}/v1/config", port.config.uri);
        let cfg: ConfigResponse = port
            .send(|token| {
                port.http
                    .get(&url)
                    .query(&[("warehouse", port.config.warehouse.as_str())])
                    .bearer_auth(token)
            })
            .await?
            .and_then(|r| r.error_for_status())
            .map_err(|e| rest_err(format!("catalog config: {}", e.without_url())))?
            .json()
            .await
            .map_err(|e| rest_err(format!("catalog config: {}", e.without_url())))?;
        port.prefix = cfg
            .overrides
            .get("prefix")
            .or_else(|| cfg.defaults.get("prefix"))
            .cloned()
            .unwrap_or_default();
        Ok(port)
    }

    /// Sends the request `build` makes with a token. When the catalog
    /// answers 401, drops that token and sends once more with a fresh one.
    /// The outer `Err` means no token could be had, so nothing was sent.
    async fn send<F>(&self, build: F) -> Result<reqwest::Result<reqwest::Response>>
    where
        F: Fn(&str) -> reqwest::RequestBuilder,
    {
        let token = self.tokens.token().await?;
        let first = build(&token).send().await;
        match first {
            Ok(r) if r.status() == reqwest::StatusCode::UNAUTHORIZED => {
                self.tokens.invalidate(&token).await;
                let token = self.tokens.token().await?;
                Ok(build(&token).send().await)
            }
            other => Ok(other),
        }
    }

    /// The tokens this port and its catalog client share.
    pub fn tokens(&self) -> &Arc<CatalogTokens> {
        &self.tokens
    }

    fn table_url(&self, ident: &TableIdent) -> String {
        let ns = ident.namespace().join("\u{1f}");
        let prefix = if self.prefix.is_empty() {
            String::new()
        } else {
            format!("/{}", self.prefix)
        };
        format!(
            "{}/v1{prefix}/namespaces/{ns}/tables/{}",
            self.config.uri,
            ident.name()
        )
    }
}

#[async_trait]
impl CommitPort for RestCommitPort {
    async fn load(&self, ident: &TableIdent, file_io: &FileIO) -> Result<Table> {
        let token = self.tokens.token().await?;
        let loaded = match self.catalog.load_table(ident).await {
            Err(e) if is_unauthorized(&e) => {
                self.tokens.invalidate(&token).await;
                self.catalog.load_table(ident).await?
            }
            other => other?,
        };
        let location = loaded
            .metadata_location()
            .ok_or_else(|| rest_err("catalog returned no metadata location"))?
            .to_string();
        Table::builder()
            .identifier(ident.clone())
            .metadata(loaded.metadata_ref())
            .metadata_location(location)
            .file_io(file_io.clone())
            .runtime(iceberg::Runtime::try_current()?)
            .build()
    }

    async fn commit(
        &self,
        ident: &TableIdent,
        requirements: Vec<TableRequirement>,
        updates: Vec<TableUpdate>,
    ) -> Result<CommitOutcome> {
        let body = serde_json::json!({
            "identifier": { "namespace": ident.namespace().as_ref(), "name": ident.name() },
            "requirements": requirements,
            "updates": updates,
        });
        let url = self.table_url(ident);
        let sent = self
            .send(|token| self.http.post(&url).bearer_auth(token).json(&body))
            .await?;
        let resp = match sent {
            Ok(r) => r,
            // A request that may have reached the server has an unknown outcome.
            Err(e) => return Ok(CommitOutcome::Unknown(e.without_url().to_string())),
        };
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        let detail = || {
            format!(
                "HTTP {status}: {}",
                text.chars().take(300).collect::<String>()
            )
        };
        match status {
            200..=299 => Ok(CommitOutcome::Committed),
            409 => Ok(CommitOutcome::Conflict(detail())),
            500 | 502 | 503 | 504 => Ok(CommitOutcome::Unknown(detail())),
            _ => Err(Error::new(
                ErrorKind::DataInvalid,
                format!("commit rejected: {}", detail()),
            )),
        }
    }
}

/// A fault the wrapper injects into the next commit call.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Fault {
    /// Forward the commit, then report an unknown outcome (the commit landed
    /// but the response was lost).
    LoseResponse,
    /// Report an unknown outcome without forwarding (the request never arrived).
    DropRequest,
    /// Run `hook` (for example another writer's commit) before forwarding.
    RaceBefore,
    /// Forward the commit, then never answer (the coordinator crashes waiting).
    LandThenHang,
    /// Never forward and never answer.
    HangBeforeSend,
}

type Hook = Arc<dyn Fn() -> futures::future::BoxFuture<'static, ()> + Send + Sync>;

/// Wraps a port and injects scripted faults, one per commit call.
pub struct FaultyPort<P> {
    inner: P,
    faults: Mutex<VecDeque<Option<Fault>>>,
    hook: Mutex<Option<Hook>>,
    pub calls: Mutex<Vec<String>>,
}

impl<P: CommitPort> FaultyPort<P> {
    pub fn new(inner: P) -> Self {
        Self {
            inner,
            faults: Mutex::new(VecDeque::new()),
            hook: Mutex::new(None),
            calls: Mutex::new(Vec::new()),
        }
    }

    /// Scripts the next commit calls; `None` forwards normally.
    pub fn script(&self, faults: impl IntoIterator<Item = Option<Fault>>) {
        self.faults.lock().unwrap().extend(faults);
    }

    /// Drops the faults scripted and not yet used: later commits forward.
    pub fn clear(&self) {
        self.faults.lock().unwrap().clear();
    }

    pub fn set_hook(&self, hook: Hook) {
        *self.hook.lock().unwrap() = Some(hook);
    }

    pub fn inner(&self) -> &P {
        &self.inner
    }
}

#[async_trait]
impl<P: CommitPort> CommitPort for FaultyPort<P> {
    async fn load(&self, ident: &TableIdent, file_io: &FileIO) -> Result<Table> {
        self.inner.load(ident, file_io).await
    }

    async fn commit(
        &self,
        ident: &TableIdent,
        requirements: Vec<TableRequirement>,
        updates: Vec<TableUpdate>,
    ) -> Result<CommitOutcome> {
        let fault = self.faults.lock().unwrap().pop_front().flatten();
        let outcome = match fault {
            None => self.inner.commit(ident, requirements, updates).await,
            Some(Fault::LoseResponse) => {
                let real = self.inner.commit(ident, requirements, updates).await?;
                self.calls
                    .lock()
                    .unwrap()
                    .push(format!("lost response of {real:?}"));
                Ok(CommitOutcome::Unknown("injected: response lost".into()))
            }
            Some(Fault::DropRequest) => {
                Ok(CommitOutcome::Unknown("injected: request dropped".into()))
            }
            Some(Fault::LandThenHang) => {
                let real = self.inner.commit(ident, requirements, updates).await;
                self.calls
                    .lock()
                    .unwrap()
                    .push(format!("landed {real:?}, then hung"));
                futures::future::pending().await
            }
            Some(Fault::HangBeforeSend) => {
                self.calls.lock().unwrap().push("hung before send".into());
                futures::future::pending().await
            }
            Some(Fault::RaceBefore) => {
                let hook = self.hook.lock().unwrap().clone();
                if let Some(h) = hook {
                    h().await;
                }
                self.inner.commit(ident, requirements, updates).await
            }
        };
        self.calls
            .lock()
            .unwrap()
            .push(format!("{fault:?} -> {outcome:?}"));
        outcome
    }
}

#[derive(Deserialize)]
struct ApplicablePolicies {
    #[serde(rename = "applicable-policies", default)]
    policies: Vec<crate::policy::AppliedPolicy>,
    #[serde(rename = "next-page-token", default)]
    next: Option<String>,
}

/// Polaris's policy API (`/polaris/v1/{prefix}/applicable-policies`), with
/// this port's principal.
#[async_trait]
impl crate::policy::PolicySource for RestCommitPort {
    async fn applicable_policies(
        &self,
        table: &TableIdent,
    ) -> Result<Vec<crate::policy::AppliedPolicy>> {
        let prefix = if self.prefix.is_empty() {
            String::new()
        } else {
            format!("/{}", self.prefix)
        };
        let url = format!("{}/polaris/v1{prefix}/applicable-policies", self.config.uri);
        let ns = table.namespace().join("\u{1f}");
        let mut out = Vec::new();
        let mut page: Option<String> = None;
        loop {
            let mut query = vec![
                ("namespace", ns.clone()),
                ("target-name", table.name().to_string()),
            ];
            if let Some(p) = &page {
                query.push(("pageToken", p.clone()));
            }
            let resp = self
                .send(|token| self.http.get(&url).query(&query).bearer_auth(token))
                .await?
                .map_err(|e| rest_err(format!("applicable policies: {}", e.without_url())))?;
            let status = resp.status();
            if !status.is_success() {
                let text = resp.text().await.unwrap_or_default();
                return Err(rest_err(format!(
                    "applicable policies of {table}: HTTP {}: {}",
                    status.as_u16(),
                    text.chars().take(300).collect::<String>()
                )));
            }
            let body: ApplicablePolicies = resp
                .json()
                .await
                .map_err(|e| rest_err(format!("applicable policies: {}", e.without_url())))?;
            out.extend(body.policies);
            match body.next {
                Some(n) if !n.is_empty() => page = Some(n),
                _ => return Ok(out),
            }
        }
    }
}
