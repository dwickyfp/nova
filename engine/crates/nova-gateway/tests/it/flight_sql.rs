//! The Flight SQL endpoint end to end: a tonic server on a loopback port and
//! arrow-flight's Flight SQL client.

use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use arrow::array::{Int32Array, RecordBatch};
use arrow::datatypes::{DataType, Field, Schema};
use arrow::util::display::{ArrayFormatter, FormatOptions};
use arrow_flight::flight_service_client::FlightServiceClient;
use arrow_flight::flight_service_server::FlightServiceServer;
use arrow_flight::sql::client::FlightSqlServiceClient;
use arrow_flight::sql::{CommandStatementQuery, ProstMessageExt};
use arrow_flight::{FlightDescriptor, FlightInfo, Ticket};
use async_trait::async_trait;
use datafusion::datasource::MemTable;
use futures::TryStreamExt;
use nova_gateway::{Authenticator, FlightSqlGateway, Principal, Sessions};
use nova_sql::ErrorCode;
use nova_sql::plan::NovaSession;
use prost::Message;
use tonic::transport::Channel;
use tonic::{Code, Request};

/// alice (role analyst) and bob (role reader).
struct Users;

#[async_trait]
impl Authenticator for Users {
    async fn authenticate(&self, user: &str, password: &str) -> Option<Principal> {
        let role = match (user, password) {
            ("alice", "alice-pw") => "analyst",
            ("bob", "bob-pw") => "reader",
            _ => return None,
        };
        Some(Principal {
            user: user.into(),
            role: role.into(),
        })
    }
}

/// A session with `t(v)` = 1, 2, 3.
fn factory(_: &Principal) -> NovaSession {
    let s = NovaSession::new();
    let schema = Arc::new(Schema::new(vec![Field::new("v", DataType::Int32, true)]));
    let batch = RecordBatch::try_new(
        schema.clone(),
        vec![Arc::new(Int32Array::from(vec![1, 2, 3]))],
    )
    .unwrap();
    s.context()
        .register_table(
            "t",
            Arc::new(MemTable::try_new(schema, vec![vec![batch]]).unwrap()),
        )
        .unwrap();
    s
}

/// Runs a test body with a gateway on a loopback port. Unoptimized
/// DataFusion builds need more stack than a test thread has.
fn with_gateway<F, Fut>(body: F)
where
    F: FnOnce(Channel) -> Fut + Send + 'static,
    Fut: Future<Output = ()>,
{
    std::thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            rt.block_on(async move {
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                let addr = listener.local_addr().unwrap();
                let gateway = FlightSqlGateway::new(
                    Arc::new(Users),
                    Arc::new(factory),
                    Arc::new(Sessions::new(Duration::from_secs(60))),
                );
                tokio::spawn(
                    tonic::transport::Server::builder()
                        .add_service(FlightServiceServer::new(gateway))
                        .serve_with_incoming(tokio_stream::wrappers::TcpListenerStream::new(
                            listener,
                        )),
                );
                let channel = Channel::from_shared(format!("http://{addr}"))
                    .unwrap()
                    .connect()
                    .await
                    .unwrap();
                body(channel).await;
            });
        })
        .unwrap()
        .join()
        .unwrap();
}

async fn signed_in(
    channel: &Channel,
    user: &str,
    password: &str,
) -> FlightSqlServiceClient<Channel> {
    let mut c = FlightSqlServiceClient::new(channel.clone());
    c.handshake(user, password).await.unwrap();
    c
}

fn rows(batches: &[RecordBatch]) -> Vec<String> {
    let options = FormatOptions::default().with_null("NULL");
    let mut out = vec![];
    for b in batches {
        let fmts: Vec<_> = b
            .columns()
            .iter()
            .map(|c| ArrayFormatter::try_new(c.as_ref(), &options).unwrap())
            .collect();
        for r in 0..b.num_rows() {
            out.push(
                fmts.iter()
                    .map(|f| f.value(r).to_string())
                    .collect::<Vec<_>>()
                    .join("|"),
            );
        }
    }
    out
}

async fn read(c: &mut FlightSqlServiceClient<Channel>, info: &FlightInfo) -> Vec<RecordBatch> {
    let ticket = info.endpoint[0].ticket.clone().unwrap();
    c.do_get(ticket).await.unwrap().try_collect().await.unwrap()
}

async fn query(c: &mut FlightSqlServiceClient<Channel>, sql: &str) -> Vec<String> {
    let info = c.execute(sql.into(), None).await.unwrap();
    rows(&read(c, &info).await)
}

/// A raw `GetFlightInfo` for a statement, with an optional bearer token, so
/// the status and its metadata can be read.
async fn raw_info(
    channel: &Channel,
    token: Option<&str>,
    sql: &str,
) -> Result<FlightInfo, tonic::Status> {
    let cmd = CommandStatementQuery {
        query: sql.into(),
        transaction_id: None,
    };
    let mut request = Request::new(FlightDescriptor::new_cmd(cmd.as_any().encode_to_vec()));
    if let Some(t) = token {
        request
            .metadata_mut()
            .insert("authorization", format!("Bearer {t}").parse().unwrap());
    }
    FlightServiceClient::new(channel.clone())
        .get_flight_info(request)
        .await
        .map(|r| r.into_inner())
}

#[test]
fn sign_in_and_query_as_the_principal() {
    with_gateway(|channel| async move {
        let mut c = signed_in(&channel, "alice", "alice-pw").await;
        let info = c
            .execute(
                "select current_user(), current_role(), sum(v)::int from t".into(),
                None,
            )
            .await
            .unwrap();
        // Rows are produced as they are read, so the count is unknown.
        assert_eq!(info.total_records, -1);
        // The query ID travels with the result.
        let query_id = String::from_utf8(info.app_metadata.to_vec()).unwrap();
        assert_eq!(query_id.len(), 36);
        assert_eq!(rows(&read(&mut c, &info).await), ["alice|analyst|6"]);
    });
}

#[test]
fn failed_sign_in_says_nothing_about_why() {
    with_gateway(|channel| async move {
        for (user, password) in [("alice", "wrong"), ("nobody", "alice-pw")] {
            let mut c = FlightSqlServiceClient::new(channel.clone());
            let e = c.handshake(user, password).await.unwrap_err().to_string();
            assert!(e.contains("invalid user name or password"), "{e}");
            assert!(!e.contains(password), "{e}");
            assert!(c.token().is_none());
        }
    });
}

/// The sign-in handshake answers only after the client's message and ends
/// only after the client closes its side. A server that ended the call first
/// left pyarrow's client waiting out its deadline (apache/arrow#54685).
#[test]
fn the_handshake_waits_for_the_client() {
    use arrow_flight::HandshakeRequest;
    use base64::Engine;
    use base64::prelude::BASE64_STANDARD;

    with_gateway(|channel| async move {
        let (send, requests) = tokio::sync::mpsc::channel(1);
        let mut request = Request::new(tokio_stream::wrappers::ReceiverStream::new(requests));
        let basic = format!("Basic {}", BASE64_STANDARD.encode("alice:alice-pw"));
        request
            .metadata_mut()
            .insert("authorization", basic.parse().unwrap());
        let mut client = FlightServiceClient::new(channel.clone());
        let call = tokio::spawn(async move { client.handshake(request).await });

        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(!call.is_finished(), "answered before the client wrote");
        send.send(HandshakeRequest::default()).await.unwrap();
        let mut replies = call.await.unwrap().unwrap().into_inner();
        let token = replies.message().await.unwrap().unwrap().payload;
        assert!(!token.is_empty());

        let open = tokio::time::timeout(Duration::from_millis(300), replies.message()).await;
        assert!(open.is_err(), "ended before the client closed its side");
        drop(send);
        assert!(replies.message().await.unwrap().is_none());
    });
}

/// Credentials are checked before the gateway waits for the client's
/// message: a refused sign-in does not hold the call open.
#[test]
fn a_refused_handshake_does_not_wait_for_the_client() {
    use arrow_flight::HandshakeRequest;
    use base64::Engine;
    use base64::prelude::BASE64_STANDARD;

    with_gateway(|channel| async move {
        for authorization in [
            Some(format!(
                "Basic {}",
                BASE64_STANDARD.encode("alice:wrong-pw")
            )),
            None,
        ] {
            // The client never writes and never closes its side.
            let (_send, requests) = tokio::sync::mpsc::channel::<HandshakeRequest>(1);
            let mut request = Request::new(tokio_stream::wrappers::ReceiverStream::new(requests));
            if let Some(a) = &authorization {
                request
                    .metadata_mut()
                    .insert("authorization", a.parse().unwrap());
            }
            let mut client = FlightServiceClient::new(channel.clone());
            let refused = tokio::time::timeout(Duration::from_secs(2), async {
                match client.handshake(request).await {
                    Ok(replies) => replies.into_inner().message().await.map(|_| ()),
                    Err(e) => Err(e),
                }
            })
            .await
            .expect("refused promptly")
            .unwrap_err();
            let expected = if authorization.is_some() {
                Code::Unauthenticated
            } else {
                Code::InvalidArgument
            };
            assert_eq!(refused.code(), expected, "{refused}");
        }
    });
}

#[test]
fn every_call_needs_a_live_session() {
    with_gateway(|channel| async move {
        for token in [None, Some("not-a-token")] {
            let e = raw_info(&channel, token, "select 1").await.unwrap_err();
            assert_eq!(e.code(), Code::Unauthenticated);
        }
    });
}

#[test]
fn sessions_keep_their_own_state() {
    with_gateway(|channel| async move {
        let mut alice = signed_in(&channel, "alice", "alice-pw").await;
        let mut bob = signed_in(&channel, "bob", "bob-pw").await;
        alice
            .execute_update("alter session set timezone = 'Asia/Jakarta'".into(), None)
            .await
            .unwrap();
        let instant = "select timestamptz '2024-07-01 12:00:00+00:00'";
        assert_eq!(
            query(&mut alice, instant).await,
            ["2024-07-01T19:00:00+07:00"]
        );
        assert_eq!(query(&mut bob, instant).await, ["2024-07-01T12:00:00Z"]);
        assert_eq!(query(&mut bob, "select current_role()").await, ["reader"]);
    });
}

#[test]
fn an_empty_result_has_its_schema() {
    with_gateway(|channel| async move {
        let mut c = signed_in(&channel, "alice", "alice-pw").await;
        let info = c
            .execute("select v from t where v > 10".into(), None)
            .await
            .unwrap();
        let schema = info.clone().try_decode_schema().unwrap();
        assert_eq!(schema.field(0).name(), "v");
        assert!(rows(&read(&mut c, &info).await).is_empty());
    });
}

#[test]
fn a_result_is_read_once_by_its_own_session() {
    with_gateway(|channel| async move {
        let mut alice = signed_in(&channel, "alice", "alice-pw").await;
        let mut bob = signed_in(&channel, "bob", "bob-pw").await;
        let info = alice.execute("select v from t".into(), None).await.unwrap();
        let ticket: Ticket = info.endpoint[0].ticket.clone().unwrap();
        let e = bob.do_get(ticket.clone()).await.err().unwrap().to_string();
        assert!(e.contains("another session"), "{e}");
        assert_eq!(rows(&read(&mut alice, &info).await), ["1", "2", "3"]);
        assert!(alice.do_get(ticket).await.is_err());
    });
}

/// NSQL-ERR-004 (Flight SQL half): a Nova error keeps its code, SQLSTATE,
/// position, query ID and retry class in the status metadata.
#[test]
fn errors_carry_nova_fields() {
    with_gateway(|channel| async move {
        let c = signed_in(&channel, "alice", "alice-pw").await;
        let token = c.token().unwrap().clone();
        for (sql, code, grpc) in [
            (
                "select from where",
                ErrorCode::SyntaxError,
                Code::InvalidArgument,
            ),
            (
                "select v from nope",
                ErrorCode::ObjectNotFound,
                Code::NotFound,
            ),
            (
                "select '1' + 1",
                ErrorCode::TypeMismatch,
                Code::InvalidArgument,
            ),
        ] {
            let e = raw_info(&channel, Some(&token), sql).await.unwrap_err();
            assert_eq!(e.code(), grpc, "{sql}");
            let m = e.metadata();
            let get = |k: &str| {
                m.get(k)
                    .unwrap_or_else(|| panic!("{sql}: no {k}"))
                    .to_str()
                    .unwrap()
                    .to_owned()
            };
            assert_eq!(get("nova-code"), code.as_str(), "{sql}");
            assert_eq!(get("nova-sqlstate"), code.sqlstate(), "{sql}");
            assert_eq!(get("nova-query-id").len(), 36, "{sql}");
            assert_eq!(get("nova-retryable"), code.retry().as_str(), "{sql}");
            get("nova-line");
            get("nova-column");
        }
    });
}

/// Rows run when they are read: planning succeeds, the division by zero in
/// the rows ends the `DoGet` stream, and its status carries the Nova fields.
#[test]
fn an_error_while_rows_run_ends_the_stream_with_nova_fields() {
    with_gateway(|channel| async move {
        let mut c = signed_in(&channel, "alice", "alice-pw").await;
        let info = c
            .execute("select 1 / (v - v) from t".into(), None)
            .await
            .unwrap();
        let query_id = String::from_utf8(info.app_metadata.to_vec()).unwrap();
        let ticket = info.endpoint[0].ticket.clone().unwrap();
        let result: Result<Vec<RecordBatch>, _> = match c.do_get(ticket).await {
            Ok(stream) => stream.try_collect().await,
            Err(e) => Err(e),
        };
        let e = result.unwrap_err();
        let arrow_flight::error::FlightError::Tonic(status) = e else {
            panic!("{e:?}");
        };
        let m = status.metadata();
        assert_eq!(
            m.get("nova-code").unwrap().to_str().unwrap(),
            ErrorCode::DivisionByZero.as_str()
        );
        assert_eq!(m.get("nova-query-id").unwrap().to_str().unwrap(), query_id);
        assert!(m.get("nova-line").is_some());
    });
}

/// A result of many batches arrives as many batches, and in full.
#[test]
fn a_large_result_streams_in_batches() {
    with_gateway(|channel| async move {
        let mut c = signed_in(&channel, "alice", "alice-pw").await;
        // 3^10 rows.
        let sql = "select a.v from t a, t b, t c, t d, t e, t f, t g, t h, t i, t j";
        let info = c.execute(sql.into(), None).await.unwrap();
        let batches = read(&mut c, &info).await;
        assert!(batches.len() > 1, "{}", batches.len());
        let total: usize = batches.iter().map(|b| b.num_rows()).sum();
        assert_eq!(total, 59049);
    });
}

/// Closing a session ends its token and drops its unread results.
#[test]
fn close_session_ends_the_token() {
    with_gateway(|channel| async move {
        let mut c = signed_in(&channel, "alice", "alice-pw").await;
        let token = c.token().unwrap().clone();
        let info = c.execute("select v from t".into(), None).await.unwrap();
        let mut request = Request::new(arrow_flight::Action::new(
            nova_gateway::flight::CLOSE_SESSION,
            "",
        ));
        request
            .metadata_mut()
            .insert("authorization", format!("Bearer {token}").parse().unwrap());
        let results: Vec<arrow_flight::Result> = FlightServiceClient::new(channel.clone())
            .do_action(request)
            .await
            .unwrap()
            .into_inner()
            .try_collect()
            .await
            .unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].body.as_ref(), [0x08, 0x01]);
        let e = raw_info(&channel, Some(&token), "select 1")
            .await
            .unwrap_err();
        assert_eq!(e.code(), Code::Unauthenticated);
        let ticket = info.endpoint[0].ticket.clone().unwrap();
        assert!(c.do_get(ticket).await.is_err());
    });
}

fn one_row(name: &str, values: Arc<dyn arrow::array::Array>) -> RecordBatch {
    RecordBatch::try_new(
        Arc::new(Schema::new(vec![Field::new(
            name,
            values.data_type().clone(),
            true,
        )])),
        vec![values],
    )
    .unwrap()
}

/// NSQL-LEX-008 (Flight SQL half): a prepared statement describes its result
/// and parameters, binds values as values, and runs again with new ones.
#[test]
fn prepared_statements_bind_values() {
    with_gateway(|channel| async move {
        let mut c = signed_in(&channel, "alice", "alice-pw").await;
        let mut ps = c
            .prepare("select v from t where v >= ? order by v".into(), None)
            .await
            .unwrap();
        assert_eq!(ps.dataset_schema().unwrap().field(0).name(), "v");
        let params = ps.parameter_schema().unwrap();
        assert_eq!(params.field(0).name(), "$1");
        assert_eq!(params.field(0).data_type(), &DataType::Int32);

        ps.set_parameters(one_row("$1", Arc::new(Int32Array::from(vec![2]))))
            .unwrap();
        let info = ps.execute().await.unwrap();
        assert_eq!(rows(&read(&mut c, &info).await), ["2", "3"]);
        ps.set_parameters(one_row("$1", Arc::new(Int32Array::from(vec![3]))))
            .unwrap();
        let info = ps.execute().await.unwrap();
        assert_eq!(rows(&read(&mut c, &info).await), ["3"]);

        // A text value is compared as text, never run as SQL.
        let mut ps = c
            .prepare(
                "select count(*) from t where cast(v as varchar) = ?".into(),
                None,
            )
            .await
            .unwrap();
        ps.set_parameters(one_row(
            "$1",
            Arc::new(arrow::array::StringArray::from(vec!["1' or '1'='1"])),
        ))
        .unwrap();
        let info = ps.execute().await.unwrap();
        assert_eq!(rows(&read(&mut c, &info).await), ["0"]);
        ps.close().await.unwrap();
    });
}

/// Creates a prepared statement over the raw protocol; returns its handle.
async fn raw_prepare(channel: &Channel, token: &str, sql: &str) -> prost::bytes::Bytes {
    let cmd = arrow_flight::sql::ActionCreatePreparedStatementRequest {
        query: sql.into(),
        transaction_id: None,
    };
    let mut request = Request::new(arrow_flight::Action::new(
        "CreatePreparedStatement",
        cmd.as_any().encode_to_vec(),
    ));
    request
        .metadata_mut()
        .insert("authorization", format!("Bearer {token}").parse().unwrap());
    let results: Vec<arrow_flight::Result> = FlightServiceClient::new(channel.clone())
        .do_action(request)
        .await
        .unwrap()
        .into_inner()
        .try_collect()
        .await
        .unwrap();
    let any = arrow_flight::sql::Any::decode(results[0].body.clone()).unwrap();
    any.unpack::<arrow_flight::sql::ActionCreatePreparedStatementResult>()
        .unwrap()
        .unwrap()
        .prepared_statement_handle
}

/// Runs a prepared statement over the raw protocol.
async fn raw_run(
    channel: &Channel,
    token: &str,
    handle: prost::bytes::Bytes,
) -> Result<FlightInfo, tonic::Status> {
    let cmd = arrow_flight::sql::CommandPreparedStatementQuery {
        prepared_statement_handle: handle,
    };
    let mut request = Request::new(FlightDescriptor::new_cmd(cmd.as_any().encode_to_vec()));
    request
        .metadata_mut()
        .insert("authorization", format!("Bearer {token}").parse().unwrap());
    FlightServiceClient::new(channel.clone())
        .get_flight_info(request)
        .await
        .map(|r| r.into_inner())
}

/// A prepared statement belongs to its session and ends when it is closed.
#[test]
fn prepared_statements_are_per_session() {
    with_gateway(|channel| async move {
        let alice = signed_in(&channel, "alice", "alice-pw").await;
        let alice_token = alice.token().unwrap().clone();
        let bob = signed_in(&channel, "bob", "bob-pw").await;
        let bob_token = bob.token().unwrap().clone();
        let handle = raw_prepare(&channel, &alice_token, "select current_role()").await;
        assert!(
            raw_run(&channel, &alice_token, handle.clone())
                .await
                .is_ok()
        );
        let e = raw_run(&channel, &bob_token, handle.clone())
            .await
            .unwrap_err();
        assert_eq!(e.code(), Code::NotFound);

        let cmd = arrow_flight::sql::ActionClosePreparedStatementRequest {
            prepared_statement_handle: handle.clone(),
        };
        let mut request = Request::new(arrow_flight::Action::new(
            "ClosePreparedStatement",
            cmd.as_any().encode_to_vec(),
        ));
        request.metadata_mut().insert(
            "authorization",
            format!("Bearer {alice_token}").parse().unwrap(),
        );
        FlightServiceClient::new(channel.clone())
            .do_action(request)
            .await
            .unwrap();
        let e = raw_run(&channel, &alice_token, handle).await.unwrap_err();
        assert_eq!(e.code(), Code::NotFound);
    });
}

/// A prepared statement without rows runs as an update.
#[test]
fn a_prepared_session_statement_runs_as_an_update() {
    with_gateway(|channel| async move {
        let mut c = signed_in(&channel, "alice", "alice-pw").await;
        let mut ps = c
            .prepare("alter session set timezone = 'Asia/Jakarta'".into(), None)
            .await
            .unwrap();
        assert!(ps.parameter_schema().unwrap().fields().is_empty());
        ps.execute_update().await.unwrap();
        assert_eq!(
            query(&mut c, "select timestamptz '2024-07-01 12:00:00+00:00'").await,
            ["2024-07-01T19:00:00+07:00"]
        );
    });
}
