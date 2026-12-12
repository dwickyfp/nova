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
use arrow_flight::sql::{
    ActionCancelQueryRequest, ActionCancelQueryResult, CommandStatementQuery, ProstMessageExt,
};
use arrow_flight::{
    CancelFlightInfoRequest, CancelFlightInfoResult, CancelStatus, FlightDescriptor, FlightInfo,
    Ticket,
};
use async_trait::async_trait;
use datafusion::datasource::MemTable;
use datafusion::execution::session_state::SessionStateBuilder;
use futures::TryStreamExt;
use lakespace_gateway::config::PoolConfig;
use lakespace_gateway::coordinator::Coordinator;
use lakespace_gateway::pools::{Pools, builtin_default};
use lakespace_gateway::{Authenticator, FlightSqlGateway, Principal, Sessions};
use lakespace_sql::ErrorCode;
use lakespace_sql::plan::LakeSpaceSession;
use prost::Message;
use tonic::transport::Channel;
use tonic::{Code, Request};

/// alice (role analyst) and bob (role reader).
pub(crate) struct Users;

#[async_trait]
impl Authenticator for Users {
    async fn authenticate(&self, user: &str, password: &str) -> Option<Principal> {
        let role = match (user, password) {
            ("alice", "alice-pw") => "analyst",
            ("bob", "bob-pw") => "reader",
            ("root", "root-pw") => "accountadmin",
            _ => return None,
        };
        Some(Principal {
            user: user.into(),
            role: role.into(),
        })
    }
}

/// A session with `t(v)` = 1, 2, 3.
pub(crate) fn factory(_: &Principal) -> LakeSpaceSession {
    let s = LakeSpaceSession::new();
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
    with_gateway_on(
        Arc::new(Sessions::new(Duration::from_secs(60))),
        factory,
        body,
    )
}

/// [`with_gateway`] with the given sessions, e.g. in workload pools.
fn with_gateway_on<F, Fut>(
    sessions: Arc<Sessions>,
    factory: fn(&Principal) -> LakeSpaceSession,
    body: F,
) where
    F: FnOnce(Channel) -> Fut + Send + 'static,
    Fut: Future<Output = ()>,
{
    on_large_stack(move || async move {
        body(serve(sessions, factory, Coordinator::without_records()).await).await
    })
}

/// Runs `body` on a current-thread runtime on a thread with enough stack
/// for unoptimized DataFusion builds.
pub(crate) fn on_large_stack<F, Fut>(body: F)
where
    F: FnOnce() -> Fut + Send + 'static,
    Fut: Future<Output = ()>,
{
    std::thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(move || {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(body());
        })
        .unwrap()
        .join()
        .unwrap();
}

/// A gateway on a loopback port, recording through `coordinator`, and a
/// channel to it.
pub(crate) async fn serve(
    sessions: Arc<Sessions>,
    factory: fn(&Principal) -> LakeSpaceSession,
    coordinator: Arc<Coordinator>,
) -> Channel {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let gateway = FlightSqlGateway::new(
        Arc::new(Users),
        Arc::new(move |p: &Principal| factory(p)),
        sessions,
    )
    .with_coordinator(coordinator);
    tokio::spawn(
        tonic::transport::Server::builder()
            .add_service(FlightServiceServer::new(gateway))
            .serve_with_incoming(tokio_stream::wrappers::TcpListenerStream::new(listener)),
    );
    Channel::from_shared(format!("http://{addr}"))
        .unwrap()
        .connect()
        .await
        .unwrap()
}

pub(crate) async fn signed_in(
    channel: &Channel,
    user: &str,
    password: &str,
) -> FlightSqlServiceClient<Channel> {
    let mut c = FlightSqlServiceClient::new(channel.clone());
    c.handshake(user, password).await.unwrap();
    c
}

pub(crate) fn rows(batches: &[RecordBatch]) -> Vec<String> {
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

pub(crate) async fn read(
    c: &mut FlightSqlServiceClient<Channel>,
    info: &FlightInfo,
) -> Vec<RecordBatch> {
    let ticket = info.endpoint[0].ticket.clone().unwrap();
    c.do_get(ticket).await.unwrap().try_collect().await.unwrap()
}

pub(crate) async fn query(c: &mut FlightSqlServiceClient<Channel>, sql: &str) -> Vec<String> {
    let info = c.execute(sql.into(), None).await.unwrap();
    rows(&read(c, &info).await)
}

/// A raw `GetFlightInfo` for a statement, with an optional bearer token, so
/// the status and its metadata can be read.
pub(crate) async fn raw_info(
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

/// NSQL-ERR-004 (Flight SQL half): a LakeSpace error keeps its code, SQLSTATE,
/// position, query ID and retry class in the status metadata.
#[test]
fn errors_carry_lakespace_fields() {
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
            assert_eq!(get("lakespace-code"), code.as_str(), "{sql}");
            assert_eq!(get("lakespace-sqlstate"), code.sqlstate(), "{sql}");
            assert_eq!(get("lakespace-query-id").len(), 36, "{sql}");
            assert_eq!(get("lakespace-retryable"), code.retry().as_str(), "{sql}");
            get("lakespace-line");
            get("lakespace-column");
        }
    });
}

#[test]
fn insert_surfaces_writer_outcome_and_retry_metadata() {
    use datafusion::common::TableReference;
    use datafusion::execution::SendableRecordBatchStream;
    use lakespace_gateway::iceberg_source::write_failed;
    use lakespace_iceberg_write::{
        producer::CONFLICT, txn::OUTCOME_UNKNOWN, values::INVALID_VALUE,
    };
    use lakespace_sql::plan::dml::{InsertColumn, TableWrite};
    use lakespace_sql::plan::streams::ConsumedStream;

    #[derive(Debug)]
    struct FailedWrite;

    #[async_trait]
    impl TableWrite for FailedWrite {
        async fn insert_target(
            &self,
            _: &TableReference,
        ) -> lakespace_sql::error::Result<Option<Vec<InsertColumn>>> {
            Ok(Some(vec![InsertColumn {
                name: "v".into(),
                data_type: DataType::Int32,
                nullable: true,
                has_default: false,
                write_default: None,
                extension: Default::default(),
            }]))
        }

        async fn insert(
            &self,
            table: &TableReference,
            _: bool,
            _: SendableRecordBatchStream,
            _: &[ConsumedStream],
        ) -> lakespace_sql::error::Result<u64> {
            let detail = match table.table() {
                "unconfirmed" => OUTCOME_UNKNOWN.to_string(),
                "replaced_before_send" => CONFLICT.to_string(),
                "unreachable_before_send" => "catalog connection refused".into(),
                "refused_value" => {
                    format!("{INVALID_VALUE}[key]: column v: a MAP has a duplicate key")
                }
                "out_of_range" => {
                    format!(
                        "{INVALID_VALUE}[range]: column v: a value is out of range for SMALLINT"
                    )
                }
                "too_long" => {
                    format!("{INVALID_VALUE}[length]: column v: a value is longer than VARCHAR(3)")
                }
                other => panic!("unexpected test target {other}"),
            };
            Err(write_failed(&iceberg::Error::new(
                iceberg::ErrorKind::Unexpected,
                detail,
            )))
        }
    }

    with_gateway_on(
        Arc::new(Sessions::new(Duration::from_secs(60))),
        |p| {
            let mut s = factory(p);
            s.set_table_write(Arc::new(FailedWrite));
            s
        },
        |channel| async move {
            let client = signed_in(&channel, "alice", "alice-pw").await;
            for (table, sqlstate, outcome, retry) in [
                ("unconfirmed", "08007", "unknown", "never_automatically"),
                ("replaced_before_send", "40001", "none", "yes"),
                ("unreachable_before_send", "58030", "none", "yes"),
                ("refused_value", "23502", "none", "no"),
                ("out_of_range", "22003", "none", "no"),
                ("too_long", "22001", "none", "no"),
            ] {
                let sql = format!("insert into {table} values (1)");
                let status = raw_info(&channel, client.token().map(String::as_str), &sql)
                    .await
                    .unwrap_err();
                for (key, expected) in [
                    ("lakespace-sqlstate", sqlstate),
                    ("lakespace-commit-outcome", outcome),
                    ("lakespace-retryable", retry),
                ] {
                    assert_eq!(
                        status.metadata().get(key).unwrap().to_str().unwrap(),
                        expected,
                        "{table} {key}"
                    );
                }
            }
        },
    );
}

/// Rows run when they are read: planning succeeds, the division by zero in
/// the rows ends the `DoGet` stream, and its status carries the LakeSpace fields.
#[test]
fn an_error_while_rows_run_ends_the_stream_with_lakespace_fields() {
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
            m.get("lakespace-code").unwrap().to_str().unwrap(),
            ErrorCode::DivisionByZero.as_str()
        );
        assert_eq!(
            m.get("lakespace-query-id").unwrap().to_str().unwrap(),
            query_id
        );
        assert!(m.get("lakespace-line").is_some());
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
            lakespace_gateway::flight::CLOSE_SESSION,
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

/// Sessions of alice and bob in one pool `p` (and an idle `default`).
fn pooled(p: PoolConfig) -> Arc<Sessions> {
    let pools = Pools::new(
        &[builtin_default(), p],
        ["alice", "bob", "root"].map(|u| (u.to_owned(), "p".to_owned())),
    )
    .unwrap();
    Arc::new(Sessions::with_pools(
        Duration::from_secs(60),
        Arc::new(pools),
    ))
}

fn pool(max_concurrent: u32, queue_len: u32, queue_timeout_ms: u64) -> PoolConfig {
    PoolConfig {
        name: "p".into(),
        max_concurrent,
        queue_len,
        queue_timeout_ms,
        ..builtin_default()
    }
}

fn lakespace_code(status: &tonic::Status) -> String {
    let code = status.metadata().get("lakespace-code");
    code.map(|c| c.to_str().unwrap().to_owned())
        .unwrap_or_default()
}

/// A statement holds its place until its rows are read: another waits in
/// the queue and runs once the place is free; past the queue timeout, or
/// with the queue full, it is refused as retryable.
#[test]
fn a_full_pool_queues_then_refuses_as_retryable() {
    with_gateway_on(pooled(pool(1, 1, 1000)), factory, |channel| async move {
        let mut alice = signed_in(&channel, "alice", "alice-pw").await;
        let bob = signed_in(&channel, "bob", "bob-pw").await;
        let bob_token = bob.token().unwrap().clone();
        let held = alice.execute("select v from t".into(), None).await.unwrap();
        let e = raw_info(&channel, Some(&bob_token), "select 1")
            .await
            .unwrap_err();
        // Retryable LakeSpace errors are gRPC UNAVAILABLE.
        assert_eq!(e.code(), Code::Unavailable);
        assert_eq!(lakespace_code(&e), ErrorCode::ResourceExhausted.as_str());
        assert_eq!(
            e.metadata()
                .get("lakespace-retryable")
                .unwrap()
                .to_str()
                .unwrap(),
            ErrorCode::ResourceExhausted.retry().as_str()
        );
        assert!(
            e.message().contains("no place came free"),
            "{}",
            e.message()
        );
        // Bob waits; alice reading her rows frees the place for him.
        let waiting = tokio::spawn({
            let channel = channel.clone();
            let token = bob_token.clone();
            async move { raw_info(&channel, Some(&token), "select 2").await }
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        // The queue (one) is taken. Another session: statements of one
        // session run one at a time.
        let other = signed_in(&channel, "bob", "bob-pw").await;
        let full = raw_info(&channel, Some(other.token().unwrap()), "select 3")
            .await
            .unwrap_err();
        assert!(
            full.message().contains("queue is full"),
            "{}",
            full.message()
        );
        assert_eq!(rows(&read(&mut alice, &held).await), ["1", "2", "3"]);
        waiting.await.unwrap().unwrap();
    });
}

/// Rows not read by the statement timeout stop with
/// `LAKESPACE_QUERY_CANCELLED`, and free the place.
#[test]
fn the_statement_timeout_cancels_and_frees_the_place() {
    let p = PoolConfig {
        statement_timeout_ms: 200,
        ..pool(1, 0, 0)
    };
    with_gateway_on(pooled(p), factory, |channel| async move {
        let mut c = signed_in(&channel, "alice", "alice-pw").await;
        let info = c.execute("select v from t".into(), None).await.unwrap();
        tokio::time::sleep(Duration::from_millis(300)).await;
        let ticket = info.endpoint[0].ticket.clone().unwrap();
        let result: Result<Vec<RecordBatch>, _> = match c.do_get(ticket).await {
            Ok(stream) => stream.try_collect().await,
            Err(e) => Err(e),
        };
        let arrow_flight::error::FlightError::Tonic(status) = result.unwrap_err() else {
            panic!("not a status");
        };
        assert_eq!(lakespace_code(&status), ErrorCode::QueryCancelled.as_str());
        assert_eq!(query(&mut c, "select v from t").await, ["1", "2", "3"]);
    });
}

/// [`factory`] planning two partitions. DataFusion's final merge of sorted
/// partitions cannot spill; with two, a 16 MiB pool holds it.
fn two_partitions(p: &Principal) -> LakeSpaceSession {
    let mut s = factory(p);
    s.with_state(|state| {
        let config = state.config().clone().with_target_partitions(2);
        Ok(SessionStateBuilder::new_from_existing(state)
            .with_config(config)
            .build())
    })
    .unwrap();
    s
}

/// 3^12 rows of 12 columns, about 25 MiB, sorted on one key: more than a
/// 16 MiB pool holds, so the sort spills.
const BIG_SORT: &str = "select a.v, b.v, c.v, d.v, e.v, f.v, g.v, h.v, i.v, j.v, k.v, l.v \
     from t a, t b, t c, t d, t e, t f, t g, t h, t i, t j, t k, t l \
     order by a.v * 177147 + b.v * 59049 + c.v * 19683 + d.v * 6561 + e.v * 2187 \
     + f.v * 729 + g.v * 243 + h.v * 81 + i.v * 27 + j.v * 9 + k.v * 3 + l.v desc";

async fn run_to_end(c: &mut FlightSqlServiceClient<Channel>, sql: &str) -> Result<usize, String> {
    let info = c
        .execute(sql.into(), None)
        .await
        .map_err(|e| e.to_string())?;
    let ticket = info.endpoint[0].ticket.clone().unwrap();
    let batches: Vec<RecordBatch> = match c.do_get(ticket).await {
        Ok(stream) => stream.try_collect().await,
        Err(e) => Err(e),
    }
    .map_err(|e| match e {
        arrow_flight::error::FlightError::Tonic(s) => lakespace_code(&s),
        e => e.to_string(),
    })?;
    Ok(batches.iter().map(|b| b.num_rows()).sum())
}

/// A sort larger than the pool's memory spills within the spill cap and
/// finishes; without spill space, or past the cap, it fails as
/// `LAKESPACE_RESOURCE_EXHAUSTED` and the gateway keeps serving.
#[test]
fn memory_spills_within_the_cap_or_fails_structured() {
    for (spill_bytes, expected) in [
        (1u64 << 30, Ok(531_441)),
        (0, Err(ErrorCode::ResourceExhausted.as_str().to_owned())),
        (
            64 << 10,
            Err(ErrorCode::ResourceExhausted.as_str().to_owned()),
        ),
    ] {
        let p = PoolConfig {
            memory_bytes: 16 << 20,
            spill_bytes,
            ..pool(1, 0, 0)
        };
        with_gateway_on(pooled(p), two_partitions, move |channel| async move {
            let mut c = signed_in(&channel, "alice", "alice-pw").await;
            assert_eq!(
                run_to_end(&mut c, BIG_SORT).await,
                expected,
                "spill {spill_bytes}"
            );
            assert_eq!(query(&mut c, "select v from t").await, ["1", "2", "3"]);
        });
    }
}

/// A raw `DoAction` with the caller's bearer token.
async fn raw_action(
    channel: &Channel,
    token: &str,
    kind: &str,
    body: Vec<u8>,
) -> Result<Vec<arrow_flight::Result>, tonic::Status> {
    let mut request = Request::new(arrow_flight::Action::new(kind, body));
    request
        .metadata_mut()
        .insert("authorization", format!("Bearer {token}").parse().unwrap());
    FlightServiceClient::new(channel.clone())
        .do_action(request)
        .await?
        .into_inner()
        .try_collect()
        .await
}

/// `Metrics` answers the Prometheus exposition to `accountadmin` only, and
/// needs a session.
#[test]
fn metrics_action_is_for_accountadmin_only() {
    with_gateway(|channel| async move {
        let mut alice = signed_in(&channel, "alice", "alice-pw").await;
        assert_eq!(query(&mut alice, "select v from t").await, ["1", "2", "3"]);
        let alice = alice.token().unwrap().clone();
        let root = signed_in(&channel, "root", "root-pw").await;
        let root = root.token().unwrap().clone();

        let e = raw_action(&channel, &alice, lakespace_gateway::flight::METRICS, vec![])
            .await
            .unwrap_err();
        assert_eq!(e.code(), Code::PermissionDenied);
        let e = raw_action(
            &channel,
            "not-a-session",
            lakespace_gateway::flight::METRICS,
            vec![],
        )
        .await
        .unwrap_err();
        assert_eq!(e.code(), Code::Unauthenticated);

        let results = raw_action(&channel, &root, lakespace_gateway::flight::METRICS, vec![])
            .await
            .unwrap();
        let text = String::from_utf8(results[0].body.to_vec()).unwrap();
        assert!(
            text.contains("lakespace_gateway_statements_total{role=\"analyst\",outcome=\"ok\"} 1"),
            "{text}"
        );
        assert!(
            text.contains("lakespace_gateway_sessions_active 2"),
            "{text}"
        );
        assert!(
            text.contains("lakespace_gateway_result_cache_hits_total"),
            "{text}"
        );
    });
}

/// `CancelFlightInfo` for `info`, as the holder of `token`.
async fn cancel_info(
    channel: &Channel,
    token: &str,
    info: &FlightInfo,
) -> Result<CancelStatus, tonic::Status> {
    let body = CancelFlightInfoRequest {
        info: Some(info.clone()),
    }
    .encode_to_vec();
    let results = raw_action(channel, token, "CancelFlightInfo", body).await?;
    let result = CancelFlightInfoResult::decode(results[0].body.clone()).unwrap();
    Ok(CancelStatus::try_from(result.status).unwrap())
}

/// 3^14 rows: far more than a client reads before it cancels.
const ENDLESS: &str =
    "select a.v from t a, t b, t c, t d, t e, t f, t g, t h, t i, t j, t k, t l, t m, t n";

/// Reads `info` until it ends: the batches read and the error, if any.
async fn read_out(
    c: &mut FlightSqlServiceClient<Channel>,
    info: &FlightInfo,
    then: impl Future<Output = ()>,
) -> (usize, Option<tonic::Status>) {
    let ticket = info.endpoint[0].ticket.clone().unwrap();
    let mut stream = c.do_get(ticket).await.unwrap();
    stream.try_next().await.unwrap().unwrap();
    then.await;
    let mut batches = 1;
    loop {
        match stream.try_next().await {
            Ok(Some(_)) => batches += 1,
            Ok(None) => return (batches, None),
            Err(arrow_flight::error::FlightError::Tonic(s)) => return (batches, Some(*s)),
            Err(e) => panic!("{e}"),
        }
    }
}

/// A result kept unread is cancelled and dropped at once, freeing its
/// place; another principal cannot cancel it, or learn that it exists.
#[test]
fn cancel_flight_info_drops_a_kept_result() {
    with_gateway_on(pooled(pool(1, 0, 0)), factory, |channel| async move {
        let mut alice = signed_in(&channel, "alice", "alice-pw").await;
        let token = alice.token().unwrap().clone();
        let bob = signed_in(&channel, "bob", "bob-pw").await;
        let info = alice.execute("select v from t".into(), None).await.unwrap();
        let e = cancel_info(&channel, bob.token().unwrap(), &info)
            .await
            .unwrap_err();
        assert_eq!(e.code(), Code::NotFound);
        assert_eq!(
            cancel_info(&channel, &token, &info).await.unwrap(),
            CancelStatus::Cancelled
        );
        assert_eq!(
            cancel_info(&channel, &token, &info)
                .await
                .unwrap_err()
                .code(),
            Code::NotFound
        );
        let ticket = info.endpoint[0].ticket.clone().unwrap();
        assert!(alice.do_get(ticket).await.is_err());
        // The only place is free again.
        assert_eq!(query(&mut alice, "select v from t").await, ["1", "2", "3"]);
    });
}

/// Rows being read stop with `LAKESPACE_QUERY_CANCELLED` when another session
/// of the same principal cancels them, by `CancelFlightInfo` or the older
/// `CancelQuery`, or when their session closes.
#[test]
fn rows_being_read_stop_when_cancelled_or_closed() {
    for how in ["CancelFlightInfo", "CancelQuery", "CloseSession"] {
        with_gateway_on(pooled(pool(1, 0, 0)), factory, move |channel| async move {
            let mut alice = signed_in(&channel, "alice", "alice-pw").await;
            let token = alice.token().unwrap().clone();
            let other = signed_in(&channel, "alice", "alice-pw").await;
            let other = other.token().unwrap().clone();
            let info = alice.execute(ENDLESS.into(), None).await.unwrap();
            let (batches, error) = read_out(&mut alice, &info, async {
                match how {
                    "CancelFlightInfo" => {
                        let status = cancel_info(&channel, &other, &info).await.unwrap();
                        assert_eq!(status, CancelStatus::Cancelled);
                    }
                    "CancelQuery" => {
                        let body = ActionCancelQueryRequest {
                            info: info.encode_to_vec().into(),
                        }
                        .as_any()
                        .encode_to_vec();
                        let results = raw_action(&channel, &other, "CancelQuery", body)
                            .await
                            .unwrap();
                        let any = arrow_flight::sql::Any::decode(results[0].body.clone()).unwrap();
                        let result: ActionCancelQueryResult = any.unpack().unwrap().unwrap();
                        assert_eq!(result.result, 1, "CANCEL_RESULT_CANCELLED");
                    }
                    _ => {
                        raw_action(
                            &channel,
                            &token,
                            lakespace_gateway::flight::CLOSE_SESSION,
                            vec![],
                        )
                        .await
                        .unwrap();
                    }
                }
            })
            .await;
            let error = error.unwrap_or_else(|| panic!("{how}: read {batches} batches to the end"));
            assert_eq!(
                lakespace_code(&error),
                ErrorCode::QueryCancelled.as_str(),
                "{how}"
            );
            // The place is free again.
            let mut fresh = signed_in(&channel, "alice", "alice-pw").await;
            assert_eq!(query(&mut fresh, "select v from t").await, ["1", "2", "3"]);
        });
    }
}

/// A client that gives up while its statement waits in the queue leaves
/// it: the queue gauge returns to 0 and the queue takes another statement.
#[test]
fn a_client_that_gives_up_in_the_queue_leaves_it() {
    let sessions = pooled(pool(1, 1, 30_000));
    let gauges = sessions.clone();
    with_gateway_on(sessions, factory, move |channel| async move {
        let mut alice = signed_in(&channel, "alice", "alice-pw").await;
        let bob = signed_in(&channel, "bob", "bob-pw").await;
        let bob = bob.token().unwrap().clone();
        let held = alice.execute("select v from t".into(), None).await.unwrap();
        let queued = |n: usize| {
            let mut out = String::new();
            gauges.pools().render(&mut out);
            out.lines()
                .any(|l| l == format!("lakespace_gateway_pool_queued{{pool=\"p\"}} {n}"))
        };
        let gave_up = tokio::time::timeout(
            Duration::from_millis(200),
            raw_info(&channel, Some(&bob), "select 1"),
        )
        .await;
        assert!(gave_up.is_err(), "still queued");
        // The server sees the call reset shortly after.
        for _ in 0..100 {
            if queued(0) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(queued(0));
        // The queue has room: this statement waits instead of being refused.
        let waiting = tokio::spawn({
            let channel = channel.clone();
            async move { raw_info(&channel, Some(&bob), "select 2").await }
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(queued(1));
        assert_eq!(rows(&read(&mut alice, &held).await), ["1", "2", "3"]);
        waiting.await.unwrap().unwrap();
    });
}

/// `CANCEL QUERY` stops a kept result of the caller's own from any of
/// their sessions, even while that result holds the pool's only place; it
/// is not found for another user, and `accountadmin` may stop anyone's.
/// Without query records, `SHOW QUERIES` is unsupported.
#[test]
fn cancel_query_by_sql_runs_beside_a_full_pool() {
    with_gateway_on(pooled(pool(1, 0, 0)), factory, |channel| async move {
        let mut alice = signed_in(&channel, "alice", "alice-pw").await;
        let mut alice_too = signed_in(&channel, "alice", "alice-pw").await;
        let bob = signed_in(&channel, "bob", "bob-pw").await;
        let mut root = signed_in(&channel, "root", "root-pw").await;
        let cancel = |info: &FlightInfo| {
            format!(
                "cancel query '{}'",
                String::from_utf8(info.app_metadata.to_vec()).unwrap()
            )
        };

        // The kept result holds the pool's only place.
        let kept = alice.execute("select v from t".into(), None).await.unwrap();
        let e = raw_info(&channel, bob.token().map(String::as_str), &cancel(&kept))
            .await
            .unwrap_err();
        assert_eq!(e.code(), Code::NotFound);
        assert_eq!(lakespace_code(&e), "LAKESPACE_OBJECT_NOT_FOUND");
        assert_eq!(query(&mut alice_too, &cancel(&kept)).await, ["cancelled"]);
        let ticket = kept.endpoint[0].ticket.clone().unwrap();
        assert!(alice.do_get(ticket).await.is_err());
        // Its place is free again; a second cancel finds nothing running.
        let again = raw_info(&channel, alice.token().map(String::as_str), &cancel(&kept))
            .await
            .unwrap_err();
        assert_eq!(again.code(), Code::NotFound);

        let kept = alice.execute("select v from t".into(), None).await.unwrap();
        assert_eq!(query(&mut root, &cancel(&kept)).await, ["cancelled"]);
        assert_eq!(query(&mut alice, "select v from t").await, ["1", "2", "3"]);

        let e = raw_info(&channel, bob.token().map(String::as_str), "show queries")
            .await
            .unwrap_err();
        assert_eq!(lakespace_code(&e), "LAKESPACE_FEATURE_UNSUPPORTED");
    });
}

/// The query IDs of statements planning a scan of `stuck`.
static PLANNING: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());

/// `stuck(v)`: planning a scan of it never ends. It records the query ID
/// of the statement planning it in [`PLANNING`].
#[derive(Debug)]
struct Stuck(arrow::datatypes::SchemaRef);

#[async_trait]
impl datafusion::catalog::TableProvider for Stuck {
    fn schema(&self) -> arrow::datatypes::SchemaRef {
        self.0.clone()
    }

    fn table_type(&self) -> datafusion::datasource::TableType {
        datafusion::datasource::TableType::Base
    }

    async fn scan(
        &self,
        state: &dyn datafusion::catalog::Session,
        _projection: Option<&[usize]>,
        _filters: &[datafusion::prelude::Expr],
        _limit: Option<usize>,
    ) -> datafusion::error::Result<Arc<dyn datafusion::physical_plan::ExecutionPlan>> {
        use datafusion::logical_expr::{ColumnarValue, ScalarFunctionArgs};
        let id =
            state.scalar_functions()["current_query_id"].invoke_with_args(ScalarFunctionArgs {
                args: vec![],
                arg_fields: vec![],
                number_rows: 1,
                return_field: Arc::new(Field::new("id", DataType::Utf8, true)),
                config_options: Arc::new(state.config_options().clone()),
            })?;
        let ColumnarValue::Scalar(datafusion::scalar::ScalarValue::Utf8(Some(id))) = id else {
            panic!("query ID: {id:?}");
        };
        PLANNING.lock().unwrap().push(id);
        futures::future::pending().await
    }
}

/// [`factory`] with `stuck(v)`.
fn stuck_factory(p: &Principal) -> LakeSpaceSession {
    let s = factory(p);
    let schema = Arc::new(Schema::new(vec![Field::new("v", DataType::Int32, true)]));
    s.context()
        .register_table("stuck", Arc::new(Stuck(schema)))
        .unwrap();
    s
}

/// Whether `n` statements wait in pool `p` of `sessions`.
fn queued(sessions: &Sessions, n: usize) -> bool {
    let mut out = String::new();
    sessions.pools().render(&mut out);
    out.lines()
        .any(|l| l == format!("lakespace_gateway_pool_queued{{pool=\"p\"}} {n}"))
}

/// A statement waiting in its pool's queue leaves it with
/// `LAKESPACE_QUERY_CANCELLED` when its session closes or the gateway shuts
/// down, without waiting for a place; the statement holding the place is
/// untouched when only the waiting session closes.
#[test]
fn a_queued_statement_stops_when_its_session_closes_or_the_gateway_stops() {
    for how in ["CloseSession", "shutdown"] {
        let sessions = pooled(pool(1, 1, 30_000));
        let gateway = sessions.clone();
        with_gateway_on(sessions, factory, move |channel| async move {
            let mut alice = signed_in(&channel, "alice", "alice-pw").await;
            let bob = signed_in(&channel, "bob", "bob-pw").await;
            let bob = bob.token().unwrap().clone();
            let held = alice.execute("select v from t".into(), None).await.unwrap();
            let waiting = tokio::spawn({
                let (channel, bob) = (channel.clone(), bob.clone());
                async move { raw_info(&channel, Some(&bob), "select 1").await }
            });
            for _ in 0..100 {
                if queued(&gateway, 1) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            assert!(queued(&gateway, 1), "{how}: not queued");
            if how == "CloseSession" {
                raw_action(
                    &channel,
                    &bob,
                    lakespace_gateway::flight::CLOSE_SESSION,
                    vec![],
                )
                .await
                .unwrap();
            } else {
                gateway.cancel_everything(lakespace_gateway::cancel::SHUTDOWN);
            }
            let e = tokio::time::timeout(Duration::from_secs(5), waiting)
                .await
                .unwrap_or_else(|_| panic!("{how}: still queued"))
                .unwrap()
                .unwrap_err();
            assert_eq!(
                lakespace_code(&e),
                ErrorCode::QueryCancelled.as_str(),
                "{how}"
            );
            assert!(queued(&gateway, 0), "{how}");
            let read = alice.do_get(held.endpoint[0].ticket.clone().unwrap()).await;
            if how == "CloseSession" {
                let batches: Vec<RecordBatch> = read.unwrap().try_collect().await.unwrap();
                assert_eq!(rows(&batches), ["1", "2", "3"]);
            }
        });
    }
}

/// `CANCEL QUERY` stops a statement still planning, asked for rows or run
/// as an update (as DML is), and frees its place; another user cannot
/// cancel it.
#[test]
fn cancel_query_stops_a_statement_while_it_plans() {
    for (sql, update) in [
        ("select v from stuck", false),
        ("select v from stuck", true),
    ] {
        with_gateway_on(
            pooled(pool(1, 0, 0)),
            stuck_factory,
            move |channel| async move {
                let mut alice = signed_in(&channel, "alice", "alice-pw").await;
                let mut alice_too = signed_in(&channel, "alice", "alice-pw").await;
                let bob = signed_in(&channel, "bob", "bob-pw").await;
                PLANNING.lock().unwrap().clear();
                let planning = tokio::spawn(async move {
                    let done = if !update {
                        alice.execute(sql.into(), None).await.map(|_| ())
                    } else {
                        alice.execute_update(sql.into(), None).await.map(|_| ())
                    };
                    done.map_err(|e| format!("{e:?}"))
                });
                let mut id = None;
                for _ in 0..200 {
                    id = PLANNING.lock().unwrap().first().cloned();
                    if id.is_some() {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                let Some(id) = id else {
                    let ended = planning.await.unwrap();
                    panic!("{sql} ({update}): not planning: {ended:?}");
                };
                let cancel = format!("cancel query '{id}'");
                let e = raw_info(&channel, bob.token().map(String::as_str), &cancel)
                    .await
                    .unwrap_err();
                assert_eq!(e.code(), Code::NotFound, "{sql} ({update})");
                assert_eq!(
                    query(&mut alice_too, &cancel).await,
                    ["cancelled"],
                    "{sql} ({update})"
                );
                let e = tokio::time::timeout(Duration::from_secs(5), planning)
                    .await
                    .unwrap_or_else(|_| panic!("{sql} ({update}): still planning"))
                    .unwrap()
                    .unwrap_err();
                // The client keeps the status, with its LakeSpace code, as text.
                assert!(
                    e.contains(ErrorCode::QueryCancelled.as_str()),
                    "{sql} ({update}): {e}"
                );
                // The only place is free again.
                assert_eq!(
                    query(&mut alice_too, "select v from t").await,
                    ["1", "2", "3"]
                );
            },
        );
    }
}

/// `Ready`, with `zone` as its body, without signing in.
async fn ready(channel: &Channel, zone: &str) -> Result<String, tonic::Status> {
    let action =
        arrow_flight::Action::new(lakespace_gateway::flight::READY, zone.as_bytes().to_vec());
    let results: Vec<arrow_flight::Result> = FlightServiceClient::new(channel.clone())
        .do_action(Request::new(action))
        .await?
        .into_inner()
        .try_collect()
        .await?;
    Ok(String::from_utf8(results[0].body.to_vec()).unwrap())
}

/// `Ready` needs no session; it refuses until the gateway serves, then
/// answers the canonical session name of a time zone and refuses an unknown
/// one.
#[test]
fn ready_action_answers_readiness_and_the_session_time_zone() {
    on_large_stack(|| async {
        let coordinator = Coordinator::without_records();
        let channel = serve(
            Arc::new(Sessions::new(Duration::from_secs(60))),
            factory,
            coordinator.clone(),
        )
        .await;

        let e = ready(&channel, "").await.unwrap_err();
        assert_eq!(e.code(), Code::Unavailable);
        assert!(e.message().contains("not listening yet"), "{}", e.message());
        let e = ready(&channel, "Asia/Jakarta").await.unwrap_err();
        assert_eq!(
            e.code(),
            Code::Unavailable,
            "not ready comes before the zone"
        );

        coordinator.listening();
        assert_eq!(ready(&channel, "").await.unwrap(), "");
        assert_eq!(
            ready(&channel, "Asia/Jakarta").await.unwrap(),
            "Asia/Jakarta"
        );
        assert_eq!(ready(&channel, "UTC").await.unwrap(), "UTC");
        for unknown in ["Mars/Olympus", "asia/jakarta ", "'UTC'"] {
            let e = ready(&channel, unknown).await.unwrap_err();
            assert_eq!(e.code(), Code::InvalidArgument, "{unknown}");
        }

        // A session takes the zone the action named.
        let mut alice = signed_in(&channel, "alice", "alice-pw").await;
        alice
            .execute_update("ALTER SESSION SET TIMEZONE = 'Asia/Jakarta'".into(), None)
            .await
            .unwrap();
    });
}

/// Only `analyst` holds `CREATE MODEL`, on the session's current schema.
#[derive(Debug)]
struct Models;

impl lakespace_sql::plan::policy::PolicyProvider for Models {
    fn table_policy(
        &self,
        _: &datafusion::common::TableReference,
        _: &str,
    ) -> lakespace_sql::error::Result<lakespace_sql::plan::policy::TablePolicy> {
        Ok(lakespace_sql::plan::policy::TablePolicy::default())
    }

    fn may_activate(&self, _: &str, _: &str) -> lakespace_sql::error::Result<bool> {
        Ok(true)
    }

    fn revision(&self) -> lakespace_sql::error::Result<String> {
        Ok("r".into())
    }

    fn may(
        &self,
        role: &str,
        privilege: lakespace_sql::plan::policy::Privilege,
        object: &lakespace_sql::plan::policy::Securable,
    ) -> lakespace_sql::error::Result<bool> {
        Ok(role == "analyst"
            && matches!(
                privilege,
                lakespace_sql::plan::policy::Privilege::CreateModel
                    | lakespace_sql::plan::policy::Privilege::CreateSemanticView
            )
            && matches!(
                object,
                lakespace_sql::plan::policy::Securable::Schema { .. }
            ))
    }
}

fn modeling(p: &Principal) -> LakeSpaceSession {
    let mut s = factory(p);
    s.set_policy_provider(Arc::new(Models));
    s
}

/// `AuthorizeCreateModel` answers for the caller's own session: an empty
/// result when its role holds `CREATE MODEL` on its current schema,
/// `LAKESPACE_PERMISSION_DENIED` otherwise, and nothing without a session.
#[test]
fn authorize_create_model_answers_for_the_active_role() {
    with_gateway_on(
        Arc::new(Sessions::new(Duration::from_secs(60))),
        modeling,
        |channel| async move {
            let alice = signed_in(&channel, "alice", "alice-pw").await;
            let allowed = raw_action(
                &channel,
                alice.token().unwrap(),
                "AuthorizeCreateModel",
                vec![],
            )
            .await
            .unwrap();
            assert!(allowed.is_empty());

            let bob = signed_in(&channel, "bob", "bob-pw").await;
            let refused = raw_action(
                &channel,
                bob.token().unwrap(),
                "AuthorizeCreateModel",
                vec![],
            )
            .await
            .unwrap_err();
            assert_eq!(refused.code(), Code::PermissionDenied);
            assert_eq!(lakespace_code(&refused), "LAKESPACE_PERMISSION_DENIED");

            let nobody = raw_action(&channel, "not-a-token", "AuthorizeCreateModel", vec![])
                .await
                .unwrap_err();
            assert_eq!(nobody.code(), Code::Unauthenticated);
        },
    );
}

/// `AuthorizeCreateSemanticView` answers the same way for `CREATE SEMANTIC
/// VIEW`, before the app stores a semantic view from Ossie YAML.
#[test]
fn authorize_create_semantic_view_answers_for_the_active_role() {
    with_gateway_on(
        Arc::new(Sessions::new(Duration::from_secs(60))),
        modeling,
        |channel| async move {
            let alice = signed_in(&channel, "alice", "alice-pw").await;
            let allowed = raw_action(
                &channel,
                alice.token().unwrap(),
                "AuthorizeCreateSemanticView",
                vec![],
            )
            .await
            .unwrap();
            assert!(allowed.is_empty());

            let bob = signed_in(&channel, "bob", "bob-pw").await;
            let refused = raw_action(
                &channel,
                bob.token().unwrap(),
                "AuthorizeCreateSemanticView",
                vec![],
            )
            .await
            .unwrap_err();
            assert_eq!(refused.code(), Code::PermissionDenied);
            assert_eq!(lakespace_code(&refused), "LAKESPACE_PERMISSION_DENIED");

            let nobody = raw_action(
                &channel,
                "not-a-token",
                "AuthorizeCreateSemanticView",
                vec![],
            )
            .await
            .unwrap_err();
            assert_eq!(nobody.code(), Code::Unauthenticated);
        },
    );
}

/// Runs `AnalyzeStatements` with `request` and returns the analysis.
async fn analyze(
    channel: &Channel,
    token: &str,
    request: serde_json::Value,
) -> Result<serde_json::Value, tonic::Status> {
    let results = raw_action(
        channel,
        token,
        lakespace_gateway::analyze::ANALYZE_STATEMENTS,
        request.to_string().into_bytes(),
    )
    .await?;
    assert_eq!(results.len(), 1);
    Ok(serde_json::from_slice(&results[0].body).unwrap())
}

fn analysis_request(sql: &str, bind: bool) -> serde_json::Value {
    serde_json::json!({
        "format": lakespace_gateway::analyze::REQUEST_FORMAT,
        "sql": sql,
        "bind": bind,
    })
}

#[test]
fn semantic_verification_binds_both_queries_and_compares_joins_filters_and_projections() {
    with_gateway(|channel| async move {
        let alice = signed_in(&channel, "alice", "alice-pw").await;
        let token = alice.token().unwrap();
        let expected = "select a.v as first_value from t a left join t b on a.v=b.v where a.v>1";
        let request = |supplied: &str| {
            serde_json::json!({"format":"lakespace-verify-semantic/1","expected":expected,"supplied":supplied}).to_string().into_bytes()
        };
        for (supplied, matches) in [
            (
                "select x.v as val from t x left join t y on x.v=y.v where x.v>1",
                true,
            ),
            (
                "select b.v from t a left join t b on a.v=b.v where a.v>1",
                false,
            ),
            (
                "select a.v from t a inner join t b on a.v=b.v where a.v>1",
                false,
            ),
            (
                "select a.v from t a left join t b on a.v=b.v where a.v>2",
                false,
            ),
        ] {
            let out = raw_action(
                &channel,
                token,
                lakespace_gateway::analyze::VERIFY_SEMANTIC,
                request(supplied),
            )
            .await
            .unwrap();
            let actual: serde_json::Value = serde_json::from_slice(&out[0].body).unwrap();
            assert_eq!(
                actual,
                serde_json::json!({"format":"lakespace-semantic-verification/1","equivalent":matches})
            );
        }
        for supplied in [
            "select v from missing",
            "select * from t",
            "delete from t",
            "select 1; select 2",
        ] {
            assert!(
                raw_action(
                    &channel,
                    token,
                    lakespace_gateway::analyze::VERIFY_SEMANTIC,
                    request(supplied)
                )
                .await
                .is_err()
            );
        }
    });
}

/// R11: `AnalyzeExpressions` reads semantic model expressions for any signed-in
/// session: column spans, outermost aggregates and refusals, with nothing run
/// and only a valid request accepted.
#[test]
fn analyze_expressions_reads_semantic_expressions_for_a_session() {
    with_gateway(|channel| async move {
        let alice = signed_in(&channel, "alice", "alice-pw").await;
        let token = alice.token().unwrap().clone();
        let body = serde_json::json!({
            "format": lakespace_gateway::analyze::EXPRESSIONS_REQUEST_FORMAT,
            "expressions": ["sum(v) / count(distinct v)", "v + (select 1)"],
        })
        .to_string()
        .into_bytes();
        let out = raw_action(
            &channel,
            &token,
            lakespace_gateway::analyze::ANALYZE_EXPRESSIONS,
            body.clone(),
        )
        .await
        .unwrap();
        assert_eq!(out.len(), 1);
        let a: serde_json::Value = serde_json::from_slice(&out[0].body).unwrap();
        assert_eq!(a["format"], lakespace_gateway::analyze::EXPRESSIONS_FORMAT);
        assert_eq!(a["expressions"][0]["columns"][0]["start"], 4);
        assert_eq!(a["expressions"][0]["aggregates"][1]["distinct"], true);
        assert_eq!(
            a["expressions"][1],
            serde_json::json!({"refused": "subquery"})
        );

        let malformed = raw_action(
            &channel,
            &token,
            lakespace_gateway::analyze::ANALYZE_EXPRESSIONS,
            b"{}".to_vec(),
        )
        .await
        .unwrap_err();
        assert_eq!(malformed.code(), Code::InvalidArgument);
        let nobody = raw_action(
            &channel,
            "not-a-token",
            lakespace_gateway::analyze::ANALYZE_EXPRESSIONS,
            body,
        )
        .await
        .unwrap_err();
        assert_eq!(nobody.code(), Code::Unauthenticated);
    });
}

/// R11: `AnalyzeJoins` reads the column equalities between named tables in
/// each statement for join discovery, with the default database given per
/// statement. It reads syntax only; a statement that does not parse is an
/// error entry, and a malformed request is refused.
#[test]
fn analyze_joins_reads_equalities_between_named_tables() {
    with_gateway(|channel| async move {
        let alice = signed_in(&channel, "alice", "alice-pw").await;
        let token = alice.token().unwrap().clone();
        let body = serde_json::json!({
            "format": lakespace_gateway::analyze::JOINS_REQUEST_FORMAT,
            "statements": [
                {"sql": "select 1 from orders o join customer c on o.ck = c.id", "database": "tp"},
                {"sql": "not sql at all"},
            ],
        })
        .to_string()
        .into_bytes();
        let out = raw_action(
            &channel,
            &token,
            lakespace_gateway::analyze::ANALYZE_JOINS,
            body,
        )
        .await
        .unwrap();
        let a: serde_json::Value = serde_json::from_slice(&out[0].body).unwrap();
        assert_eq!(a["format"], lakespace_gateway::analyze::JOINS_FORMAT);
        assert_eq!(a["dialect"], lakespace_sql::expression::DIALECT);
        assert_eq!(
            a["statements"][0],
            serde_json::json!({"pairs": [{
                "left_table": "tp.orders", "left_column": "ck",
                "right_table": "tp.customer", "right_column": "id",
            }]})
        );
        assert!(a["statements"][1]["error"]["code"].is_string());

        let malformed = raw_action(
            &channel,
            &token,
            lakespace_gateway::analyze::ANALYZE_JOINS,
            b"{\"format\":\"lakespace-joins-request/1\"}".to_vec(),
        )
        .await
        .unwrap_err();
        assert_eq!(malformed.code(), Code::InvalidArgument);
    });
}

/// R11: `AnalyzeStatements` parses, validates and classifies a script for
/// the caller's session without running it: byte spans into the text sent,
/// kinds, effects, objects resolved in the session's current schema,
/// parameters and, with `bind`, a query's output columns. The text is never
/// echoed.
#[test]
fn analyze_statements_classifies_a_script_without_running_it() {
    with_gateway(|channel| async move {
        let mut alice = signed_in(&channel, "alice", "alice-pw").await;
        let token = alice.token().unwrap().clone();
        let sql =
            "with c as (select v from t) select * from c;\n  delete from t where v = ?;\nbegin";
        let a = analyze(&channel, &token, analysis_request(sql, true))
            .await
            .unwrap();
        assert_eq!(a["format"], lakespace_gateway::analyze::FORMAT);
        let (db, schema) = (
            a["database"].as_str().unwrap().to_owned(),
            a["schema"].as_str().unwrap().to_owned(),
        );
        let statements = a["statements"].as_array().unwrap();
        assert_eq!(statements.len(), 3);
        let text = |s: &serde_json::Value| {
            let span = &s["span"];
            &sql[span["start"].as_u64().unwrap() as usize..span["end"].as_u64().unwrap() as usize]
        };
        assert_eq!(
            text(&statements[0]),
            "with c as (select v from t) select * from c"
        );
        assert_eq!(text(&statements[1]), "delete from t where v = ?");
        assert_eq!(text(&statements[2]), "begin");
        assert_eq!(statements[1]["span"]["line"], 2);
        assert_eq!(statements[1]["span"]["column"], 3);

        let q = &statements[0];
        assert_eq!(q["index"], 0);
        assert_eq!(q["kind"], "query");
        assert_eq!(q["read_only"], true);
        assert_eq!(
            q["objects"],
            serde_json::json!([{"kind": "relation", "written": "t",
                "name": [db, schema, "t"], "access": "read"}])
        );
        assert_eq!(q["target"], serde_json::Value::Null);
        assert_eq!(
            q["columns"],
            serde_json::json!([{"name": "v", "type": "INT", "nullable": true}])
        );
        assert!(q.get("error").is_none(), "{q:#}");

        let d = &statements[1];
        assert_eq!(d["kind"], "delete");
        assert_eq!(d["worksheet"]["confirmation"], true);
        assert_eq!(q["worksheet"]["confirmation"], false);
        assert_eq!(d["read_only"], false);
        assert_eq!(d["effects"]["deletes_rows"], true);
        assert_eq!(d["effects"]["writes_data"], true);
        assert_eq!(d["effects"]["exports_data"], false);
        assert_eq!(d["target"], 0);
        assert_eq!(d["objects"][0]["access"], "write");
        assert_eq!(
            d["parameters"],
            serde_json::json!({"positional": 1, "named": []})
        );
        assert!(d.get("columns").is_none(), "only a query binds");

        let b = &statements[2];
        assert_eq!(b["transaction_control"], true);
        assert_eq!(b["allowed_in_transaction"], false);
        assert_eq!(b["read_only"], false);

        // Nothing ran: the rows are all still there.
        assert_eq!(query(&mut alice, "select v from t").await, ["1", "2", "3"]);
        assert!(
            !a.to_string().contains("where v = ?"),
            "the text is not echoed"
        );
    });
}

/// A parse error ends the script and is the analysis's error; a binding
/// failure belongs to its statement and reads the same for a missing object
/// as for one the role may not use; a secret is flagged and not echoed;
/// a malformed request or no session is refused.
#[test]
fn analyze_statements_reports_errors_and_refuses_bad_requests() {
    with_gateway(|channel| async move {
        let alice = signed_in(&channel, "alice", "alice-pw").await;
        let token = alice.token().unwrap().clone();

        let a = analyze(
            &channel,
            &token,
            analysis_request("select 1; selec 2", false),
        )
        .await
        .unwrap();
        assert_eq!(a["statements"], serde_json::json!([]));
        assert_eq!(a["error"]["code"], "LAKESPACE_SYNTAX_ERROR");
        assert_eq!(a["error"]["statement_index"], 1);

        let a = analyze(
            &channel,
            &token,
            analysis_request("select * from no_such_table; select v from t", true),
        )
        .await
        .unwrap();
        let s = a["statements"].as_array().unwrap();
        assert_eq!(s[0]["error"]["code"], "LAKESPACE_OBJECT_NOT_FOUND");
        assert_eq!(
            s[0]["error"]["message"],
            "an object the statement names does not exist or the active role may not use it"
        );
        assert!(s[1].get("error").is_none(), "{:#}", s[1]);
        assert_eq!(s[1]["columns"][0]["name"], "v");

        let unsupported = analyze(
            &channel,
            &token,
            analysis_request("select 1; CREATE ML_MODEL private_model", false),
        )
        .await
        .unwrap();
        assert_eq!(unsupported["error"]["worksheet_command"], "CREATE ML_MODEL");
        let protected = analyze(&channel, &token, analysis_request("DROP USER root", false))
            .await
            .unwrap();
        assert!(
            protected["error"].is_object()
                || protected["statements"][0]["worksheet"]["refusal"].is_string()
        );

        let secret = "create connection shared type = postgres \
                      endpoint = 'pg.internal:5432/sales' secret = 'aws://lakespace/sales-reader'";
        let a = analyze(&channel, &token, analysis_request(secret, false))
            .await
            .unwrap();
        assert_eq!(a["statements"][0]["carries_secret"], true);
        assert!(!a.to_string().contains("aws://lakespace/sales-reader"));

        for body in [
            b"{}".to_vec(),
            b"not json".to_vec(),
            serde_json::json!({"format": "other/1", "sql": "select 1"})
                .to_string()
                .into_bytes(),
            serde_json::json!({"format": lakespace_gateway::analyze::REQUEST_FORMAT,
                "sql": "select 1", "unknown": true})
            .to_string()
            .into_bytes(),
        ] {
            let e = raw_action(
                &channel,
                &token,
                lakespace_gateway::analyze::ANALYZE_STATEMENTS,
                body,
            )
            .await
            .unwrap_err();
            assert_eq!(e.code(), Code::InvalidArgument);
        }
        let e = raw_action(
            &channel,
            "not-a-token",
            lakespace_gateway::analyze::ANALYZE_STATEMENTS,
            analysis_request("select 1", false).to_string().into_bytes(),
        )
        .await
        .unwrap_err();
        assert_eq!(e.code(), Code::Unauthenticated);
    });
}

/// NSQL-STG-003: `REMOVE` reaches a client as an analysis whose effects
/// drop objects, which the backend's confirmation rule reads as needing the
/// destructive-action confirmation before it runs; `LIST` and a query over
/// a stage read only, and a query's `$n` over a stage is a column, not a
/// parameter.
#[test]
fn analyze_statements_marks_remove_for_confirmation() {
    with_gateway(|channel| async move {
        let alice = signed_in(&channel, "alice", "alice-pw").await;
        let token = alice.token().unwrap().clone();
        let sql = "remove @landing/in like '%.csv'; list @landing; select $1 from @landing/in";
        let a = analyze(&channel, &token, analysis_request(sql, false))
            .await
            .unwrap();
        let (db, schema) = (
            a["database"].as_str().unwrap().to_owned(),
            a["schema"].as_str().unwrap().to_owned(),
        );
        let s = a["statements"].as_array().unwrap();
        assert_eq!(s.len(), 3);
        let stage = |access: &str| {
            serde_json::json!([{"kind": "stage", "written": "landing",
                "name": [db, schema, "landing"], "access": access}])
        };

        let remove = &s[0];
        assert_eq!(remove["kind"], "remove");
        assert_eq!(remove["read_only"], false);
        assert_eq!(remove["effects"]["drops_objects"], true);
        assert_eq!(remove["effects"]["external_io"], true);
        assert_eq!(remove["objects"], stage("write"));
        assert_eq!(remove["target"], 0);

        for read in [&s[1], &s[2]] {
            assert_eq!(read["read_only"], true, "{read:#}");
            assert_eq!(read["effects"]["drops_objects"], false);
            assert_eq!(read["objects"], stage("read"));
        }
        assert_eq!(s[1]["kind"], "list");
        assert_eq!(s[2]["kind"], "query");
        assert_eq!(
            s[2]["parameters"],
            serde_json::json!({"positional": 0, "named": []})
        );
    });
}

/// The `lakespace-analysis/1` golden file, shared with the Python client's
/// tests: every field and its value for a query and a delete.
#[test]
fn analyze_statements_matches_the_golden_format() {
    with_gateway(|channel| async move {
        let alice = signed_in(&channel, "alice", "alice-pw").await;
        let token = alice.token().unwrap().clone();
        let golden: serde_json::Value =
            serde_json::from_str(include_str!("../fixtures/lakespace-analysis-1.json")).unwrap();
        let sql = golden["sql"].as_str().unwrap();
        let a = analyze(&channel, &token, analysis_request(sql, false))
            .await
            .unwrap();
        let expected = golden["analysis"]
            .to_string()
            .replace("<database>", a["database"].as_str().unwrap())
            .replace("<schema>", a["schema"].as_str().unwrap());
        let expected: serde_json::Value = serde_json::from_str(&expected).unwrap();
        assert_eq!(a, expected, "{a:#}");
    });
}

#[test]
fn dataset_binding_keeps_values_out_of_the_sql_and_refuses_non_reads() {
    with_gateway(|channel| async move {
        let alice = signed_in(&channel, "alice", "alice-pw").await;
        let token = alice.token().unwrap();
        let parameter = serde_json::json!({"name":"ids","kind":"integer","list_length":2});
        for (sql, parameters, allowed) in [
            (
                "SELECT v FROM t WHERE v IN (:ids)",
                vec![parameter.clone()],
                true,
            ),
            (
                "SELECT v FROM t WHERE v IN (:ids, 8)",
                vec![parameter.clone()],
                false,
            ),
            ("SELECT v FROM t WHERE v = :ids", vec![parameter], false),
            ("SELECT v FROM t; DELETE FROM t", vec![], false),
            ("SELECT v FROM t WHERE v = :unknown", vec![], false),
            ("SELECT * FROM @stage/file", vec![], false),
            ("SELECT v FROM absent_table", vec![], false),
        ] {
            let request = serde_json::json!({"format":"lakespace-dataset-query/1","sql":sql,
                "parameters":parameters});
            let result = raw_action(
                &channel,
                token,
                "PrepareDatasetQuery",
                request.to_string().into_bytes(),
            )
            .await;
            if allowed {
                let result = result.unwrap();
                let output: serde_json::Value = serde_json::from_slice(&result[0].body).unwrap();
                assert_eq!(output["slots"], serde_json::json!([["ids", 0], ["ids", 1]]));
                assert!(
                    output["prepared"]
                        .as_str()
                        .unwrap()
                        .contains("CAST($2 AS BIGINT)")
                );
                assert_eq!(output["columns"][0]["name"], "v");
                assert_eq!(output["relations"][0][2], "t");
            } else {
                assert!(result.is_err(), "{sql}");
            }
        }
    });
}

#[test]
fn autopilot_structure_uses_the_session_and_confines_the_snapshot_mapping() {
    with_gateway(|channel| async move {
        let alice = signed_in(&channel, "alice", "alice-pw").await;
        let token = alice.token().unwrap();
        let action = lakespace_gateway::analyze::AUTOPILOT_STRUCTURE;
        let request = |sql: &str, target: &str| {
            serde_json::json!({
                "format":"lakespace-autopilot-request/1", "sql":sql, "sandbox":"scratch",
                "mapping":{"t":target},
            })
            .to_string()
            .into_bytes()
        };
        let (mut families, mut canonicals) = (vec![], vec![]);
        for n in [1, 2] {
            let sql = format!("select v, count(*) as n from t where v > {n} group by v order by 1");
            let out = raw_action(&channel, token, action, request(&sql, "scratch.snapshot"))
                .await
                .unwrap();
            let shape: serde_json::Value = serde_json::from_slice(&out[0].body).unwrap();
            assert_eq!(shape["aggregate"], true);
            assert_eq!(shape["order"], serde_json::json!([0]));
            assert!(
                shape["replay"]
                    .as_str()
                    .unwrap()
                    .contains(r#""scratch"."public"."snapshot""#)
            );
            families.push(shape["family"].clone());
            canonicals.push(shape["canonical"].as_str().unwrap().to_owned());
        }
        assert_eq!(families[0], families[1]);
        // The text the family hashes: one per family, no literal the caller wrote.
        assert_eq!(canonicals[0], canonicals[1]);
        assert!(canonicals[0].contains("?number"), "{}", canonicals[0]);
        assert!(!canonicals[0].contains("> 1"), "{}", canonicals[0]);
        for (sql, target) in [
            ("delete from t", "scratch.copy"),
            ("select * from missing", "scratch.copy"),
            ("select * from t", "production.copy"),
            ("select * from t; select * from t", "scratch.copy"),
        ] {
            assert!(
                raw_action(&channel, token, action, request(sql, target))
                    .await
                    .is_err()
            );
        }
    });
}
