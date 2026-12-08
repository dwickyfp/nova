//! Structured audit records: one JSON object per line on stderr, after the
//! prefix `lakespace-gateway audit: `.
//!
//! Every record has `ts_ms` (Unix milliseconds), `event` and `outcome`; the
//! other fields appear when they apply:
//!
//! | field | meaning |
//! |---|---|
//! | `principal`, `role` | the signed-in principal and its active role |
//! | `session` | the gateway session ID: not the bearer token, and useless as one |
//! | `lakespace_session`, `scv`, `purpose` | from the identity assertion (`sid`, security context version, service purpose) |
//! | `service`, `service_role`, `owner`, `task` | a task worker acting as a task's owner: the service and its role, the owner (the session's `principal` once signed in) and the task |
//! | `method` | sign-in by `basic` or `assertion` |
//! | `query_id` | the statement's LakeSpace query ID |
//! | `code`, `sqlstate` | the LakeSpace error of a failed statement |
//! | `reason`, `kid`, `jti` | why an assertion was refused, and which |
//! | `duration_ms` | how long the statement took to be ready |
//! | `protocol` | `spark_connect` for a Spark Connect call (Flight SQL has none) |
//! | `operation_id` | the Spark Connect client's operation ID |
//! | `plan_digest` | SHA-256 of the Spark plan as sent: identifies it, shows nothing of it |
//! | `statement_text` | a statement's literal-free text (`lakespace_sql::audit_text`): every value written `?`, the grantee of a `GRANT` or `REVOKE` hidden; absent when the statement is not one the audit shows |
//!
//! Never in a record: a password, a token, an assertion, a statement's text
//! as written or a value it reads or writes. Events: `sign_in`, `statement`, `session_closed`,
//! `authorize_create_model`, `authorize_create_semantic_view`, `analyze_statements`, `analyze_audit_text`, `execute_task` (a manual
//! task run queued: `principal` and `role` are the requester and its active
//! role, `owner` the task's owner role, `object` the task and `task` the
//! run ID).

use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;

/// One audit record. Empty fields are left out.
#[derive(Debug, Default, Serialize)]
pub struct AuditRecord<'a> {
    pub event: &'a str,
    pub outcome: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub principal: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lakespace_session: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scv: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub purpose: Option<&'a str>,
    /// The service principal acting as `owner` for `task`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub service: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub service_role: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub autopilot_job: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub autopilot_sandbox_job: Option<&'a str>,
    /// The Feature View a scheduled build runs for, as the view's owner.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub feature_view: Option<&'a str>,
    /// The Studio agent automation a scheduled run acts for, as its owner.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub automation: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub method: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub query_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sqlstate: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<&'a str>,
    /// An engine object, by its object catalog ID.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub object: Option<&'a str>,
    /// The workload pool a statement ran in.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pool: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kid: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub jti: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub protocol: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub operation_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plan_digest: Option<&'a str>,
    /// SHA-256 of an analysed script's text (`analyze_statements`); the
    /// text itself is never recorded.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text_sha256: Option<&'a str>,
    /// A statement's text with every value replaced by `?`
    /// ([`lakespace_sql::audit_text::literal_free`]).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub statement_text: Option<&'a str>,
    /// How many statements an analysed script holds.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub statements: Option<u64>,
}

impl AuditRecord<'_> {
    /// The record as its JSON line, with the time.
    pub fn line(&self) -> String {
        let ts_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let mut value = serde_json::to_value(self).unwrap_or_default();
        if let Some(map) = value.as_object_mut() {
            map.insert("ts_ms".into(), ts_ms.into());
        }
        format!("lakespace-gateway audit: {value}")
    }

    /// Writes the record to stderr.
    pub fn emit(&self) {
        eprintln!("{}", self.line());
    }
}
