//! Table health (M4-001) against the catalog stack, on a v2 table with
//! position deletes and a v3 table with deletion vectors (both
//! merge-on-read).
//!
//! - Eight small appends and two deletes: the collector counts the
//!   snapshots, data files (all in the smallest size bucket, all small),
//!   delete files by kind, deleted rows, files with deletes and manifests,
//!   times the plan, sees no statistics, and measures stream lag (an offset
//!   behind the current snapshot, and a stale one).
//! - It recommends OPTIMIZE first, then the other actions whose planners
//!   would do work: REWRITE DELETE FILES (v2: one file has two delete
//!   files), REWRITE MANIFESTS, EXPIRE SNAPSHOTS (six days on, past the
//!   default retention) and REFRESH STATISTICS.
//! - After compaction, manifest rewrite and statistics refresh (as the
//!   maintenance principal), those recommendations are gone, the last runs
//!   are listed and `last_optimize_at` is set.
//! - Every collection is in the history, newest first, as returned.
//!
//! Run with `cargo test -p lakespace-iceberg-write --test it -- --ignored health::`
//! after setting up `engine/catalog-stack/`.

use std::collections::HashMap;
use std::sync::Arc;

use iceberg::spec::FormatVersion;
use iceberg::{Catalog, NamespaceIdent, TableCreation, TableIdent};
use lakespace_iceberg::{StorageProfiles, catalog};
use lakespace_iceberg_write::actions;
use lakespace_iceberg_write::compaction::{CompactionOptions, rewrite_data_files};
use lakespace_iceberg_write::health::{HealthOptions, StreamOffset, TableHealth, collect_health};
use lakespace_iceberg_write::intent::{IntentStore, TxnState};
use lakespace_iceberg_write::manifests::{ManifestOptions, rewrite_manifests};
use lakespace_iceberg_write::producer::Change;
use lakespace_iceberg_write::rest::RestCommitPort;
use lakespace_iceberg_write::stats::{StatsOptions, refresh_statistics};
use lakespace_iceberg_write::txn::Coordinator;
use lakespace_testkit::catalog_stack::{CatalogStack, MAINTENANCE, WRITER};
use lakespace_testkit::write_support::*;

const LAKE: &str = "lake";
const DAY_MS: i64 = 86_400_000;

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

fn actions_of(h: &TableHealth) -> Vec<&str> {
    h.recommendations
        .iter()
        .map(|r| r.action.as_str())
        .collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn health_measures_and_recommends() {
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
    let store = IntentStore::postgres(&stack.engine_db_config())
        .await
        .unwrap();
    let w = coordinator(&stack, &store, WRITER).await;
    let m = coordinator(&stack, &store, MAINTENANCE).await;
    let mut evidence = Vec::new();

    for fv in [FormatVersion::V2, FormatVersion::V3] {
        let name = format!("health_v{}_{}", fv as u8, uuid::Uuid::now_v7().simple());
        let ident = TableIdent::new(ns.clone(), name.clone());
        writer
            .create_table(
                &ns,
                TableCreation::builder()
                    .name(name.clone())
                    .schema(orders_schema())
                    .format_version(fv)
                    .properties(HashMap::from([
                        ("format-version".to_string(), (fv as u8).to_string()),
                        ("write.delete.mode".into(), "merge-on-read".into()),
                    ]))
                    .build(),
            )
            .await
            .unwrap();
        let table = format!("{WRITE_NS}.{name}");

        // An empty table: nothing to measure or recommend.
        let h = collect_health(&m, &table, &HealthOptions::default())
            .await
            .unwrap();
        assert_eq!((h.snapshot_count, h.data_file_count), (0, 0));
        assert!(h.recommendations.is_empty(), "{h:?}");
        assert_eq!(h.recommended_action(), "NONE");

        for i in 0..8 {
            append(&w, &table, i * 100..(i + 1) * 100).await;
        }
        let offset = w
            .load(&ident)
            .await
            .unwrap()
            .metadata()
            .current_snapshot_id()
            .unwrap();
        // Two deletes on the first file, one on the second.
        actions::delete(&w, &table, pred(|id, _| id < 10))
            .await
            .unwrap();
        actions::delete(
            &w,
            &table,
            pred(|id, _| (10..20).contains(&id) || (100..105).contains(&id)),
        )
        .await
        .unwrap();

        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64;
        let opts = HealthOptions {
            now_ms: Some(now + 6 * DAY_MS),
            streams: vec![
                StreamOffset {
                    stream: "orders_changes".into(),
                    snapshot_id: offset,
                },
                StreamOffset {
                    stream: "gone".into(),
                    snapshot_id: 42,
                },
            ],
        };
        let h = collect_health(&m, &table, &opts).await.unwrap();
        assert_eq!(h.format_version, fv as u8);
        assert_eq!(h.snapshot_count, 10);
        assert_eq!(h.expirable_snapshots, 9, "default retention keeps one");
        assert_eq!(h.data_file_count, 8);
        assert_eq!(h.data_records, 800);
        assert_eq!((h.small_file_count, h.small_file_ratio), (8, 1.0));
        assert_eq!(h.file_size_histogram["<1MiB"], 8);
        assert_eq!(h.file_size_histogram.values().sum::<u64>(), 8);
        assert_eq!(h.deleted_records, 25);
        assert_eq!(h.data_files_with_deletes, 2);
        assert_eq!(h.delete_vector_ratio, 0.25);
        assert_eq!(h.deleted_row_ratio, 25.0 / 800.0);
        match fv {
            // v2: a position-delete file per delete and file.
            FormatVersion::V2 => {
                assert_eq!((h.position_delete_files, h.deletion_vectors), (3, 0));
                assert_eq!(h.delete_rewrite_files, 1);
            }
            // v3: one DV per file, the first one replaced.
            _ => {
                assert_eq!((h.position_delete_files, h.deletion_vectors), (0, 2));
                assert_eq!(h.delete_rewrite_files, 0);
            }
        }
        assert_eq!(h.equality_delete_files, 0);
        assert!(h.data_manifests >= 8 && h.delete_manifests >= 1, "{h:?}");
        assert!(h.mergeable_manifests >= 8, "{h:?}");
        assert!(h.manifest_bytes > 0);
        assert!(!h.statistics_current);
        assert_eq!(h.streams.len(), 2);
        assert_eq!(h.streams[0].snapshots_behind, Some(2));
        assert!(h.streams[0].ms_behind.unwrap() >= 0 && !h.streams[0].stale);
        assert!(h.streams[1].stale && h.streams[1].snapshots_behind.is_none());
        assert_eq!(h.compaction_groups, 1);
        assert_eq!(h.compaction_files, 8);
        let mut want = vec!["OPTIMIZE"];
        if fv == FormatVersion::V2 {
            want.push("REWRITE DELETE FILES");
        }
        want.extend([
            "REWRITE MANIFESTS",
            "EXPIRE SNAPSHOTS",
            "REFRESH STATISTICS",
        ]);
        assert_eq!(actions_of(&h), want);
        assert_eq!(h.recommended_action(), "OPTIMIZE");
        assert!(h.last_optimize_at_ms().is_none());
        let before = h.clone();

        // The recommended maintenance, as the maintenance principal.
        rewrite_data_files(&m, &table, &CompactionOptions::default())
            .await
            .unwrap();
        rewrite_manifests(&m, &table, &ManifestOptions::default())
            .await
            .unwrap();
        refresh_statistics(&m, &table, &StatsOptions::default())
            .await
            .unwrap();
        let h = collect_health(&m, &table, &opts).await.unwrap();
        assert_eq!(h.data_file_count, 1);
        assert_eq!(h.data_records, 775);
        assert_eq!(h.deleted_records, 0);
        assert_eq!((h.compaction_groups, h.delete_rewrite_files), (0, 0));
        assert_eq!(h.mergeable_manifests, 0);
        assert!(h.statistics_current);
        // The compaction and manifest commits moved the stream further behind.
        assert_eq!(h.streams[0].snapshots_behind, Some(4));
        assert_eq!(actions_of(&h), ["EXPIRE SNAPSHOTS"]);
        for kind in [
            "REWRITE_DATA_FILES",
            "REWRITE_MANIFESTS",
            "REFRESH_STATISTICS",
        ] {
            assert!(h.last_maintenance_ms.contains_key(kind), "{kind}: {h:?}");
        }
        assert!(h.last_optimize_at_ms().is_some());

        let history = store.health_history(&table, 10).await.unwrap();
        assert_eq!(history.len(), 3);
        // Stored as JSON: compare the round trip.
        let json = |h: &TableHealth| serde_json::to_value(h).unwrap();
        assert_eq!(json(&history[0]), json(&h));
        assert_eq!(json(&history[1]), json(&before));
        evidence.push(serde_json::json!({
            "format": fv as u8,
            "before": json(&before),
            "after": json(&h),
        }));
    }
    std::fs::write(
        lakespace_testkit::cluster::evidence_dir().join("health.json"),
        serde_json::to_string_pretty(&serde_json::json!({
            "gate": "M4-001: table health collector",
            "cases": evidence,
        }))
        .unwrap(),
    )
    .unwrap();
}
