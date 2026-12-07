//! The Spark Connect endpoint (M7-S0): the official PySpark client in
//! Spark Connect mode, for internal notebooks only.
//!
//! It is a protocol of the same gateway, not a second engine or sign-in:
//! every call runs in a gateway session opened by an identity assertion,
//! and every plan becomes a typed LakeSpace statement
//! ([`lakespace_spark_connect::translate`]) that runs through the LakeSpace session:
//! admission validator, the active role's row filters and masks, workload
//! pool, query record and audit, as on Flight SQL.
//!
//! - **Sign-in.** The client sends the assertion as its token
//!   (`sc://host:port/;token=<jws>;user_id=<principal>`), so each call
//!   carries `authorization: Bearer <jws>`. The first call of a Spark
//!   session (the client's `session_id`) verifies it once, which spends it
//!   (its `jti`), and opens a gateway session with the asserted principal
//!   and fixed role. Later calls of that Spark session must carry the same
//!   assertion; they are bound by its SHA-256, not verified again, until
//!   the gateway session expires or is released. Another assertion, a
//!   missing one or a `user_id` other than the principal is refused. The
//!   gateway session's ID is the server-side session ID.
//! - **RPCs.** `ExecutePlan` streams a query's schema, its rows as Arrow
//!   batches and `ResultComplete`. `AnalyzePlan` answers schema, explain
//!   (LakeSpace's plan, without policy expressions), tree string, Spark version,
//!   `isLocal` and `isStreaming`. `Config` answers the settings the client
//!   reads and refuses changes. `Interrupt` cancels the session's own
//!   operations. `ReleaseExecute` succeeds (no responses are kept), and
//!   `ReleaseSession` closes the gateway session. Reattach, artifacts,
//!   error details, session clones and status are
//!   `LAKESPACE_FEATURE_UNSUPPORTED`, as is every plan LakeSpace does not translate.
//!
//! Errors carry the gateway's `lakespace-*` metadata and the Spark error detail
//! the client raises as an exception ([`lakespace_spark_connect::error`]).

use std::collections::{HashMap, VecDeque};
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Instant;

use arrow::array::RecordBatch;
use arrow::util::display::{ArrayFormatter, FormatOptions};
use futures::{Stream, StreamExt, TryStreamExt, stream};
use lakespace_spark_connect::proto::analyze_plan_request::Analyze;
use lakespace_spark_connect::proto::analyze_plan_request::explain::ExplainMode;
use lakespace_spark_connect::proto::analyze_plan_response as analyzed;
use lakespace_spark_connect::proto::execute_plan_response::{
    ArrowBatch, ResponseType, ResultComplete,
};
use lakespace_spark_connect::proto::interrupt_request::{Interrupt, InterruptType};
use lakespace_spark_connect::proto::spark_connect_service_server::SparkConnectService;
use lakespace_spark_connect::proto::{self as sc, UserContext};
use lakespace_spark_connect::translate::{Limits, Translated};
use lakespace_spark_connect::{config, results, translate, types};
use lakespace_sql::ast::{Explain, ParsedStatement, Statement};
use lakespace_sql::error::{ErrorCode, LakeSpaceError};
use lakespace_sql::features::Phase;
use lakespace_sql::plan::{Output, RowStream};
use lakespace_sql::validate::{ValidationContext, validate};
use prost::Message;
use sha2::{Digest, Sha256};
use tonic::metadata::MetadataMap;
use tonic::{Request, Response, Status, Streaming};

use crate::audit::AuditRecord;
use crate::flight::{
    Chosen, FlightSqlGateway, Pending, active_role, held, in_pool, session_record, statement_done,
};
use crate::sessions::GatewaySession;
use crate::status::status;

/// The protocol name in audit records.
pub const PROTOCOL: &str = "spark_connect";

/// Operations a Spark session remembers for `Interrupt`; older ones are
/// forgotten (their rows have long been read or cancelled).
const KEPT_OPERATIONS: usize = 64;

/// A LakeSpace error as the client reads it.
fn spark_status(e: &LakeSpaceError) -> Status {
    lakespace_spark_connect::error::with_spark_detail(e, status(e))
}

fn unsupported(what: &str) -> Status {
    spark_status(&LakeSpaceError::new(
        ErrorCode::FeatureUnsupported,
        format!("{what} is not supported by Spark Connect on LakeSpace yet"),
    ))
}

fn refused() -> Status {
    Status::unauthenticated(
        "sign in with the token of a LakeSpace identity assertion, once per Spark session",
    )
}

/// One operation of a Spark session: its client ID, tags and LakeSpace query.
struct Operation {
    id: String,
    tags: Vec<String>,
    query_id: String,
}

/// A Spark session bound to the gateway session its assertion opened.
struct Binding {
    credential: [u8; 32],
    token: String,
    operations: VecDeque<Operation>,
}

/// The Spark Connect service of a gateway.
#[derive(Clone)]
pub struct SparkConnectGateway {
    flight: FlightSqlGateway,
    bindings: Arc<Mutex<HashMap<String, Binding>>>,
    limits: Limits,
}

type BoxStream<T> = Pin<Box<dyn Stream<Item = Result<T, Status>> + Send + 'static>>;

/// What every request names: its Spark session and client.
struct Caller<'a> {
    session_id: &'a str,
    observed: Option<&'a str>,
    user: Option<&'a UserContext>,
    client_type: Option<&'a str>,
}

impl SparkConnectGateway {
    /// Serves Spark Connect over the sessions, identity assertions, query
    /// records and counters of `flight`.
    pub fn new(flight: &FlightSqlGateway) -> Self {
        SparkConnectGateway {
            flight: flight.clone(),
            bindings: Arc::new(Mutex::new(HashMap::new())),
            limits: Limits::default(),
        }
    }

    /// The gateway session of a call: found by the Spark session's binding,
    /// or opened by verifying the call's assertion.
    fn session(
        &self,
        metadata: &MetadataMap,
        caller: &Caller<'_>,
    ) -> Result<Arc<GatewaySession>, Status> {
        lakespace_spark_connect::check_client(caller.client_type).map_err(|e| spark_status(&e))?;
        if uuid::Uuid::parse_str(caller.session_id).is_err() {
            return Err(spark_status(&LakeSpaceError::new(
                ErrorCode::SyntaxError,
                "the session ID is not a UUID",
            )));
        }
        let credential: [u8; 32] = metadata
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer "))
            .map(|t| Sha256::digest(t.as_bytes()).into())
            .ok_or_else(refused)?;
        let session = {
            let mut bindings = self.bindings.lock().map_err(|_| refused())?;
            match bindings.get(caller.session_id) {
                Some(b) if b.credential != credential => {
                    // Another token on a bound Spark session: refused
                    // without verifying (or spending) it, and audited.
                    AuditRecord {
                        event: "sign_in",
                        outcome: "refused",
                        method: Some("assertion"),
                        reason: Some("spark_session_bound"),
                        protocol: Some(PROTOCOL),
                        ..AuditRecord::default()
                    }
                    .emit();
                    return Err(refused());
                }
                Some(b) => match self.flight.sessions.find(&b.token) {
                    Some(s) => s,
                    None => {
                        bindings.remove(caller.session_id);
                        return Err(Status::failed_precondition(
                            "the Spark session has ended; start a new one",
                        ));
                    }
                },
                None => {
                    // Verified under the lock: two first calls of one
                    // session cannot both spend the assertion.
                    let assertion = metadata
                        .get("authorization")
                        .and_then(|v| v.to_str().ok())
                        .and_then(|v| v.strip_prefix("Bearer "))
                        .ok_or_else(refused)?;
                    let token = self.flight.sign_in_asserted(assertion)?;
                    let session = self.flight.sessions.find(&token).ok_or_else(refused)?;
                    let sessions = &self.flight.sessions;
                    bindings.retain(|_, b| sessions.find(&b.token).is_some());
                    bindings.insert(
                        caller.session_id.to_owned(),
                        Binding {
                            credential,
                            token,
                            operations: VecDeque::new(),
                        },
                    );
                    session
                }
            }
        };
        crate::flight::refuse_syntax_only(&session)?;
        crate::flight::refuse_metrics_only(&session)?;
        if let Some(user) = caller.user
            && !user.user_id.is_empty()
            && user.user_id != session.principal.user
        {
            return Err(Status::permission_denied(
                "the Spark user_id is not the signed-in principal",
            ));
        }
        if let Some(observed) = caller.observed
            && observed != session.id
        {
            return Err(Status::failed_precondition(
                "the server-side session changed; start a new Spark session",
            ));
        }
        Ok(session)
    }

    /// Remembers an operation of a Spark session; an ID it already has is
    /// a conflict, never a second run.
    fn begin_operation(&self, session_id: &str, operation: Operation) -> Result<(), Status> {
        let mut bindings = self.bindings.lock().map_err(|_| refused())?;
        let binding = bindings.get_mut(session_id).ok_or_else(refused)?;
        if binding.operations.iter().any(|o| o.id == operation.id) {
            return Err(spark_status(&LakeSpaceError::new(
                ErrorCode::ObjectExists,
                "this Spark session already ran an operation with this ID",
            )));
        }
        if binding.operations.len() >= KEPT_OPERATIONS {
            binding.operations.pop_front();
        }
        binding.operations.push_back(operation);
        Ok(())
    }

    /// Records the LakeSpace query of an operation that started, for
    /// `Interrupt`. An operation that failed before its rows forgets its
    /// ID: nothing ran to completion, and the client retries a retryable
    /// refusal (a full pool) with the same ID.
    fn end_operation(&self, session_id: &str, operation_id: &str, query_id: Option<&str>) {
        let Ok(mut bindings) = self.bindings.lock() else {
            return;
        };
        let Some(binding) = bindings.get_mut(session_id) else {
            return;
        };
        match query_id {
            Some(q) => {
                if let Some(op) = binding.operations.iter_mut().find(|o| o.id == operation_id) {
                    op.query_id = q.to_owned();
                }
            }
            None => binding.operations.retain(|o| o.id != operation_id),
        }
    }

    /// Translates a plan, refusing it with an audit record when LakeSpace does
    /// not serve it.
    async fn translate(
        &self,
        session: &GatewaySession,
        plan: Option<&sc::Plan>,
        operation_id: Option<&str>,
    ) -> Result<Translated, Status> {
        let started = Instant::now();
        let plan = plan.ok_or_else(|| {
            spark_status(&LakeSpaceError::new(
                ErrorCode::SyntaxError,
                "the request has no plan",
            ))
        })?;
        translate::plan(plan, self.limits).map_err(|e| {
            AuditRecord {
                code: Some(e.code.as_str()),
                sqlstate: Some(e.sqlstate()),
                duration_ms: Some(started.elapsed().as_millis() as u64),
                protocol: Some(PROTOCOL),
                operation_id,
                plan_digest: Some(&digest(plan)),
                ..session_record("statement", "refused", session, &session.principal.role)
            }
            .emit();
            spark_status(&e)
        })
    }
}

/// The SHA-256 of a plan as sent, for audit.
fn digest(plan: &sc::Plan) -> String {
    format!("{:x}", Sha256::digest(plan.encode_to_vec()))
}

fn validated(stmt: &ParsedStatement) -> Result<(), LakeSpaceError> {
    validate(
        stmt,
        &ValidationContext {
            release: Phase::V1,
            in_transaction: false,
        },
    )
}

/// Runs a translated statement in the caller's session and pool, with its
/// query record and audit; returns its LakeSpace query ID and its rows.
async fn run(
    flight: &FlightSqlGateway,
    session: &Arc<GatewaySession>,
    statement: ParsedStatement,
    translated: &Translated,
    operation_id: &str,
    plan_digest: &str,
) -> Result<(String, arrow::datatypes::SchemaRef, RowStream), Status> {
    let started = Instant::now();
    let (output, query_id, cancel, role) = {
        let mut lakespace = session.sql_session(None, "").await?;
        let role = lakespace
            .role()
            .unwrap_or(&session.principal.role)
            .to_owned();
        let mut pending = Pending::new(&flight.metrics, session, &role);
        let mut chosen = Chosen::read(&lakespace);
        let work = async {
            let output = lakespace
                .execute_statement_stream(statement, &translated.parameters)
                .await?;
            // A result Spark cannot type fails before a row is read.
            if let Output::Rows { schema, .. } = &output {
                types::spark_schema(schema)?;
            }
            Ok(output)
        };
        let output = in_pool(
            &flight.metrics,
            session,
            &flight.coordinator,
            &mut chosen,
            &role,
            work,
        )
        .await;
        pending.done();
        let query_id = chosen.id.to_string();
        statement_done(
            &flight.metrics,
            session,
            &role,
            Some(&query_id),
            started,
            output.as_ref().err(),
            None, // a Spark plan, not text: its plan_digest identifies it
        );
        // Which client operation and plan the statement was.
        AuditRecord {
            query_id: Some(&query_id),
            code: output.as_ref().err().map(|e| e.code.as_str()),
            protocol: Some(PROTOCOL),
            operation_id: Some(operation_id),
            plan_digest: Some(plan_digest),
            ..session_record(
                "spark_operation",
                if output.is_ok() { "ok" } else { "error" },
                session,
                &role,
            )
        }
        .emit();
        (output, query_id, chosen.cancel, role.clone())
    };
    let (output, admission, deadline, open) = output.map_err(|e| spark_status(&e))?;
    match output {
        Output::Rows { schema, stream } => {
            let rows = held(
                &flight.metrics,
                session,
                &query_id,
                role,
                stream,
                cancel,
                admission,
                deadline,
                open,
            );
            Ok((query_id, schema, rows))
        }
        Output::Done => {
            open.finish(crate::queries::Outcome::Succeeded);
            Ok((
                query_id,
                Arc::new(arrow::datatypes::Schema::empty()),
                Box::pin(stream::empty()),
            ))
        }
    }
}

/// The responses of an operation: schema, Arrow batches (one empty batch
/// for no rows), then `ResultComplete`. An error while rows are produced
/// ends the stream with its status; nothing follows it.
fn responses(
    session_id: String,
    server_id: String,
    operation_id: String,
    schema: arrow::datatypes::SchemaRef,
    rows: RowStream,
) -> Result<BoxStream<sc::ExecutePlanResponse>, Status> {
    let spark = types::spark_schema(&schema).map_err(|e| spark_status(&e))?;
    let wire = types::wire_schema(&schema);
    let response =
        move |kind: Option<ResponseType>, schema: Option<sc::DataType>| sc::ExecutePlanResponse {
            session_id: session_id.clone(),
            server_side_session_id: server_id.clone(),
            operation_id: operation_id.clone(),
            response_id: uuid::Uuid::new_v4().to_string(),
            response_type: kind,
            schema,
            ..Default::default()
        };
    let batch = |p: results::Payload, start: i64| {
        Some(ResponseType::ArrowBatch(ArrowBatch {
            row_count: p.rows,
            data: p.data,
            start_offset: Some(start),
            chunk_index: None,
            num_chunks_in_batch: None,
        }))
    };
    let first = response(None, Some(spark));
    struct State {
        rows: Option<RowStream>,
        sent: i64,
    }
    let body = stream::unfold(
        State {
            rows: Some(rows),
            sent: 0,
        },
        move |mut state| {
            let wire = wire.clone();
            let response = response.clone();
            async move {
                let rows = state.rows.as_mut()?;
                let out = match rows.next().await {
                    Some(Ok(b)) => (|| {
                        let b = types::wire_batch(&b, &wire)?;
                        if b.num_rows() == 0 {
                            return Ok(vec![]);
                        }
                        let mut out = vec![];
                        for p in results::payloads(&b, results::MAX_BATCH_BYTES)? {
                            let start = state.sent;
                            state.sent += p.rows;
                            out.push(response(batch(p, start), None));
                        }
                        Ok(out)
                    })()
                    .map_err(|e: LakeSpaceError| spark_status(&e)),
                    Some(Err(e)) => Err(spark_status(&e)),
                    None => {
                        state.rows = None;
                        let mut out = vec![];
                        if state.sent == 0 {
                            let empty = RecordBatch::new_empty(wire);
                            match results::payloads(&empty, results::MAX_BATCH_BYTES) {
                                Ok(ps) => {
                                    out.extend(ps.into_iter().map(|p| response(batch(p, 0), None)))
                                }
                                Err(e) => return Some((Err(spark_status(&e)), state)),
                            }
                        }
                        out.push(response(
                            Some(ResponseType::ResultComplete(ResultComplete {})),
                            None,
                        ));
                        Ok(out)
                    }
                };
                if out.is_err() {
                    state.rows = None;
                }
                Some((out, state))
            }
        },
    );
    let all = stream::iter([Ok(vec![first])])
        .chain(body)
        .map_ok(|v| stream::iter(v.into_iter().map(Ok)))
        .try_flatten();
    Ok(Box::pin(all))
}

/// The plan rows of `EXPLAIN` as one text, Spark's `== ... ==` sections.
fn explain_text(batches: &[RecordBatch]) -> Result<String, Status> {
    let options = FormatOptions::default().with_null("");
    let mut out = String::new();
    for b in batches {
        if b.num_columns() < 2 {
            continue;
        }
        let kind = ArrayFormatter::try_new(b.column(0).as_ref(), &options)
            .map_err(|e| Status::internal(format!("explain: {e}")))?;
        let plan = ArrayFormatter::try_new(b.column(1).as_ref(), &options)
            .map_err(|e| Status::internal(format!("explain: {e}")))?;
        for r in 0..b.num_rows() {
            out.push_str(&format!("== {} ==\n{}\n\n", kind.value(r), plan.value(r)));
        }
    }
    Ok(out)
}

/// `df.printSchema()`'s text for a flat schema.
fn tree_string(schema: &sc::DataType) -> String {
    use lakespace_spark_connect::proto::data_type::Kind;
    let mut out = String::from("root\n");
    if let Some(Kind::Struct(s)) = &schema.kind {
        for f in &s.fields {
            let t = match f.data_type.as_ref().and_then(|t| t.kind.as_ref()) {
                Some(Kind::Null(_)) => "void".to_owned(),
                Some(Kind::Boolean(_)) => "boolean".to_owned(),
                Some(Kind::Byte(_)) => "byte".to_owned(),
                Some(Kind::Short(_)) => "short".to_owned(),
                Some(Kind::Integer(_)) => "integer".to_owned(),
                Some(Kind::Long(_)) => "long".to_owned(),
                Some(Kind::Float(_)) => "float".to_owned(),
                Some(Kind::Double(_)) => "double".to_owned(),
                Some(Kind::Decimal(d)) => format!(
                    "decimal({},{})",
                    d.precision.unwrap_or(10),
                    d.scale.unwrap_or(0)
                ),
                Some(Kind::String(_)) => "string".to_owned(),
                Some(Kind::Binary(_)) => "binary".to_owned(),
                Some(Kind::Date(_)) => "date".to_owned(),
                Some(Kind::Timestamp(_)) => "timestamp".to_owned(),
                Some(Kind::TimestampNtz(_)) => "timestamp_ntz".to_owned(),
                _ => "unsupported".to_owned(),
            };
            out.push_str(&format!(
                " |-- {}: {} (nullable = {})\n",
                f.name, t, f.nullable
            ));
        }
    }
    out
}

#[tonic::async_trait]
impl SparkConnectService for SparkConnectGateway {
    type ExecutePlanStream = BoxStream<sc::ExecutePlanResponse>;
    type ReattachExecuteStream = BoxStream<sc::ExecutePlanResponse>;

    async fn execute_plan(
        &self,
        request: Request<sc::ExecutePlanRequest>,
    ) -> Result<Response<Self::ExecutePlanStream>, Status> {
        let (metadata, _, req) = request.into_parts();
        let session = self.session(
            &metadata,
            &Caller {
                session_id: &req.session_id,
                observed: req.client_observed_server_side_session_id.as_deref(),
                user: req.user_context.as_ref(),
                client_type: req.client_type.as_deref(),
            },
        )?;
        let operation_id = match &req.operation_id {
            Some(id) if uuid::Uuid::parse_str(id).is_ok() => id.clone(),
            Some(_) => {
                return Err(spark_status(&LakeSpaceError::new(
                    ErrorCode::SyntaxError,
                    "the operation ID is not a UUID",
                )));
            }
            None => uuid::Uuid::new_v4().to_string(),
        };
        let plan_digest = req.plan.as_ref().map(digest).unwrap_or_default();
        let translated = self
            .translate(&session, req.plan.as_ref(), Some(&operation_id))
            .await?;
        // The statement is run once per operation ID.
        self.begin_operation(
            &req.session_id,
            Operation {
                id: operation_id.clone(),
                tags: req.tags.clone(),
                // Set once the statement has started.
                query_id: String::new(),
            },
        )?;
        let ran = run(
            &self.flight,
            &session,
            translated.statement.clone(),
            &translated,
            &operation_id,
            &plan_digest,
        )
        .await;
        self.end_operation(
            &req.session_id,
            &operation_id,
            ran.as_ref().ok().map(|(query_id, ..)| query_id.as_str()),
        );
        let (_, schema, rows) = ran?;
        let stream = responses(
            req.session_id.clone(),
            session.id.clone(),
            operation_id,
            schema,
            rows,
        )?;
        Ok(Response::new(stream))
    }

    async fn analyze_plan(
        &self,
        request: Request<sc::AnalyzePlanRequest>,
    ) -> Result<Response<sc::AnalyzePlanResponse>, Status> {
        let (metadata, _, req) = request.into_parts();
        let session = self.session(
            &metadata,
            &Caller {
                session_id: &req.session_id,
                observed: req.client_observed_server_side_session_id.as_deref(),
                user: req.user_context.as_ref(),
                client_type: req.client_type.as_deref(),
            },
        )?;
        let result = match &req.analyze {
            Some(Analyze::Schema(s)) => {
                let schema = self.schema(&session, s.plan.as_ref()).await?;
                analyzed::Result::Schema(analyzed::Schema {
                    schema: Some(schema),
                })
            }
            Some(Analyze::TreeString(t)) => {
                let schema = self.schema(&session, t.plan.as_ref()).await?;
                analyzed::Result::TreeString(analyzed::TreeString {
                    tree_string: tree_string(&schema),
                })
            }
            Some(Analyze::Explain(e)) => {
                match ExplainMode::try_from(e.explain_mode) {
                    Ok(ExplainMode::Unspecified | ExplainMode::Simple) => {}
                    _ => return Err(unsupported("this explain mode")),
                }
                let text = self.explain(&session, e.plan.as_ref()).await?;
                analyzed::Result::Explain(analyzed::Explain {
                    explain_string: text,
                })
            }
            Some(Analyze::IsLocal(l)) => {
                self.translate(&session, l.plan.as_ref(), None).await?;
                analyzed::Result::IsLocal(analyzed::IsLocal { is_local: false })
            }
            Some(Analyze::IsStreaming(s)) => {
                self.translate(&session, s.plan.as_ref(), None).await?;
                analyzed::Result::IsStreaming(analyzed::IsStreaming {
                    is_streaming: false,
                })
            }
            Some(Analyze::SparkVersion(_)) => {
                analyzed::Result::SparkVersion(analyzed::SparkVersion {
                    version: lakespace_spark_connect::SPARK_VERSION.to_owned(),
                })
            }
            Some(_) => return Err(unsupported("this analysis")),
            None => {
                return Err(spark_status(&LakeSpaceError::new(
                    ErrorCode::SyntaxError,
                    "the request asks for no analysis",
                )));
            }
        };
        Ok(Response::new(sc::AnalyzePlanResponse {
            session_id: req.session_id,
            server_side_session_id: session.id.clone(),
            result: Some(result),
        }))
    }

    async fn config(
        &self,
        request: Request<sc::ConfigRequest>,
    ) -> Result<Response<sc::ConfigResponse>, Status> {
        let (metadata, _, req) = request.into_parts();
        let session = self.session(
            &metadata,
            &Caller {
                session_id: &req.session_id,
                observed: req.client_observed_server_side_session_id.as_deref(),
                user: req.user_context.as_ref(),
                client_type: req.client_type.as_deref(),
            },
        )?;
        let operation = req.operation.unwrap_or_default();
        let zone = session.lakespace.lock().await.display_time_zone();
        let pairs = config::answer(&operation, &zone).map_err(|e| spark_status(&e))?;
        Ok(Response::new(sc::ConfigResponse {
            session_id: req.session_id,
            server_side_session_id: session.id.clone(),
            pairs,
            warnings: vec![],
        }))
    }

    async fn add_artifacts(
        &self,
        _request: Request<Streaming<sc::AddArtifactsRequest>>,
    ) -> Result<Response<sc::AddArtifactsResponse>, Status> {
        Err(unsupported("uploading artifacts"))
    }

    async fn artifact_status(
        &self,
        request: Request<sc::ArtifactStatusesRequest>,
    ) -> Result<Response<sc::ArtifactStatusesResponse>, Status> {
        let (metadata, _, req) = request.into_parts();
        self.session(
            &metadata,
            &Caller {
                session_id: &req.session_id,
                observed: req.client_observed_server_side_session_id.as_deref(),
                user: req.user_context.as_ref(),
                client_type: req.client_type.as_deref(),
            },
        )?;
        Err(unsupported("artifacts"))
    }

    async fn interrupt(
        &self,
        request: Request<sc::InterruptRequest>,
    ) -> Result<Response<sc::InterruptResponse>, Status> {
        let (metadata, _, req) = request.into_parts();
        let session = self.session(
            &metadata,
            &Caller {
                session_id: &req.session_id,
                observed: req.client_observed_server_side_session_id.as_deref(),
                user: req.user_context.as_ref(),
                client_type: req.client_type.as_deref(),
            },
        )?;
        let kind =
            InterruptType::try_from(req.interrupt_type).unwrap_or(InterruptType::Unspecified);
        let targets: Vec<(String, String)> = {
            let bindings = self.bindings.lock().map_err(|_| refused())?;
            let binding = bindings.get(&req.session_id).ok_or_else(refused)?;
            binding
                .operations
                .iter()
                .filter(|o| match (kind, &req.interrupt) {
                    (InterruptType::All, _) => true,
                    (InterruptType::Tag, Some(Interrupt::OperationTag(t))) => o.tags.contains(t),
                    (InterruptType::OperationId, Some(Interrupt::OperationId(id))) => &o.id == id,
                    _ => false,
                })
                .map(|o| (o.id.clone(), o.query_id.clone()))
                .collect()
        };
        if kind == InterruptType::Unspecified {
            return Err(spark_status(&LakeSpaceError::new(
                ErrorCode::SyntaxError,
                "the interrupt names no operations",
            )));
        }
        let interrupted_ids = targets
            .into_iter()
            .filter(|(_, query_id)| session.cancel(query_id, crate::cancel::CLIENT))
            .map(|(id, _)| id)
            .collect();
        Ok(Response::new(sc::InterruptResponse {
            session_id: req.session_id,
            server_side_session_id: session.id.clone(),
            interrupted_ids,
        }))
    }

    async fn reattach_execute(
        &self,
        request: Request<sc::ReattachExecuteRequest>,
    ) -> Result<Response<Self::ReattachExecuteStream>, Status> {
        let (metadata, _, req) = request.into_parts();
        self.session(
            &metadata,
            &Caller {
                session_id: &req.session_id,
                observed: req.client_observed_server_side_session_id.as_deref(),
                user: req.user_context.as_ref(),
                client_type: req.client_type.as_deref(),
            },
        )?;
        Err(unsupported("reattaching to an operation"))
    }

    async fn release_execute(
        &self,
        request: Request<sc::ReleaseExecuteRequest>,
    ) -> Result<Response<sc::ReleaseExecuteResponse>, Status> {
        let (metadata, _, req) = request.into_parts();
        let session = self.session(
            &metadata,
            &Caller {
                session_id: &req.session_id,
                observed: req.client_observed_server_side_session_id.as_deref(),
                user: req.user_context.as_ref(),
                client_type: req.client_type.as_deref(),
            },
        )?;
        // Responses are streamed once and never kept, so there is nothing
        // to release.
        Ok(Response::new(sc::ReleaseExecuteResponse {
            session_id: req.session_id,
            server_side_session_id: session.id.clone(),
            operation_id: Some(req.operation_id),
        }))
    }

    async fn release_session(
        &self,
        request: Request<sc::ReleaseSessionRequest>,
    ) -> Result<Response<sc::ReleaseSessionResponse>, Status> {
        let (metadata, _, req) = request.into_parts();
        let session = self.session(
            &metadata,
            &Caller {
                session_id: &req.session_id,
                observed: None,
                user: req.user_context.as_ref(),
                client_type: req.client_type.as_deref(),
            },
        )?;
        let binding = self
            .bindings
            .lock()
            .map_err(|_| refused())?
            .remove(&req.session_id);
        if let Some(b) = binding
            && let Some(closed) = self.flight.sessions.close(&b.token)
        {
            let role = active_role(&closed).await;
            AuditRecord {
                protocol: Some(PROTOCOL),
                ..session_record("session_closed", "ok", &closed, &role)
            }
            .emit();
        }
        Ok(Response::new(sc::ReleaseSessionResponse {
            session_id: req.session_id,
            server_side_session_id: session.id.clone(),
        }))
    }

    async fn fetch_error_details(
        &self,
        _request: Request<sc::FetchErrorDetailsRequest>,
    ) -> Result<Response<sc::FetchErrorDetailsResponse>, Status> {
        Err(unsupported("error details"))
    }

    async fn clone_session(
        &self,
        _request: Request<sc::CloneSessionRequest>,
    ) -> Result<Response<sc::CloneSessionResponse>, Status> {
        Err(unsupported("cloning a session"))
    }

    async fn get_status(
        &self,
        _request: Request<sc::GetStatusRequest>,
    ) -> Result<Response<sc::GetStatusResponse>, Status> {
        Err(unsupported("operation status"))
    }
}

impl SparkConnectGateway {
    /// The Spark schema of a plan's result under the caller's role, planned
    /// but not run.
    async fn schema(
        &self,
        session: &Arc<GatewaySession>,
        plan: Option<&sc::Plan>,
    ) -> Result<sc::DataType, Status> {
        let translated = self.translate(session, plan, None).await?;
        let lakespace = session.sql_session(None, "").await?;
        validated(&translated.statement).map_err(|e| spark_status(&e))?;
        let logical = lakespace
            .plan_with(&translated.statement, &translated.parameters)
            .await
            .map_err(|e| spark_status(&e))?;
        types::spark_schema(logical.schema().as_arrow()).map_err(|e| spark_status(&e))
    }

    /// LakeSpace's `EXPLAIN` of a plan: run as a statement, recorded and
    /// audited, with policy expressions left out.
    async fn explain(
        &self,
        session: &Arc<GatewaySession>,
        plan: Option<&sc::Plan>,
    ) -> Result<String, Status> {
        let plan_digest = plan.map(digest).unwrap_or_default();
        let translated = self.translate(session, plan, None).await?;
        let Statement::Query(query) = translated.statement.statement.clone() else {
            return Err(unsupported("explaining this plan"));
        };
        let statement = ParsedStatement {
            statement: Statement::Explain(Box::new(Explain {
                mode: None,
                analyze: false,
                statement: Statement::Query(query),
            })),
            ..translated.statement.clone()
        };
        let operation_id = uuid::Uuid::new_v4().to_string();
        let (_, _, rows) = run(
            &self.flight,
            session,
            statement,
            &translated,
            &operation_id,
            &plan_digest,
        )
        .await?;
        let batches: Vec<RecordBatch> = rows.try_collect().await.map_err(|e| spark_status(&e))?;
        explain_text(&batches)
    }
}
