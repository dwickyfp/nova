//! Forwarding one request.
//!
//! Bodies stream both ways without buffering: an upload reaches the
//! application as the client sends it, and a server-sent event reaches the
//! client as the application writes it. A client that disconnects drops the
//! upstream response, which closes the upstream connection and cancels the
//! work behind it. Hop-by-hop headers and the internal service token are
//! removed on the way in; status, headers (cookies included) and body come
//! back unchanged.

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Instant;

use axum::body::Body;
use axum::extract::{ConnectInfo, Request, State};
use axum::response::{IntoResponse, Response};
use http::header::{self, HeaderMap, HeaderName, HeaderValue};
use http::{Method, StatusCode, Uri, Version};
use hyper::client::conn::TrySendError;

use crate::config::Config;
use crate::routes::{Destination, Upstream, classify};
use crate::upstream::{Pool, affinity_key};

/// The application's own internal service token. Only the engine gateway
/// presents it, on the internal network; a public request never carries it.
const INTERNAL_TOKEN: HeaderName = HeaderName::from_static("x-lakespace-internal-token");

/// Attempts for a request that is safe to repeat (`GET`, `HEAD`, `OPTIONS`
/// without a body), as the edge's `proxy_next_upstream_tries 3`.
const ATTEMPTS: usize = 3;

/// The forwarding state shared by every request.
pub struct Proxy {
    config: Config,
    frontend: Arc<Pool>,
    web: Arc<Pool>,
    query: Arc<Pool>,
    execution: Arc<Pool>,
}

impl Proxy {
    /// Pools for every upstream in `config`.
    pub fn new(config: Config) -> Arc<Self> {
        let pool = |upstream| {
            Pool::new(
                config.target(upstream).clone(),
                config.resolve_interval,
                config.connect_timeout,
            )
        };
        Arc::new(Proxy {
            frontend: pool(None),
            web: pool(Some(Upstream::Web)),
            query: pool(Some(Upstream::Query)),
            execution: pool(Some(Upstream::Execution)),
            config,
        })
    }

    fn pool(&self, upstream: Option<Upstream>) -> &Arc<Pool> {
        match upstream {
            None => &self.frontend,
            Some(Upstream::Web) => &self.web,
            Some(Upstream::Query) => &self.query,
            Some(Upstream::Execution) => &self.execution,
        }
    }
}

/// The public listener's handler: every method and path.
pub async fn handle(
    State(proxy): State<Arc<Proxy>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    request: Request,
) -> Response {
    let started = Instant::now();
    let method = request.method().clone();
    let path = request.uri().path().to_owned();
    let (response, upstream) = match classify(&path) {
        Destination::Private => (not_found(), "none"),
        Destination::Frontend => (forward(&proxy, None, peer, request).await, "frontend"),
        Destination::Api(upstream) => (
            forward(&proxy, Some(upstream), peer, request).await,
            upstream.name(),
        ),
    };
    // The path only: a query string can carry a token.
    log::info!(
        "{method} {path} {} {upstream} {:.1}ms",
        response.status().as_u16(),
        started.elapsed().as_secs_f64() * 1000.0
    );
    response
}

async fn forward(
    proxy: &Proxy,
    upstream: Option<Upstream>,
    peer: SocketAddr,
    request: Request,
) -> Response {
    let pool = proxy.pool(upstream);
    let affinity = (upstream == Some(Upstream::Execution)).then(|| {
        affinity_key(
            request
                .headers()
                .get(header::AUTHORIZATION)
                .map_or(&b""[..], HeaderValue::as_bytes),
        )
    });
    let addresses = match pool.addresses().await {
        Ok(addresses) => addresses,
        Err(error) => {
            log::warn!("no address for the {} upstream: {error}", name(upstream));
            return unavailable(StatusCode::BAD_GATEWAY);
        }
    };
    let (parts, body) = request.into_parts();
    let repeatable = is_repeatable(&parts.method, &parts.headers);
    let headers = request_headers(&parts.headers, &parts.uri, peer);
    let path_and_query = parts
        .uri
        .path_and_query()
        .map_or("/", |p| p.as_str())
        .to_owned();
    let build = |body: Body| {
        let mut upstream_request = http::Request::new(body);
        *upstream_request.method_mut() = parts.method.clone();
        *upstream_request.uri_mut() = Uri::try_from(path_and_query.as_str()).unwrap_or_default();
        *upstream_request.version_mut() = Version::HTTP_11;
        *upstream_request.headers_mut() = headers.clone();
        upstream_request
    };
    // A request with a body is sent once: it is only moved to another
    // address while no byte of it has left.
    let mut body = Some(body);
    let mut last = unavailable(StatusCode::BAD_GATEWAY);
    let order = pool.order(&addresses, affinity);
    let attempts = if repeatable {
        ATTEMPTS
    } else {
        order.len().max(1)
    };
    for address in order.into_iter().cycle().take(attempts) {
        let Some(this_body) = (if repeatable {
            Some(Body::empty())
        } else {
            body.take()
        }) else {
            break;
        };
        let mut pending = Some(build(this_body));
        // A kept connection may have closed meanwhile: then the request comes
        // back unsent and goes on a new connection.
        let mut sender = pool.idle(address);
        let response = loop {
            let mut current = match sender.take() {
                Some(current) => current,
                None => match pool.connect(address).await {
                    Ok(fresh) => fresh,
                    Err(error) => {
                        log::warn!("connecting to {address} failed: {error}");
                        body = pending.take().map(|r| r.into_body());
                        break None;
                    }
                },
            };
            let request = pending.take().expect("request");
            match tokio::time::timeout(
                proxy.config.response_timeout,
                current.try_send_request(request),
            )
            .await
            {
                Err(_) => {
                    log::warn!("{address} sent no response headers in time");
                    return unavailable(StatusCode::GATEWAY_TIMEOUT);
                }
                Ok(Ok(response)) => {
                    pool.release(address, current);
                    break Some(response);
                }
                Ok(Err(error)) => {
                    let mut error: TrySendError<_> = error;
                    match error.take_message() {
                        Some(unsent) => {
                            pending = Some(unsent);
                            continue;
                        }
                        None => {
                            log::warn!("{address} failed while answering");
                            return unavailable(StatusCode::BAD_GATEWAY);
                        }
                    }
                }
            }
        };
        let Some(response) = response else {
            if !repeatable && body.is_none() {
                break;
            }
            continue;
        };
        let status = response.status();
        if repeatable
            && matches!(
                status,
                StatusCode::BAD_GATEWAY | StatusCode::SERVICE_UNAVAILABLE
            )
        {
            last = response_from(response);
            continue;
        }
        return response_from(response);
    }
    last
}

/// `GET`, `HEAD` and `OPTIONS` without a body can go to another address after
/// an error or a 502/503, as the edge does.
fn is_repeatable(method: &Method, headers: &HeaderMap) -> bool {
    matches!(*method, Method::GET | Method::HEAD | Method::OPTIONS)
        && !headers.contains_key(header::TRANSFER_ENCODING)
        && headers
            .get(header::CONTENT_LENGTH)
            .is_none_or(|v| v.as_bytes() == b"0")
}

/// The headers sent upstream: the client's, less hop-by-hop headers and the
/// internal token, with `Host` kept and the client added to
/// `X-Forwarded-For`.
pub fn request_headers(incoming: &HeaderMap, uri: &Uri, peer: SocketAddr) -> HeaderMap {
    let mut headers = without_hop_by_hop(incoming);
    headers.remove(&INTERNAL_TOKEN);
    if !headers.contains_key(header::HOST)
        && let Some(authority) = uri.authority()
        && let Ok(value) = HeaderValue::from_str(authority.as_str())
    {
        headers.insert(header::HOST, value);
    }
    let forwarded_for = match incoming
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok())
    {
        Some(previous) => format!("{previous}, {}", peer.ip()),
        None => peer.ip().to_string(),
    };
    if let Ok(value) = HeaderValue::from_str(&forwarded_for) {
        headers.insert(HeaderName::from_static("x-forwarded-for"), value);
    }
    if !headers.contains_key("x-forwarded-proto") {
        headers.insert(
            HeaderName::from_static("x-forwarded-proto"),
            HeaderValue::from_static("http"),
        );
    }
    headers
}

/// `headers` without the hop-by-hop headers of RFC 9110 §7.6.1, including
/// those `Connection` names.
pub fn without_hop_by_hop(headers: &HeaderMap) -> HeaderMap {
    let listed: Vec<HeaderName> = headers
        .get_all(header::CONNECTION)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .filter_map(|name| HeaderName::from_bytes(name.trim().as_bytes()).ok())
        .collect();
    let mut kept = HeaderMap::with_capacity(headers.len());
    for (name, value) in headers {
        let hop = matches!(
            name.as_str(),
            "connection"
                | "keep-alive"
                | "proxy-connection"
                | "proxy-authenticate"
                | "proxy-authorization"
                | "te"
                | "trailer"
                | "transfer-encoding"
                | "upgrade"
        ) || listed.contains(name);
        if !hop {
            kept.append(name.clone(), value.clone());
        }
    }
    kept
}

fn response_from(response: http::Response<hyper::body::Incoming>) -> Response {
    let (mut parts, body) = response.into_parts();
    parts.headers = without_hop_by_hop(&parts.headers);
    Response::from_parts(parts, Body::new(body))
}

/// FastAPI's own 404 body, so a client sees the same answer it gets for an
/// unknown route.
fn not_found() -> Response {
    (
        StatusCode::NOT_FOUND,
        [
            (header::CONTENT_TYPE, "application/json"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        r#"{"detail":"Not Found"}"#,
    )
        .into_response()
}

fn unavailable(status: StatusCode) -> Response {
    let detail = if status == StatusCode::GATEWAY_TIMEOUT {
        r#"{"detail":"The service did not answer in time"}"#
    } else {
        r#"{"detail":"The service is unavailable"}"#
    };
    (
        status,
        [
            (header::CONTENT_TYPE, "application/json"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        detail,
    )
        .into_response()
}

fn name(upstream: Option<Upstream>) -> &'static str {
    upstream.map_or("frontend", Upstream::name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hop_by_hop_and_internal_headers_never_reach_the_application() {
        let mut incoming = HeaderMap::new();
        incoming.insert(
            header::CONNECTION,
            HeaderValue::from_static("keep-alive, x-drop"),
        );
        incoming.insert("x-drop", HeaderValue::from_static("1"));
        incoming.insert(header::TE, HeaderValue::from_static("trailers"));
        incoming.insert(header::UPGRADE, HeaderValue::from_static("websocket"));
        incoming.insert(
            "x-lakespace-internal-token",
            HeaderValue::from_static("secret"),
        );
        incoming.insert(header::AUTHORIZATION, HeaderValue::from_static("Bearer t"));
        incoming.append(header::COOKIE, HeaderValue::from_static("a=1"));
        incoming.insert("x-forwarded-for", HeaderValue::from_static("203.0.113.9"));
        incoming.insert("x-forwarded-proto", HeaderValue::from_static("https"));
        let uri: Uri = "http://lakespace.example/api/v1/auth/me".parse().unwrap();
        let headers = request_headers(&incoming, &uri, SocketAddr::from(([10, 0, 0, 2], 5)));
        for gone in [
            "connection",
            "x-drop",
            "te",
            "upgrade",
            "x-lakespace-internal-token",
        ] {
            assert!(!headers.contains_key(gone), "{gone} was forwarded");
        }
        assert_eq!(headers[header::AUTHORIZATION], "Bearer t");
        assert_eq!(headers[header::COOKIE], "a=1");
        assert_eq!(headers[header::HOST], "lakespace.example");
        assert_eq!(headers["x-forwarded-for"], "203.0.113.9, 10.0.0.2");
        assert_eq!(headers["x-forwarded-proto"], "https");
    }

    #[test]
    fn only_bodyless_reads_are_repeated() {
        let empty = HeaderMap::new();
        assert!(is_repeatable(&Method::GET, &empty));
        assert!(!is_repeatable(&Method::POST, &empty));
        let mut with_body = HeaderMap::new();
        with_body.insert(header::CONTENT_LENGTH, HeaderValue::from_static("3"));
        assert!(!is_repeatable(&Method::GET, &with_body));
    }
}
