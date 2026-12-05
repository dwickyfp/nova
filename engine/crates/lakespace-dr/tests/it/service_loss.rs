use std::{env, ops::Range, path::PathBuf, sync::Arc};

use datafusion::prelude::{SessionConfig, SessionContext};
use lakespace_iceberg::{BindOptions, LakeSpaceIcebergTableProvider, StorageProfiles, catalog};
use lakespace_testkit::canonical;
use lakespace_testkit::catalog_stack::{CatalogStack, PLANNER};
use lakespace_testkit::write_support::orders;
use serde_json::Value;

pub(super) fn checkpoint_dir() -> PathBuf {
    PathBuf::from(
        env::var_os("LAKESPACE_DR_CHECKPOINT_DIR").expect("run the CI service-loss harness"),
    )
}

pub(super) async fn assert_native_orders(pinned: &Value, snapshot: Option<i64>, ids: Range<i64>) {
    let name = pinned["name"].as_str().unwrap();
    let stack = CatalogStack::load();
    let reader = catalog::connect(&stack.catalog_config(PLANNER))
        .await
        .unwrap();
    let profiles = StorageProfiles::new().with_profile("lake", stack.vended_profile(PLANNER, None));
    // Resolve the metadata by name with a fresh reader and freshly vended credentials.
    let provider = LakeSpaceIcebergTableProvider::bind_from_catalog(
        reader.as_ref(),
        &profiles,
        "lake",
        name,
        &BindOptions {
            snapshot_id: snapshot,
            ..Default::default()
        },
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
        snapshot.unwrap_or_else(|| pinned["current_snapshot"]["id"].as_i64().unwrap())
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
    assert_eq!(canonical::rows(&batches), canonical::rows(&[orders(ids)]));
}
