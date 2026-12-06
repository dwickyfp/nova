//! Full warehouse checkpoint and native time-travel reads on replacement storage.

use std::{env, fs};

use lakespace_dr::{Scope, Stack};
use lakespace_testkit::catalog_stack::CatalogStack;
use lakespace_testkit::write_support::WRITE_NS;
use serde_json::Value;

use super::service_loss::{assert_native_orders, checkpoint_dir};

fn fixture_tables() -> [(String, i64); 2] {
    let run = env::var("GITHUB_RUN_ID").unwrap();
    let attempt = env::var("GITHUB_RUN_ATTEMPT").unwrap();
    [("east", 0), ("west", 1000)]
        .map(|(region, start)| (format!("store_{run}_{attempt}_{region}"), start))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "capture phase of the disposable GitHub CI warehouse service-loss drill"]
async fn checkpoints_every_table_before_store_loss() {
    let dir = checkpoint_dir();
    let stack = CatalogStack::load();
    let dr = Stack::load(&CatalogStack::dir(), None).await.unwrap();
    let fixtures = fixture_tables();
    for (name, start) in &fixtures {
        super::drill::seeded_orders(&stack, name, *start).await;
    }
    // Only the drill's own tables: earlier steps of the same CI job leave
    // theirs in the shared warehouse.
    let scope = Scope {
        namespaces: vec![],
        tables: fixtures
            .iter()
            .map(|(name, _)| format!("{WRITE_NS}.{name}"))
            .collect(),
    };
    let manifest = lakespace_dr::checkpoint(&dr, &scope, &dir).await.unwrap();
    assert_eq!(manifest["status"], "VERIFIED", "{:#}", manifest["reasons"]);
    let tables = manifest["catalog"]["tables"].as_array().unwrap();
    assert_eq!(tables.len(), fixtures.len(), "{tables:#?}");
    for (name, _) in fixtures {
        assert!(
            tables
                .iter()
                .any(|t| t["name"] == format!("{WRITE_NS}.{name}"))
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "read phase of the disposable GitHub CI warehouse service-loss drill"]
async fn verifies_both_snapshots_on_the_replacement_store() {
    let dir = checkpoint_dir();
    let dr = Stack::load(&CatalogStack::dir(), None).await.unwrap();
    let manifest: Value =
        serde_json::from_slice(&fs::read(dir.join("manifest.json")).unwrap()).unwrap();
    let report = lakespace_dr::restore(&dr, &dir, "warehouse_copy")
        .await
        .unwrap();
    assert_eq!(report["status"], "VERIFIED", "{report:#}");
    assert_eq!(report["checkpoint_id"], manifest["checkpoint_id"]);
    let tables = manifest["catalog"]["tables"].as_array().unwrap();
    for (name, start) in fixture_tables() {
        let name = format!("{WRITE_NS}.{name}");
        let table = tables.iter().find(|t| t["name"] == name).unwrap();
        assert_eq!(
            report["confirmed_snapshots"][&name],
            table["current_snapshot"]
        );
        let snapshots = table["snapshot_ids"].as_array().unwrap();
        assert_eq!(snapshots.len(), 2);
        let previous = snapshots
            .iter()
            .find(|s| **s != table["current_snapshot"]["id"])
            .unwrap()
            .as_i64()
            .unwrap();
        assert_native_orders(table, Some(previous), start..start + 40).await;
        assert_native_orders(table, None, start..start + 80).await;
    }
    lakespace_dr::discard(&dr, "warehouse_copy").await.unwrap();
}
