//! The CI harness runs these phases in separate processes with the source
//! PostgreSQL and Polaris containers stopped between them.

use std::{env, fs};

use lakespace_dr::{Scope, Stack};
use lakespace_testkit::catalog_stack::CatalogStack;
use serde_json::Value;

use super::service_loss::{assert_native_orders, checkpoint_dir};

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "first phase of the disposable GitHub CI PostgreSQL service-loss drill"]
async fn checkpoints_orders_before_postgres_loss() {
    let dir = checkpoint_dir();
    let stack = CatalogStack::load();
    let dr = Stack::load(&CatalogStack::dir(), None).await.unwrap();
    let name = format!("pg_loss_{}", uuid::Uuid::now_v7().simple());
    let (_, ident) = super::drill::seeded_orders(&stack, &name, 0).await;
    let manifest = lakespace_dr::checkpoint(
        &dr,
        &Scope {
            tables: vec![ident.to_string()],
            ..Default::default()
        },
        &dir,
    )
    .await
    .unwrap();
    assert_eq!(manifest["status"], "VERIFIED", "{:#}", manifest["reasons"]);
    assert_eq!(
        manifest["catalog"]["tables"][0]["snapshot_ids"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "second phase of the disposable GitHub CI PostgreSQL service-loss drill"]
async fn verifies_backup_and_reads_orders_through_the_restored_catalog() {
    let dir = checkpoint_dir();
    let container = env::var("LAKESPACE_DR_RECOVERY_CONTAINER").unwrap();
    let dr = Stack::load(&CatalogStack::dir(), Some(container))
        .await
        .unwrap();
    let manifest: Value =
        serde_json::from_slice(&fs::read(dir.join("manifest.json")).unwrap()).unwrap();
    let report = lakespace_dr::restore(&dr, &dir, "confirmed").await.unwrap();
    assert_eq!(report["status"], "VERIFIED", "{report:#}");
    let pinned = &manifest["catalog"]["tables"][0];
    let name = pinned["name"].as_str().unwrap();
    assert_eq!(
        report["confirmed_snapshots"][name],
        pinned["current_snapshot"]
    );
    assert_eq!(report["checkpoint_id"], manifest["checkpoint_id"]);

    assert_native_orders(pinned, None, 0..80).await;
}
