//! `lakespace-gateway --config <file>`: the LakeSpace engine gateway process.
//!
//! Serves Flight SQL and Spark Connect (for internal notebooks, signed in
//! by identity assertion) on the configured address, with TLS unless the
//! address is loopback, and, when `metrics_listen` is set, Prometheus metrics at
//! `GET /metrics` on that loopback address. Prints `lakespace-gateway listening on <address>` once it accepts
//! connections. On SIGINT or SIGTERM it turns not ready, refuses new
//! statements, gives running ones `drain_secs`, cancels the rest and stops.
//! A configuration it cannot apply stops it before it listens, with exit
//! status 2; the message names the setting, never a value from the file.

use std::io::Write as _;
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

use arrow_flight::flight_service_server::FlightServiceServer;
use futures::TryStreamExt;
use lakespace_gateway::assertion::AssertionVerifier;
use lakespace_gateway::config::GatewayConfig;
use lakespace_gateway::coordinator::{Coordinator, audit_closed};
use lakespace_gateway::metrics;
use lakespace_gateway::queries::QueryLog;
use lakespace_gateway::spark::SparkConnectGateway;
use lakespace_gateway::static_policy::build;
use lakespace_gateway::{FlightSqlGateway, Sessions};
use lakespace_spark_connect::proto::spark_connect_service_server::SparkConnectServiceServer;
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
            eprintln!("lakespace-gateway: {e}");
            ExitCode::from(2)
        }
    }
}

async fn run() -> Result<(), String> {
    let mut args = std::env::args().skip(1);
    let path = match (args.next().as_deref(), args.next(), args.next()) {
        (Some("--config"), Some(path), None) => path,
        _ => return Err("usage: lakespace-gateway --config <file>".into()),
    };
    let text = std::fs::read_to_string(&path)
        .map_err(|_| "the configuration file cannot be read".to_owned())?;
    let config = GatewayConfig::parse(&text)?;
    // DR-007: no engine database with migrations this build does not know.
    for db in config.coordinator.iter().map(|c| c.db.as_str()).chain(
        config
            .databases
            .iter()
            .filter_map(|d| d.iceberg.engine_db.as_deref()),
    ) {
        lakespace_gateway::schema_version::check(db, "lakespace_engine").await?;
    }
    let built = build(&config, &text).await?;
    let pools = Arc::new(lakespace_gateway::pools::Pools::from_config(&config)?);
    let sessions = Sessions::with_pools(Duration::from_secs(config.session_ttl_secs), pools);
    let sessions = Arc::new(match &config.distributed {
        Some(d) => sessions.with_cluster(d),
        None => sessions,
    });
    let coordinator = match &config.coordinator {
        Some(c) => {
            // Fences every earlier instance of this name and closes what
            // they left open, before this one takes a statement.
            let (log, closed) = QueryLog::start(&c.db, "lakespace_engine", &c.name)
                .await
                .map_err(|_| "the query records cannot be reached".to_owned())?;
            audit_closed(&closed, lakespace_gateway::queries::RESTARTED);
            println!(
                "lakespace-gateway instance epoch {}: {} statement(s) earlier instances left open were closed",
                log.epoch(),
                closed.len()
            );
            Coordinator::new(
                Some(log),
                Duration::from_secs(c.heartbeat_secs),
                Duration::from_secs(c.retain_days * 24 * 3600),
            )
        }
        None => Coordinator::without_records(),
    };
    let _task_workers =
        lakespace_gateway::tasks::Runner::new(&built, sessions.clone(), coordinator.clone())
            .start(built.task_catalogs.clone());
    let mut service = FlightSqlGateway::new(built.auth, built.factory, sessions.clone())
        .with_coordinator(coordinator.clone());
    // Kept for the life of the process; the task ends with the runtime.
    let impersonations = built.impersonations.clone();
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
            impersonations,
        )?;
        service = service.with_assertions(Arc::new(verifier));
    }

    // Kept for the life of the process; the task ends with the runtime.
    let _reconciler = lakespace_gateway::ownership::start(
        &config,
        built.ownership.clone(),
        service.metrics(),
        coordinator.clone(),
    )
    .await?;

    if let Some(address) = config.metrics_listen {
        let listener = tokio::net::TcpListener::bind(address)
            .await
            .map_err(|_| format!("cannot listen on {address} for metrics"))?;
        let bound = listener
            .local_addr()
            .map_err(|_| "the metrics address is unknown".to_owned())?;
        println!("lakespace-gateway metrics on http://{bound}/metrics");
        tokio::spawn(metrics::serve(
            listener,
            service.metrics(),
            sessions.clone(),
            coordinator.clone(),
        ));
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
    println!("lakespace-gateway listening on {address}");
    coordinator.listening();

    // SIGINT or SIGTERM drains: not ready, no new statement, running ones
    // get `drain_secs`, then the rest are cancelled. A newer instance
    // fencing this one cancels at once. Either way the server then stops
    // taking calls and gets SHUTDOWN_GRACE for those still open.
    let shutdown_started = Arc::new(tokio::sync::Notify::new());
    let shutdown = {
        let (coordinator, sessions) = (coordinator.clone(), sessions.clone());
        let started = shutdown_started.clone();
        let drain = Duration::from_secs(config.drain_secs);
        async move {
            tokio::select! {
                _ = stopped() => {
                    // Whoever started the process may have stopped reading.
                    let _ = writeln!(std::io::stdout(), "lakespace-gateway draining");
                    coordinator.drain(&sessions, drain).await;
                }
                _ = coordinator.fenced() => {
                    sessions.cancel_everything(lakespace_gateway::cancel::SHUTDOWN);
                }
            }
            started.notify_one();
        }
    };
    let spark = SparkConnectServiceServer::new(SparkConnectGateway::new(&service));
    let serve = server
        .add_service(FlightServiceServer::new(service))
        .add_service(spark)
        .serve_with_incoming_shutdown(
            tokio_stream::wrappers::TcpListenerStream::new(listener)
                .map_ok(lakespace_gateway::connection::FlightSocket::new),
            shutdown,
        );
    tokio::pin!(serve);
    let served = tokio::select! {
        r = &mut serve => r.map_err(|_| "the server stopped with an error".to_owned()),
        _ = async {
            shutdown_started.notified().await;
            tokio::time::sleep(SHUTDOWN_GRACE).await;
        } => Ok(()),
    };
    // Closes what is still open and records the instance stopped.
    if coordinator.stop().await.is_err() {
        eprintln!("lakespace-gateway: the query records could not be closed at stop");
    }
    if coordinator.is_fenced() {
        return Err("a newer instance of this gateway's name fenced it".into());
    }
    served
}

/// How long calls still open after the drain may take before the process
/// exits anyway.
const SHUTDOWN_GRACE: Duration = Duration::from_secs(10);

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
