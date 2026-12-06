//! In-process Ballista clusters for tests: a scheduler and executors in one
//! process, with the same codecs and storage profiles the product uses.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use ballista::prelude::{SessionConfigExt, SessionContextExt};
use ballista_core::serde::protobuf::scheduler_grpc_client::SchedulerGrpcClient;
use datafusion::error::{DataFusionError, Result};
use datafusion::execution::{SessionState, SessionStateBuilder};
use datafusion::prelude::{SessionConfig, SessionContext};
use lakespace_iceberg::evidence::{EvidenceSink, ExecutorIdentity};
use lakespace_iceberg::{PayloadObserver, StorageProfile, StorageProfiles};
use lakespace_iceberg_write::exec::{
    LakeSpaceWriteLogicalCodec, LakeSpaceWritePhysicalCodec, LakeSpaceWriteSliceableResolver,
};

/// Name of the storage profile every test process configures for the fixtures.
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
            LakeSpaceWriteLogicalCodec::with_observer(o.clone()),
            LakeSpaceWritePhysicalCodec::with_observer(o),
        ),
        None => (
            LakeSpaceWriteLogicalCodec::default(),
            LakeSpaceWritePhysicalCodec::default(),
        ),
    };
    SessionConfig::new_with_ballista()
        .with_ballista_logical_extension_codec(Arc::new(logical))
        .with_ballista_physical_extension_codec(Arc::new(physical))
        .with_ballista_partition_sliceable_resolver(Arc::new(LakeSpaceWriteSliceableResolver))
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

/// A scheduler and executors inside this process, each role with its own
/// storage profiles: `executor_profiles(i)` builds executor `i`'s, so
/// executors share no credential cache.
pub async fn start_in_process_roles(
    client_profiles: StorageProfiles,
    scheduler_profiles: StorageProfiles,
    executor_profiles: impl Fn(usize) -> StorageProfiles,
    executors: usize,
    vcores: usize,
    evidence: &Path,
    observer: Option<Arc<dyn PayloadObserver>>,
) -> Result<SessionContext> {
    let url = start_scheduler(scheduler_profiles, observer.clone()).await?;
    for i in 0..executors {
        start_executor(
            &url,
            executor_profiles(i),
            &format!("exec-{i}"),
            evidence,
            vcores,
            observer.clone(),
        )
        .await?;
    }
    client(&url, client_profiles, observer).await
}

/// Directory for test evidence files under `engine/target/test-evidence`.
pub fn evidence_dir() -> PathBuf {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target/test-evidence");
    std::fs::create_dir_all(&dir).expect("evidence dir");
    dir.canonicalize().expect("evidence dir")
}
