//! The maintenance service (M4-009, engine side) end to end against the
//! catalog stack: health rows, dry runs that change nothing, actions queued
//! as deduplicated jobs, the policy-bound runner (compaction and snapshot
//! expiry committed by the maintenance principal, linked to their audit
//! runs), a policy that disables a kind, and the history.
//!
//! Run with `cargo test -p lakespace-iceberg-write --test it -- --ignored maintenance::`
//! after setting up `engine/catalog-stack/`.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use iceberg::spec::FormatVersion;
use iceberg::{Catalog, NamespaceIdent, TableCreation, TableIdent};
use lakespace_iceberg::{StorageProfiles, catalog};
use lakespace_iceberg_write::intent::{IntentStore, TxnState};
use lakespace_iceberg_write::maintenance::{Action, Maintenance, Submitted, drain};
use lakespace_iceberg_write::policy::{AppliedPolicy, PolicySource, SNAPSHOT_EXPIRY, SafetyFloors};
use lakespace_iceberg_write::producer::Change;
use lakespace_iceberg_write::rest::RestCommitPort;
use lakespace_iceberg_write::scheduler::{Enqueued, JobKind, JobState, MaintenanceScheduler};
use lakespace_iceberg_write::txn::Coordinator;
use lakespace_testkit::catalog_stack::{CatalogStack, MAINTENANCE, WRITER};
use lakespace_testkit::write_support::*;

const LAKE: &str = "lake";

async fn coordinator(stack: &CatalogStack, store: &IntentStore, principal: &str) -> Coordinator {
    Coordinator {
        port: Arc::new(
            RestCommitPort::connect(&stack.catalog_config(principal))
                .await
                .unwrap(),
        ),
        store: store.clone(),
        profiles: StorageProfiles::new().with_profile(LAKE, stack.vended_profile(principal, None)),
        profile: LAKE.into(),
    }
}

/// Fixed applicable policies (Polaris resolution is covered by `policy::`).
struct Fixed(Vec<AppliedPolicy>);

#[async_trait::async_trait]
impl PolicySource for Fixed {
    async fn applicable_policies(&self, _: &TableIdent) -> iceberg::Result<Vec<AppliedPolicy>> {
        Ok(self.0.clone())
    }
}

async fn append(c: &Coordinator, table: &str, ids: std::ops::Range<i64>) {
    let mut txn = c.begin(table, "append").await.unwrap();
    let files = c
        .write_local(&txn, "a", false, vec![orders(ids)])
        .await
        .unwrap();
    let r = c
        .commit(
            &mut txn,
            Change {
                added_data: files,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(r.state, TxnState::Done);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn maintenance_service_end_to_end() {
    let stack = CatalogStack::load();
    let writer = catalog::connect(&stack.catalog_config(WRITER))
        .await
        .unwrap();
    let ns = NamespaceIdent::new(WRITE_NS.into());
    if !writer.namespace_exists(&ns).await.unwrap() {
        writer
            .create_namespace(&ns, Default::default())
            .await
            .unwrap();
    }
    let name = format!("maint_{}", uuid::Uuid::now_v7().simple());
    let ident = TableIdent::new(ns.clone(), name.clone());
    writer
        .create_table(
            &ns,
            TableCreation::builder()
                .name(name.clone())
                .schema(orders_schema())
                .format_version(FormatVersion::V3)
                .properties(HashMap::from([(
                    "format-version".to_string(),
                    "3".to_string(),
                )]))
                .build(),
        )
        .await
        .unwrap();
    let table = format!("{WRITE_NS}.{name}");
    let store = IntentStore::postgres(&stack.engine_db_config())
        .await
        .unwrap();
    let w = coordinator(&stack, &store, WRITER).await;
    for i in 0..8 {
        append(&w, &table, i * 100..(i + 1) * 100).await;
    }

    let scheduler = Arc::new(
        MaintenanceScheduler::connect(&stack.engine_db_config())
            .await
            .unwrap(),
    );
    let pool = format!("pool_{}", uuid::Uuid::now_v7().simple());
    scheduler.set_pool(&pool, 2).await.unwrap();
    // Snapshots this test makes are seconds old: allow expiring them.
    let floors = SafetyFloors {
        min_snapshot_age: Duration::ZERO,
        ..Default::default()
    };
    let service = |policies: Vec<AppliedPolicy>| async {
        Maintenance {
            coordinator: coordinator(&stack, &store, MAINTENANCE).await,
            pins: store.snapshot_pins().unwrap(),
            policies: Arc::new(Fixed(policies)),
            floors: floors.clone(),
            scheduler: scheduler.clone(),
            pool: pool.clone(),
            streams: None,
        }
    };
    let m = service(vec![]).await;
    let snapshots = |t: &iceberg::table::Table| t.metadata().snapshots().count();

    // SHOW TABLE HEALTH: eight small files, OPTIMIZE recommended.
    let (row, health) = m.health(&table).await.unwrap();
    assert_eq!((row.data_file_count, row.snapshot_count), (8, 8));
    assert_eq!(row.recommended_action, "OPTIMIZE");
    assert_eq!(row.last_optimize_at_ms, None);

    // OPTIMIZE DRY RUN reports the groups and changes nothing.
    let before = w.load(&ident).await.unwrap();
    let optimize = Action::default_for(JobKind::RewriteDataFiles);
    let Submitted::DryRun { run_id, report } = m.submit(&table, &optimize, true).await.unwrap()
    else {
        panic!("not a dry run")
    };
    assert!(run_id.is_some());
    assert_eq!(report["dry_run"], true);
    assert!(!report["groups"].as_array().unwrap().is_empty(), "{report}");
    let same = w.load(&ident).await.unwrap();
    assert_eq!(
        same.metadata().current_snapshot_id(),
        before.metadata().current_snapshot_id()
    );

    // OPTIMIZE queues a job; the same statement again and the health
    // recommendation share it.
    let Submitted::Job {
        job_id: optimize_job,
        duplicate: false,
    } = m.submit(&table, &optimize, false).await.unwrap()
    else {
        panic!("not queued")
    };
    assert_eq!(
        m.submit(&table, &optimize, false).await.unwrap(),
        Submitted::Job {
            job_id: optimize_job.clone(),
            duplicate: true
        }
    );
    let recommended = m.enqueue_recommended(&health).await.unwrap();
    assert!(
        recommended.contains(&(
            JobKind::RewriteDataFiles,
            Enqueued::Duplicate(optimize_job.clone())
        )),
        "{recommended:?}"
    );

    // The worker runs it: one data file, the rows unchanged, audited.
    let ran = drain(&m, "worker-1").await.unwrap();
    let optimized = ran.iter().find(|r| r.job_id == optimize_job).unwrap();
    assert_eq!(optimized.state, JobState::Succeeded, "{ran:?}");
    let job = scheduler.job(&optimize_job).await.unwrap();
    let history = m.history(&table).await.unwrap();
    let run = history
        .runs
        .iter()
        .find(|r| Some(&r.run_id) == job.run_id.as_ref())
        .expect("the job links its audit run");
    assert_eq!(
        (run.kind.as_str(), run.outcome.as_str()),
        ("REWRITE_DATA_FILES", "DONE")
    );
    let (row, _) = m.health(&table).await.unwrap();
    assert_eq!(row.data_file_count, 1);
    assert!(row.last_optimize_at_ms.is_some());
    assert_eq!(
        count_rows(&w.load(&ident).await.unwrap()).await,
        800,
        "compaction keeps every row"
    );

    // EXPIRE SNAPSHOTS OLDER THAN 0 SECONDS RETAIN LAST 2 DRY RUN, then for real.
    let expire = Action::ExpireSnapshots {
        older_than: Some(Duration::ZERO),
        retain_last: Some(2),
    };
    let n_before = snapshots(&w.load(&ident).await.unwrap());
    let Submitted::DryRun { report, .. } = m.submit(&table, &expire, true).await.unwrap() else {
        panic!("not a dry run")
    };
    assert!(
        !report["candidates"].as_array().unwrap().is_empty(),
        "{report}"
    );
    assert_eq!(snapshots(&w.load(&ident).await.unwrap()), n_before);
    let Submitted::Job {
        job_id: expire_job, ..
    } = m.submit(&table, &expire, false).await.unwrap()
    else {
        panic!("not queued")
    };
    let ran = drain(&m, "worker-1").await.unwrap();
    assert!(
        ran.iter()
            .any(|r| r.job_id == expire_job && r.state == JobState::Succeeded),
        "{ran:?}"
    );
    let after = w.load(&ident).await.unwrap();
    assert!(
        snapshots(&after) < n_before,
        "{} {n_before}",
        snapshots(&after)
    );
    assert!(snapshots(&after) >= 2);
    assert_eq!(count_rows(&after).await, 800);

    // A policy that disables snapshot expiry: the job is skipped, with why,
    // and a dry run says so too.
    let off = service(vec![AppliedPolicy {
        name: "no_expiry".into(),
        policy_type: SNAPSHOT_EXPIRY.into(),
        content: r#"{"version":"2025-02-03","enable":false}"#.into(),
        version: 0,
        inherited: false,
        namespace: vec![WRITE_NS.into()],
    }])
    .await;
    let plain = Action::default_for(JobKind::ExpireSnapshots);
    let Submitted::Skipped { reason } = off.submit(&table, &plain, true).await.unwrap() else {
        panic!("not skipped")
    };
    assert!(reason.contains("snapshot expiry is disabled"), "{reason}");
    let Submitted::Job {
        job_id: off_job, ..
    } = off.submit(&table, &plain, false).await.unwrap()
    else {
        panic!("not queued")
    };
    drain(&off, "worker-2").await.unwrap();
    let j = scheduler.job(&off_job).await.unwrap();
    assert_eq!(j.state, JobState::Skipped);
    assert!(
        j.last_error
            .unwrap()
            .contains("snapshot expiry is disabled")
    );

    // REMOVE ORPHAN FILES OLDER THAN 1 MINUTE DRY RUN: the grace floor holds.
    let Submitted::DryRun { report, .. } = m
        .submit(
            &table,
            &Action::RemoveOrphanFiles {
                older_than: Some(Duration::from_secs(60)),
            },
            true,
        )
        .await
        .unwrap()
    else {
        panic!("not a dry run")
    };
    assert!(report["deleted"].as_array().unwrap().is_empty(), "{report}");

    // The history: every job of the table, newest first, and its runs.
    let history = m.history(&table).await.unwrap();
    let kinds: Vec<JobKind> = history.jobs.iter().map(|j| j.kind).collect();
    assert_eq!(kinds.first(), Some(&JobKind::ExpireSnapshots), "{kinds:?}");
    assert!(kinds.contains(&JobKind::RewriteDataFiles));
    assert!(
        history
            .runs
            .iter()
            .any(|r| r.kind == "EXPIRE_SNAPSHOTS" && r.outcome == "DONE")
    );
    assert!(history.runs.iter().any(|r| r.dry_run));
}

async fn count_rows(t: &iceberg::table::Table) -> usize {
    let scan = t.scan().select_all().build().unwrap();
    let batches: Vec<_> = futures::TryStreamExt::try_collect(
        scan.to_arrow(iceberg::arrow::ArrowReaderOptions::builder().build())
            .await
            .unwrap(),
    )
    .await
    .unwrap();
    batches.iter().map(|b| b.num_rows()).sum()
}
