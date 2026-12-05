//! M6-005. Lose the checkpoint directory and the scoped warehouse objects.
//! The Linux CI runner keeps its backup on a different filesystem from the
//! original checkpoint. PostgreSQL, Polaris and MinIO remain available.

use std::fs;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::Path;
use std::process::{Command, Output};
use std::sync::Arc;

use datafusion::prelude::{SessionConfig, SessionContext};
use iceberg::Catalog;
use lakespace_dr::{Scope, Stack};
use lakespace_iceberg::{BindOptions, LakeSpaceIcebergTableProvider, StorageProfiles, catalog};
use lakespace_testkit::canonical;
use lakespace_testkit::catalog_stack::{CatalogStack, PLANNER, WRITER};
use lakespace_testkit::write_support::orders;
use serde_json::Value;
use sha2::{Digest, Sha256};

fn restore(dir: &Path, name: &str) -> Output {
    Command::new(env!("CARGO_BIN_EXE_lakespace-dr"))
        .arg("restore")
        .arg("--stack-dir")
        .arg(CatalogStack::dir())
        .arg("--checkpoint")
        .arg(dir)
        .args(["--name", name])
        .output()
        .unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the disposable catalog stack and Linux /dev/shm"]
async fn restores_checkpoint_and_warehouse_objects_from_an_independent_copy() {
    let mut dirs = tempfile::Builder::new();
    dirs.permissions(fs::Permissions::from_mode(0o700));
    let original = dirs.tempdir_in("/dev/shm").unwrap();
    let backup = dirs.tempdir().unwrap();
    assert_ne!(
        fs::metadata(original.path()).unwrap().dev(),
        fs::metadata(backup.path()).unwrap().dev(),
        "checkpoint staging and its independent copy must use distinct filesystems"
    );
    let dr = Stack::load(&CatalogStack::dir(), None).await.unwrap();
    let stack = CatalogStack::load();
    let run = uuid::Uuid::now_v7().simple().to_string();
    let (writer, ident) = super::drill::seeded_orders(&stack, &format!("copy_{run}"), 0).await;
    let table = ident.to_string();
    let source = writer.load(&ident).await.unwrap();
    let root = format!("{}/", source.metadata().location().trim_end_matches('/'));
    let io = source.file_io();
    let scope = Scope {
        tables: vec![table.clone()],
        ..Default::default()
    };
    let manifest = lakespace_dr::checkpoint(&dr, &scope, original.path())
        .await
        .unwrap();
    assert_eq!(manifest["status"], "VERIFIED", "{:#}", manifest["reasons"]);

    for file in [
        "manifest.json",
        "manifest.sha256",
        "inventory.tsv",
        "engine.dump",
        "polaris.dump",
    ] {
        fs::copy(original.path().join(file), backup.path().join(file)).unwrap();
    }
    let objects = backup.path().join("objects");
    fs::create_dir(&objects).unwrap();
    let inventory = fs::read_to_string(backup.path().join("inventory.tsv")).unwrap();
    let mut paths = Vec::new();
    for line in inventory.lines() {
        let fields: [&str; 4] = line.split('\t').collect::<Vec<_>>().try_into().unwrap();
        let [owner, path, _, digest] = fields;
        assert_eq!(owner, table);
        assert!(path.starts_with(&root), "object outside fixture table");
        let bytes = io.new_input(path).unwrap().read().await.unwrap();
        assert_eq!(format!("{:x}", Sha256::digest(&bytes)), digest);
        fs::write(objects.join(digest), bytes).unwrap();
        paths.push((path, digest));
    }
    let (parquet, parquet_digest) = paths
        .iter()
        .copied()
        .find(|(p, _)| p.ends_with(".parquet"))
        .unwrap();
    let original_path = original.path().to_owned();
    original.close().unwrap();
    assert!(!original_path.try_exists().unwrap());
    let unavailable = restore(&original_path, &run);
    assert_eq!(unavailable.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&unavailable.stderr).contains("manifest.json is missing"));
    for &(path, _) in &paths {
        io.delete(path).await.unwrap();
        assert!(!io.exists(path).await.unwrap());
    }

    // Inject a same-length transfer error. Only the independent copy
    // survives, so repairing the bad transfer must read that copy again.
    for &(path, digest) in &paths {
        let mut bytes = fs::read(objects.join(digest)).unwrap();
        if path == parquet {
            bytes[0] ^= 1;
        }
        io.new_output(path)
            .unwrap()
            .write(bytes.into())
            .await
            .unwrap();
    }
    let damaged = restore(backup.path(), &run);
    assert_eq!(
        damaged.status.code(),
        Some(2),
        "{}",
        String::from_utf8_lossy(&damaged.stderr)
    );
    let held: Value = serde_json::from_slice(&damaged.stdout).unwrap();
    assert_eq!(held["status"], "SAFE_HOLD");
    let storage = held["checks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["check"] == "storage reachability")
        .unwrap();
    assert_eq!(
        storage["detail"]["unreachable"],
        serde_json::json!([format!("{table}: content digest mismatch {parquet}")])
    );
    lakespace_dr::discard(&dr, &run).await.unwrap();

    let bytes = fs::read(objects.join(parquet_digest)).unwrap();
    io.new_output(parquet)
        .unwrap()
        .write(bytes.into())
        .await
        .unwrap();
    let restored = restore(backup.path(), &run);
    assert!(
        restored.status.success(),
        "{}",
        String::from_utf8_lossy(&restored.stderr)
    );
    let report: Value = serde_json::from_slice(&restored.stdout).unwrap();
    assert_eq!(report["status"], "VERIFIED");
    let checkpoint: Value =
        serde_json::from_slice(&fs::read(backup.path().join("manifest.json")).unwrap()).unwrap();
    let pinned = &checkpoint["catalog"]["tables"][0];
    assert_eq!(
        report["confirmed_snapshots"][&table],
        pinned["current_snapshot"]
    );

    // Restore verified this metadata location against the scratch Polaris DB.
    // Bind the native scan there, using the reader's own vended credentials.
    let readers = StorageProfiles::new().with_profile("lake", stack.vended_profile(PLANNER, None));
    let provider = LakeSpaceIcebergTableProvider::bind(
        &readers,
        "lake",
        &table,
        pinned["metadata_location"].as_str().unwrap(),
        &BindOptions {
            snapshot_id: Some(pinned["current_snapshot"]["id"].as_i64().unwrap()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let ctx =
        SessionContext::new_with_config(SessionConfig::new().with_extension(Arc::new(readers)));
    ctx.register_table("recovered_orders", Arc::new(provider))
        .unwrap();
    let rows = ctx
        .sql("SELECT * FROM recovered_orders")
        .await
        .unwrap()
        .collect()
        .await
        .unwrap();
    assert_eq!(canonical::rows(&rows), canonical::rows(&[orders(0..80)]));
    lakespace_dr::discard(&dr, &run).await.unwrap();
    catalog::connect(&stack.catalog_config(WRITER))
        .await
        .unwrap()
        .drop_table(&ident)
        .await
        .unwrap();
}
