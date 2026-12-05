//! Table maintenance as a service (M4-009, engine side).
//!
//! [`Maintenance`] is what the SQL surface calls for
//! `ALTER TABLE t OPTIMIZE | EXPIRE SNAPSHOTS | REMOVE ORPHAN FILES |
//! REWRITE MANIFESTS [DRY RUN]`, `SHOW TABLE HEALTH` and the maintenance
//! history:
//!
//! - [`Maintenance::submit`] turns an action into a maintenance job on the
//!   durable [`scheduler`](crate::scheduler) and returns its ID (an open job
//!   of the same kind on the table is returned instead of a second one). A
//!   `DRY RUN` runs at once, changes nothing, and returns what the action
//!   would do.
//! - [`Maintenance`] is the [`JobRunner`] of those jobs. Every run resolves
//!   the table's effective policy ([`policy`](crate::policy)) first: a kind
//!   the policy disables (or whose policy content is invalid) is skipped
//!   with the reason, and values a statement asks for never go below LakeSpace's
//!   safety floors.
//! - [`Maintenance::enqueue_recommended`] schedules what the table's health
//!   recommends (the automatic path).
//! - [`Maintenance::health`] collects and records a table's health, as a
//!   `SHOW TABLE HEALTH` row; [`Maintenance::history`] lists jobs and their
//!   audited runs.
//!
//! Errors: a commit conflict, a busy or frozen commit gate and other
//! transient failures are retried with backoff; invalid input fails at once;
//! an orphan sweep stopped by its safety checks is put on hold for an
//! operator.

use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use iceberg::{Error, ErrorKind, Result};
use serde::{Deserialize, Serialize};

use crate::compaction::{Sort, rewrite_data_files};
use crate::deletes::{DeleteOptions, rewrite_delete_files};
use crate::expire::{ExpireOptions, expire_snapshots};
use crate::health::{HealthOptions, TableHealth, collect_health, recommend};
use crate::intent::MaintenanceRun;
use crate::manifests::rewrite_manifests;
use crate::orphan::{ORPHAN_ABORTED, remove_orphans};
use crate::pins::SnapshotPins;
use crate::policy::{
    EffectivePolicy, PolicySource, SafetyFloors, Setting, Strategy, resolve_policy,
};
use crate::scheduler::{
    Enqueued, Job, JobKind, JobResult, JobRunner, JobSpec, LeaseWatch, MaintenanceScheduler,
    RETRYABLE,
};
use crate::stats::{StatsOptions, refresh_statistics};
use crate::ttl::apply_row_ttl;
use crate::txn::Coordinator;

/// A maintenance action, as `ALTER TABLE` states it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "SCREAMING_SNAKE_CASE")]
pub enum Action {
    Optimize {
        /// `STRATEGY = BINPACK | SORT`; default the policy's.
        strategy: Option<Strategy>,
        /// `TARGET_FILE_SIZE = n` (bytes), within the floors.
        target_file_size: Option<u64>,
    },
    ExpireSnapshots {
        /// `OLDER THAN d`: never younger than the snapshot-age floor.
        older_than: Option<Duration>,
        /// `RETAIN LAST n`: never fewer than the floor.
        retain_last: Option<usize>,
    },
    RemoveOrphanFiles {
        /// `OLDER THAN d`: never younger than the orphan-age floor.
        older_than: Option<Duration>,
    },
    RewriteManifests,
    RewriteDeleteFiles,
    RowTtl,
    RefreshStatistics,
}

impl Action {
    pub fn kind(&self) -> JobKind {
        match self {
            Self::Optimize { .. } => JobKind::RewriteDataFiles,
            Self::ExpireSnapshots { .. } => JobKind::ExpireSnapshots,
            Self::RemoveOrphanFiles { .. } => JobKind::RemoveOrphans,
            Self::RewriteManifests => JobKind::RewriteManifests,
            Self::RewriteDeleteFiles => JobKind::RewriteDeleteFiles,
            Self::RowTtl => JobKind::RowTtl,
            Self::RefreshStatistics => JobKind::RefreshStatistics,
        }
    }

    /// The action a job of `kind` runs when nobody stated options.
    pub fn default_for(kind: JobKind) -> Self {
        match kind {
            JobKind::RewriteDataFiles => Self::Optimize {
                strategy: None,
                target_file_size: None,
            },
            JobKind::ExpireSnapshots => Self::ExpireSnapshots {
                older_than: None,
                retain_last: None,
            },
            JobKind::RemoveOrphans => Self::RemoveOrphanFiles { older_than: None },
            JobKind::RewriteManifests => Self::RewriteManifests,
            JobKind::RewriteDeleteFiles => Self::RewriteDeleteFiles,
            JobKind::RowTtl => Self::RowTtl,
            JobKind::RefreshStatistics => Self::RefreshStatistics,
        }
    }
}

/// What [`Maintenance::submit`] did.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "result", rename_all = "snake_case")]
pub enum Submitted {
    /// The action was queued as a job (or an open job already covers it).
    Job { job_id: String, duplicate: bool },
    /// A dry run: what the action would do. Nothing changed.
    DryRun {
        /// The audit row of the dry run, when the action audits dry runs.
        run_id: Option<String>,
        report: serde_json::Value,
    },
    /// The policy disables this kind of maintenance on the table.
    Skipped { reason: String },
}

/// One `SHOW TABLE HEALTH` row (the catalog and schema names are the
/// caller's to add).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct HealthRow {
    pub table: String,
    pub snapshot_count: usize,
    pub data_file_count: u64,
    pub small_file_ratio: f64,
    pub delete_vector_ratio: f64,
    pub oldest_snapshot_at_ms: Option<i64>,
    pub last_optimize_at_ms: Option<i64>,
    pub recommended_action: String,
}

impl From<&TableHealth> for HealthRow {
    fn from(h: &TableHealth) -> Self {
        Self {
            table: h.table.clone(),
            snapshot_count: h.snapshot_count,
            data_file_count: h.data_file_count,
            small_file_ratio: h.small_file_ratio,
            delete_vector_ratio: h.delete_vector_ratio,
            oldest_snapshot_at_ms: h.oldest_snapshot_at_ms,
            last_optimize_at_ms: h.last_optimize_at_ms(),
            recommended_action: h.recommended_action().to_string(),
        }
    }
}

/// A table's maintenance history: its jobs (newest first) and the audited
/// runs (newest first).
#[derive(Debug, Clone, PartialEq)]
pub struct History {
    pub jobs: Vec<Job>,
    pub runs: Vec<MaintenanceRun>,
}

/// The offsets of the streams on a table, which snapshot expiry keeps
/// (with every later snapshot of `main`). Implemented by the engine object
/// catalog; an error fails the expiry rather than expire unprotected.
#[async_trait::async_trait]
pub trait StreamOffsets: Send + Sync {
    /// The offset of each live stream on the table with Iceberg UUID
    /// `table_uuid`; `None` is an offset before the table's first snapshot.
    async fn stream_offsets(&self, table_uuid: &str) -> Result<Vec<Option<i64>>>;
}

/// The maintenance service of one engine process.
pub struct Maintenance {
    /// Commits as the maintenance principal.
    pub coordinator: Coordinator,
    pub pins: SnapshotPins,
    pub policies: Arc<dyn PolicySource>,
    pub floors: SafetyFloors,
    pub scheduler: Arc<MaintenanceScheduler>,
    /// The pool jobs are queued in.
    pub pool: String,
    /// Stream offsets that snapshot expiry keeps; `None` where no stream
    /// can exist (no object catalog).
    pub streams: Option<Arc<dyn StreamOffsets>>,
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or_default()
}

fn invalid(msg: String) -> Error {
    Error::new(ErrorKind::DataInvalid, msg)
}

fn to_json<T: Serialize>(v: &T) -> serde_json::Value {
    serde_json::to_value(v).unwrap_or(serde_json::Value::Null)
}

/// Why a kind of maintenance is off, from its `enabled` setting and the
/// policy notes about it.
fn disabled(what: &str, p: &EffectivePolicy, enabled: &Setting<bool>) -> String {
    let source = serde_json::to_string(&enabled.source).unwrap_or_default();
    let notes: Vec<&str> = p
        .notes
        .iter()
        .map(String::as_str)
        .filter(|n| n.contains(what))
        .collect();
    if notes.is_empty() {
        format!("{what} is disabled for {} ({source})", p.table)
    } else {
        format!("{what} is disabled for {}: {}", p.table, notes.join("; "))
    }
}

/// How a maintenance error ends the job.
enum Failure {
    Retry(Error),
    Fail(Error),
    Hold(String),
}

fn classify(e: Error) -> Failure {
    let msg = e.to_string();
    if msg.contains(ORPHAN_ABORTED) {
        Failure::Hold(msg)
    } else if matches!(
        e.kind(),
        ErrorKind::DataInvalid | ErrorKind::FeatureUnsupported | ErrorKind::PreconditionFailed
    ) && !msg.to_lowercase().contains("conflict")
        && !msg.contains(crate::intent::GATE_BUSY)
        && !msg.contains(crate::intent::GATE_FROZEN)
        // A commit whose gate lease ran out was fenced off; recovery owns
        // that transaction and a new attempt starts afresh.
        && !msg.contains(crate::intent::FENCED)
        // Recovery took the transaction over mid-run (its intent moved on):
        // recovery resolves that one, and a new attempt starts afresh.
        && !msg.contains(crate::intent::STALE_INTENT)
    {
        Failure::Fail(e)
    } else {
        Failure::Retry(e)
    }
}

/// A runnable action with every value already bound to the policy.
#[derive(Debug)]
enum Bound {
    Compact(crate::compaction::CompactionOptions),
    Manifests(crate::manifests::ManifestOptions),
    Expire(ExpireOptions),
    Orphans(crate::orphan::OrphanOptions),
    Deletes(DeleteOptions),
    Ttl,
    Stats,
}

/// Binds `action` to the table's effective policy within `f`.
/// `Err(reason)` when the policy disables it.
fn bind(
    action: &Action,
    p: &EffectivePolicy,
    f: &SafetyFloors,
    now: i64,
) -> std::result::Result<Bound, String> {
    Ok(match action {
        Action::Optimize {
            strategy,
            target_file_size,
        } => {
            let mut o = p
                .compaction_options()
                .ok_or_else(|| disabled("data compaction", p, &p.data_compaction.enabled))?;
            if let Some(s) = strategy {
                o.sort = match s {
                    Strategy::BinPack => Sort::None,
                    Strategy::Sort => Sort::TableOrder,
                };
            }
            if let Some(t) = target_file_size {
                o.target_file_size =
                    Some((*t).clamp(f.min_target_file_size, f.max_target_file_size));
            }
            Bound::Compact(o)
        }
        Action::RewriteManifests => {
            Bound::Manifests(p.manifest_options().ok_or_else(|| {
                disabled("metadata compaction", p, &p.metadata_compaction.enabled)
            })?)
        }
        Action::ExpireSnapshots {
            older_than,
            retain_last,
        } => {
            let mut o = p
                .expire_options(now)
                .ok_or_else(|| disabled("snapshot expiry", p, &p.snapshot_expiry.enabled))?;
            if let Some(d) = older_than {
                let age = (*d).max(f.min_snapshot_age);
                o.older_than_ms = Some(now - age.as_millis() as i64);
            }
            if let Some(n) = retain_last {
                o.retain_last = Some((*n).max(f.min_snapshots_to_keep));
            }
            Bound::Expire(o)
        }
        Action::RemoveOrphanFiles { older_than } => {
            let mut o = p
                .orphan_options()
                .ok_or_else(|| disabled("orphan file removal", p, &p.orphan_removal.enabled))?;
            if let Some(d) = older_than {
                o.grace = (*d).max(f.min_orphan_age);
            }
            Bound::Orphans(o)
        }
        Action::RewriteDeleteFiles => Bound::Deletes(DeleteOptions::default()),
        Action::RowTtl => Bound::Ttl,
        Action::RefreshStatistics => Bound::Stats,
    })
}

impl Maintenance {
    async fn policy(&self, table: &str) -> Result<EffectivePolicy> {
        resolve_policy(
            &self.coordinator,
            self.policies.as_ref(),
            table,
            &self.floors,
        )
        .await
    }

    /// Runs a bound action. Returns its report.
    async fn execute(
        &self,
        table: &str,
        b: Bound,
        dry_run: bool,
        now: i64,
    ) -> Result<serde_json::Value> {
        let c = &self.coordinator;
        Ok(match b {
            Bound::Compact(mut o) => {
                o.dry_run = dry_run;
                to_json(&rewrite_data_files(c, table, &o).await?)
            }
            Bound::Manifests(mut o) => {
                o.dry_run = dry_run;
                to_json(&rewrite_manifests(c, table, &o).await?)
            }
            Bound::Expire(mut o) => {
                o.dry_run = dry_run;
                if let Some(streams) = &self.streams {
                    let md = c.load(&crate::txn::parse_ident(table)?).await?;
                    let md = md.metadata();
                    for offset in streams.stream_offsets(&md.uuid().to_string()).await? {
                        if let Some(id) = offset.or_else(|| crate::changes::main_root(md)) {
                            o.consumer_snapshots.push(id);
                        }
                    }
                }
                to_json(&expire_snapshots(c, &self.pins, table, &o).await?)
            }
            Bound::Orphans(mut o) => {
                o.dry_run = dry_run;
                to_json(&remove_orphans(c, &self.pins, table, &o).await?)
            }
            Bound::Deletes(mut o) => {
                o.dry_run = dry_run;
                to_json(&rewrite_delete_files(c, table, &o).await?)
            }
            Bound::Ttl if dry_run => {
                return Err(Error::new(
                    ErrorKind::FeatureUnsupported,
                    "row TTL has no dry run",
                ));
            }
            Bound::Ttl => to_json(&apply_row_ttl(c, table, now).await?),
            Bound::Stats if dry_run => {
                return Err(Error::new(
                    ErrorKind::FeatureUnsupported,
                    "a statistics refresh has no dry run",
                ));
            }
            Bound::Stats => to_json(&refresh_statistics(c, table, &StatsOptions::default()).await?),
        })
    }

    /// The newest audited run of `kind` on `table` that started at or after
    /// `since_ms`. Maintenance of one table runs one job at a time, so this
    /// is the job's own run.
    async fn run_since(&self, table: &str, kind: JobKind, since_ms: i64) -> Result<Option<String>> {
        Ok(self
            .coordinator
            .store
            .maintenance_runs(table)
            .await?
            .into_iter()
            .find(|r| r.kind == kind.as_str() && r.started_at_ms >= since_ms)
            .map(|r| r.run_id))
    }

    /// Queues `action` on `table` as a job, or runs it at once as a dry run.
    pub async fn submit(&self, table: &str, action: &Action, dry_run: bool) -> Result<Submitted> {
        if dry_run {
            let now = now_ms();
            let p = self.policy(table).await?;
            let bound = match bind(action, &p, &self.floors, now) {
                Ok(b) => b,
                Err(reason) => return Ok(Submitted::Skipped { reason }),
            };
            let report = self.execute(table, bound, true, now).await?;
            let run_id = self.run_since(table, action.kind(), now).await?;
            return Ok(Submitted::DryRun { run_id, report });
        }
        let mut spec = JobSpec::new(table, action.kind(), &self.pool);
        spec.params = to_json(action);
        // A stated action with options is its own job; the plain action
        // shares the kind's key with the automatic jobs.
        if *action != Action::default_for(action.kind()) {
            spec.dedup_key = Some(format!(
                "{}:{table}:{}",
                action.kind(),
                serde_json::to_string(action).unwrap_or_default()
            ));
        }
        Ok(match self.scheduler.enqueue(&spec).await? {
            Enqueued::New(job_id) => Submitted::Job {
                job_id,
                duplicate: false,
            },
            Enqueued::Duplicate(job_id) => Submitted::Job {
                job_id,
                duplicate: true,
            },
        })
    }

    /// Collects and records the table's health (the latest row of
    /// `SHOW TABLE HEALTH`).
    pub async fn health(&self, table: &str) -> Result<(HealthRow, TableHealth)> {
        let h = collect_health(&self.coordinator, table, &HealthOptions::default()).await?;
        self.coordinator.store.record_health(&h).await?;
        Ok((HealthRow::from(&h), h))
    }

    /// Queues the maintenance the table's health recommends and its policy
    /// allows. Returns the jobs (new or already open).
    pub async fn enqueue_recommended(&self, h: &TableHealth) -> Result<Vec<(JobKind, Enqueued)>> {
        let p = self.policy(&h.table).await?;
        let now = now_ms();
        let mut out = Vec::new();
        for r in recommend(h) {
            let kind = match r.action.as_str() {
                "OPTIMIZE" => JobKind::RewriteDataFiles,
                "REWRITE DELETE FILES" => JobKind::RewriteDeleteFiles,
                "REWRITE MANIFESTS" => JobKind::RewriteManifests,
                "EXPIRE SNAPSHOTS" => JobKind::ExpireSnapshots,
                "REFRESH STATISTICS" => JobKind::RefreshStatistics,
                other => {
                    log::warn!("no maintenance job for recommendation {other}");
                    continue;
                }
            };
            let action = Action::default_for(kind);
            if bind(&action, &p, &self.floors, now).is_err() {
                continue;
            }
            let mut spec = JobSpec::new(&h.table, kind, &self.pool);
            spec.params = to_json(&action);
            out.push((kind, self.scheduler.enqueue(&spec).await?));
        }
        Ok(out)
    }

    /// The table's jobs and audited runs, newest first.
    pub async fn history(&self, table: &str) -> Result<History> {
        Ok(History {
            jobs: self.scheduler.jobs(table).await?,
            runs: self.coordinator.store.maintenance_runs(table).await?,
        })
    }
}

#[async_trait]
impl JobRunner for Maintenance {
    async fn run(&self, job: &Job, lease: &LeaseWatch) -> Result<JobResult> {
        let action: Action = if job.params.get("action").is_some() {
            serde_json::from_value(job.params.clone())
                .map_err(|e| invalid(format!("job {} has invalid params: {e}", job.job_id)))?
        } else {
            Action::default_for(job.kind)
        };
        if action.kind() != job.kind {
            return Err(invalid(format!(
                "job {} is {} but its params are {}",
                job.job_id,
                job.kind,
                action.kind()
            )));
        }
        let now = now_ms();
        let p = match self.policy(&job.table).await {
            Ok(p) => p,
            Err(e) => {
                return Err(Error::new(
                    ErrorKind::Unexpected,
                    format!("{RETRYABLE}: reading the maintenance policy: {e}"),
                ));
            }
        };
        let bound = match bind(&action, &p, &self.floors, now) {
            Ok(b) => b,
            Err(reason) => return Ok(JobResult::Skipped { reason }),
        };
        // The last point where a lost lease can still avoid every effect.
        if lease.is_fenced() {
            return Err(invalid(format!(
                "{}: lease lost before job {} started",
                crate::scheduler::JOB_FENCED,
                job.job_id
            )));
        }
        match self.execute(&job.table, bound, false, now).await {
            Ok(_) => Ok(JobResult::Succeeded {
                run_id: self.run_since(&job.table, job.kind, now).await?,
            }),
            Err(e) => match classify(e) {
                Failure::Hold(reason) => Ok(JobResult::Hold { reason }),
                Failure::Fail(e) => Err(e),
                Failure::Retry(e) => Err(Error::new(e.kind(), format!("{RETRYABLE}: {e}"))),
            },
        }
    }
}

/// Runs queued jobs of the service's pool until none is ready. Returns what
/// ran.
pub async fn drain(m: &Maintenance, owner: &str) -> Result<Vec<crate::scheduler::Ran>> {
    let mut ran = Vec::new();
    while let Some(r) = crate::scheduler::run_next(&m.scheduler, &m.pool, owner, m).await? {
        ran.push(r);
    }
    Ok(ran)
}

#[cfg(test)]
mod tests {
    #[test]
    fn commit_gate_contention_is_retried_and_bad_input_is_not() {
        use super::{Failure, classify};
        use crate::intent::{FENCED, GATE_BUSY, GATE_FROZEN, STALE_INTENT};
        use crate::orphan::ORPHAN_ABORTED;
        let e = |kind, msg: &str| Error::new(kind, msg.to_string());
        for msg in [
            format!("{FENCED}: transaction t no longer owns the dispatch on s.t"),
            format!("{GATE_BUSY}: transaction t is committing to s.t"),
            format!("{GATE_FROZEN}: s.t has an unresolved commit of transaction t"),
            format!("{STALE_INTENT}: transaction t is no longer at version 2; reload it"),
            "commit conflict on s.t".to_owned(),
        ] {
            assert!(
                matches!(classify(e(ErrorKind::DataInvalid, &msg)), Failure::Retry(_)),
                "{msg}"
            );
        }
        assert!(matches!(
            classify(e(ErrorKind::DataInvalid, "TARGET_FILE_SIZE is too small")),
            Failure::Fail(_)
        ));
        assert!(matches!(
            classify(e(
                ErrorKind::DataInvalid,
                &format!("{ORPHAN_ABORTED}: listing")
            )),
            Failure::Hold(_)
        ));
        assert!(matches!(
            classify(e(ErrorKind::Unexpected, "connection reset")),
            Failure::Retry(_)
        ));
    }

    use super::*;
    use crate::policy::{
        DataCompaction, MetadataCompaction, OrphanRemoval, PrefixMismatch, SnapshotExpiry, Source,
    };

    fn set<T>(value: T) -> Setting<T> {
        Setting {
            value,
            source: Source::LakeSpaceDefault,
        }
    }

    fn policy(enabled: bool) -> EffectivePolicy {
        EffectivePolicy {
            table: "ns.t".into(),
            policies: vec![],
            data_compaction: DataCompaction {
                enabled: set(enabled),
                target_file_size: set(128 << 20),
                strategy: set(Strategy::BinPack),
            },
            metadata_compaction: MetadataCompaction {
                enabled: set(enabled),
                target_manifest_size: set(8 << 20),
            },
            snapshot_expiry: SnapshotExpiry {
                enabled: set(enabled),
                min_snapshots_to_keep: set(5),
                max_snapshot_age_ms: set(7 * 86_400_000),
            },
            orphan_removal: OrphanRemoval {
                enabled: set(enabled),
                min_age_ms: set(5 * 86_400_000),
                locations: set(vec![]),
                prefix_mismatch: set(PrefixMismatch::Error),
            },
            notes: vec![],
        }
    }

    const NOW: i64 = 1_800_000_000_000;

    #[test]
    fn statements_never_go_below_the_floors() {
        let f = SafetyFloors::default();
        let p = policy(true);
        // OLDER THAN 1 SECOND, RETAIN LAST 0: raised to the floors.
        let b = bind(
            &Action::ExpireSnapshots {
                older_than: Some(Duration::from_secs(1)),
                retain_last: Some(0),
            },
            &p,
            &f,
            NOW,
        )
        .unwrap();
        let Bound::Expire(o) = b else { panic!("{b:?}") };
        assert_eq!(
            o.older_than_ms,
            Some(NOW - f.min_snapshot_age.as_millis() as i64)
        );
        assert_eq!(o.retain_last, Some(f.min_snapshots_to_keep));
        // Without options, the policy's values.
        let Bound::Expire(o) =
            bind(&Action::default_for(JobKind::ExpireSnapshots), &p, &f, NOW).unwrap()
        else {
            panic!()
        };
        assert_eq!(o.older_than_ms, Some(NOW - 7 * 86_400_000));
        assert_eq!(o.retain_last, Some(5));

        let Bound::Orphans(o) = bind(
            &Action::RemoveOrphanFiles {
                older_than: Some(Duration::from_secs(60)),
            },
            &p,
            &f,
            NOW,
        )
        .unwrap() else {
            panic!()
        };
        assert_eq!(o.grace, f.min_orphan_age);

        let Bound::Compact(o) = bind(
            &Action::Optimize {
                strategy: Some(Strategy::Sort),
                target_file_size: Some(1),
            },
            &p,
            &f,
            NOW,
        )
        .unwrap() else {
            panic!()
        };
        assert_eq!(o.target_file_size, Some(f.min_target_file_size));
        assert_eq!(o.sort, Sort::TableOrder);
    }

    #[test]
    fn a_disabled_kind_is_skipped_with_the_reason() {
        let f = SafetyFloors::default();
        let mut p = policy(false);
        p.notes
            .push("snapshot expiry policy exp is invalid: max_snapshot_age_ms".into());
        let r = bind(&Action::default_for(JobKind::ExpireSnapshots), &p, &f, NOW).unwrap_err();
        assert!(r.contains("snapshot expiry is disabled for ns.t"), "{r}");
        assert!(r.contains("is invalid"), "{r}");
        let r = bind(&Action::RewriteManifests, &p, &f, NOW).unwrap_err();
        assert!(r.contains("metadata compaction is disabled"), "{r}");
        // Kinds without a Polaris policy type are not gated by one.
        assert!(bind(&Action::RefreshStatistics, &p, &f, NOW).is_ok());
    }

    #[test]
    fn actions_round_trip_as_job_params() {
        for kind in JobKind::ALL {
            let a = Action::default_for(kind);
            assert_eq!(a.kind(), kind);
            let v = to_json(&a);
            assert_eq!(serde_json::from_value::<Action>(v).unwrap(), a);
        }
        let a = Action::ExpireSnapshots {
            older_than: Some(Duration::from_secs(86_400)),
            retain_last: Some(3),
        };
        assert_eq!(serde_json::from_value::<Action>(to_json(&a)).unwrap(), a);
    }

    #[test]
    fn errors_are_retried_failed_or_held() {
        let e = |k, m: &str| Error::new(k, m.to_string());
        assert!(matches!(
            classify(e(
                ErrorKind::DataInvalid,
                "LAKESPACE_ORPHAN_ABORTED: 60% of bytes"
            )),
            Failure::Hold(_)
        ));
        assert!(matches!(
            classify(e(ErrorKind::DataInvalid, "no column 'x'")),
            Failure::Fail(_)
        ));
        assert!(matches!(
            classify(e(ErrorKind::DataInvalid, "commit conflict on ns.t")),
            Failure::Retry(_)
        ));
        assert!(matches!(
            classify(e(ErrorKind::DataInvalid, crate::intent::GATE_BUSY)),
            Failure::Retry(_)
        ));
        assert!(matches!(
            classify(e(ErrorKind::Unexpected, "connection reset")),
            Failure::Retry(_)
        ));
    }
}
