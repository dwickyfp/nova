//! The two listeners: the public origin and the private health check.

use std::future::Future;
use std::net::SocketAddr;
use std::sync::Arc;

use axum::Router;
use axum::routing::{any, get};
use tokio::net::TcpListener;

use crate::proxy::{Proxy, handle};

/// The public origin: every method and path goes through [`handle`].
pub fn public_router(proxy: Arc<Proxy>) -> Router {
    Router::new()
        .route("/", any(handle))
        .route("/{*path}", any(handle))
        .with_state(proxy)
}

/// `GET /healthz` on the private listener; nothing else.
pub fn health_router() -> Router {
    Router::new().route("/healthz", get(|| async { "ok\n" }))
}

/// Serves `router` on `listener` until `shutdown` completes, then stops
/// accepting and waits for open requests.
pub async fn serve(
    listener: TcpListener,
    router: Router,
    shutdown: impl Future<Output = ()> + Send + 'static,
) -> std::io::Result<()> {
    axum::serve(
        listener,
        router.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown)
    .await
}
