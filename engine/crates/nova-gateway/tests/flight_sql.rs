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
