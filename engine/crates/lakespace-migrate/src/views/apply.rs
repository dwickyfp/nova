//! Creates the translated views and dynamic tables through the gateway.
//!
//! The tool signs in over Flight SQL as the user who will own the objects,
//! with that user's own password, so the gateway authorizes each `CREATE`
//! under the owner's identity and active role, and records them as the owner
//! and execution principal of each dynamic table. No service credential is
//! used. Objects are created in dependency order, one statement each:
//!
//! - `created`: the gateway created it.
//! - `exists`: an object of that name already exists (`LAKESPACE_OBJECT_EXISTS`).
//!   It is neither replaced nor compared, so a rerun after an interrupted
//!   run completes without creating anything twice.
//! - `failed`: the gateway refused the statement; objects reading it are
//!   `blocked`.
//! - `unknown`: the connection or the sign-in ended before the outcome was
//!   known. The run stops there and the rest is `not_run`; nothing is sent
//!   again automatically. Run it again: an object that was created reports
//!   `exists`.
//!
//! Manual and blocked objects of the plan are never sent.

use std::collections::BTreeSet;
use std::path::Path;

use arrow_flight::error::FlightError;
use arrow_flight::sql::client::FlightSqlServiceClient;
use async_trait::async_trait;
use futures::TryStreamExt;
use serde_json::Value;
use tonic::transport::{Certificate, Channel, ClientTlsConfig, Endpoint};

use super::{Names, ViewReport, ViewStatus, open, plan_objects, report};
use crate::export::Export;

/// What the gateway answered to one statement.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    Done,
    Exists,
    Refused(String),
    Unknown(String),
}

/// Runs one statement as the signed-in owner.
#[async_trait]
pub trait Session: Send {
    async fn execute(&mut self, sql: &str) -> Outcome;
}

/// Sends every translated object in order and records the outcome.
pub async fn apply_objects(objects: Vec<ViewReport>, session: &mut dyn Session) -> Vec<ViewReport> {
    let mut not_created: BTreeSet<String> = BTreeSet::new();
    let mut stopped = false;
    let mut out = Vec::with_capacity(objects.len());
    for mut o in objects {
        if o.status != ViewStatus::Translated {
            not_created.insert(o.source.clone());
            out.push(o);
            continue;
        }
        if stopped {
            o.status = ViewStatus::NotRun;
            not_created.insert(o.source.clone());
            out.push(o);
            continue;
        }
        let missing: Vec<&str> = o
            .reads
            .iter()
            .filter(|r| not_created.contains(*r))
            .map(String::as_str)
            .collect();
        if !missing.is_empty() {
            o.status = ViewStatus::Blocked;
            o.error = Some(format!("reads {} that was not created", missing.join(", ")));
            not_created.insert(o.source.clone());
            out.push(o);
            continue;
        }
        let Some(sql) = o.statement.clone() else {
            o.status = ViewStatus::Failed;
            o.error = Some("no statement".into());
            not_created.insert(o.source.clone());
            out.push(o);
            continue;
        };
        match session.execute(&sql).await {
            Outcome::Done => o.status = ViewStatus::Created,
            Outcome::Exists => o.status = ViewStatus::Exists,
            Outcome::Refused(e) => {
                o.status = ViewStatus::Failed;
                o.error = Some(e);
                not_created.insert(o.source.clone());
            }
            Outcome::Unknown(e) => {
                o.status = ViewStatus::Unknown;
                o.error = Some(e);
                not_created.insert(o.source.clone());
                stopped = true;
            }
        }
        out.push(o);
    }
    out
}

/// `apply-views`: plans, then creates what translated.
pub async fn apply(
    export: &Export,
    names: &Names,
    session: &mut dyn Session,
) -> Result<(Value, bool), String> {
    let file = open(export)?;
    let objects = apply_objects(plan_objects(export, &file, names), session).await;
    Ok(report(
        "apply-views",
        &objects,
        &[ViewStatus::Created, ViewStatus::Exists],
        "APPLIED",
    ))
}

/// A Flight SQL session on the gateway.
pub struct FlightSession {
    client: FlightSqlServiceClient<Channel>,
}

fn loopback(host: &str) -> bool {
    matches!(host, "localhost" | "127.0.0.1" | "[::1]" | "::1")
}

impl FlightSession {
    /// Signs in as `user`. `https` needs the gateway's CA certificate;
    /// plain `http` is accepted only on this host, so a password never
    /// crosses a network in clear text. Errors never quote the password.
    pub async fn connect(
        url: &str,
        user: &str,
        password: &str,
        ca: Option<&Path>,
    ) -> Result<FlightSession, String> {
        let endpoint = Endpoint::from_shared(url.to_owned())
            .map_err(|_| format!("gateway address {url:?} is not a URL"))?;
        let uri = endpoint.uri().clone();
        let host = uri.host().unwrap_or_default().to_owned();
        let endpoint = match (uri.scheme_str(), ca) {
            (Some("https"), Some(ca)) => {
                let pem = std::fs::read(ca)
                    .map_err(|e| format!("CA certificate {}: {e}", ca.display()))?;
                endpoint
                    .tls_config(
                        ClientTlsConfig::new()
                            .ca_certificate(Certificate::from_pem(pem))
                            .domain_name(host.clone()),
                    )
                    .map_err(|e| format!("TLS settings: {e}"))?
            }
            (Some("https"), None) => return Err("an https gateway needs --ca FILE".into()),
            (Some("http"), _) if loopback(&host) => endpoint,
            (Some("http"), _) => {
                return Err(
                    "plain http is accepted only for a gateway on this host; use https".into(),
                );
            }
            _ => return Err(format!("gateway address {url:?} must be http or https")),
        };
        let channel = endpoint
            .connect()
            .await
            .map_err(|_| format!("the gateway at {url} cannot be reached"))?;
        let mut client = FlightSqlServiceClient::new(channel);
        client
            .handshake(user, password)
            .await
            .map_err(|_| format!("the gateway refused the sign-in of {user}"))?;
        Ok(FlightSession { client })
    }
}

/// Classifies a gateway error. A LakeSpace error carries its code in the
/// `lakespace-code` metadata; anything else means the outcome is not known.
pub fn classify(e: FlightError) -> Outcome {
    let FlightError::Tonic(status) = e else {
        return Outcome::Unknown(format!("the connection failed: {e}"));
    };
    let field = |key: &str| {
        status
            .metadata()
            .get(key)
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned)
    };
    let (code, commit) = (field("lakespace-code"), field("lakespace-commit-outcome"));
    match (code.as_deref(), commit.as_deref()) {
        // The object was created even though an error followed.
        (Some(_), Some("committed")) => Outcome::Done,
        (Some("LAKESPACE_OBJECT_EXISTS"), _) => Outcome::Exists,
        (Some(code), Some("none") | None) if status.code() != tonic::Code::Unavailable => {
            Outcome::Refused(format!("{code}: {}", status.message()))
        }
        _ => Outcome::Unknown(format!("{:?}: {}", status.code(), status.message())),
    }
}

#[async_trait]
impl Session for FlightSession {
    async fn execute(&mut self, sql: &str) -> Outcome {
        let info = match self.client.execute(sql.to_owned(), None).await {
            Ok(info) => info,
            Err(e) => return classify(e),
        };
        for endpoint in info.endpoint {
            let Some(ticket) = endpoint.ticket else {
                continue;
            };
            let stream = match self.client.do_get(ticket).await {
                Ok(s) => s,
                Err(e) => return classify(e),
            };
            if let Err(e) = stream.try_collect::<Vec<_>>().await {
                return classify(e);
            }
        }
        Outcome::Done
    }
}
