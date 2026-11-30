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
//!   that carries the Nova fields.
//! - `DoPut` with a statement update runs statements without rows (`USE`,
//!   `ALTER SESSION`).
//! - The `CloseSession` action (Flight's session action) closes the caller's
//!   session and drops its unread results; the token stops working.
//!
//! Prepared statements, catalog listings and transactions are not served yet
//! and fail as unimplemented.

use std::pin::Pin;
use std::sync::Arc;

use arrow::datatypes::{Schema, SchemaRef};
use arrow_flight::encode::FlightDataEncoderBuilder;
use arrow_flight::error::FlightError;
use arrow_flight::flight_service_server::FlightService;
use arrow_flight::sql::server::FlightSqlService;
use arrow_flight::sql::{
    CommandStatementQuery, CommandStatementUpdate, ProstMessageExt, SqlInfo, TicketStatementQuery,
};
use arrow_flight::{
    Action, ActionType, FlightDescriptor, FlightEndpoint, FlightInfo, HandshakeRequest,
    HandshakeResponse, Ticket,
};
use base64::Engine;
use base64::prelude::BASE64_STANDARD;
use futures::{Stream, TryStreamExt, stream};
use nova_sql::plan::{Output, RowStream};
use prost::Message;
use tonic::metadata::MetadataMap;
use tonic::{Request, Response, Status, Streaming};

use crate::auth::Authenticator;
use crate::sessions::{GatewaySession, SessionFactory, Sessions};
use crate::status::{no_session, status, unauthenticated};

/// The Flight SQL service of a gateway.
#[derive(Clone)]
pub struct FlightSqlGateway {
    auth: Arc<dyn Authenticator>,
    factory: Arc<SessionFactory>,
    sessions: Arc<Sessions>,
}

impl FlightSqlGateway {
    pub fn new(
        auth: Arc<dyn Authenticator>,
        factory: Arc<SessionFactory>,
        sessions: Arc<Sessions>,
    ) -> Self {
        FlightSqlGateway {
            auth,
            factory,
            sessions,
        }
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
    fn session(&self, metadata: &MetadataMap) -> Result<Arc<GatewaySession>, Status> {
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

/// Flight's session action.
pub const CLOSE_SESSION: &str = "CloseSession";

/// Flight's `CloseSessionResult` with status `CLOSED` (field 1, value 1),
/// encoded by hand: arrow-flight does not generate the session messages.
const CLOSED: [u8; 2] = [0x08, 0x01];

type BoxStream<T> = Pin<Box<dyn Stream<Item = Result<T, Status>> + Send + 'static>>;

#[tonic::async_trait]
impl FlightSqlService for FlightSqlGateway {
    type FlightService = FlightSqlGateway;

    async fn do_handshake(
        &self,
        request: Request<Streaming<HandshakeRequest>>,
    ) -> Result<Response<BoxStream<HandshakeResponse>>, Status> {
        let (user, password) = basic_credentials(request.metadata()).ok_or_else(|| {
            Status::invalid_argument("sign in with authorization: Basic <user:password>")
        })?;
        let principal = self
            .auth
            .authenticate(&user, &password)
            .await
            .ok_or_else(unauthenticated)?;
        let session = (self.factory)(&principal);
        let token = self.sessions.open(principal, session);
        let output: BoxStream<HandshakeResponse> =
            Box::pin(stream::iter([Ok(HandshakeResponse {
                protocol_version: 0,
                payload: token.clone().into(),
            })]));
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
        let (output, query_id) = {
            let mut nova = session.nova.lock().await;
            let output = nova.execute_stream(&query.query).await;
            (output.map_err(|e| status(&e))?, nova.query_id())
        };
        let query_id = query_id.unwrap_or_default();
        let (schema, rows): (SchemaRef, RowStream) = match output {
            Output::Rows { schema, stream } => (schema, stream),
            Output::Done => (Arc::new(Schema::empty()), Box::pin(stream::empty())),
        };
        session.keep(query_id.clone(), schema.clone(), rows);
        let ticket = TicketStatementQuery {
            statement_handle: query_id.clone().into(),
        };
        let info = FlightInfo::new()
            .try_with_schema(&schema)
            .map_err(|e| Status::internal(format!("result schema: {e}")))?
            .with_endpoint(
                FlightEndpoint::new().with_ticket(Ticket::new(ticket.as_any().encode_to_vec())),
            )
            .with_descriptor(request.into_inner())
            .with_total_records(-1)
            .with_app_metadata(query_id);
        Ok(Response::new(info))
    }

    async fn do_get_statement(
        &self,
        ticket: TicketStatementQuery,
        request: Request<Ticket>,
    ) -> Result<Response<<Self as FlightService>::DoGetStream>, Status> {
        let session = self.session(request.metadata())?;
        let handle = String::from_utf8(ticket.statement_handle.to_vec())
            .map_err(|_| Status::invalid_argument("the ticket is not a Nova statement"))?;
        let (schema, rows) = session.take(&handle).ok_or_else(|| {
            Status::not_found("the result was already read, or belongs to another session")
        })?;
        let rows = rows.map_err(|e| FlightError::Tonic(Box::new(status(&e))));
        let stream = FlightDataEncoderBuilder::new()
            .with_schema(schema)
            .build(rows)
            .map_err(Status::from);
        Ok(Response::new(Box::pin(stream)))
    }

    async fn do_put_statement_update(
        &self,
        update: CommandStatementUpdate,
        request: Request<arrow_flight::sql::server::PeekableFlightDataStream>,
    ) -> Result<i64, Status> {
        let session = self.session(request.metadata())?;
        let mut nova = session.nova.lock().await;
        let batches = nova.execute(&update.query).await.map_err(|e| status(&e))?;
        // Statements without rows report no count; DML is not served yet.
        Ok(batches.iter().map(|b| b.num_rows() as i64).sum())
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
        if request.get_ref().r#type != CLOSE_SESSION {
            return Err(Status::unimplemented(format!(
                "the gateway does not serve the {} action",
                request.get_ref().r#type
            )));
        }
        let (_, token) = self.session_token(request.metadata())?;
        self.sessions.close(token);
        let output: <Self as FlightService>::DoActionStream =
            Box::pin(stream::iter([Ok(arrow_flight::Result {
                body: CLOSED.to_vec().into(),
            })]));
        Ok(Response::new(output))
    }

    async fn list_custom_actions(&self) -> Option<Vec<Result<ActionType, Status>>> {
        Some(vec![Ok(ActionType {
            r#type: CLOSE_SESSION.into(),
            description: "Close the caller's session".into(),
        })])
    }

    async fn register_sql_info(&self, _id: i32, _result: &SqlInfo) {}
}
