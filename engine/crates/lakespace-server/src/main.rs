//! `lakespace-server`: settings from `LAKESPACE_SERVER_*`, then serve until
//! SIGTERM or SIGINT, draining open requests for at most
//! `LAKESPACE_SERVER_DRAIN_TIMEOUT_SECONDS`.

use std::process::ExitCode;

use lakespace_server::config::Config;
use lakespace_server::proxy::Proxy;
use lakespace_server::{logger, server};
use tokio::net::TcpListener;
use tokio::sync::watch;

fn main() -> ExitCode {
    logger::init(std::env::var("LAKESPACE_SERVER_LOG").ok().as_deref());
    let config = match Config::from_lookup(|name| std::env::var(name).ok()) {
        Ok(config) => config,
        Err(message) => {
            log::error!("{message}");
            return ExitCode::from(2);
        }
    };
    // Two workers on the 2-vCPU service (backend roadmap, "Implementation
    // choices"), unless the deployment says otherwise.
    let workers = std::env::var("LAKESPACE_SERVER_WORKERS")
        .ok()
        .and_then(|v| v.parse::<usize>().ok())
        .filter(|n| *n > 0)
        .unwrap_or(2);
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .worker_threads(workers)
        .max_blocking_threads(4)
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(error) => {
            log::error!("cannot start the runtime: {error}");
            return ExitCode::FAILURE;
        }
    };
    match runtime.block_on(run(config)) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            log::error!("{error}");
            ExitCode::FAILURE
        }
    }
}

async fn run(config: Config) -> std::io::Result<()> {
    let public = TcpListener::bind(config.listen).await?;
    let health = TcpListener::bind(config.health_listen).await?;
    log::info!(
        "serving on {} (health on {})",
        config.listen,
        config.health_listen
    );
    let drain = config.drain_timeout;
    let (stop, stopped) = watch::channel(false);
    let wait = |mut stopped: watch::Receiver<bool>| async move {
        let _ = stopped.wait_for(|s| *s).await;
    };
    let proxy = Proxy::new(config);
    let public_task = tokio::spawn(server::serve(
        public,
        server::public_router(proxy),
        wait(stopped.clone()),
    ));
    let health_task = tokio::spawn(server::serve(
        health,
        server::health_router(),
        wait(stopped),
    ));
    shutdown_signal().await;
    log::info!("stopping: draining open requests for at most {drain:?}");
    let _ = stop.send(true);
    let drained = tokio::time::timeout(drain, async {
        let _ = public_task.await;
        let _ = health_task.await;
    })
    .await;
    if drained.is_err() {
        log::warn!("open requests did not finish within the drain timeout");
    }
    Ok(())
}

async fn shutdown_signal() {
    use tokio::signal::unix::{SignalKind, signal};
    match signal(SignalKind::terminate()) {
        Ok(mut terminate) => {
            tokio::select! {
                _ = terminate.recv() => {}
                _ = tokio::signal::ctrl_c() => {}
            }
        }
        Err(_) => {
            let _ = tokio::signal::ctrl_c().await;
        }
    }
}
