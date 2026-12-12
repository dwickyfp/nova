//! LakeSpace distributed workers.
//!
//! One binary runs either a Ballista scheduler or a Ballista executor with
//! LakeSpace's plan codecs (LakeSpace functions, Iceberg scans and writes)
//! and the process's own storage profiles. Plans name a storage profile, never
//! a credential: every worker loads its own table-scoped credentials from the
//! catalog as the principal its configuration names.
//!
//! An executor registers with the scheduler when it starts, so an executor
//! added to a running cluster takes tasks without restarting the scheduler or
//! the other executors. Nothing here scales the cluster by itself.

use std::collections::BTreeMap;
use std::fmt;
use std::sync::Arc;

use ballista_core::extension::SessionConfigExt;
use datafusion::execution::{SessionState, SessionStateBuilder};
use datafusion::prelude::SessionConfig;
use lakespace_iceberg::catalog::RestCatalogConfig;
use lakespace_iceberg::evidence::{EvidenceSink, ExecutorIdentity};
use lakespace_iceberg::{StorageProfile, StorageProfiles};
use lakespace_iceberg_write::exec::{
    LakeSpaceWriteLogicalCodec, LakeSpaceWritePhysicalCodec, LakeSpaceWriteSliceableResolver,
};
use serde::Deserialize;

/// A worker's configuration file. Holds catalog credentials: keep it in a
/// secrets file, never print it. Errors name a setting, never a value.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkerConfig {
    /// Address the gRPC (scheduler) or Flight (executor) service binds to.
    #[serde(default = "default_bind_host")]
    pub bind_host: String,
    /// Host name other cluster members reach this worker by (default: the
    /// `HOSTNAME` the process runs with, a container's own name).
    #[serde(default)]
    pub external_host: Option<String>,
    /// Scheduler: its gRPC port. Executor: its Flight (shuffle) port.
    pub port: u16,
    /// Executor: its gRPC port.
    #[serde(default)]
    pub grpc_port: Option<u16>,
    /// Executor: the scheduler, as `host:port`.
    #[serde(default)]
    pub scheduler: Option<String>,
    /// Executor: a name unique in the cluster (default: a new id).
    #[serde(default)]
    pub executor_id: Option<String>,
    /// Executor: task slots it offers (default: its CPUs).
    #[serde(default)]
    pub vcores: Option<usize>,
    /// Executor: directory for shuffle files.
    #[serde(default)]
    pub work_dir: Option<String>,
    /// Executor: memory for its tasks, in bytes (default: a share of the
    /// container's limit).
    #[serde(default)]
    pub memory_pool_bytes: Option<u64>,
    /// Executor: appends one line per scan partition it runs (its id, the
    /// table and files, no data or credentials), for acceptance checks.
    #[serde(default)]
    pub evidence_file: Option<String>,
    /// Storage profiles by the names plans use (the gateway's `lake.<database>`).
    pub profiles: BTreeMap<String, ProfileConfig>,
}

impl fmt::Debug for WorkerConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WorkerConfig")
            .field("external_host", &self.external_host)
            .field("port", &self.port)
            .field("profiles", &self.profiles.keys().collect::<Vec<_>>())
            .finish_non_exhaustive()
    }
}

/// One vended storage profile: the catalog and the principal this worker
/// loads table credentials as.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProfileConfig {
    pub uri: String,
    pub warehouse: String,
    /// `client_id:client_secret`. Never printed.
    pub credential: String,
    #[serde(default = "default_scope")]
    pub scope: String,
    /// Location every table of the profile lives under.
    pub lake_root: String,
    /// Non-secret storage settings: `s3.region`, `s3.endpoint`,
    /// `s3.path-style-access`.
    #[serde(default)]
    pub storage: BTreeMap<String, String>,
}

fn default_bind_host() -> String {
    "0.0.0.0".into()
}

fn default_scope() -> String {
    "PRINCIPAL_ROLE:ALL".into()
}

/// Storage keys a worker profile may not set: credentials are vended.
const SECRET_KEYS: [&str; 3] = [
    "s3.access-key-id",
    "s3.secret-access-key",
    "s3.session-token",
];

impl WorkerConfig {
    pub fn parse(text: &str) -> Result<Self, String> {
        let config: WorkerConfig = serde_json::from_str(text).map_err(|e| {
            // serde names the field and position, not the value.
            format!(
                "the worker configuration is not valid at line {} column {}",
                e.line(),
                e.column()
            )
        })?;
        let mut config = config;
        if config.external_host.is_none() {
            config.external_host = std::env::var("HOSTNAME").ok().filter(|h| !h.is_empty());
        }
        if config.external_host.is_none() {
            return Err(
                "the worker configuration names no external_host and HOSTNAME is unset".into(),
            );
        }
        if config.profiles.is_empty() {
            return Err("the worker configuration names no storage profile".into());
        }
        for (name, p) in &config.profiles {
            if let Some(k) = SECRET_KEYS.iter().find(|k| p.storage.contains_key(**k)) {
                return Err(format!(
                    "profile {name}: storage setting {k} is not allowed; credentials are vended"
                ));
            }
        }
        Ok(config)
    }

    /// The host other members reach this worker by (set by [`Self::parse`]).
    pub fn host(&self) -> &str {
        self.external_host.as_deref().unwrap_or_default()
    }

    /// The process's storage profiles: one vended profile each.
    pub fn storage_profiles(&self) -> StorageProfiles {
        let mut profiles = StorageProfiles::new();
        for (name, p) in &self.profiles {
            let mut profile = StorageProfile::vended(
                p.lake_root.clone(),
                RestCatalogConfig {
                    uri: p.uri.clone(),
                    warehouse: p.warehouse.clone(),
                    credential: p.credential.clone(),
                    scope: p.scope.clone(),
                },
            );
            for (k, v) in &p.storage {
                profile = profile.with_private_prop(k.clone(), v.clone());
            }
            profiles = profiles.with_profile(name, profile);
        }
        profiles
    }
}

/// The session configuration every cluster member shares: LakeSpace's
/// codecs, outermost first (LakeSpace functions, then Iceberg writes, which
/// wrap Iceberg scans, which wrap Ballista's), the partition resolver for
/// LakeSpace's scan and write nodes, and this process's storage profiles.
pub fn session_config(profiles: StorageProfiles) -> SessionConfig {
    let logical = lakespace_sql::plan::distributed::LakeSpaceLogicalCodec::new(Arc::new(
        LakeSpaceWriteLogicalCodec::default(),
    ));
    let physical = lakespace_sql::plan::distributed::LakeSpacePhysicalCodec::new(Arc::new(
        LakeSpaceWritePhysicalCodec::default(),
    ));
    SessionConfig::new_with_ballista()
        .with_ballista_logical_extension_codec(Arc::new(logical))
        .with_ballista_physical_extension_codec(Arc::new(physical))
        .with_ballista_partition_sliceable_resolver(Arc::new(LakeSpaceWriteSliceableResolver))
        .with_extension(Arc::new(profiles))
}

/// A session state from `config`, with this process's profiles added.
fn state(config: SessionConfig, profiles: &StorageProfiles) -> SessionState {
    SessionStateBuilder::new()
        .with_default_features()
        .with_config(config.with_extension(Arc::new(profiles.clone())))
        .build()
}

/// Runs a scheduler until SIGINT or SIGTERM.
pub async fn run_scheduler(config: WorkerConfig) -> Result<(), String> {
    use ballista_scheduler::cluster::BallistaCluster;
    use ballista_scheduler::config::SchedulerConfig;
    use ballista_scheduler::scheduler_process::start_server_with_shutdown;

    let profiles = config.storage_profiles();
    let base = session_config(profiles.clone());
    let producer = {
        let base = base.clone();
        Arc::new(move || base.clone())
    };
    let builder = {
        let profiles = profiles.clone();
        Arc::new(move |c: SessionConfig| Ok(state(c, &profiles)))
    };
    let scheduler = SchedulerConfig::default()
        .with_hostname(config.host().to_owned())
        .with_port(config.port)
        .with_override_config_producer(producer)
        .with_override_session_builder(builder)
        .with_partition_sliceable_resolver(Arc::new(LakeSpaceWriteSliceableResolver));
    let scheduler = SchedulerConfig {
        bind_host: config.bind_host.clone(),
        override_logical_codec: Some(base.ballista_logical_extension_codec()),
        override_physical_codec: Some(base.ballista_physical_extension_codec()),
        ..scheduler
    };
    let address = format!("{}:{}", config.bind_host, config.port)
        .parse()
        .map_err(|_| "bind_host and port do not form an address".to_owned())?;
    let cluster = BallistaCluster::new_from_config(&scheduler)
        .await
        .map_err(|_| "the scheduler state cannot start".to_owned())?;
    println!("lakespace-worker scheduler listening on {address}");
    start_server_with_shutdown(cluster, address, Arc::new(scheduler), shutdown)
        .await
        .map_err(|e| format!("the scheduler stopped: {e}"))
}

/// Runs an executor until SIGINT or SIGTERM (or the scheduler stops it).
pub async fn run_executor(config: WorkerConfig) -> Result<(), String> {
    use ballista_executor::executor_process::{ExecutorProcessConfig, start_executor_process};

    let scheduler = config
        .scheduler
        .as_deref()
        .ok_or_else(|| "an executor needs `scheduler` (host:port)".to_owned())?;
    let (scheduler_host, scheduler_port) = scheduler
        .rsplit_once(':')
        .and_then(|(h, p)| Some((h.to_owned(), p.parse::<u16>().ok()?)))
        .ok_or_else(|| "`scheduler` is not host:port".to_owned())?;
    let grpc_port = config
        .grpc_port
        .ok_or_else(|| "an executor needs `grpc_port`".to_owned())?;
    let defaults = ExecutorProcessConfig::default();
    let executor_id = config
        .executor_id
        .clone()
        .unwrap_or_else(|| defaults.executor_id.clone());
    let profiles = config.storage_profiles();
    let mut base = session_config(profiles).with_extension(Arc::new(ExecutorIdentity {
        label: executor_id.clone(),
    }));
    if let Some(path) = &config.evidence_file {
        base = base.with_extension(Arc::new(EvidenceSink::new(path)));
    }
    let producer = {
        let base = base.clone();
        Arc::new(move || base.clone())
    };
    let process = ExecutorProcessConfig {
        executor_id: executor_id.clone(),
        bind_host: config.bind_host.clone(),
        external_host: Some(config.host().to_owned()),
        port: config.port,
        grpc_port,
        scheduler_host,
        scheduler_port,
        vcores: config.vcores.unwrap_or(defaults.vcores),
        work_dir: config.work_dir.clone(),
        memory_pool_size: config.memory_pool_bytes,
        override_config_producer: Some(producer),
        override_logical_codec: Some(base.ballista_logical_extension_codec()),
        override_physical_codec: Some(base.ballista_physical_extension_codec()),
        ..defaults
    };
    println!(
        "lakespace-worker executor {executor_id} on {}:{} joining {scheduler}",
        config.host(),
        config.port
    );
    start_executor_process(Arc::new(process))
        .await
        .map_err(|e| format!("the executor stopped: {e}"))
}

async fn shutdown() {
    let ctrl_c = tokio::signal::ctrl_c();
    #[cfg(unix)]
    {
        let mut term =
            match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
                Ok(t) => t,
                Err(_) => {
                    let _ = ctrl_c.await;
                    return;
                }
            };
        tokio::select! {
            _ = ctrl_c => {}
            _ = term.recv() => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = ctrl_c.await;
    }
}

/// Freezes one input to the binding authorized for the statement.
pub type PinInput = fn(
    Arc<dyn datafusion::catalog::TableProvider>,
    usize,
) -> Option<Arc<dyn datafusion::catalog::TableProvider>>;

/// A gateway's connection to a cluster's scheduler: runs the reads a session
/// hands it ([`lakespace_sql::plan::cluster`]). Connects on first use and
/// again after a failure, so a scheduler that is down or restarting leaves
/// statements on the gateway instead of failing them.
pub struct ClusterClient {
    scheduler: String,
    partitions: usize,
    /// The storage profiles every worker has: only tables read through one
    /// of them go to the cluster.
    profiles: std::collections::BTreeSet<String>,
    pin: PinInput,
    ctx: tokio::sync::Mutex<Option<datafusion::prelude::SessionContext>>,
}

impl fmt::Debug for ClusterClient {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ClusterClient")
            .field("scheduler", &self.scheduler)
            .finish_non_exhaustive()
    }
}

impl ClusterClient {
    /// `scheduler` is `host:port`; `partitions` is the shuffle width of a
    /// distributed query; `profiles` are the storage profiles the workers
    /// have; `pin` freezes one input to its authorized binding.
    pub fn new(
        scheduler: String,
        partitions: usize,
        profiles: impl IntoIterator<Item = String>,
        pin: PinInput,
    ) -> Self {
        Self {
            scheduler,
            partitions,
            profiles: profiles.into_iter().collect(),
            pin,
            ctx: tokio::sync::Mutex::new(None),
        }
    }

    async fn context(&self) -> datafusion::error::Result<datafusion::prelude::SessionContext> {
        use ballista::prelude::SessionContextExt;
        let mut ctx = self.ctx.lock().await;
        if let Some(c) = ctx.as_ref() {
            return Ok(c.clone());
        }
        // The gateway reads no table data for a distributed query: its
        // session carries no storage profile.
        let state = SessionStateBuilder::new()
            .with_default_features()
            .with_config(
                session_config(StorageProfiles::new()).with_target_partitions(self.partitions),
            )
            .build();
        let c = datafusion::prelude::SessionContext::remote_with_state(
            &format!("df://{}", self.scheduler),
            state,
        )
        .await?;
        *ctx = Some(c.clone());
        Ok(c)
    }
}

#[async_trait::async_trait]
impl lakespace_sql::plan::cluster::Cluster for ClusterClient {
    fn pin(
        &self,
        provider: Arc<dyn datafusion::catalog::TableProvider>,
        partitions: usize,
    ) -> Option<Arc<dyn datafusion::catalog::TableProvider>> {
        let pinned = (self.pin)(provider, partitions)?;
        let table = pinned.downcast_ref::<lakespace_iceberg::LakeSpaceIcebergTableProvider>()?;
        self.profiles
            .contains(&table.binding().storage_profile)
            .then_some(pinned)
    }

    async fn execute(
        &self,
        plan: datafusion::logical_expr::LogicalPlan,
    ) -> datafusion::error::Result<datafusion::physical_plan::SendableRecordBatchStream> {
        use futures::StreamExt;
        // A distributed stream submits its job when first polled: wait for
        // the first batch (or the end), so a cluster that cannot take the
        // job refuses here, before any row reaches the client.
        let run = async {
            let ctx = self.context().await?;
            let mut stream = datafusion::dataframe::DataFrame::new(ctx.state(), plan)
                .execute_stream()
                .await?;
            let schema = stream.schema();
            let first = match stream.next().await {
                Some(Ok(batch)) => Some(batch),
                Some(Err(e)) => return Err(e),
                None => None,
            };
            let rest = futures::stream::iter(first.map(Ok)).chain(stream);
            Ok(Box::pin(
                datafusion::physical_plan::stream::RecordBatchStreamAdapter::new(schema, rest),
            )
                as datafusion::physical_plan::SendableRecordBatchStream)
        };
        match run.await {
            Ok(stream) => Ok(stream),
            Err(e) => {
                // Connect again next time: the scheduler may have restarted.
                *self.ctx.lock().await = None;
                log::warn!(
                    "cluster {}: a query runs on the gateway instead: {e}",
                    self.scheduler
                );
                Err(e)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const VALID: &str = r#"{
        "external_host": "executor-1", "port": 50051, "grpc_port": 50052,
        "scheduler": "scheduler:50050", "executor_id": "exec-1", "vcores": 2,
        "profiles": {"lake.sales": {
            "uri": "http://polaris:8181/api/catalog", "warehouse": "lakespace",
            "credential": "id:not-a-real-secret", "lake_root": "s3://lake/warehouse",
            "storage": {"s3.region": "us-east-1"}}}
    }"#;

    #[test]
    fn a_valid_configuration_builds_its_profiles() {
        let c = WorkerConfig::parse(VALID).unwrap();
        assert_eq!(c.bind_host, "0.0.0.0");
        let p = c.storage_profiles();
        assert!(p.root_uri("lake.sales").is_ok());
    }

    #[test]
    fn debug_output_and_errors_never_carry_the_credential() {
        let c = WorkerConfig::parse(VALID).unwrap();
        assert!(!format!("{c:?}").contains("not-a-real-secret"));
        let bad = VALID.replace("\"port\": 50051", "\"port\": \"not-a-real-secret\"");
        let e = WorkerConfig::parse(&bad).unwrap_err();
        assert!(!e.contains("not-a-real-secret"), "{e}");
    }

    #[test]
    fn a_storage_key_in_the_configuration_is_refused() {
        let bad = VALID.replace(
            "\"s3.region\": \"us-east-1\"",
            "\"s3.secret-access-key\": \"x\"",
        );
        assert!(
            WorkerConfig::parse(&bad)
                .unwrap_err()
                .contains("credentials are vended")
        );
    }

    #[test]
    fn unknown_settings_and_missing_profiles_are_refused() {
        assert!(WorkerConfig::parse(&VALID.replace("\"vcores\"", "\"cores\"")).is_err());
        let none = r#"{"external_host": "h", "port": 1, "profiles": {}}"#;
        assert!(WorkerConfig::parse(none).is_err());
    }
}
