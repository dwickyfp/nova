//! `nova-gateway --config <file>`: the Nova engine gateway process.
//!
//! Serves Flight SQL on the configured address, with TLS unless the address
//! is loopback, and, when `metrics_listen` is set, Prometheus metrics at
//! `GET /metrics` on that loopback address. Prints `nova-gateway listening on <address>` once it accepts
//! connections, and stops on SIGINT or SIGTERM after in-flight calls end.
//! A configuration it cannot apply stops it before it listens, with exit
//! status 2; the message names the setting, never a value from the file.

use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

use arrow_flight::flight_service_server::FlightServiceServer;
use nova_gateway::assertion::AssertionVerifier;
use nova_gateway::config::GatewayConfig;
use nova_gateway::metrics;
use nova_gateway::static_policy::build;
use nova_gateway::{FlightSqlGateway, Sessions};
use tonic::transport::{Identity, Server, ServerTlsConfig};

/// Stack of each runtime thread. Planning recurses over the plan tree, and
/// an Iceberg scan plans inside it; the 2 MiB default overflows on
/// ordinary queries.
const THREAD_STACK: usize = 16 << 20;

fn main() -> ExitCode {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .thread_stack_size(THREAD_STACK)
        .build();
    let result = match runtime {
        Ok(rt) => rt.block_on(run()),
        Err(_) => Err("the runtime cannot start".to_owned()),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("nova-gateway: {e}");
            ExitCode::from(2)
        }
    }
}

async fn run() -> Result<(), String> {
    let mut args = std::env::args().skip(1);
    let path = match (args.next().as_deref(), args.next(), args.next()) {
        (Some("--config"), Some(path), None) => path,
        _ => return Err("usage: nova-gateway --config <file>".into()),
    };
    let text = std::fs::read_to_string(&path)
        .map_err(|_| "the configuration file cannot be read".to_owned())?;
    let config = GatewayConfig::parse(&text)?;
    let built = build(&config, &text).await?;
    let pools = Arc::new(nova_gateway::pools::Pools::from_config(&config)?);
    let sessions = Arc::new(Sessions::with_pools(
        Duration::from_secs(config.session_ttl_secs),
        pools,
    ));
    let mut service = FlightSqlGateway::new(built.auth, built.factory, sessions.clone());
    if !config.assertion_keys.is_empty() {
        // Assertions issued before this start are refused, so the replay
        // cache need not survive a restart.
        let started_at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|_| "the system clock is before 1970".to_owned())?
            .as_secs();
        let verifier = AssertionVerifier::new(
            &config.assertion_keys,
            started_at,
            built.principals.clone(),
            built.policy.clone(),
        )?;
        service = service.with_assertions(Arc::new(verifier));
    }

    // Kept for the life of the process; the task ends with the runtime.
    let _reconciler =
        nova_gateway::ownership::start(&config, built.ownership.clone(), service.metrics()).await?;

    if let Some(address) = config.metrics_listen {
        let listener = tokio::net::TcpListener::bind(address)
            .await
            .map_err(|_| format!("cannot listen on {address} for metrics"))?;
        let bound = listener
            .local_addr()
            .map_err(|_| "the metrics address is unknown".to_owned())?;
        println!("nova-gateway metrics on http://{bound}/metrics");
        tokio::spawn(metrics::serve(listener, service.metrics(), sessions));
    }

    let mut server = Server::builder();
    if let Some(tls) = &config.tls {
        let cert = std::fs::read(&tls.cert)
            .map_err(|_| "the TLS certificate cannot be read".to_owned())?;
        let key = std::fs::read(&tls.key).map_err(|_| "the TLS key cannot be read".to_owned())?;
        server = server
            .tls_config(ServerTlsConfig::new().identity(Identity::from_pem(cert, key)))
            .map_err(|_| "the TLS identity is not valid".to_owned())?;
    }
    let listener = tokio::net::TcpListener::bind(config.listen)
        .await
        .map_err(|_| format!("cannot listen on {}", config.listen))?;
    let address = listener
        .local_addr()
        .map_err(|_| "the listen address is unknown".to_owned())?;
    println!("nova-gateway listening on {address}");
    server
        .add_service(FlightServiceServer::new(service))
        .serve_with_incoming_shutdown(
            tokio_stream::wrappers::TcpListenerStream::new(listener),
            stopped(),
        )
        .await
        .map_err(|_| "the server stopped with an error".to_owned())
}

/// Resolves on SIGINT or SIGTERM.
async fn stopped() {
    let interrupt = tokio::signal::ctrl_c();
    #[cfg(unix)]
    {
        let mut term =
            match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
                Ok(s) => s,
                Err(_) => {
                    let _ = interrupt.await;
                    return;
                }
            };
        tokio::select! {
            _ = interrupt => {}
            _ = term.recv() => {}
        }
    }
    #[cfg(not(unix))]
    let _ = interrupt.await;
}
