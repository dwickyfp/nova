//! The Flight SQL endpoint (ADR-003 D2.2).
//!
//! - `Handshake` takes `authorization: Basic <user:password>`, checks it with
//!   the [`Authenticator`] and opens a session. The response carries
//!   `authorization: Bearer <token>`, which every later call sends.
//! - `GetFlightInfo` with a statement plans it in the caller's session and
//!   returns its schema, query ID (as `app_metadata`) and one ticket; the
//!   row count is unknown (-1). `DoGet` with that ticket runs the query and
//!   streams the rows as they are produced, once, and only to the same
//!   session. An error while the rows run ends the stream with a status
//!   that carries the LakeSpace fields.
//! - `DoPut` with a statement update runs statements without rows (`USE`,
//!   `ALTER SESSION`).
//! - The `CloseSession` action (Flight's session action) closes the caller's
//!   session and drops its unread results; the token stops working.
//! - The `Ready` action needs no session: it answers whether the gateway
//!   serves (`Unavailable` with the reason when not) and, given a time zone
//!   name as its body, the canonical name sessions take for it with
//!   `ALTER SESSION SET TIMEZONE` (`InvalidArgument` for an unknown zone).
//!   Clients check it before they start (ADR-003 D2.2).
//!
//! - Prepared statements: `CreatePreparedStatement` parses, validates and
//!   describes a statement (its result schema, and a `$n` parameter schema).
//!   `DoPut` with the statement binds one row of values; `GetFlightInfo` or
//!   a prepared update runs it. Values are bound into the plan, never into
//!   SQL text. `IDENTIFIER(:name)` is not bindable over Flight SQL yet.
//!
//! - Catalog listings (`GetCatalogs`, `GetDbSchemas`, `GetTables`, with
//!   `include_schema`) show what the session's active role may read: a
//!   table the policy refuses is not listed, and a database or schema only
//!   when it holds a listed table. A table's schema is the one a read
//!   returns under the role's policy. The listing is computed when its
//!   ticket is read, in the caller's session; a provider failure fails it.
//!
//! - The `Metrics` action answers the gateway's Prometheus exposition (as
//!   `/metrics` on `metrics_listen`, which stays on loopback) to a session
//!   whose active role is `accountadmin` or to the monitoring service
//!   (purpose `monitoring`), and `PermissionDenied` to any other. The
//!   monitoring service may read nothing else: every other request from its
//!   session is refused and audited (`monitoring_only`).
//!
//! - The `AuthorizeCreateModel` action asks the policy engine whether the
//!   session's active role may create an ML model in its current schema
//!   (`CREATE MODEL`, granted or through the schema's ownership). An empty
//!   result allows it; `LAKESPACE_PERMISSION_DENIED` refuses it. Each answer is
//!   audited (`authorize_create_model`).
//! - The `AuthorizeCreateSemanticView` action asks the same for a semantic
//!   view (`CREATE SEMANTIC VIEW`), before the LakeSpace app stores one from
//!   Ossie YAML. Each answer is audited (`authorize_create_semantic_view`).
//!
//! Transactions are not served yet and fail as unimplemented.

use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, Instant};

use arrow::datatypes::{DataType, Field, Schema, SchemaRef};
use arrow::ipc::writer::IpcWriteOptions;
use arrow::record_batch::RecordBatch;
use arrow_flight::decode::FlightRecordBatchStream;
use arrow_flight::encode::FlightDataEncoderBuilder;
use arrow_flight::error::FlightError;
use arrow_flight::flight_service_server::FlightService;
use arrow_flight::sql::server::FlightSqlService;
use arrow_flight::sql::server::PeekableFlightDataStream;
use arrow_flight::sql::{
    ActionCancelQueryRequest, ActionCancelQueryResult, ActionClosePreparedStatementRequest,
    ActionCreatePreparedStatementRequest, ActionCreatePreparedStatementResult, Any,
    CommandGetCatalogs, CommandGetDbSchemas, CommandGetTables, CommandPreparedStatementQuery,
    CommandPreparedStatementUpdate, CommandStatementQuery, CommandStatementUpdate,
    DoPutPreparedStatementResult, ProstMessageExt, SqlInfo, TicketStatementQuery,
};
use arrow_flight::{
    Action, ActionType, CancelFlightInfoRequest, CancelFlightInfoResult, CancelStatus,
    FlightDescriptor, FlightEndpoint, FlightInfo, HandshakeRequest, HandshakeResponse, Ticket,
};
use arrow_flight::{FlightData, IpcMessage, SchemaAsIpc};
use base64::Engine;
use base64::prelude::BASE64_STANDARD;
use datafusion::catalog::TableProvider;
use datafusion::common::ScalarValue;
use futures::{Stream, StreamExt, TryStreamExt, stream};
use lakespace_sql::ast::Statement;
use lakespace_sql::error::{ErrorCode, LakeSpaceError};
use lakespace_sql::features::Phase;
use lakespace_sql::parser::LakeSpaceParser;
use lakespace_sql::plan::{LakeSpaceSession, ListedTable, Output, Parameters, RowStream};
use lakespace_sql::validate::{ValidationContext, validate};
use prost::Message;
use tonic::metadata::MetadataMap;
use tonic::{Request, Response, Status, Streaming};
use uuid::Uuid;

use crate::assertion::{AUTOMATION_WORK, AssertedIdentity, AssertionVerifier, FEATURE_VIEW_WORK};
use crate::audit::AuditRecord;
use crate::auth::{Authenticator, Principal};
use crate::cancel::{self, Cancel};
use crate::coordinator::{Coordinator, Open};
use crate::inspector::Inspector;
use crate::metrics::Metrics;
use crate::pools::{Admission, End};
use crate::queries::{Begin, Kind, Outcome};
use crate::sessions::{GatewaySession, Prepared, SessionFactory, Sessions};
use crate::status::{no_session, status, unauthenticated};

/// The Flight SQL service of a gateway.
#[derive(Clone)]
pub struct FlightSqlGateway {
    auth: Arc<dyn Authenticator>,
    assertions: Option<Arc<AssertionVerifier>>,
    factory: Arc<SessionFactory>,
    pub(crate) sessions: Arc<Sessions>,
    pub(crate) metrics: Arc<Metrics>,
    pub(crate) coordinator: Arc<Coordinator>,
    inspector: Arc<Inspector>,
}

/// The audit record of `session`: who, under which role, and the context of
/// its identity assertion, if it was opened by one.
pub(crate) fn session_record<'a>(
    event: &'a str,
    outcome: &'a str,
    session: &'a GatewaySession,
    role: &'a str,
) -> AuditRecord<'a> {
    let asserted: Option<&AssertedIdentity> = session.asserted.as_ref();
    let delegation = asserted.and_then(|a| a.delegation.as_ref());
    AuditRecord {
        event,
        outcome,
        principal: Some(&session.principal.user),
        role: Some(role),
        session: Some(&session.id),
        lakespace_session: asserted.map(|a| a.sid.as_str()),
        scv: asserted.map(|a| a.scv),
        purpose: asserted.and_then(|a| a.purpose.as_deref()),
        service: delegation.map(|d| d.service.as_str()),
        service_role: delegation.map(|d| d.service_role.as_str()),
        owner: delegation.map(|_| session.principal.user.as_str()),
        task: delegation
            .map(|d| d.work_ref.as_str())
            .filter(|s| s.starts_with("task:")),
        autopilot_job: delegation.and_then(|d| d.work_ref.strip_prefix("autopilot:")),
        autopilot_sandbox_job: delegation
            .and_then(|d| d.work_ref.strip_prefix("autopilot-sandbox:")),
        feature_view: delegation.and_then(|d| d.work_ref.strip_prefix(FEATURE_VIEW_WORK)),
        automation: delegation.and_then(|d| d.work_ref.strip_prefix(AUTOMATION_WORK)),
        pool: Some(&session.pool.name),
        ..AuditRecord::default()
    }
}

/// Counts and audits one statement of `session`, run under `role`, with
/// the literal-free form of its `text` when the audit shows it.
pub(crate) fn statement_done(
    metrics: &Metrics,
    session: &GatewaySession,
    role: &str,
    query_id: Option<&str>,
    started: Instant,
    error: Option<&LakeSpaceError>,
    text: Option<&str>,
) {
    let elapsed = started.elapsed();
    metrics.statement(role, elapsed, error.map(|e| e.code.as_str()));
    let shown = text.and_then(lakespace_sql::audit_text::literal_free);
    AuditRecord {
        query_id,
        statement_text: shown.as_deref(),
        code: error.map(|e| e.code.as_str()),
        sqlstate: error.map(|e| e.sqlstate()),
        duration_ms: Some(elapsed.as_millis() as u64),
        ..session_record(
            "statement",
            if error.is_some() { "error" } else { "ok" },
            session,
            role,
        )
    }
    .emit();
}

/// Why a statement stopped before `work` ended.
enum Stopped {
    /// The pool's statement timeout.
    Timeout,
    /// Its [`Cancel`], for this reason.
    Cancelled(&'static str),
}

/// Runs `work` in the workload pool of `session`: it waits for a place,
/// is recorded as running, then runs within the pool's statement timeout,
/// counted from admission. Returns the place, to hold while rows are read,
/// the deadline and the open record. A refusal carries `query_id`; a
/// statement that fails is recorded so. The statement's [`Cancel`] is
/// tracked under its query ID from the start: cancelled while it waits, it
/// leaves the queue; while `work` runs (planning, or a statement without
/// rows), `work` is dropped as on the statement timeout. Either is counted
/// and audited as cancelled.
pub(crate) async fn in_pool<T>(
    metrics: &Metrics,
    session: &GatewaySession,
    coordinator: &Arc<Coordinator>,
    statement: &mut Chosen,
    role: &str,
    work: impl std::future::Future<Output = Result<T, LakeSpaceError>>,
) -> Result<(T, Admission, Option<tokio::time::Instant>, Open), LakeSpaceError> {
    let tagged = |e: LakeSpaceError| {
        if e.query_id.is_some() {
            e
        } else {
            e.with_query_id(statement.id.to_string())
        }
    };
    let id = statement.id.to_string();
    let cancel = statement.cancel.clone();
    session.track(id.clone(), &cancel);
    let admit = async {
        if statement.control {
            session.pool.admit_control()
        } else {
            session.pool.admit().await
        }
    };
    let admission = tokio::select! {
        biased;
        reason = cancel.stopped() => {
            cancelled(metrics, session, role, Some(&id), reason);
            return Err(tagged(cancel::cancelled()));
        }
        admitted = admit => admitted.map_err(tagged)?,
    };
    let mut open = coordinator
        .begin(&Begin {
            query_id: statement.id,
            session_id: &session.id,
            principal: &session.principal.user,
            role,
            pool: &session.pool.name,
            kind: statement.kind,
        })
        .await
        .map_err(tagged)?;
    let deadline = session
        .pool
        .statement_timeout()
        .map(|t| tokio::time::Instant::now() + t);
    let work = crate::merge_receipt::STATEMENT.scope(
        (coordinator.clone(), statement.id, open.merge.clone()),
        work,
    );
    let work = crate::query_history::capture(coordinator, work);
    let run = async {
        tokio::select! {
            biased;
            reason = cancel.stopped() => Err(Stopped::Cancelled(reason)),
            out = work => Ok(out),
        }
    };
    let ran = match deadline {
        Some(at) => tokio::time::timeout_at(at, run)
            .await
            .unwrap_or(Err(Stopped::Timeout)),
        None => run.await,
    };
    let (out, receipts) = match ran {
        Ok(out) => out,
        Err(stopped) => {
            let (error, reason) = match stopped {
                Stopped::Timeout => (admission.timed_out(), cancel::TIMEOUT),
                Stopped::Cancelled(reason) => {
                    cancelled(metrics, session, role, Some(&id), reason);
                    (cancel::cancelled(), reason)
                }
            };
            let error = open.merge.stop_error(error);
            open.finish(Outcome::Cancelled(reason));
            return Err(tagged(error));
        }
    };
    open.receipts = receipts;
    match out {
        Ok(out) => {
            if let Some(guard) = &mut statement.transaction {
                guard.finish();
            }
            Ok((out, admission, deadline, open))
        }
        Err(e) => {
            open.finish(Outcome::Failed(e.code));
            Err(e)
        }
    }
}

/// A statement's chosen query ID and kind, set on the LakeSpace session before
/// it runs so its record and its errors agree.
pub(crate) struct Chosen {
    transaction: Option<lakespace_sql::plan::transactions::ActiveStatement>,
    pub(crate) id: Uuid,
    kind: Kind,
    /// A query inspector statement: admitted beside the pool's places.
    control: bool,
    /// Stops the statement wherever it is (see [`crate::cancel`]).
    pub(crate) cancel: Arc<Cancel>,
}

impl Chosen {
    fn new(lakespace: &LakeSpaceSession, sql: &str) -> Self {
        let (kind, control) = classify(sql);
        Self::of(lakespace, kind, control)
    }

    /// A query a client protocol built without text: a read.
    pub(crate) fn read(lakespace: &LakeSpaceSession) -> Self {
        Self::of(lakespace, Kind::Read, false)
    }

    fn of(lakespace: &LakeSpaceSession, kind: Kind, control: bool) -> Self {
        let id = Uuid::now_v7();
        lakespace.set_next_query_id(id);
        Chosen {
            id,
            kind,
            control,
            transaction: lakespace.active_statement(),
            cancel: Arc::default(),
        }
    }
}

/// Whether `sql` only reads, and whether it is a query inspector statement
/// (`SHOW QUERIES`, `DESCRIBE QUERY`, `CANCEL QUERY`). Anything not parsed
/// as a read counts as a write: after a crash its outcome is left to its
/// own recovery.
fn classify(sql: &str) -> (Kind, bool) {
    fn reads(s: &Statement) -> bool {
        match s {
            Statement::Query(_)
            | Statement::Show(_)
            | Statement::ShowGrants(_)
            | Statement::Describe(_)
            | Statement::Use(_)
            | Statement::List(_)
            | Statement::Get(_) => true,
            Statement::Explain(e) => !e.analyze || reads(&e.statement),
            _ => false,
        }
    }
    let Ok(s) = LakeSpaceParser::new().parse_one(sql) else {
        return (Kind::Write, false);
    };
    let control = match &s.statement {
        Statement::Show(show) => show.kind == ["QUERIES"],
        Statement::Describe(lakespace_sql::ast::Describe::Query(_))
        | Statement::CancelQuery(_)
        | Statement::Rollback => true,
        _ => false,
    };
    let kind = if reads(&s.statement) {
        Kind::Read
    } else {
        Kind::Write
    };
    (kind, control)
}

/// The active role of a LakeSpace session, for metrics and audit.
pub(crate) async fn active_role(session: &GatewaySession) -> String {
    session
        .lakespace
        .lock()
        .await
        .role()
        .unwrap_or(&session.principal.role)
        .to_owned()
}

impl FlightSqlGateway {
    pub fn new(
        auth: Arc<dyn Authenticator>,
        factory: Arc<SessionFactory>,
        sessions: Arc<Sessions>,
    ) -> Self {
        let coordinator = Coordinator::without_records();
        FlightSqlGateway {
            auth,
            assertions: None,
            factory,
            inspector: Inspector::new(&sessions, coordinator.clone()),
            sessions,
            metrics: Arc::new(Metrics::default()),
            coordinator,
        }
    }

    /// Records statements, answers readiness and drains through
    /// `coordinator`.
    pub fn with_coordinator(mut self, coordinator: Arc<Coordinator>) -> Self {
        self.inspector = Inspector::new(&self.sessions, coordinator.clone());
        self.coordinator = coordinator;
        self
    }

    /// A new LakeSpace session for `principal`, with the query inspector.
    fn lakespace_session(&self, principal: &Principal) -> LakeSpaceSession {
        let mut session = (self.factory)(principal);
        session.set_query_inspector(self.inspector.clone());
        session.set_query_history(self.coordinator.clone());
        session.set_statement_observer(self.coordinator.clone());
        session
    }

    /// The gateway's counters, for the metrics endpoint.
    pub fn metrics(&self) -> Arc<Metrics> {
        self.metrics.clone()
    }

    /// Counts and audits a sign-in that opened the session of `token`.
    fn signed_in(&self, method: &'static str, token: &str) {
        self.metrics.sign_in(method, true);
        if let Some(session) = self.sessions.find(token) {
            AuditRecord {
                method: Some(method),
                ..session_record("sign_in", "ok", &session, &session.principal.role)
            }
            .emit();
        }
    }

    /// Also accepts identity assertions (`authorization: LakeSpace-Assertion
    /// <jws>`) checked by `verifier`; their sessions have a fixed role.
    pub fn with_assertions(mut self, verifier: Arc<AssertionVerifier>) -> Self {
        self.assertions = Some(verifier);
        self
    }

    /// Opens the session of an identity assertion. Every refusal is the
    /// same `Unauthenticated`; the reason goes to the audit record with the
    /// key, principal, assertion and LakeSpace session IDs, never the token.
    fn verify_asserted(&self, token: &str) -> Result<AssertedIdentity, Status> {
        let refused = || Status::unauthenticated("invalid identity assertion");
        let verifier = self.assertions.as_ref().ok_or_else(refused)?;
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        match verifier.verify(token, now) {
            Ok(identity) => Ok(identity),
            Err((reason, c)) => {
                self.metrics.sign_in("assertion", false);
                AuditRecord {
                    event: "sign_in",
                    outcome: "refused",
                    method: Some("assertion"),
                    reason: Some(reason.as_str()),
                    kid: c.kid.as_deref(),
                    principal: c.sub.as_deref(),
                    owner: c.owner.as_deref(),
                    task: c.work_ref.as_deref().filter(|s| s.starts_with("task:")),
                    autopilot_job: c
                        .work_ref
                        .as_deref()
                        .and_then(|s| s.strip_prefix("autopilot:")),
                    autopilot_sandbox_job: c
                        .work_ref
                        .as_deref()
                        .and_then(|s| s.strip_prefix("autopilot-sandbox:")),
                    feature_view: c
                        .work_ref
                        .as_deref()
                        .and_then(|s| s.strip_prefix(FEATURE_VIEW_WORK)),
                    automation: c
                        .work_ref
                        .as_deref()
                        .and_then(|s| s.strip_prefix(AUTOMATION_WORK)),
                    jti: c.jti.as_deref(),
                    lakespace_session: c.sid.as_deref(),
                    ..AuditRecord::default()
                }
                .emit();
                Err(refused())
            }
        }
    }

    /// Opens the session; a scheduled Feature View build's is first confined
    /// to that view's build statements.
    fn open_verified(
        &self,
        identity: AssertedIdentity,
        mut session: LakeSpaceSession,
    ) -> Result<String, Status> {
        if let Some(view) = identity
            .delegation
            .as_ref()
            .and_then(|d| d.work_ref.strip_prefix(FEATURE_VIEW_WORK))
            && session.confine_feature_view(view).is_err()
        {
            self.metrics.sign_in("assertion", false);
            AuditRecord {
                event: "sign_in",
                outcome: "refused",
                method: Some("assertion"),
                reason: Some("feature_view_scope_refused"),
                owner: Some(&identity.principal.user),
                role: Some(&identity.principal.role),
                feature_view: Some(view),
                ..AuditRecord::default()
            }
            .emit();
            return Err(Status::unauthenticated("invalid identity assertion"));
        }
        // The scheduler's stream trigger check runs SHOW STREAMS as the task's
        // owner and nothing else (W5 R7).
        if identity
            .delegation
            .as_ref()
            .is_some_and(|d| d.stream_trigger_check)
        {
            session.confine_stream_trigger_check();
        }
        let token = self.sessions.open_asserted(identity, session);
        self.signed_in("assertion", &token);
        Ok(token)
    }

    pub(crate) fn sign_in_asserted(&self, token: &str) -> Result<String, Status> {
        let id = self.verify_asserted(token)?;
        if id
            .delegation
            .as_ref()
            .is_some_and(|d| d.sandbox_database.is_some())
        {
            return Err(Status::unauthenticated("invalid identity assertion"));
        }
        let session = self.lakespace_session(&id.principal);
        self.open_verified(id, session)
    }

    async fn check_sandbox(
        &self,
        session: &LakeSpaceSession,
        user: &str,
        role: &str,
        database: &str,
    ) -> Result<(), Status> {
        let denied = || Status::permission_denied("Autopilot sandbox admission refused");
        let roles = session
            .sandbox_roles(user, role, database)
            .await
            .map_err(|_| denied())?;
        let verifier = self.assertions.as_ref().ok_or_else(denied)?;
        if !verifier.sandbox_identity(user, role, &roles).await {
            return Err(denied());
        }
        Ok(())
    }

    async fn open_flight_asserted(&self, token: &str) -> Result<String, Status> {
        let id = self.verify_asserted(token)?;
        let mut session = self.lakespace_session(&id.principal);
        if let Some(d) = id.delegation.as_ref()
            && let Some(db) = &d.sandbox_database
        {
            let admitted = self
                .check_sandbox(&session, &id.principal.user, &id.principal.role, db)
                .await;
            if admitted.is_err() || session.confine_sandbox(db.clone()).is_err() {
                self.metrics.sign_in("assertion", false);
                AuditRecord {
                    event: "sign_in",
                    outcome: "refused",
                    method: Some("assertion"),
                    reason: Some("sandbox_scope_refused"),
                    owner: Some(&id.principal.user),
                    role: Some(&id.principal.role),
                    service: Some(&d.service),
                    autopilot_sandbox_job: d.work_ref.strip_prefix("autopilot-sandbox:"),
                    ..AuditRecord::default()
                }
                .emit();
                return Err(Status::unauthenticated("invalid identity assertion"));
            }
        }
        self.open_verified(id, session)
    }

    /// The session a request's bearer token names, with the token.
    fn session_token<'m>(
        &self,
        metadata: &'m MetadataMap,
    ) -> Result<(Arc<GatewaySession>, &'m str), Status> {
        let token = metadata
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer "))
            .ok_or_else(no_session)?;
        let session = self.sessions.find(token).ok_or_else(no_session)?;
        Ok((session, token))
    }

    /// The session a request's bearer token names.
    /// Cancels the statement of `info`'s ticket, in any session of the
    /// caller's principal. Another principal's statement, or one whose rows
    /// are all read, is not found, so a handle tells nothing about others.
    fn cancel_statement(&self, session: &GatewaySession, info: &FlightInfo) -> Result<(), Status> {
        let not_found =
            || Status::not_found("no statement of yours with rows left has this handle");
        let ticket = info
            .endpoint
            .first()
            .and_then(|e| e.ticket.as_ref())
            .ok_or_else(not_found)?;
        let handle = Any::decode(&*ticket.ticket)
            .ok()
            .and_then(|any| any.unpack::<TicketStatementQuery>().ok().flatten())
            .and_then(|t| String::from_utf8(t.statement_handle.to_vec()).ok())
            .ok_or_else(not_found)?;
        if self.sessions.cancel(&session.principal.user, &handle) {
            Ok(())
        } else {
            Err(not_found())
        }
    }

    /// The session a request's bearer token names, for anything but syntax
    /// analysis and metrics: a syntax analysis or monitoring service session
    /// is refused and audited.
    fn session(&self, metadata: &MetadataMap) -> Result<Arc<GatewaySession>, Status> {
        let session = self.any_session(metadata)?;
        refuse_syntax_only(&session)?;
        refuse_metrics_only(&session)?;
        Ok(session)
    }

    /// The session a request's bearer token names, including a syntax
    /// analysis or monitoring service session; only syntax analysis,
    /// `Metrics` and `CloseSession` use it, and each refuses the other
    /// confined service itself.
    fn any_session(&self, metadata: &MetadataMap) -> Result<Arc<GatewaySession>, Status> {
        self.session_token(metadata).map(|(s, _)| s)
    }
}

/// `user:password` from `authorization: Basic ...`.
fn basic_credentials(metadata: &MetadataMap) -> Option<(String, String)> {
    let encoded = metadata
        .get("authorization")?
        .to_str()
        .ok()?
        .strip_prefix("Basic ")?;
    let decoded = String::from_utf8(BASE64_STANDARD.decode(encoded).ok()?).ok()?;
    let (user, password) = decoded.split_once(':')?;
    Some((user.to_owned(), password.to_owned()))
}

/// How long a sign-in handshake waits for the client's message, and then for
/// the client to close its side. Bounds a client that does neither.
const HANDSHAKE_WAIT: Duration = Duration::from_secs(10);

/// Refuses a monitoring service session anything but the `Metrics` action,
/// with an audit record.
pub(crate) fn refuse_metrics_only(session: &GatewaySession) -> Result<(), Status> {
    if !session.metrics_only() {
        return Ok(());
    }
    AuditRecord {
        reason: Some("monitoring_only"),
        ..session_record("request", "denied", session, &session.principal.role)
    }
    .emit();
    Err(Status::permission_denied(
        "this service principal may only read the gateway's metrics",
    ))
}

/// Refuses a syntax analysis service session anything but syntax analysis,
/// with an audit record.
pub(crate) fn refuse_syntax_only(session: &GatewaySession) -> Result<(), Status> {
    if !session.syntax_only() {
        return Ok(());
    }
    AuditRecord {
        reason: Some("syntax_analysis_only"),
        ..session_record("request", "denied", session, &session.principal.role)
    }
    .emit();
    Err(Status::permission_denied(
        "this service principal may only ask for syntax analysis",
    ))
}

/// Flight's session action.
pub const CLOSE_SESSION: &str = "CloseSession";

/// Whether the gateway serves; see the module documentation.
pub const READY: &str = "Ready";

/// Flight's cancel action.
pub const CANCEL_FLIGHT_INFO: &str = "CancelFlightInfo";

/// The gateway's metrics, for `accountadmin`; see the module documentation.
pub const METRICS: &str = "Metrics";

/// Asks whether the session's active role may create an ML model in its
/// current schema (`CREATE MODEL`), before the LakeSpace app trains one. An empty
/// result allows it; `LAKESPACE_PERMISSION_DENIED` refuses it. Audited either way.
pub const AUTHORIZE_CREATE_MODEL: &str = "AuthorizeCreateModel";

/// Asks whether the session's active role may create a semantic view in its
/// current schema (`CREATE SEMANTIC VIEW`), before the LakeSpace app stores one
/// (`SYSTEM$CREATE_SEMANTIC_VIEW_FROM_OSSIE_YAML`). An empty result allows
/// it; `LAKESPACE_PERMISSION_DENIED` refuses it. Audited either way.
pub const AUTHORIZE_CREATE_SEMANTIC_VIEW: &str = "AuthorizeCreateSemanticView";

/// What the caller's session serves beyond the dialect, for the app to
/// offer a feature only where it works. JSON, `lakespace-capabilities/1`:
/// `stage_get` (`GET @stage/path` is served) and `stage_get_max_bytes` (the
/// largest file it returns; `null` when it is not served), and `stage_put`
/// and `stage_put_max_bytes` the same for `PUT 'file://<name>' @stage`.
/// Nothing is read.
pub const CAPABILITIES: &str = "Capabilities";

/// The `Capabilities` answer of `session`.
pub(crate) fn capabilities(session: &lakespace_sql::plan::LakeSpaceSession) -> serde_json::Value {
    let stage_get = session.stage_get();
    serde_json::json!({
        "format": "lakespace-capabilities/1",
        "stage_get": stage_get.is_some(),
        "stage_get_max_bytes": stage_get,
        // PUT writes through the same stage storage, up to the same limit.
        "stage_put": stage_get.is_some(),
        "stage_put_max_bytes": stage_get,
    })
}

/// Flight's `CloseSessionResult` with status `CLOSED` (field 1, value 1),
/// encoded by hand: arrow-flight does not generate the session messages.
const CLOSED: [u8; 2] = [0x08, 0x01];

type BoxStream<T> = Pin<Box<dyn Stream<Item = Result<T, Status>> + Send + 'static>>;

/// Counts and audits a statement stopped before its rows were read, for
/// `reason` (see [`crate::cancel`]).
pub(crate) fn cancelled(
    metrics: &Metrics,
    session: &GatewaySession,
    role: &str,
    query_id: Option<&str>,
    reason: &'static str,
) {
    metrics.cancelled(reason);
    AuditRecord {
        query_id,
        reason: Some(reason),
        ..session_record("statement", "cancelled", session, role)
    }
    .emit();
}

/// A statement waiting for its pool or planning. If its call is dropped
/// first (the client went away), it is counted and audited as cancelled.
pub(crate) struct Pending<'a> {
    metrics: &'a Metrics,
    session: &'a GatewaySession,
    role: &'a str,
    done: bool,
}

impl<'a> Pending<'a> {
    pub(crate) fn new(metrics: &'a Metrics, session: &'a GatewaySession, role: &'a str) -> Self {
        Pending {
            metrics,
            session,
            role,
            done: false,
        }
    }

    pub(crate) fn done(&mut self) {
        self.done = true;
    }
}

impl Drop for Pending<'_> {
    fn drop(&mut self) {
        self.session.discard_ended_results();
        if !self.done {
            cancelled(
                self.metrics,
                self.session,
                self.role,
                None,
                cancel::DISCONNECTED,
            );
        }
    }
}

/// Runs a statement in `session` and keeps its rows for one `DoGet`.
async fn run(
    metrics: &Arc<Metrics>,
    coordinator: &Arc<Coordinator>,
    session: &Arc<GatewaySession>,
    sql: &str,
    parameters: &Parameters,
    descriptor: FlightDescriptor,
    connection: Option<crate::connection::Connection>,
) -> Result<FlightInfo, Status> {
    let started = Instant::now();
    let (output, query_id, cancel, notice, role, owner) = {
        let mut lakespace = session.sql_session(connection.as_ref(), sql).await?;
        let role = lakespace
            .role()
            .unwrap_or(&session.principal.role)
            .to_owned();
        let mut pending = Pending::new(metrics, session, &role);
        let mut chosen = Chosen::new(&lakespace, sql);
        let work = lakespace.execute_stream_with(sql, parameters);
        let output = in_pool(metrics, session, coordinator, &mut chosen, &role, work).await;
        pending.done();
        let query_id = chosen.id.to_string();
        statement_done(
            metrics,
            session,
            &role,
            Some(&query_id),
            started,
            output.as_ref().err(),
            Some(sql),
        );
        (
            output.map_err(|e| status(&e))?,
            query_id,
            chosen.cancel,
            lakespace.notice(),
            role.clone(),
            connection
                .as_ref()
                .map(|c| c.id())
                .zip(lakespace.transaction_read()),
        )
    };
    let (output, admission, deadline, open) = output;
    let (schema, rows): (SchemaRef, RowStream) = match output {
        // The rows hold the statement's place until they are read, and
        // can be cancelled until then, under the same query ID.
        Output::Rows { schema, stream } => (
            schema,
            held(
                metrics, session, &query_id, role, stream, cancel, admission, deadline, open,
            ),
        ),
        // A statement without rows carries its notice, if any, as a
        // warning in the result metadata.
        Output::Done => {
            open.finish(Outcome::Succeeded);
            let metadata: std::collections::HashMap<String, String> = notice
                .map(|n| (lakespace_sql::plan::discovery::WARNING.to_owned(), n))
                .into_iter()
                .collect();
            (
                Arc::new(Schema::empty().with_metadata(metadata)),
                Box::pin(stream::empty()),
            )
        }
    };
    session.keep_for(query_id.clone(), schema.clone(), rows, owner);
    let ticket = TicketStatementQuery {
        statement_handle: query_id.clone().into(),
    };
    FlightInfo::new()
        .try_with_schema(&schema)
        .map_err(|e| Status::internal(format!("result schema: {e}")))
        .map(|info| {
            info.with_endpoint(
                FlightEndpoint::new().with_ticket(Ticket::new(ticket.as_any().encode_to_vec())),
            )
            .with_descriptor(descriptor)
            .with_total_records(-1)
            .with_app_metadata(query_id)
        })
}

/// A statement's rows, holding its place in the pool until they are read
/// and cancellable by `query_id` (tracked with `cancel` since admission)
/// until then. How they end (read, failed, stopped) finishes its record; a
/// stop is counted and audited.
#[allow(clippy::too_many_arguments)]
pub(crate) fn held(
    metrics: &Arc<Metrics>,
    session: &Arc<GatewaySession>,
    query_id: &str,
    role: String,
    stream: RowStream,
    cancel: Arc<Cancel>,
    admission: Admission,
    deadline: Option<tokio::time::Instant>,
    open: Open,
) -> RowStream {
    let merge = open.merge.clone();
    let ended = {
        let (metrics, session) = (metrics.clone(), session.clone());
        let query_id = query_id.to_owned();
        move |end| {
            let outcome = match end {
                End::Done => Outcome::Succeeded,
                End::Failed(code) => Outcome::Failed(code),
                End::Stopped(reason) => {
                    cancelled(&metrics, &session, &role, Some(&query_id), reason);
                    Outcome::Cancelled(reason)
                }
            };
            open.finish(outcome);
        }
    };
    let rows = admission.hold_with(stream, deadline, cancel, ended);
    Box::pin(rows.map_err(move |error| merge.stop_error(error)))
}

fn no_statement() -> Status {
    Status::not_found("no prepared statement has this handle in this session")
}

fn handle_text(handle: &[u8]) -> Result<String, Status> {
    String::from_utf8(handle.to_vec())
        .map_err(|_| Status::invalid_argument("the handle is not a LakeSpace prepared statement"))
}

/// The prepared statement a handle names in `session`.
fn prepared(session: &GatewaySession, handle: &[u8]) -> Result<Prepared, Status> {
    session
        .prepared(&handle_text(handle)?)
        .ok_or_else(no_statement)
}

/// A schema as a Flight IPC message.
fn ipc_schema(schema: &Schema) -> Result<prost::bytes::Bytes, Status> {
    let message = IpcMessage::try_from(SchemaAsIpc::new(schema, &IpcWriteOptions::default()))
        .map_err(|e| Status::internal(format!("schema: {e}")))?;
    Ok(message.0)
}

/// The values of a parameter batch: one row, one column per parameter in
/// order. No values is no batch.
async fn bound_values(data: PeekableFlightDataStream) -> Result<Parameters, Status> {
    let messages: Vec<FlightData> = data.try_collect().await?;
    // A client without values sends the descriptor alone.
    if messages.iter().all(|m| m.data_header.is_empty()) {
        return Ok(Parameters::default());
    }
    let batches: Vec<RecordBatch> = FlightRecordBatchStream::new_from_flight_data(stream::iter(
        messages.into_iter().map(Ok::<_, FlightError>),
    ))
    .try_collect()
    .await
    .map_err(|_| Status::invalid_argument("the parameter values are not an Arrow batch"))?;
    let rows: usize = batches.iter().map(|b| b.num_rows()).sum();
    if rows == 0 {
        return Ok(Parameters::default());
    }
    if rows != 1 {
        return Err(Status::invalid_argument(
            "bind one row of parameter values at a time",
        ));
    }
    let batch = batches
        .iter()
        .find(|b| b.num_rows() == 1)
        .ok_or_else(|| Status::invalid_argument("bind one row of parameter values at a time"))?;
    let values = batch
        .columns()
        .iter()
        .map(|c| ScalarValue::try_from_array(c, 0))
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| Status::invalid_argument("a parameter value has an unsupported type"))?;
    Ok(Parameters::values(values))
}

/// Arrow framing a `PUT` file's batches add to its bytes, at most.
const UPLOAD_FRAMING: u64 = 1024 * 1024;

/// The file a client sends with `PUT 'file://<name>' @stage`: the DoPut
/// stream's batches after the statement, one binary column whose values are
/// the file's bytes in order (a zero-byte file is one empty value). `None`
/// when the client sent the statement alone. The stream is refused while it
/// arrives once it passes `limit` bytes, before the file is held whole, and
/// a file sent with any statement but `PUT` is refused.
async fn uploaded_file(
    mut data: impl Stream<Item = Result<FlightData, Status>> + Unpin,
    limit: u64,
    sql: &str,
) -> Result<Option<Vec<u8>>, LakeSpaceError> {
    let invalid = |m: String| LakeSpaceError::new(ErrorCode::InvalidProperty, m);
    let too_large = || {
        invalid(format!(
            "the file is larger than {limit} bytes, the most PUT accepts"
        ))
    };
    let mut messages = Vec::new();
    let mut received: u64 = 0;
    while let Some(message) = data.next().await {
        let message = message
            .map_err(|e| invalid(format!("the file could not be received: {}", e.message())))?;
        received += message.data_body.len() as u64;
        if received > limit.saturating_add(UPLOAD_FRAMING) {
            return Err(too_large());
        }
        messages.push(message);
    }
    // A client without a file sends the descriptor, or an empty schema, alone.
    if messages.iter().all(|m| m.data_header.is_empty()) {
        return Ok(None);
    }
    let batches: Vec<RecordBatch> = FlightRecordBatchStream::new_from_flight_data(stream::iter(
        messages.into_iter().map(Ok::<_, FlightError>),
    ))
    .try_collect()
    .await
    .map_err(|_| invalid("the file is not sent as Arrow batches".into()))?;
    if batches.iter().all(|b| b.num_rows() == 0) {
        return Ok(None);
    }
    let put = LakeSpaceParser::new()
        .parse_one(sql)
        .is_ok_and(|s| matches!(s.statement, Statement::Put(_)));
    if !put {
        return Err(invalid("only PUT sends a file with the statement".into()));
    }
    let mut content = Vec::new();
    for batch in &batches {
        let values = (batch.num_columns() == 1)
            .then(|| {
                arrow::array::Array::as_any(batch.column(0).as_ref())
                    .downcast_ref::<arrow::array::BinaryArray>()
            })
            .flatten()
            .ok_or_else(|| invalid("PUT sends the file as one binary column".into()))?;
        for value in values.iter().flatten() {
            if (content.len() + value.len()) as u64 > limit {
                return Err(too_large());
            }
            content.extend_from_slice(value);
        }
    }
    Ok(Some(content))
}

#[tonic::async_trait]
impl FlightSqlService for FlightSqlGateway {
    type FlightService = FlightSqlGateway;

    async fn do_handshake(
        &self,
        request: Request<Streaming<HandshakeRequest>>,
    ) -> Result<Response<BoxStream<HandshakeResponse>>, Status> {
        let (metadata, _, mut incoming) = request.into_parts();
        // Credentials come from the headers, so a refusal is immediate and
        // never waits on the client's stream.
        let assertion = metadata
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("LakeSpace-Assertion "))
            .map(str::to_owned);
        let token = match assertion {
            Some(jws) => self.open_flight_asserted(&jws).await?,
            None => {
                let (user, password) = basic_credentials(&metadata).ok_or_else(|| {
                    Status::invalid_argument(
                        "sign in with authorization: Basic <user:password> or LakeSpace-Assertion <jws>",
                    )
                })?;
                let Some(principal) = self.auth.authenticate(&user, &password).await else {
                    self.metrics.sign_in("basic", false);
                    AuditRecord {
                        event: "sign_in",
                        outcome: "refused",
                        method: Some("basic"),
                        principal: Some(&user),
                        reason: Some("invalid_credentials"),
                        ..AuditRecord::default()
                    }
                    .emit();
                    return Err(unauthenticated());
                };
                let session = self.lakespace_session(&principal);
                let token = self.sessions.open(principal, session);
                self.signed_in("basic", &token);
                token
            }
        };
        // Signed in: read the client's handshake message, or its close,
        // before answering. A Flight client that writes after the call has
        // ended can wait out its whole deadline: pyarrow's client then asks
        // for the call's status twice, and the second request never
        // completes (apache/arrow#54685).
        let _ = tokio::time::timeout(HANDSHAKE_WAIT, incoming.message()).await;
        let reply = HandshakeResponse {
            protocol_version: 0,
            payload: token.clone().into(),
        };
        // End the call only once the client has closed its side, so the
        // client's own close and status request never race the end.
        // A client that never half-closes after reading the reply sees the
        // end of the stream up to HANDSHAKE_WAIT late; arrow-rs, pyarrow and
        // the JDBC driver all close their side.
        let closed = async move {
            let drained = async { while let Ok(Some(_)) = incoming.message().await {} };
            let _ = tokio::time::timeout(HANDSHAKE_WAIT, drained).await;
        };
        let output: BoxStream<HandshakeResponse> = Box::pin(
            stream::iter([Ok(reply)]).chain(
                stream::once(closed)
                    .filter_map(|()| async { None::<Result<HandshakeResponse, Status>> }),
            ),
        );
        let mut response = Response::new(output);
        let header = format!("Bearer {token}")
            .parse()
            .map_err(|_| Status::internal("session token"))?;
        response.metadata_mut().insert("authorization", header);
        Ok(response)
    }

    async fn get_flight_info_statement(
        &self,
        query: CommandStatementQuery,
        request: Request<FlightDescriptor>,
    ) -> Result<Response<FlightInfo>, Status> {
        let session = self.session(request.metadata())?;
        let connection = crate::connection::Connection::from_request(&request);
        let info = run(
            &self.metrics,
            &self.coordinator,
            &session,
            &query.query,
            &Parameters::default(),
            request.into_inner(),
            connection,
        )
        .await?;
        Ok(Response::new(info))
    }

    async fn get_flight_info_prepared_statement(
        &self,
        query: CommandPreparedStatementQuery,
        request: Request<FlightDescriptor>,
    ) -> Result<Response<FlightInfo>, Status> {
        let session = self.session(request.metadata())?;
        let prepared = prepared(&session, &query.prepared_statement_handle)?;
        let connection = crate::connection::Connection::from_request(&request);
        let info = run(
            &self.metrics,
            &self.coordinator,
            &session,
            &prepared.sql,
            &prepared.parameters,
            request.into_inner(),
            connection,
        )
        .await?;
        Ok(Response::new(info))
    }

    async fn do_action_create_prepared_statement(
        &self,
        query: ActionCreatePreparedStatementRequest,
        request: Request<Action>,
    ) -> Result<ActionCreatePreparedStatementResult, Status> {
        let session = self.session(request.metadata())?;
        let connection = crate::connection::Connection::from_request(&request);
        let lakespace = session
            .sql_session(connection.as_ref(), &query.query)
            .await?;
        let mut active = lakespace.active_statement();
        let stmt = LakeSpaceParser::new()
            .parse_one(&query.query)
            .map_err(|e| status(&e))?;
        lakespace
            .check_sandbox_statement(&stmt)
            .map_err(|e| status(&e))?;
        validate(
            &stmt,
            &ValidationContext {
                release: Phase::V1,
                in_transaction: lakespace.in_transaction(),
            },
        )
        .map_err(|e| status(&e))?;
        let (dataset, parameters) = match &stmt.statement {
            Statement::Query(_) => lakespace
                .describe(&stmt, &Parameters::default())
                .await
                .map_err(|e| status(&e))?,
            _ => (Arc::new(Schema::empty()), vec![]),
        };
        // An open type takes text, which converts where the statement uses it.
        let parameter_schema = Schema::new(
            parameters
                .iter()
                .enumerate()
                .map(|(i, t)| {
                    Field::new(
                        format!("${}", i + 1),
                        t.clone().unwrap_or(DataType::Utf8),
                        true,
                    )
                })
                .collect::<Vec<_>>(),
        );
        let handle = session.prepare(query.query);
        let reply = ActionCreatePreparedStatementResult {
            prepared_statement_handle: handle.into(),
            dataset_schema: ipc_schema(&dataset)?,
            parameter_schema: ipc_schema(&parameter_schema)?,
        };
        if let Some(active) = &mut active {
            active.finish();
        }
        Ok(reply)
    }

    async fn do_put_prepared_statement_query(
        &self,
        query: CommandPreparedStatementQuery,
        request: Request<PeekableFlightDataStream>,
    ) -> Result<DoPutPreparedStatementResult, Status> {
        let session = self.session(request.metadata())?;
        let handle = handle_text(&query.prepared_statement_handle)?;
        let connection = crate::connection::Connection::from_request(&request);
        let lakespace = session.sql_session(connection.as_ref(), "").await?;
        let mut active = lakespace.active_statement();
        let parameters = bound_values(request.into_inner()).await?;
        if !session.bind(&handle, parameters) {
            return Err(no_statement());
        }
        if let Some(active) = &mut active {
            active.finish();
        }
        Ok(DoPutPreparedStatementResult {
            prepared_statement_handle: Some(query.prepared_statement_handle),
        })
    }

    async fn do_put_prepared_statement_update(
        &self,
        query: CommandPreparedStatementUpdate,
        request: Request<PeekableFlightDataStream>,
    ) -> Result<i64, Status> {
        let session = self.session(request.metadata())?;
        let mut prepared = prepared(&session, &query.prepared_statement_handle)?;
        let connection = crate::connection::Connection::from_request(&request);
        let started = Instant::now();
        let mut lakespace = session
            .sql_session(connection.as_ref(), &prepared.sql)
            .await?;
        let role = lakespace
            .role()
            .unwrap_or(&session.principal.role)
            .to_owned();
        let mut pending = Pending::new(&self.metrics, &session, &role);
        let mut chosen = Chosen::new(&lakespace, &prepared.sql);
        let values = bound_values(request.into_inner()).await?;
        if !values.values.is_empty() {
            prepared.parameters = values;
        }
        let work = lakespace.execute_with(&prepared.sql, &prepared.parameters);
        let result = in_pool(
            &self.metrics,
            &session,
            &self.coordinator,
            &mut chosen,
            &role,
            work,
        )
        .await
        .map(|(batches, _, _, open)| {
            open.finish(Outcome::Succeeded);
            batches
        });
        pending.done();
        let query_id = chosen.id.to_string();
        statement_done(
            &self.metrics,
            &session,
            &role,
            Some(&query_id),
            started,
            result.as_ref().err(),
            Some(&prepared.sql),
        );
        let batches = result.map_err(|e| status(&e))?;
        Ok(update_count(&batches))
    }

    async fn do_action_close_prepared_statement(
        &self,
        query: ActionClosePreparedStatementRequest,
        request: Request<Action>,
    ) -> Result<(), Status> {
        let session = self.session(request.metadata())?;
        session.unprepare(&handle_text(&query.prepared_statement_handle)?);
        Ok(())
    }

    async fn do_get_statement(
        &self,
        ticket: TicketStatementQuery,
        request: Request<Ticket>,
    ) -> Result<Response<<Self as FlightService>::DoGetStream>, Status> {
        let session = self.session(request.metadata())?;
        let handle = String::from_utf8(ticket.statement_handle.to_vec())
            .map_err(|_| Status::invalid_argument("the ticket is not a LakeSpace statement"))?;
        let connection = crate::connection::Connection::from_request(&request);
        let kept = session
            .take_for(&handle, connection.map(|c| c.id()))
            .ok_or_else(|| {
                Status::not_found("the result was already read, or belongs to another session")
            })?;
        let rows = kept
            .rows
            .map_err(|e| FlightError::Tonic(Box::new(status(&e))));
        let stream = FlightDataEncoderBuilder::new()
            .with_schema(kept.schema)
            .build(rows)
            .map_err(Status::from);
        let stream: BoxStream<arrow_flight::FlightData> = match kept.owner {
            Some((_, read)) => Box::pin(read.guard(stream, || {
                Status::failed_precondition("the transaction owning this result has ended")
            })),
            None => Box::pin(stream),
        };
        Ok(Response::new(stream))
    }

    async fn do_put_statement_update(
        &self,
        update: CommandStatementUpdate,
        request: Request<PeekableFlightDataStream>,
    ) -> Result<i64, Status> {
        let session = self.session(request.metadata())?;
        let started = Instant::now();
        let connection = crate::connection::Connection::from_request(&request);
        let mut lakespace = session
            .sql_session(connection.as_ref(), &update.query)
            .await?;
        let role = lakespace
            .role()
            .unwrap_or(&session.principal.role)
            .to_owned();
        // `PUT` sends its file after the statement; anything else sends none.
        let limit = lakespace
            .stage_get()
            .unwrap_or(lakespace_sql::plan::stages::STAGE_GET_MAX_BYTES);
        match uploaded_file(request.into_inner(), limit, &update.query).await {
            Ok(Some(content)) => lakespace.set_upload(content),
            Ok(None) => {}
            Err(refused) => {
                statement_done(
                    &self.metrics,
                    &session,
                    &role,
                    None,
                    started,
                    Some(&refused),
                    Some(&update.query),
                );
                return Err(status(&refused));
            }
        }
        let mut pending = Pending::new(&self.metrics, &session, &role);
        let mut chosen = Chosen::new(&lakespace, &update.query);
        let work = lakespace.execute(&update.query);
        let result = in_pool(
            &self.metrics,
            &session,
            &self.coordinator,
            &mut chosen,
            &role,
            work,
        )
        .await
        .map(|(batches, _, _, open)| {
            open.finish(Outcome::Succeeded);
            batches
        });
        // A file the statement did not take never reaches the next one.
        lakespace.clear_upload();
        pending.done();
        let query_id = chosen.id.to_string();
        statement_done(
            &self.metrics,
            &session,
            &role,
            Some(&query_id),
            started,
            result.as_ref().err(),
            Some(&update.query),
        );
        let batches = result.map_err(|e| status(&e))?;
        Ok(update_count(&batches))
    }

    async fn get_flight_info_catalogs(
        &self,
        query: CommandGetCatalogs,
        request: Request<FlightDescriptor>,
    ) -> Result<Response<FlightInfo>, Status> {
        self.session(request.metadata())?;
        let schema = query.into_builder().schema();
        listing_info(&schema, query.as_any(), request.into_inner())
    }

    async fn do_get_catalogs(
        &self,
        query: CommandGetCatalogs,
        request: Request<Ticket>,
    ) -> Result<Response<<Self as FlightService>::DoGetStream>, Status> {
        let session = self.session(request.metadata())?;
        let mut builder = query.into_builder();
        let mut last = None;
        for t in readable(&session).await? {
            if last.as_ref() != Some(&t.database) {
                builder.append(&t.database);
                last = Some(t.database);
            }
        }
        listing_stream(builder.schema(), builder.build())
    }

    async fn get_flight_info_schemas(
        &self,
        query: CommandGetDbSchemas,
        request: Request<FlightDescriptor>,
    ) -> Result<Response<FlightInfo>, Status> {
        self.session(request.metadata())?;
        let schema = query.clone().into_builder().schema();
        listing_info(&schema, query.as_any(), request.into_inner())
    }

    async fn do_get_schemas(
        &self,
        query: CommandGetDbSchemas,
        request: Request<Ticket>,
    ) -> Result<Response<<Self as FlightService>::DoGetStream>, Status> {
        let session = self.session(request.metadata())?;
        let mut builder = query.into_builder();
        let mut last = None;
        for t in readable(&session).await? {
            let key = (t.database, t.schema);
            if last.as_ref() != Some(&key) {
                builder.append(&key.0, &key.1);
                last = Some(key);
            }
        }
        listing_stream(builder.schema(), builder.build())
    }

    async fn get_flight_info_tables(
        &self,
        query: CommandGetTables,
        request: Request<FlightDescriptor>,
    ) -> Result<Response<FlightInfo>, Status> {
        self.session(request.metadata())?;
        let schema = query.clone().into_builder().schema();
        listing_info(&schema, query.as_any(), request.into_inner())
    }

    async fn do_get_tables(
        &self,
        query: CommandGetTables,
        request: Request<Ticket>,
    ) -> Result<Response<<Self as FlightService>::DoGetStream>, Status> {
        let session = self.session(request.metadata())?;
        let mut builder = query.into_builder();
        let tables = session
            .lakespace
            .lock()
            .await
            .readable_tables_with_schema(listing_schema)
            .await
            .map_err(|e| status(&e))?;
        for t in tables {
            builder
                .append(&t.database, &t.schema, &t.name, t.table_type, &t.columns)
                .map_err(|_| Status::internal("a table schema could not be encoded"))?;
        }
        listing_stream(builder.schema(), builder.build())
    }

    async fn do_get_fallback(
        &self,
        _request: Request<Ticket>,
        message: arrow_flight::sql::Any,
    ) -> Result<Response<<Self as FlightService>::DoGetStream>, Status> {
        Err(Status::unimplemented(format!(
            "the gateway does not serve {} yet",
            message.type_url
        )))
    }

    async fn do_action_fallback(
        &self,
        request: Request<Action>,
    ) -> Result<Response<<Self as FlightService>::DoActionStream>, Status> {
        if request.get_ref().r#type == "CheckAutopilotSandbox" {
            #[derive(serde::Deserialize)]
            #[serde(deny_unknown_fields)]
            struct Scope {
                principal: String,
                role: String,
                database: String,
            }
            let session = self.session(request.metadata())?;
            if active_role(&session).await != cancel::ACCOUNTADMIN {
                return Err(Status::permission_denied("accountadmin required"));
            }
            let scope: Scope = serde_json::from_slice(&request.get_ref().body)
                .map_err(|_| Status::invalid_argument("invalid sandbox scope"))?;
            let held = session.lakespace.lock().await;
            self.check_sandbox(&held, &scope.principal, &scope.role, &scope.database)
                .await?;
            let output: <Self as FlightService>::DoActionStream =
                Box::pin(stream::iter([Ok(arrow_flight::Result {
                    body: b"{}".to_vec().into(),
                })]));
            return Ok(Response::new(output));
        }
        if request.get_ref().r#type == READY {
            let body = ready(&self.coordinator, &request.get_ref().body)?;
            let output: <Self as FlightService>::DoActionStream =
                Box::pin(stream::iter([Ok(arrow_flight::Result {
                    body: body.into(),
                })]));
            return Ok(Response::new(output));
        }
        if request.get_ref().r#type == CANCEL_FLIGHT_INFO {
            let session = self.session(request.metadata())?;
            let info = CancelFlightInfoRequest::decode(&*request.get_ref().body)
                .map_err(|_| Status::invalid_argument("the body is not a CancelFlightInfoRequest"))?
                .info
                .ok_or_else(|| Status::invalid_argument("the request names no FlightInfo"))?;
            self.cancel_statement(&session, &info)?;
            let result = CancelFlightInfoResult {
                status: CancelStatus::Cancelled as i32,
            };
            let output: <Self as FlightService>::DoActionStream =
                Box::pin(stream::iter([Ok(arrow_flight::Result {
                    body: result.encode_to_vec().into(),
                })]));
            return Ok(Response::new(output));
        }
        if request.get_ref().r#type == METRICS {
            let session = self.any_session(request.metadata())?;
            refuse_syntax_only(&session)?;
            if !session.metrics_only() && active_role(&session).await != cancel::ACCOUNTADMIN {
                return Err(Status::permission_denied(
                    "only accountadmin reads the gateway's metrics",
                ));
            }
            let body = crate::metrics::exposition(&self.metrics, &self.sessions);
            let output: <Self as FlightService>::DoActionStream =
                Box::pin(stream::iter([Ok(arrow_flight::Result {
                    body: body.into_bytes().into(),
                })]));
            return Ok(Response::new(output));
        }
        if request.get_ref().r#type == crate::lineage::ACTION {
            let session = self.session(request.metadata())?;
            let lakespace = session.lakespace.lock().await;
            if session
                .asserted
                .as_ref()
                .is_some_and(|a| a.kind == crate::assertion::Kind::Service)
            {
                session_record(
                    "catalog_lineage",
                    "denied",
                    &session,
                    lakespace.role().unwrap_or(&session.principal.role),
                )
                .emit();
                return Err(Status::permission_denied(
                    "catalog lineage requires a user session",
                ));
            }
            let result =
                crate::lineage::lookup(&lakespace, &self.coordinator, &request.get_ref().body)
                    .await;
            session_record(
                "catalog_lineage",
                if result.is_ok() { "ok" } else { "denied" },
                &session,
                lakespace.role().unwrap_or(&session.principal.role),
            )
            .emit();
            let body = result?.to_string().into_bytes().into();
            let output: <Self as FlightService>::DoActionStream =
                Box::pin(stream::iter([Ok(arrow_flight::Result { body })]));
            return Ok(Response::new(output));
        }
        if request.get_ref().r#type == crate::dataset_query::ACTION {
            let session = self.session(request.metadata())?;
            let connection = crate::connection::Connection::from_request(&request);
            let lakespace = session.sql_session(connection.as_ref(), "").await?;
            if session
                .asserted
                .as_ref()
                .and_then(|a| a.delegation.as_ref())
                .is_some_and(|d| !d.work_ref.starts_with("task:"))
            {
                session_record(
                    "prepare_dataset_query",
                    "denied",
                    &session,
                    lakespace.role().unwrap_or(&session.principal.role),
                )
                .emit();
                return Err(Status::permission_denied(
                    "dataset query requires a user or scheduled task",
                ));
            }
            let result = crate::dataset_query::prepare(&lakespace, &request.get_ref().body).await;
            let role = lakespace.role().unwrap_or(&session.principal.role);
            session_record(
                "prepare_dataset_query",
                if result.is_ok() { "ok" } else { "denied" },
                &session,
                role,
            )
            .emit();
            let body = result?.to_string().into_bytes().into();
            let output: <Self as FlightService>::DoActionStream =
                Box::pin(stream::iter([Ok(arrow_flight::Result { body })]));
            return Ok(Response::new(output));
        }
        let action = request.get_ref().r#type.as_str();
        if matches!(
            action,
            crate::analyze::ANALYZE_STATEMENTS
                | crate::analyze::VERIFY_SEMANTIC
                | crate::analyze::AUTOPILOT_STRUCTURE
                | crate::analyze::ANALYZE_EXPRESSIONS
                | crate::analyze::ANALYZE_JOINS
                | crate::analyze::ANALYZE_AUDIT_TEXT
        ) {
            let structural = action == crate::analyze::AUTOPILOT_STRUCTURE;
            let verify = action == crate::analyze::VERIFY_SEMANTIC;
            let expressions = action == crate::analyze::ANALYZE_EXPRESSIONS;
            let joins = action == crate::analyze::ANALYZE_JOINS;
            let audit_text = action == crate::analyze::ANALYZE_AUDIT_TEXT;
            let event = if structural {
                "autopilot_structure"
            } else if expressions {
                "analyze_expressions"
            } else if joins {
                "analyze_joins"
            } else if audit_text {
                "analyze_audit_text"
            } else if verify {
                "verify_semantic_query"
            } else {
                "analyze_statements"
            };
            let session = self.any_session(request.metadata())?;
            refuse_metrics_only(&session)?;
            // Syntax-only actions: they read no catalog and no data.
            if !expressions && !joins && !audit_text {
                refuse_syntax_only(&session)?;
            }
            let analysed = {
                let lakespace = session.lakespace.lock().await;
                if structural {
                    crate::analyze::autopilot_request(&lakespace, &request.get_ref().body).await
                } else if expressions {
                    crate::analyze::expressions_request(&request.get_ref().body)
                } else if joins {
                    crate::analyze::joins_request(&request.get_ref().body)
                } else if audit_text {
                    crate::analyze::audit_text_request(&request.get_ref().body)
                } else if verify
                    && session
                        .asserted
                        .as_ref()
                        .is_some_and(|a| a.kind == crate::assertion::Kind::Service)
                {
                    Err(Status::permission_denied(
                        "semantic verification requires a user session",
                    ))
                } else if verify {
                    crate::analyze::verify_request(&lakespace, &request.get_ref().body).await
                } else {
                    crate::analyze::analyze_request(&lakespace, &request.get_ref().body).await
                }
            };
            let role = active_role(&session).await;
            let (result, digest) = match analysed {
                Ok(done) => done,
                Err(e) => {
                    session_record(event, "invalid", &session, &role).emit();
                    return Err(e);
                }
            };
            AuditRecord {
                text_sha256: Some(&digest.sha256),
                statements: Some(digest.statements as u64),
                ..session_record(event, "ok", &session, &role)
            }
            .emit();
            let output: <Self as FlightService>::DoActionStream =
                Box::pin(stream::iter([Ok(arrow_flight::Result {
                    body: result.to_string().into_bytes().into(),
                })]));
            return Ok(Response::new(output));
        }
        if request.get_ref().r#type == CAPABILITIES {
            let session = self.session(request.metadata())?;
            let answer = {
                let lakespace = session.lakespace.lock().await;
                capabilities(&lakespace)
            };
            let output: <Self as FlightService>::DoActionStream =
                Box::pin(stream::iter([Ok(arrow_flight::Result {
                    body: answer.to_string().into_bytes().into(),
                })]));
            return Ok(Response::new(output));
        }
        let authorizing = match request.get_ref().r#type.as_str() {
            AUTHORIZE_CREATE_MODEL => Some("authorize_create_model"),
            AUTHORIZE_CREATE_SEMANTIC_VIEW => Some("authorize_create_semantic_view"),
            _ => None,
        };
        if let Some(event) = authorizing {
            let session = self.session(request.metadata())?;
            let decided = {
                let lakespace = session.lakespace.lock().await;
                if event == "authorize_create_model" {
                    lakespace.authorize_create_model().await
                } else {
                    lakespace.authorize_create_semantic_view().await
                }
            };
            let role = active_role(&session).await;
            let error = decided.as_ref().err();
            AuditRecord {
                code: error.map(|e| e.code.as_str()),
                sqlstate: error.map(|e| e.sqlstate()),
                ..session_record(
                    event,
                    if error.is_some() { "denied" } else { "ok" },
                    &session,
                    &role,
                )
            }
            .emit();
            decided.map_err(|e| status(&e))?;
            let output: <Self as FlightService>::DoActionStream = Box::pin(stream::empty());
            return Ok(Response::new(output));
        }
        if request.get_ref().r#type != CLOSE_SESSION {
            return Err(Status::unimplemented(format!(
                "the gateway does not serve the {} action",
                request.get_ref().r#type
            )));
        }
        let (_, token) = self.session_token(request.metadata())?;
        if let Some(session) = self.sessions.close(token) {
            let role = active_role(&session).await;
            session_record("session_closed", "ok", &session, &role).emit();
        }
        let output: <Self as FlightService>::DoActionStream =
            Box::pin(stream::iter([Ok(arrow_flight::Result {
                body: CLOSED.to_vec().into(),
            })]));
        Ok(Response::new(output))
    }

    async fn do_action_cancel_query(
        &self,
        query: ActionCancelQueryRequest,
        request: Request<Action>,
    ) -> Result<ActionCancelQueryResult, Status> {
        let session = self.session(request.metadata())?;
        let info = FlightInfo::decode(query.info)
            .map_err(|_| Status::invalid_argument("the request's info is not a FlightInfo"))?;
        self.cancel_statement(&session, &info)?;
        // CANCEL_RESULT_CANCELLED; arrow-flight does not export the enum.
        Ok(ActionCancelQueryResult { result: 1 })
    }

    async fn list_custom_actions(&self) -> Option<Vec<Result<ActionType, Status>>> {
        Some(vec![
            Ok(ActionType {
                r#type: CLOSE_SESSION.into(),
                description: "Close the caller's session".into(),
            }),
            Ok(ActionType {
                r#type: READY.into(),
                description: "Whether the gateway serves, and a time zone's session name".into(),
            }),
            Ok(ActionType {
                r#type: CANCEL_FLIGHT_INFO.into(),
                description: "Cancel a statement of the caller whose rows are not all read".into(),
            }),
            Ok(ActionType {
                r#type: METRICS.into(),
                description: "The gateway's Prometheus metrics, for accountadmin".into(),
            }),
            Ok(ActionType {
                r#type: crate::lineage::ACTION.into(),
                description: "Committed lineage visible to the active role".into(),
            }),
            Ok(ActionType {
                r#type: crate::dataset_query::ACTION.into(),
                description: "Bind a dataset source with typed query parameters".into(),
            }),
            Ok(ActionType {
                r#type: crate::analyze::AUTOPILOT_STRUCTURE.into(),
                description: "Bound workload shape and snapshot mapping for the active role".into(),
            }),
            Ok(ActionType {
                r#type: crate::analyze::VERIFY_SEMANTIC.into(),
                description: "Compare two bound semantic queries under the active role".into(),
            }),
            Ok(ActionType {
                r#type: crate::analyze::ANALYZE_STATEMENTS.into(),
                description: "Parses, validates and classifies a script without running it".into(),
            }),
            Ok(ActionType {
                r#type: crate::analyze::ANALYZE_AUDIT_TEXT.into(),
                description: "Each statement's literal-free text for the audit display".into(),
            }),
            Ok(ActionType {
                r#type: CAPABILITIES.into(),
                description: "What the caller's session serves, such as GET @stage/path".into(),
            }),
            Ok(ActionType {
                r#type: AUTHORIZE_CREATE_MODEL.into(),
                description: "Whether the active role may create an ML model in its current schema"
                    .into(),
            }),
            Ok(ActionType {
                r#type: AUTHORIZE_CREATE_SEMANTIC_VIEW.into(),
                description:
                    "Whether the active role may create a semantic view in its current schema"
                        .into(),
            }),
        ])
    }

    async fn register_sql_info(&self, _id: i32, _result: &SqlInfo) {}
}

/// The `Ready` action's answer: the canonical name of the time zone `body`
/// names (empty when it names none), once the gateway is ready.
fn ready(coordinator: &Coordinator, body: &[u8]) -> Result<Vec<u8>, Status> {
    coordinator
        .ready()
        .map_err(|why| Status::unavailable(format!("the gateway is not ready: {why}")))?;
    if body.is_empty() {
        return Ok(vec![]);
    }
    let unknown = || Status::invalid_argument("the gateway does not know this time zone");
    let name = std::str::from_utf8(body).map_err(|_| unknown())?;
    let zone: chrono_tz::Tz = name.parse().map_err(|_| unknown())?;
    Ok(zone.name().as_bytes().to_vec())
}

/// Only native catalog bindings can attest to an object's identity. Never trust
/// these reserved metadata keys in a source file. Recorded views use their catalog IDs.
pub(crate) fn listing_schema(
    provider: Option<&dyn TableProvider>,
    view: Option<&lakespace_sql::plan::views::ViewDefinition>,
    columns: &SchemaRef,
) -> SchemaRef {
    use sha2::{Digest, Sha256};
    const UUID: &str = "lakespace.table_uuid";
    const VERSION: &str = "lakespace.schema_id";
    let mut metadata = columns.metadata().clone();
    metadata.remove("lakespace.lineage_endpoint");
    metadata.remove(UUID);
    metadata.remove(VERSION);
    metadata.remove("lakespace.view_id");
    metadata.remove("lakespace.view_revision");
    if let Some(view) = view
        && view.invalid_reason.is_none()
        && !columns.fields().is_empty()
    {
        metadata.insert(
            "lakespace.lineage_endpoint",
            serde_json::json!(crate::lineage::Endpoint::engine(&view.id)).to_string(),
        );
        metadata.insert("lakespace.view_id", view.id.clone());
        metadata.insert(
            "lakespace.view_revision",
            format!("{:x}", Sha256::digest(view.definition.as_bytes())),
        );
    }
    if let Some(id) = provider
        .and_then(|p| p.downcast_ref::<lakespace_sql::plan::materialized::PublishedTable>())
        .and_then(|p| {
            p.physical_provider()
                .downcast_ref::<lakespace_iceberg::provider::LakeSpaceIcebergTableProvider>()
        })
        .and_then(|p| p.catalog_object_id())
    {
        metadata.insert(
            "lakespace.lineage_endpoint",
            serde_json::json!(crate::lineage::Endpoint::engine(id)).to_string(),
        );
    }
    if let Some(table) =
        provider.and_then(|p| p.downcast_ref::<crate::iceberg_source::IcebergTable>())
    {
        if let Some(key) = &table.lineage {
            metadata.insert(
                "lakespace.lineage_endpoint",
                serde_json::json!(key).to_string(),
            );
        }
        metadata.insert(UUID, table.table_uuid());
        metadata.insert(VERSION, table.schema_id().to_string());
    }
    Arc::new(Schema::new_with_metadata(
        columns.fields().clone(),
        metadata,
    ))
}

/// The tables the session's active role may read, sorted by name.
async fn readable(session: &GatewaySession) -> Result<Vec<ListedTable>, Status> {
    let lakespace = session.lakespace.lock().await;
    lakespace.readable_tables().await.map_err(|e| status(&e))
}

/// A listing's flight info: its schema and one ticket that carries the
/// command, so the listing is computed when the ticket is read.
fn listing_info(
    schema: &Schema,
    command: arrow_flight::sql::Any,
    descriptor: FlightDescriptor,
) -> Result<Response<FlightInfo>, Status> {
    let ticket = Ticket::new(command.encode_to_vec());
    let info = FlightInfo::new()
        .try_with_schema(schema)
        .map_err(|_| Status::internal("the listing schema could not be encoded"))?
        .with_endpoint(FlightEndpoint::new().with_ticket(ticket))
        .with_descriptor(descriptor);
    Ok(Response::new(info))
}

fn listing_stream(
    schema: SchemaRef,
    batch: Result<RecordBatch, FlightError>,
) -> Result<Response<<FlightSqlGateway as FlightService>::DoGetStream>, Status> {
    let batch = batch.map_err(|_| Status::internal("the listing could not be built"))?;
    let stream = FlightDataEncoderBuilder::new()
        .with_schema(schema)
        .build(stream::iter([Ok(batch)]))
        .map_err(Status::from);
    Ok(Response::new(Box::pin(stream)))
}

/// The update count of a statement run through `DoPut`: the affected-row
/// count a DML result names in its metadata, else the number of rows.
fn update_count(batches: &[RecordBatch]) -> i64 {
    use arrow::array::{Array, Int64Array};
    let counted = batches.first().and_then(|b| {
        let column = b
            .schema()
            .metadata()
            .get(lakespace_sql::plan::dml::ROWS_AFFECTED)?
            .clone();
        let a = b
            .column_by_name(&column)?
            .as_any()
            .downcast_ref::<Int64Array>()?;
        (a.len() == 1).then(|| a.value(0))
    });
    counted.unwrap_or_else(|| batches.iter().map(|b| b.num_rows() as i64).sum())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A statement that may change data, or is not understood, is a write:
    /// after a crash it is never replayed as a read could be.
    #[test]
    fn only_statements_that_read_are_reads() {
        for sql in [
            "select 1",
            "with a as (select 1) select * from a",
            "show tables",
            "describe table t",
            "describe session",
            "use role analyst",
            "explain select 1",
            "explain insert into t values (1)",
            "explain analyze select 1",
        ] {
            assert_eq!(classify(sql).0, Kind::Read, "{sql}");
        }
        for sql in [
            "insert into t values (1)",
            "create table t (v int)",
            "drop table t",
            "explain analyze insert into t values (1)",
            "select from where",
            "",
        ] {
            assert_eq!(classify(sql).0, Kind::Write, "{sql}");
        }
    }

    /// The query inspector's statements take a control place, not the
    /// pool's; nothing else does.
    #[test]
    fn inspector_statements_are_control_statements() {
        for (sql, control) in [
            ("show queries", true),
            ("show queries in account limit 5", true),
            ("describe query 'x'", true),
            ("cancel query 'x'", true),
            ("show tables", false),
            ("describe session", false),
            ("select 1", false),
            ("cancel query", false),
        ] {
            assert_eq!(classify(sql).1, control, "{sql}");
        }
        assert_eq!(classify("cancel query 'x'").0, Kind::Write);
    }
}

#[cfg(test)]
mod capability_tests {
    use std::sync::Arc;

    use async_trait::async_trait;
    use lakespace_sql::plan::LakeSpaceSession;
    use lakespace_sql::plan::stages::{ResolvedStage, StageStorage, StagedFile};

    struct NoFiles;

    #[async_trait]
    impl StageStorage for NoFiles {
        async fn list(&self, _: &ResolvedStage) -> lakespace_sql::error::Result<Vec<StagedFile>> {
            Ok(vec![])
        }
        async fn remove(
            &self,
            _: &ResolvedStage,
            _: &[String],
        ) -> lakespace_sql::error::Result<u64> {
            Ok(0)
        }
    }

    #[test]
    fn capabilities_say_whether_get_is_served_and_its_limit() {
        let none = super::capabilities(&LakeSpaceSession::new());
        assert_eq!(
            none,
            serde_json::json!({"format": "lakespace-capabilities/1",
                               "stage_get": false, "stage_get_max_bytes": null,
                               "stage_put": false, "stage_put_max_bytes": null})
        );
        let mut session = LakeSpaceSession::new();
        session.set_stage_storage(Arc::new(NoFiles));
        session.set_stage_get_max_bytes(1024);
        let served = super::capabilities(&session);
        assert_eq!(served["stage_get"], true);
        assert_eq!(served["stage_get_max_bytes"], 1024);
        assert_eq!(served["stage_put"], true);
        assert_eq!(served["stage_put_max_bytes"], 1024);
    }
}

#[cfg(test)]
mod upload_tests {
    use std::sync::Arc;

    use arrow::array::{BinaryArray, Int64Array};
    use arrow::datatypes::{DataType, Field, Schema};
    use arrow::record_batch::RecordBatch;
    use arrow_flight::FlightData;
    use arrow_flight::encode::FlightDataEncoderBuilder;
    use futures::{TryStreamExt, stream};
    use tonic::Status;

    use super::uploaded_file;

    const PUT: &str = "PUT 'file://a.csv' @sales.public.landing";

    fn chunks(values: &[&[u8]]) -> RecordBatch {
        let schema = Schema::new(vec![Field::new("content", DataType::Binary, false)]);
        let values = BinaryArray::from_iter_values(values.iter().copied());
        RecordBatch::try_new(Arc::new(schema), vec![Arc::new(values)]).unwrap()
    }

    /// The messages a client's DoPut sends for these batches.
    async fn sent(
        batches: Vec<RecordBatch>,
    ) -> impl futures::Stream<Item = Result<FlightData, Status>> + Unpin {
        let messages: Vec<FlightData> = FlightDataEncoderBuilder::new()
            .build(stream::iter(batches.into_iter().map(Ok)))
            .try_collect()
            .await
            .unwrap();
        stream::iter(messages.into_iter().map(Ok::<_, Status>))
    }

    #[tokio::test]
    async fn a_statement_without_a_file_sends_none() {
        let empty = stream::iter(Vec::<Result<FlightData, Status>>::new());
        assert_eq!(uploaded_file(empty, 16, "SELECT 1").await.unwrap(), None);
        let schema_only = sent(vec![chunks(&[])]).await;
        assert_eq!(
            uploaded_file(schema_only, 16, "SELECT 1").await.unwrap(),
            None
        );
    }

    #[tokio::test]
    async fn the_file_is_its_chunks_in_order() {
        let data = sent(vec![chunks(&[b"id\n", b"1\n"]), chunks(&[b"2\n"])]).await;
        let file = uploaded_file(data, 16, PUT).await.unwrap();
        assert_eq!(file.as_deref(), Some(&b"id\n1\n2\n"[..]));
        let empty = sent(vec![chunks(&[b""])]).await;
        assert_eq!(uploaded_file(empty, 16, PUT).await.unwrap(), Some(vec![]));
    }

    #[tokio::test]
    async fn a_file_over_the_limit_is_refused() {
        let data = sent(vec![chunks(&[b"12345", b"6"])]).await;
        let refused = uploaded_file(data, 5, PUT).await.unwrap_err();
        assert!(
            refused.message.contains("larger than 5 bytes"),
            "{}",
            refused.message
        );
        let big = vec![0u8; 3 * 1024 * 1024];
        let data = sent(vec![chunks(&[&big])]).await;
        let refused = uploaded_file(data, 1024, PUT).await.unwrap_err();
        assert!(refused.message.contains("larger than 1024 bytes"));
    }

    #[tokio::test]
    async fn only_put_sends_a_file() {
        for sql in ["INSERT INTO t VALUES (1)", "PUT file://a.csv @s", "not sql"] {
            let data = sent(vec![chunks(&[b"x"])]).await;
            let refused = uploaded_file(data, 16, sql).await.unwrap_err();
            assert_eq!(
                refused.message, "only PUT sends a file with the statement",
                "{sql}"
            );
        }
    }

    #[tokio::test]
    async fn the_file_is_one_binary_column() {
        let schema = Schema::new(vec![Field::new("content", DataType::Int64, false)]);
        let numbers = RecordBatch::try_new(
            Arc::new(schema),
            vec![Arc::new(Int64Array::from(vec![1_i64]))],
        )
        .unwrap();
        let refused = uploaded_file(sent(vec![numbers]).await, 16, PUT)
            .await
            .unwrap_err();
        assert_eq!(refused.message, "PUT sends the file as one binary column");
    }
}
