//! The CI harness runs these phases in separate processes with the source
//! PostgreSQL and Polaris containers stopped between them.

use std::{env, fs, path::PathBuf, sync::Arc};

use datafusion::prelude::{SessionConfig, SessionContext};
use nova_dr::{Scope, Stack};
use nova_iceberg::{BindOptions, NovaIcebergTableProvider, StorageProfiles, catalog};
use nova_testkit::canonical;
use nova_testkit::catalog_stack::{CatalogStack, PLANNER};
use nova_testkit::write_support::orders;
use serde_json::Value;

fn checkpoint_dir() -> PathBuf {
    PathBuf::from(env::var_os("NOVA_DR_CHECKPOINT_DIR").expect("run the CI service-loss harness"))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "first phase of the disposable GitHub CI PostgreSQL service-loss drill"]
async fn checkpoints_orders_before_postgres_loss() {
    let dir = checkpoint_dir();
    let stack = CatalogStack::load();
    let dr = Stack::load(&CatalogStack::dir(), None).await.unwrap();
    let name = format!("pg_loss_{}", uuid::Uuid::now_v7().simple());
    let (_, ident) = super::drill::seeded_orders(&stack, &name).await;
    let manifest = nova_dr::checkpoint(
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
    let container = env::var("NOVA_DR_RECOVERY_CONTAINER").unwrap();
    let dr = Stack::load(&CatalogStack::dir(), Some(container))
        .await
        .unwrap();
    let manifest: Value =
        serde_json::from_slice(&fs::read(dir.join("manifest.json")).unwrap()).unwrap();
    let report = nova_dr::restore(&dr, &dir, "confirmed").await.unwrap();
    assert_eq!(report["status"], "VERIFIED", "{report:#}");
    let pinned = &manifest["catalog"]["tables"][0];
    let name = pinned["name"].as_str().unwrap();
    assert_eq!(
        report["confirmed_snapshots"][name],
        pinned["current_snapshot"]
    );
    assert_eq!(report["checkpoint_id"], manifest["checkpoint_id"]);

    let stack = CatalogStack::load();
    let reader = catalog::connect(&stack.catalog_config(PLANNER))
        .await
        .unwrap();
    let profiles = StorageProfiles::new().with_profile("lake", stack.vended_profile(PLANNER, None));
    // Resolve the head by table name through the replacement Polaris server.
    let provider = NovaIcebergTableProvider::bind_from_catalog(
        reader.as_ref(),
        &profiles,
        "lake",
        name,
        &BindOptions::default(),
    )
    .await
    .unwrap();
    let binding = provider.binding();
    assert_eq!(
        binding.metadata_location,
        pinned["metadata_location"].as_str().unwrap()
    );
    assert_eq!(binding.table_uuid, pinned["uuid"].as_str().unwrap());
    assert_eq!(
        binding.snapshot_id,
        pinned["current_snapshot"]["id"].as_i64().unwrap()
    );
    let ctx =
        SessionContext::new_with_config(SessionConfig::new().with_extension(Arc::new(profiles)));
    ctx.register_table("recovered_orders", Arc::new(provider))
        .unwrap();
    let batches = ctx
        .sql("SELECT * FROM recovered_orders")
        .await
        .unwrap()
        .collect()
        .await
        .unwrap();
    assert_eq!(canonical::rows(&batches), canonical::rows(&[orders(0..80)]));
}
