//! Gateway metrics in the Prometheus text format (version 0.0.4), served on
//! the configured management address at `GET /metrics`.
//!
//! - `lakespace_gateway_statements_total{role,outcome}`: statements run, with
//!   `outcome` `ok` or `error`;
//! - `lakespace_gateway_statement_errors_total{role,code}`: failed statements by
//!   LakeSpace error code;
//! - `lakespace_gateway_statement_seconds{role}`: a histogram of the time from a
//!   statement's arrival to its result being ready to read (planning and
//!   start; the rows stream afterwards);
//! - `lakespace_gateway_sign_ins_total{method,outcome}`: sign-ins by `basic` or
//!   `assertion`, `ok` or `refused`;
//! - `lakespace_gateway_ownership_repairs_total{action}`: ownership reconciler
//!   repairs, `granted`, `retired` or a `failed` pass;
//! - `lakespace_gateway_statements_cancelled_total{reason}`: statements stopped
//!   before their rows were read (reasons in [`crate::cancel`]);
//! - `lakespace_gateway_sessions_active`: sessions that have not expired;
//! - `lakespace_gateway_pool_{running,queued}{pool}`: statements running and
//!   waiting, by workload pool; `lakespace_gateway_pool_rejected_total{pool,reason}`
//!   (`queue_full` or `queue_timeout`) and
//!   `lakespace_gateway_pool_timeouts_total{pool}`: refusals and statement
//!   timeouts; `lakespace_gateway_pool_{memory,spill}_bytes{pool}`: memory
//!   reserved and spill space in use.
//!
//! Labels are bounded: roles, error codes, methods, outcomes and pools. A user name,
//! a statement or a token is never a label. The endpoint is plain HTTP
//! without authentication, so it listens only on a loopback address
//! (configuration refuses any other); scrape it through the host.

use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

use crate::coordinator::Coordinator;
use crate::sessions::Sessions;

/// Upper bounds of the latency histogram, in seconds.
const BUCKETS: [f64; 13] = [
    0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0, 30.0, 60.0,
];

#[derive(Default)]
struct Histogram {
    /// Observations at or below each bound (not cumulative; summed on render).
    buckets: [u64; BUCKETS.len()],
    count: u64,
    sum: f64,
}

#[derive(Default)]
struct Counts {
    statements: BTreeMap<(String, &'static str), u64>,
    errors: BTreeMap<(String, String), u64>,
    latency: BTreeMap<String, Histogram>,
    sign_ins: BTreeMap<(&'static str, &'static str), u64>,
    ownership_repairs: BTreeMap<&'static str, u64>,
    cancelled: BTreeMap<&'static str, u64>,
}

/// The gateway's counters; cheap to share.
#[derive(Default)]
pub struct Metrics {
    counts: Mutex<Counts>,
}

impl Metrics {
    /// One statement under `role`: its duration and, if it failed, the LakeSpace
    /// error code.
    pub fn statement(&self, role: &str, elapsed: Duration, error: Option<&str>) {
        let Ok(mut c) = self.counts.lock() else {
            return;
        };
        let outcome = if error.is_some() { "error" } else { "ok" };
        *c.statements.entry((role.to_owned(), outcome)).or_default() += 1;
        if let Some(code) = error {
            *c.errors
                .entry((role.to_owned(), code.to_owned()))
                .or_default() += 1;
        }
        let seconds = elapsed.as_secs_f64();
        let h = c.latency.entry(role.to_owned()).or_default();
        if let Some(i) = BUCKETS.iter().position(|b| seconds <= *b) {
            h.buckets[i] += 1;
        }
        h.count += 1;
        h.sum += seconds;
    }

    /// One sign-in by `method` (`basic` or `assertion`).
    pub fn sign_in(&self, method: &'static str, ok: bool) {
        if let Ok(mut c) = self.counts.lock() {
            let outcome = if ok { "ok" } else { "refused" };
            *c.sign_ins.entry((method, outcome)).or_default() += 1;
        }
    }

    /// One statement stopped before its rows were all read, for `reason`
    /// (see [`crate::cancel`]).
    pub fn cancelled(&self, reason: &'static str) {
        if let Ok(mut c) = self.counts.lock() {
            *c.cancelled.entry(reason).or_default() += 1;
        }
    }

    /// One ownership reconciler repair: `granted`, `retired` or `failed`.
    pub fn ownership_repair(&self, action: &'static str) {
        if let Ok(mut c) = self.counts.lock() {
            *c.ownership_repairs.entry(action).or_default() += 1;
        }
    }

    /// Everything in the Prometheus text format.
    pub fn render(&self, active_sessions: usize) -> String {
        let mut out = String::new();
        let Ok(c) = self.counts.lock() else {
            return out;
        };
        out.push_str(
            "# HELP lakespace_gateway_statements_total Statements run, by active role and outcome.\n\
             # TYPE lakespace_gateway_statements_total counter\n",
        );
        for ((role, outcome), n) in &c.statements {
            let _ = writeln!(
                out,
                "lakespace_gateway_statements_total{{role=\"{}\",outcome=\"{outcome}\"}} {n}",
                escape(role)
            );
        }
        out.push_str(
            "# HELP lakespace_gateway_statement_errors_total Failed statements, by active role and LakeSpace error code.\n\
             # TYPE lakespace_gateway_statement_errors_total counter\n",
        );
        for ((role, code), n) in &c.errors {
            let _ = writeln!(
                out,
                "lakespace_gateway_statement_errors_total{{role=\"{}\",code=\"{}\"}} {n}",
                escape(role),
                escape(code)
            );
        }
        out.push_str(
            "# HELP lakespace_gateway_statement_seconds Time until a statement's result is ready, by active role.\n\
             # TYPE lakespace_gateway_statement_seconds histogram\n",
        );
        for (role, h) in &c.latency {
            let role = escape(role);
            let mut cumulative = 0;
            for (bound, n) in BUCKETS.iter().zip(h.buckets) {
                cumulative += n;
                let _ = writeln!(
                    out,
                    "lakespace_gateway_statement_seconds_bucket{{role=\"{role}\",le=\"{bound}\"}} {cumulative}"
                );
            }
            let _ = writeln!(
                out,
                "lakespace_gateway_statement_seconds_bucket{{role=\"{role}\",le=\"+Inf\"}} {}\n\
                 lakespace_gateway_statement_seconds_sum{{role=\"{role}\"}} {}\n\
                 lakespace_gateway_statement_seconds_count{{role=\"{role}\"}} {}",
                h.count, h.sum, h.count
            );
        }
        out.push_str(
            "# HELP lakespace_gateway_sign_ins_total Sign-ins, by method and outcome.\n\
             # TYPE lakespace_gateway_sign_ins_total counter\n",
        );
        for ((method, outcome), n) in &c.sign_ins {
            let _ = writeln!(
                out,
                "lakespace_gateway_sign_ins_total{{method=\"{method}\",outcome=\"{outcome}\"}} {n}"
            );
        }
        out.push_str(
            "# HELP lakespace_gateway_ownership_repairs_total Ownership reconciler repairs, by action.\n\
             # TYPE lakespace_gateway_ownership_repairs_total counter\n",
        );
        for (action, n) in &c.ownership_repairs {
            let _ = writeln!(
                out,
                "lakespace_gateway_ownership_repairs_total{{action=\"{action}\"}} {n}"
            );
        }
        out.push_str(
            "# HELP lakespace_gateway_statements_cancelled_total Statements stopped before their rows were read, by reason.\n\
             # TYPE lakespace_gateway_statements_cancelled_total counter\n",
        );
        for (reason, n) in &c.cancelled {
            let _ = writeln!(
                out,
                "lakespace_gateway_statements_cancelled_total{{reason=\"{reason}\"}} {n}"
            );
        }
        let _ = writeln!(
            out,
            "# HELP lakespace_gateway_sessions_active Signed-in sessions that have not expired.\n\
             # TYPE lakespace_gateway_sessions_active gauge\n\
             lakespace_gateway_sessions_active {active_sessions}"
        );
        out
    }
}

/// A label value as the text format quotes it.
fn escape(value: &str) -> String {
    value
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('\n', "\\n")
}

/// Serves `GET /metrics`, and `GET /ready` (200 `ready`, or 503 `not
/// ready: <why>`), on `listener` until the process stops. Every other
/// request is 404; a request that does not arrive within five seconds, or
/// is larger than 8 KiB, is dropped.
/// The whole Prometheus exposition: `/metrics`, and the Flight `Metrics`
/// action for `accountadmin`.
pub fn exposition(metrics: &Metrics, sessions: &Sessions) -> String {
    let mut body = metrics.render(sessions.active());
    if !body.ends_with('\n') {
        body.push('\n');
    }
    let _ = writeln!(
        body,
        "# TYPE lakespace_gateway_result_cache_hits_total counter\nlakespace_gateway_result_cache_hits_total {}",
        sessions.result_cache_hits()
    );
    sessions.pools().render(&mut body);
    body
}

pub async fn serve(
    listener: TcpListener,
    metrics: Arc<Metrics>,
    sessions: Arc<Sessions>,
    coordinator: Arc<Coordinator>,
) {
    loop {
        let Ok((mut socket, _)) = listener.accept().await else {
            continue;
        };
        let (metrics, sessions, coordinator) =
            (metrics.clone(), sessions.clone(), coordinator.clone());
        tokio::spawn(async move {
            let mut request = Vec::new();
            let mut buf = [0u8; 1024];
            let read = tokio::time::timeout(Duration::from_secs(5), async {
                while !request.windows(4).any(|w| w == b"\r\n\r\n") && request.len() < 8192 {
                    match socket.read(&mut buf).await {
                        Ok(0) | Err(_) => return false,
                        Ok(n) => request.extend_from_slice(&buf[..n]),
                    }
                }
                true
            })
            .await;
            if !matches!(read, Ok(true)) {
                return;
            }
            let line = request.split(|b| *b == b'\r').next().unwrap_or_default();
            let mut parts = line.split(|b| *b == b' ');
            let response = match (parts.next(), parts.next()) {
                (Some(b"GET"), Some(b"/metrics")) => {
                    let body = exposition(&metrics, &sessions);
                    format!(
                        "HTTP/1.1 200 OK\r\ncontent-type: text/plain; version=0.0.4\r\n\
                         content-length: {}\r\nconnection: close\r\n\r\n{body}",
                        body.len()
                    )
                }
                (Some(b"GET"), Some(b"/ready")) => {
                    let (status, body) = match coordinator.ready() {
                        Ok(()) => ("200 OK", "ready\n".to_owned()),
                        Err(why) => ("503 Service Unavailable", format!("not ready: {why}\n")),
                    };
                    format!(
                        "HTTP/1.1 {status}\r\ncontent-type: text/plain\r\n\
                         content-length: {}\r\nconnection: close\r\n\r\n{body}",
                        body.len()
                    )
                }
                _ => "HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
                    .to_owned(),
            };
            let _ = socket.write_all(response.as_bytes()).await;
            let _ = socket.shutdown().await;
        });
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::Metrics;

    #[test]
    fn renders_counters_and_a_cumulative_histogram() {
        let m = Metrics::default();
        m.statement("analyst", Duration::from_millis(3), None);
        m.statement("analyst", Duration::from_millis(30), None);
        m.statement(
            "analyst",
            Duration::from_secs(90),
            Some("LAKESPACE_TIMEOUT"),
        );
        m.statement("we\"ird\\\n", Duration::ZERO, None);
        m.sign_in("basic", true);
        m.sign_in("assertion", false);
        m.ownership_repair("granted");
        m.ownership_repair("granted");
        m.cancelled("client");
        let text = m.render(4);
        let has = |line: &str| assert!(text.lines().any(|l| l == line), "{line} in\n{text}");
        has("lakespace_gateway_statements_total{role=\"analyst\",outcome=\"ok\"} 2");
        has("lakespace_gateway_statements_total{role=\"analyst\",outcome=\"error\"} 1");
        has(
            "lakespace_gateway_statement_errors_total{role=\"analyst\",code=\"LAKESPACE_TIMEOUT\"} 1",
        );
        has("lakespace_gateway_statement_seconds_bucket{role=\"analyst\",le=\"0.005\"} 1");
        has("lakespace_gateway_statement_seconds_bucket{role=\"analyst\",le=\"0.05\"} 2");
        has("lakespace_gateway_statement_seconds_bucket{role=\"analyst\",le=\"60\"} 2");
        has("lakespace_gateway_statement_seconds_bucket{role=\"analyst\",le=\"+Inf\"} 3");
        has("lakespace_gateway_statement_seconds_count{role=\"analyst\"} 3");
        has("lakespace_gateway_sign_ins_total{method=\"assertion\",outcome=\"refused\"} 1");
        has("lakespace_gateway_ownership_repairs_total{action=\"granted\"} 2");
        has("lakespace_gateway_statements_cancelled_total{reason=\"client\"} 1");
        has("lakespace_gateway_sessions_active 4");
        // Label values are escaped as the text format requires.
        has("lakespace_gateway_statements_total{role=\"we\\\"ird\\\\\\n\",outcome=\"ok\"} 1");
        // Every metric has its HELP and TYPE.
        for name in [
            "statements_total",
            "statement_errors_total",
            "statement_seconds",
            "sign_ins_total",
            "ownership_repairs_total",
            "statements_cancelled_total",
            "sessions_active",
        ] {
            assert!(
                text.contains(&format!("# TYPE lakespace_gateway_{name} ")),
                "{name}"
            );
        }
    }
}
