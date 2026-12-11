//! Requests through the front door reach the right role unchanged.

use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use axum::body::{Body, Bytes};
use axum::http::{StatusCode, header};
use http_body_util::BodyExt;
use serde_json::Value;

use crate::manifest::private_routes;
use crate::support::{Stack, get, send, target, text};

async fn echo(stack: &Stack, request: http::Request<Body>) -> Value {
    let response = send(stack.server, request).await;
    assert_eq!(response.status(), StatusCode::OK);
    serde_json::from_str(&text(response).await).unwrap()
}

#[tokio::test]
async fn each_path_reaches_its_role() {
    let stack = Stack::start().await;
    for (path, role) in [
        ("/", "frontend"),
        ("/workspace/sql?tab=1", "frontend"),
        ("/api/v1/auth/me", "web"),
        ("/api/v1/query/execute", "query"),
        ("/api/v1/ml/models", "query"),
        ("/api/v1/assistant/threads", "web"),
        (
            "/api/v1/viz/datasets/00000000-0000-4000-8000-000000000000/preview",
            "query",
        ),
    ] {
        let answer = echo(&stack, get(path)).await;
        assert_eq!(answer["role"], role, "{path}");
        assert_eq!(answer["uri"], path, "the path and query string are kept");
    }
    assert_eq!(stack.frontend.requests.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn private_routes_answer_404_and_are_never_forwarded() {
    let stack = Stack::start().await;
    let private = private_routes();
    assert!(!private.is_empty());
    for (method, path) in private {
        let request = http::Request::builder()
            .method(method.as_str())
            .uri(&path)
            .header(header::HOST, "lakespace.test")
            .header("x-lakespace-internal-token", "guess")
            .body(Body::empty())
            .unwrap();
        let response = send(stack.server, request).await;
        assert_eq!(response.status(), StatusCode::NOT_FOUND, "{method} {path}");
        assert_eq!(text(response).await, r#"{"detail":"Not Found"}"#);
    }
    assert_eq!(stack.web.requests.load(Ordering::SeqCst), 0);
    assert_eq!(stack.query.requests.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn headers_are_forwarded_less_hop_by_hop_and_the_internal_token() {
    let stack = Stack::start().await;
    let request = http::Request::builder()
        .uri("/api/v1/auth/me")
        .header(header::HOST, "lakespace.test")
        .header(header::AUTHORIZATION, "Bearer t1")
        .header(header::COOKIE, "s=1")
        .header("x-lakespace-internal-token", "guess")
        .header("x-forwarded-proto", "https")
        .header(header::CONNECTION, "x-hop")
        .header("x-hop", "1")
        .body(Body::empty())
        .unwrap();
    let answer = echo(&stack, request).await;
    let headers = &answer["headers"];
    assert_eq!(headers["authorization"], "Bearer t1");
    assert_eq!(headers["cookie"], "s=1");
    assert_eq!(headers["host"], "lakespace.test");
    assert_eq!(headers["x-forwarded-proto"], "https");
    assert_eq!(headers["x-forwarded-for"], "127.0.0.1");
    assert!(headers.get("x-lakespace-internal-token").is_none());
    assert!(headers.get("x-hop").is_none());
}

#[tokio::test]
async fn status_cookies_and_error_bodies_come_back_unchanged() {
    let stack = Stack::start().await;
    let response = send(stack.server, get("/api/v1/x/cookies")).await;
    assert_eq!(response.status(), StatusCode::CREATED);
    let cookies: Vec<_> = response
        .headers()
        .get_all(header::SET_COOKIE)
        .iter()
        .map(|v| v.to_str().unwrap().to_owned())
        .collect();
    assert_eq!(cookies, ["a=1; Path=/; HttpOnly", "b=2; Path=/"]);
    assert_eq!(response.headers()[header::ETAG], "\"v7\"");
    assert_eq!(text(response).await, "made");

    let response = send(stack.server, get("/api/v1/x/invalid")).await;
    assert_eq!(response.status(), StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(
        text(response).await,
        r#"{"detail":[{"loc":["body","name"],"msg":"Field required"}]}"#
    );
}

#[tokio::test]
async fn uploads_stream_through_whole() {
    let stack = Stack::start().await;
    let chunks: Vec<Result<Bytes, std::convert::Infallible>> = (0..64)
        .map(|i| Ok(Bytes::from(vec![(i % 251) as u8; 128 * 1024])))
        .collect();
    let expected_sum: u64 = (0..64u64).map(|i| (i % 251) * 128 * 1024).sum();
    let request = http::Request::builder()
        .method("POST")
        .uri("/api/v1/stages/upload")
        .header(header::HOST, "lakespace.test")
        .header(header::CONTENT_TYPE, "application/octet-stream")
        .body(Body::from_stream(futures::stream::iter(chunks)))
        .unwrap();
    let answer = echo(&stack, request).await;
    assert_eq!(answer["method"], "POST");
    assert_eq!(answer["body_len"], 64 * 128 * 1024);
    assert_eq!(answer["body_sum"], expected_sum);
}

#[tokio::test]
async fn server_sent_events_arrive_as_they_are_written() {
    let stack = Stack::start().await;
    let started = Instant::now();
    let response = send(stack.server, get("/api/v1/assistant/runs/1/events")).await;
    assert_eq!(
        response.headers()[header::CONTENT_TYPE],
        "text/event-stream"
    );
    let mut body = response.into_body();
    let first = body.frame().await.unwrap().unwrap().into_data().unwrap();
    let first_at = started.elapsed();
    assert!(
        first_at < Duration::from_millis(300),
        "the first event waited for the stream: {first_at:?}"
    );
    assert_eq!(&first[..], b"id: 0\nevent: step\ndata: {\"n\":0}\n\n");
    let mut rest = Vec::new();
    while let Some(frame) = body.frame().await {
        if let Ok(data) = frame.unwrap().into_data() {
            rest.extend_from_slice(&data);
        }
    }
    assert_eq!(
        String::from_utf8(rest).unwrap(),
        "id: 1\nevent: step\ndata: {\"n\":1}\n\nid: 2\nevent: step\ndata: {\"n\":2}\n\n"
    );
    assert!(started.elapsed() >= Duration::from_millis(800));
}

#[tokio::test]
async fn a_client_that_leaves_cancels_the_upstream_stream() {
    let stack = Stack::start().await;
    let response = send(stack.server, get("/api/v1/agents/runs/1/forever")).await;
    let mut body = response.into_body();
    body.frame().await.unwrap().unwrap();
    assert!(!stack.web.stream_dropped.load(Ordering::SeqCst));
    drop(body);
    let deadline = Instant::now() + Duration::from_secs(5);
    while !stack.web.stream_dropped.load(Ordering::SeqCst) {
        assert!(
            Instant::now() < deadline,
            "the upstream stream kept running"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn a_slow_reader_holds_back_the_upstream() {
    let stack = Stack::start().await;
    let response = send(stack.server, get("/api/v1/query/results/firehose")).await;
    let mut body = response.into_body();
    let first = body
        .frame()
        .await
        .unwrap()
        .unwrap()
        .into_data()
        .unwrap()
        .len();
    tokio::time::sleep(Duration::from_millis(500)).await;
    let produced = stack.query.produced.load(Ordering::SeqCst);
    // 64 MiB are on offer; only socket buffers may hold what the reader has
    // not taken.
    assert!(
        produced < 24 << 20,
        "{produced} bytes produced for a reader that took one frame"
    );
    let mut total = 0usize;
    while let Some(frame) = body.frame().await {
        if let Ok(data) = frame.unwrap().into_data() {
            total += data.len();
        }
    }
    assert_eq!(total + first, 64 << 20);
}

#[tokio::test]
async fn an_upstream_that_is_down_is_a_502_and_reads_move_to_the_next_try() {
    let stack = Stack::start().await;
    let closed = {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.local_addr().unwrap()
    };
    let config = lakespace_server::config::Config {
        listen: "127.0.0.1:0".parse().unwrap(),
        health_listen: "127.0.0.1:0".parse().unwrap(),
        frontend: target(closed),
        web: target(closed),
        query: target(closed),
        execution: target(closed),
        connect_timeout: Duration::from_secs(1),
        response_timeout: Duration::from_secs(5),
        resolve_interval: Duration::from_secs(10),
        drain_timeout: Duration::from_secs(1),
    };
    let server = Stack::front_door(config).await;
    let response = send(server, get("/api/v1/auth/me")).await;
    assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
    assert_eq!(
        text(response).await,
        r#"{"detail":"The service is unavailable"}"#
    );
    let post = http::Request::builder()
        .method("POST")
        .uri("/api/v1/query/execute")
        .header(header::HOST, "lakespace.test")
        .body(Body::from("{}"))
        .unwrap();
    assert_eq!(send(server, post).await.status(), StatusCode::BAD_GATEWAY);

    // A 503 for a read is tried again (three tries, as the edge), and the
    // last answer is returned.
    let response = send(stack.server, get("/api/v1/x/unavailable")).await;
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(stack.web.requests.load(Ordering::SeqCst), 3);
}

#[tokio::test]
async fn kept_connections_are_reused_after_a_response_is_read() {
    let stack = Stack::start().await;
    for _ in 0..20 {
        let answer = echo(&stack, get("/api/v1/auth/me")).await;
        assert_eq!(answer["role"], "web");
    }
    assert_eq!(stack.web.requests.load(Ordering::SeqCst), 20);
}

#[tokio::test]
async fn the_health_listener_answers_only_healthz() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(lakespace_server::server::serve(
        listener,
        lakespace_server::server::health_router(),
        std::future::pending(),
    ));
    let response = send(address, get("/healthz")).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(text(response).await, "ok\n");
    assert_eq!(
        send(address, get("/api/v1/auth/me")).await.status(),
        StatusCode::NOT_FOUND
    );
}
