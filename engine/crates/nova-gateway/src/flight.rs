//! The Flight SQL endpoint (ADR-003 D2.2).
//!
//! - `Handshake` takes `authorization: Basic <user:password>`, checks it with
//!   the [`Authenticator`] and opens a session. The response carries
//!   `authorization: Bearer <token>`, which every later call sends.
//! - `GetFlightInfo` with a statement runs it in the caller's session and
//!   returns its schema, row count, query ID (as `app_metadata`) and one
//!   ticket. `DoGet` with that ticket streams the rows, once, and only to
//!   the same session.
//! - `DoPut` with a statement update runs statements without rows (`USE`,
//!   `ALTER SESSION`).
//!
//! Results wait in gateway memory between `GetFlightInfo` and `DoGet`; a
//! streaming handoff is a later step. Prepared statements, catalog listings
//! and transactions are not served yet and fail as unimplemented.

use std::pin::Pin;
use std::sync::Arc;

use arrow::datatypes::Schema;
use arrow_flight::encode::FlightDataEncoderBuilder;
use arrow_flight::error::FlightError;
use arrow_flight::flight_service_server::FlightService;
use arrow_flight::sql::server::FlightSqlService;
use arrow_flight::sql::{
    CommandStatementQuery, CommandStatementUpdate, ProstMessageExt, SqlInfo, TicketStatementQuery,
};
use arrow_flight::{
    FlightDescriptor, FlightEndpoint, FlightInfo, HandshakeRequest, HandshakeResponse, Ticket,
};
use base64::Engine;
use base64::prelude::BASE64_STANDARD;
use futures::{Stream, TryStreamExt, stream};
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

    /// The session a request's bearer token names.
    fn session(&self, metadata: &MetadataMap) -> Result<Arc<GatewaySession>, Status> {
        let token = metadata
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer "))
            .ok_or_else(no_session)?;
        self.sessions.find(token).ok_or_else(no_session)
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
        let (batches, query_id) = {
            let mut nova = session.nova.lock().await;
            let result = nova.execute(&query.query).await;
            (result.map_err(|e| status(&e))?, nova.query_id())
        };
        let query_id = query_id.unwrap_or_default();
        let schema = batches
            .first()
            .map(|b| b.schema().as_ref().clone())
            .unwrap_or_else(Schema::empty);
        let rows: usize = batches.iter().map(|b| b.num_rows()).sum();
        session.keep(query_id.clone(), batches);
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
            .with_total_records(rows as i64)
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
        let batches = session.take(&handle).ok_or_else(|| {
            Status::not_found("the result was already read, or belongs to another session")
        })?;
        let schema = batches
            .first()
            .map(|b| b.schema())
            .unwrap_or_else(|| Arc::new(Schema::empty()));
        let stream = FlightDataEncoderBuilder::new()
            .with_schema(schema)
            .build(stream::iter(batches.into_iter().map(Ok::<_, FlightError>)))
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

    async fn register_sql_info(&self, _id: i32, _result: &SqlInfo) {}
}
