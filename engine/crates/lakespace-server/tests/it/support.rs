//! Stand-in upstreams and a front door wired to them.

use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;

use axum::Router;
use axum::body::{Body, Bytes};
use axum::extract::{Request, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::any;
use futures::StreamExt;
use http_body_util::BodyExt;
use lakespace_server::config::{Config, Target};
use lakespace_server::proxy::Proxy;
use lakespace_server::server;
use tokio::net::TcpListener;

/// What one stand-in role saw.
#[derive(Default)]
pub(crate) struct Seen {
    pub(crate) requests: AtomicUsize,
    pub(crate) stream_dropped: AtomicBool,
    pub(crate) produced: AtomicUsize,
}

#[derive(Clone)]
struct Role {
    name: &'static str,
    seen: Arc<Seen>,
}

struct DropFlag(Arc<Seen>);

impl Drop for DropFlag {
    fn drop(&mut self) {
        self.0.stream_dropped.store(true, Ordering::SeqCst);
    }
}

async fn upstream(State(role): State<Role>, request: Request) -> Response {
    role.seen.requests.fetch_add(1, Ordering::SeqCst);
    let path = request.uri().path().to_owned();
    let tail = path.rsplit('/').next().unwrap_or_default().to_owned();
    match tail.as_str() {
        "events" => {
            let frames = futures::stream::iter(0..3).then(|i| async move {
                if i > 0 {
                    tokio::time::sleep(Duration::from_millis(400)).await;
                }
                Ok::<_, Infallible>(Bytes::from(format!(
                    "id: {i}\nevent: step\ndata: {{\"n\":{i}}}\n\n"
                )))
            });
            (
                [
                    (header::CONTENT_TYPE, "text/event-stream"),
                    (header::CACHE_CONTROL, "no-cache"),
                ],
                Body::from_stream(frames),
            )
                .into_response()
        }
        "forever" => {
            let flag = DropFlag(role.seen.clone());
            let frames = futures::stream::unfold((0u64, flag), |(i, flag)| async move {
                if i > 0 {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
                Some((
                    Ok::<_, Infallible>(Bytes::from(format!("data: {i}\n\n"))),
                    (i + 1, flag),
                ))
            });
            (
                [(header::CONTENT_TYPE, "text/event-stream")],
                Body::from_stream(frames),
            )
                .into_response()
        }
        "firehose" => {
            let seen = role.seen.clone();
            let chunk = Bytes::from(vec![b'x'; 64 * 1024]);
            let frames = futures::stream::repeat(chunk).take(1024).map(move |c| {
                seen.produced.fetch_add(c.len(), Ordering::SeqCst);
                Ok::<_, Infallible>(c)
            });
            Body::from_stream(frames).into_response()
        }
        "cookies" => {
            let mut headers = HeaderMap::new();
            headers.append(header::SET_COOKIE, "a=1; Path=/; HttpOnly".parse().unwrap());
            headers.append(header::SET_COOKIE, "b=2; Path=/".parse().unwrap());
            headers.insert(header::ETAG, "\"v7\"".parse().unwrap());
            (StatusCode::CREATED, headers, "made").into_response()
        }
        "invalid" => (
            StatusCode::UNPROCESSABLE_ENTITY,
            [(header::CONTENT_TYPE, "application/json")],
            r#"{"detail":[{"loc":["body","name"],"msg":"Field required"}]}"#,
        )
            .into_response(),
        "unavailable" => (StatusCode::SERVICE_UNAVAILABLE, "busy").into_response(),
        _ => {
            let method = request.method().to_string();
            let uri = request.uri().to_string();
            let headers: serde_json::Map<String, serde_json::Value> = request
                .headers()
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_str().unwrap_or("").into()))
                .collect();
            let body = request.into_body().collect().await.unwrap().to_bytes();
            let answer = serde_json::json!({
                "role": role.name,
                "method": method,
                "uri": uri,
                "headers": headers,
                "body_len": body.len(),
                "body_sum": body.iter().map(|b| u64::from(*b)).sum::<u64>(),
            });
            (
                [(header::CONTENT_TYPE, "application/json")],
                answer.to_string(),
            )
                .into_response()
        }
    }
}

async fn start_role(name: &'static str) -> (SocketAddr, Arc<Seen>) {
    let seen = Arc::new(Seen::default());
    let router = Router::new()
        .route("/", any(upstream))
        .route("/{*path}", any(upstream))
        .with_state(Role {
            name,
            seen: seen.clone(),
        });
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    (address, seen)
}

/// Four stand-in roles and the front door before them.
pub(crate) struct Stack {
    pub(crate) server: SocketAddr,
    pub(crate) frontend: Arc<Seen>,
    pub(crate) web: Arc<Seen>,
    pub(crate) query: Arc<Seen>,
}

pub(crate) fn target(address: SocketAddr) -> Target {
    Target {
        host: address.ip().to_string(),
        port: address.port(),
    }
}

impl Stack {
    pub(crate) async fn start() -> Self {
        let (frontend_at, frontend) = start_role("frontend").await;
        let (web_at, web) = start_role("web").await;
        let (query_at, query) = start_role("query").await;
        let config = Config {
            listen: "127.0.0.1:0".parse().unwrap(),
            health_listen: "127.0.0.1:0".parse().unwrap(),
            frontend: target(frontend_at),
            web: target(web_at),
            query: target(query_at),
            execution: target(web_at),
            connect_timeout: Duration::from_secs(2),
            response_timeout: Duration::from_secs(10),
            resolve_interval: Duration::from_secs(10),
            drain_timeout: Duration::from_secs(1),
        };
        let server = Self::front_door(config).await;
        Stack {
            server,
            frontend,
            web,
            query,
        }
    }

    pub(crate) async fn front_door(config: Config) -> SocketAddr {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let server = listener.local_addr().unwrap();
        let router = server::public_router(Proxy::new(config));
        tokio::spawn(async move {
            server::serve(listener, router, std::future::pending())
                .await
                .unwrap()
        });
        server
    }
}

/// A plain HTTP/1.1 client on its own connection.
pub(crate) async fn send(
    server: SocketAddr,
    request: http::Request<Body>,
) -> http::Response<hyper::body::Incoming> {
    let stream = tokio::net::TcpStream::connect(server).await.unwrap();
    let (mut sender, connection) =
        hyper::client::conn::http1::handshake(hyper_util::rt::TokioIo::new(stream))
            .await
            .unwrap();
    tokio::spawn(connection);
    sender.send_request(request).await.unwrap()
}

pub(crate) fn get(path: &str) -> http::Request<Body> {
    http::Request::builder()
        .uri(path)
        .header(header::HOST, "lakespace.test")
        .body(Body::empty())
        .unwrap()
}

pub(crate) async fn text(response: http::Response<hyper::body::Incoming>) -> String {
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    String::from_utf8(bytes.to_vec()).unwrap()
}
