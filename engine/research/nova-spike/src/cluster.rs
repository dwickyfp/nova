//! Ballista clusters for the spike: everything in one process, or a scheduler
//! and executors as separate local processes (see `src/bin/nova-spike-node.rs`).
//! No containers are used.

use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

use ballista::prelude::{SessionConfigExt, SessionContextExt};
use ballista_core::serde::protobuf::scheduler_grpc_client::SchedulerGrpcClient;
use datafusion::error::{DataFusionError, Result};
use datafusion::execution::{SessionState, SessionStateBuilder};
use datafusion::prelude::{SessionConfig, SessionContext};
use nova_iceberg::evidence::{EvidenceSink, ExecutorIdentity};
use nova_iceberg::{PayloadObserver, StorageProfile, StorageProfiles};
use nova_iceberg_write::exec::{
    NovaWriteLogicalCodec, NovaWritePhysicalCodec, NovaWriteSliceableResolver,
};
use tokio::io::{AsyncBufReadExt, BufReader};

/// Name of the storage profile every spike process configures for the fixtures.
pub const WAREHOUSE_PROFILE: &str = "warehouse";

/// Storage profiles for one process: the fixture warehouse, plus a fake secret
/// (`canary`) so tests can prove profile configuration never reaches a plan.
pub fn profiles(warehouse: &Path, canary: &str) -> StorageProfiles {
    StorageProfiles::new().with_profile(
        WAREHOUSE_PROFILE,
        StorageProfile::local_fs(warehouse).with_private_prop("s3.secret-access-key", canary),
    )
}

/// Session configuration shared by client, scheduler and executors: the same
/// codecs in the same order, plus this process's storage profiles. The write
/// codecs wrap the scan codecs and add the write target and write exec.
pub fn ballista_config(
    profiles: StorageProfiles,
    observer: Option<Arc<dyn PayloadObserver>>,
) -> SessionConfig {
    let (logical, physical) = match observer {
        Some(o) => (
            NovaWriteLogicalCodec::with_observer(o.clone()),
            NovaWritePhysicalCodec::with_observer(o),
        ),
        None => (
            NovaWriteLogicalCodec::default(),
            NovaWritePhysicalCodec::default(),
        ),
    };
    SessionConfig::new_with_ballista()
        .with_ballista_logical_extension_codec(Arc::new(logical))
        .with_ballista_physical_extension_codec(Arc::new(physical))
        .with_ballista_partition_sliceable_resolver(Arc::new(NovaWriteSliceableResolver))
        .with_target_partitions(4)
        .with_extension(Arc::new(profiles))
}

pub fn state(config: SessionConfig) -> SessionState {
    SessionStateBuilder::new()
        .with_default_features()
        .with_config(config)
        .build()
}

/// Adds the executor-only extensions: its identity and the evidence sink.
pub fn executor_config(config: SessionConfig, label: &str, evidence: &Path) -> SessionConfig {
    config
        .with_extension(Arc::new(ExecutorIdentity {
            label: label.to_string(),
        }))
        .with_extension(Arc::new(EvidenceSink::new(evidence)))
}

pub async fn connect(url: &str) -> SchedulerGrpcClient<tonic::transport::Channel> {
    loop {
        match SchedulerGrpcClient::connect(url.to_string()).await {
            Ok(c) => return c,
            Err(_) => tokio::time::sleep(Duration::from_millis(50)).await,
        }
    }
}

/// Starts a scheduler on a free port and returns its URL.
pub async fn start_scheduler(
    profiles: StorageProfiles,
    observer: Option<Arc<dyn PayloadObserver>>,
) -> Result<String> {
    let st = state(ballista_config(profiles, observer));
    let addr = ballista_scheduler::standalone::new_standalone_scheduler_from_state(&st)
        .await
        .map_err(|e| DataFusionError::External(e.into()))?;
    Ok(format!("http://localhost:{}", addr.port()))
}

/// Starts one executor polling `url`.
pub async fn start_executor(
    url: &str,
    profiles: StorageProfiles,
    label: &str,
    evidence: &Path,
    vcores: usize,
    observer: Option<Arc<dyn PayloadObserver>>,
) -> Result<()> {
    let st = state(executor_config(
        ballista_config(profiles, observer),
        label,
        evidence,
    ));
    ballista_executor::new_standalone_executor_from_state(connect(url).await, vcores, &st)
        .await
        .map_err(|e| DataFusionError::External(e.into()))
}

/// A client context connected to `url`.
pub async fn client(
    url: &str,
    profiles: StorageProfiles,
    observer: Option<Arc<dyn PayloadObserver>>,
) -> Result<SessionContext> {
    SessionContext::remote_with_state(url, state(ballista_config(profiles, observer))).await
}

/// A scheduler and `executors` executors inside this process.
pub async fn start_in_process(
    warehouse: &Path,
    canary: &str,
    executors: usize,
    vcores: usize,
    evidence: &Path,
    observer: Option<Arc<dyn PayloadObserver>>,
) -> Result<SessionContext> {
    start_in_process_with(
        profiles(warehouse, canary),
        executors,
        vcores,
        evidence,
        observer,
    )
    .await
}

/// Like [`start_in_process`], with the same storage profiles in every role.
pub async fn start_in_process_with(
    profiles: StorageProfiles,
    executors: usize,
    vcores: usize,
    evidence: &Path,
    observer: Option<Arc<dyn PayloadObserver>>,
) -> Result<SessionContext> {
    let url = start_scheduler(profiles.clone(), observer.clone()).await?;
    for i in 0..executors {
        start_executor(
            &url,
            profiles.clone(),
            &format!("exec-{i}"),
            evidence,
            vcores,
            observer.clone(),
        )
        .await?;
    }
    client(&url, profiles, observer).await
}

/// Child processes killed on drop.
pub struct Processes {
    children: Vec<Child>,
    pub scheduler_url: String,
}

impl Drop for Processes {
    fn drop(&mut self) {
        for c in &mut self.children {
            let _ = c.kill();
            let _ = c.wait();
        }
    }
}

/// A scheduler and `executors` executors as separate OS processes.
pub async fn start_processes(
    node_binary: &Path,
    warehouse: &Path,
    canary_env: &str,
    executors: usize,
    vcores: usize,
    evidence: &Path,
) -> Result<Processes> {
    let mut procs = Processes {
        children: Vec::new(),
        scheduler_url: String::new(),
    };
    let mut sched = spawn(
        node_binary,
        &["scheduler", "--warehouse", &path_str(warehouse)],
        canary_env,
    )?;
    procs.scheduler_url = read_marker(&mut sched, "SCHEDULER_URL=").await?;
    procs.children.push(sched);
    for i in 0..executors {
        let label = format!("proc-exec-{i}");
        let mut child = spawn(
            node_binary,
            &[
                "executor",
                "--scheduler",
                &procs.scheduler_url,
                "--warehouse",
                &path_str(warehouse),
                "--label",
                &label,
                "--evidence",
                &path_str(evidence),
                "--vcores",
                &vcores.to_string(),
            ],
            canary_env,
        )?;
        read_marker(&mut child, "EXECUTOR_READY").await?;
        procs.children.push(child);
    }
    Ok(procs)
}

fn spawn(binary: &Path, args: &[&str], canary: &str) -> Result<Child> {
    Command::new(binary)
        .args(args)
        // The canary reaches each process's own storage profile through its environment only.
        .env("NOVA_SPIKE_PROFILE_CANARY", canary)
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .map_err(|e| DataFusionError::External(e.into()))
}

async fn read_marker(child: &mut Child, marker: &str) -> Result<String> {
    let stdout = child.stdout.take().expect("piped");
    let stdout = tokio::process::ChildStdout::from_std(stdout)
        .map_err(|e| DataFusionError::External(e.into()))?;
    let mut lines = BufReader::new(stdout).lines();
    let wait = async {
        while let Some(line) = lines.next_line().await? {
            if let Some(rest) = line.strip_prefix(marker) {
                // Keep draining stdout so the child never blocks on a full pipe.
                tokio::spawn(async move { while let Ok(Some(_)) = lines.next_line().await {} });
                return Ok::<_, std::io::Error>(rest.to_string());
            }
        }
        Err(std::io::Error::other(format!(
            "process exited before printing {marker}"
        )))
    };
    tokio::time::timeout(Duration::from_secs(60), wait)
        .await
        .map_err(|_| DataFusionError::Execution(format!("timed out waiting for {marker}")))?
        .map_err(|e| DataFusionError::External(e.into()))
}

fn path_str(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

/// Directory for evidence files under `engine/target/r1-evidence`.
pub fn evidence_dir() -> PathBuf {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target/r1-evidence");
    std::fs::create_dir_all(&dir).expect("evidence dir");
    dir.canonicalize().expect("evidence dir")
}
