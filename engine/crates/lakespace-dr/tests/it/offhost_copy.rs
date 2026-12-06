//! W5 R13. Copy a verified checkpoint and its warehouse objects to a
//! separate S3-compatible store, lose the local checkpoint and the table's
//! objects, then fetch the copy back, reload the objects, restore and read
//! the table. The CI harness (`scripts/offhost-copy.sh`) starts that store
//! as its own MinIO server with its own credentials and records the
//! measured times.

use std::path::Path;
use std::process::{Command, Output};
use std::{env, fs};

use iceberg::Catalog;
use lakespace_dr::{Scope, Stack};
use lakespace_testkit::catalog_stack::CatalogStack;
use serde_json::{Value, json};

fn dr(args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_lakespace-dr"))
        .args(args)
        .output()
        .unwrap()
}

fn verified(out: &Output) -> Value {
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let v: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(v["status"], "VERIFIED", "{v:#}");
    v
}

fn refused(out: &Output, why: &str) {
    assert_eq!(out.status.code(), Some(1));
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(err.contains(why), "{err}");
}

/// No output names the copy target's credentials.
fn assert_no_copy_secrets(outputs: &[&Output]) {
    for name in [
        "LAKESPACE_DR_COPY_ACCESS_KEY_ID",
        "LAKESPACE_DR_COPY_SECRET_ACCESS_KEY",
    ] {
        let secret = env::var(name).expect("run the CI off-host copy harness");
        for out in outputs {
            for text in [&out.stdout, &out.stderr] {
                assert!(!String::from_utf8_lossy(text).contains(&secret), "{name}");
            }
        }
    }
}

fn path(p: &Path) -> &str {
    p.to_str().unwrap()
}

/// The copy target as an operator, to damage one object the way a bad
/// transfer or bit rot would.
fn target_store(bucket: &str) -> opendal::Operator {
    let var = |k: &str| env::var(k).unwrap();
    opendal::Operator::new(
        opendal::services::S3::default()
            .disable_config_load()
            .bucket(bucket)
            .root("/")
            .region("us-east-1")
            .endpoint(&var("LAKESPACE_DR_COPY_ENDPOINT"))
            .access_key_id(&var("LAKESPACE_DR_COPY_ACCESS_KEY_ID"))
            .secret_access_key(&var("LAKESPACE_DR_COPY_SECRET_ACCESS_KEY")),
    )
    .unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the catalog stack and a separate copy store (scripts/offhost-copy.sh)"]
async fn a_checkpoint_survives_host_loss_through_an_off_host_copy() {
    let bucket = env::var("LAKESPACE_DR_COPY_BUCKET").expect("run the CI off-host copy harness");
    let target = format!("s3://{bucket}/checkpoints");
    let stack_dir = CatalogStack::dir();
    let stack_dir = path(&stack_dir).to_owned();
    let stack = CatalogStack::load();
    let dr_stack = Stack::load(&CatalogStack::dir(), None).await.unwrap();
    let run = uuid::Uuid::now_v7().simple().to_string();
    let (writer, ident) = super::drill::seeded_orders(&stack, &format!("offhost_{run}"), 0).await;
    let table = ident.to_string();
    let io = writer.load(&ident).await.unwrap().file_io().clone();
    let work = tempfile::tempdir().unwrap();
    let local = work.path().join("checkpoint");
    let manifest = lakespace_dr::checkpoint(
        &dr_stack,
        &Scope {
            tables: vec![table.clone()],
            ..Default::default()
        },
        &local,
    )
    .await
    .unwrap();
    assert_eq!(manifest["status"], "VERIFIED", "{:#}", manifest["reasons"]);
    let id = manifest["checkpoint_id"].as_str().unwrap().to_owned();
    let pinned = manifest["catalog"]["tables"][0].clone();

    // Copy it off the host and read every piece back from there.
    let copied = dr(&[
        "copy",
        "--stack-dir",
        &stack_dir,
        "--checkpoint",
        path(&local),
        "--to",
        &target,
    ]);
    let copy = verified(&copied);
    assert_eq!(copy["checkpoint_id"], id.as_str());
    assert_eq!(copy["target"], format!("{target}/{id}/"));
    assert_eq!(copy["objects"], manifest["catalog"]["files"]);
    assert!(local.join(format!("copy-{id}.json")).exists());
    // A complete copy is never written over.
    let again = dr(&[
        "copy",
        "--stack-dir",
        &stack_dir,
        "--checkpoint",
        path(&local),
        "--to",
        &target,
    ]);
    refused(&again, "never written over");

    // Lose the host's checkpoint and the table's objects.
    let inventory = fs::read_to_string(local.join("inventory.tsv")).unwrap();
    let objects: Vec<String> = inventory
        .lines()
        .map(|l| l.split('\t').nth(1).unwrap().to_owned())
        .collect();
    fs::remove_dir_all(&local).unwrap();
    for p in &objects {
        io.delete(p).await.unwrap();
        assert!(!io.exists(p).await.unwrap());
    }

    // Fetch the copy, reload the objects, restore and read.
    let back = work.path().join("back");
    let loaded = work.path().join("objects");
    let started = std::time::Instant::now();
    let fetched = dr(&[
        "fetch",
        "--from",
        &target,
        "--checkpoint-id",
        &id,
        "--out",
        path(&back),
        "--objects",
        path(&loaded),
    ]);
    let fetch = verified(&fetched);
    assert_eq!(fetch["objects"], copy["objects"]);
    let reload_started = std::time::Instant::now();
    for p in &objects {
        let file = loaded.join(p.split_once("://").unwrap().1);
        io.new_output(p)
            .unwrap()
            .write(fs::read(file).unwrap().into())
            .await
            .unwrap();
    }
    let reload_ms = reload_started.elapsed().as_millis() as u64;
    let restored = dr(&[
        "restore",
        "--stack-dir",
        &stack_dir,
        "--checkpoint",
        path(&back),
        "--name",
        &run,
    ]);
    let report = verified(&restored);
    let recovered_ms = started.elapsed().as_millis() as u64;
    assert_eq!(report["checkpoint_id"], id.as_str());
    assert_eq!(
        report["confirmed_snapshots"][&table],
        pinned["current_snapshot"]
    );
    super::service_loss::assert_native_orders(&pinned, None, 0..80).await;
    lakespace_dr::discard(&dr_stack, &run).await.unwrap();

    // A damaged copy is refused, never restored from.
    let parquet = inventory
        .lines()
        .map(|l| l.split('\t').collect::<Vec<_>>())
        .find(|f| f[1].ends_with(".parquet"))
        .unwrap()[3]
        .to_owned();
    let store = target_store(&bucket);
    let key = format!("checkpoints/{id}/objects/{parquet}");
    let mut bytes = store.read(&key).await.unwrap().to_vec();
    bytes[0] ^= 1;
    store.write(&key, bytes).await.unwrap();
    let damaged = dr(&[
        "fetch",
        "--from",
        &target,
        "--checkpoint-id",
        &id,
        "--out",
        path(&work.path().join("back2")),
        "--objects",
        path(&work.path().join("objects2")),
    ]);
    refused(&damaged, "does not match the checkpoint");
    let missing = dr(&[
        "fetch",
        "--from",
        &target,
        "--checkpoint-id",
        &uuid::Uuid::now_v7().to_string(),
        "--out",
        path(&work.path().join("back3")),
        "--objects",
        path(&work.path().join("objects3")),
    ]);
    refused(&missing, "holds no complete copy");
    assert_no_copy_secrets(&[&copied, &again, &fetched, &restored, &damaged, &missing]);

    // The measured times, for the W5 R13 record.
    if let Some(dir) = env::var_os("LAKESPACE_DR_EVIDENCE_DIR") {
        let evidence = json!({
            "drill": "off-host copy",
            "checkpoint_id": id,
            "objects": copy["objects"],
            "bytes_copied": copy["bytes"],
            "checkpoint_ms": manifest["elapsed_ms"],
            "copy_ms": copy["elapsed_ms"],
            "recovery_point_age_at_copy_ms":
                copy["copied_at_ms"].as_u64().unwrap() - manifest["recovery_point_ms"].as_u64().unwrap(),
            "fetch_ms": fetch["elapsed_ms"],
            "object_reload_ms": reload_ms,
            "restore_rto_ms": report["rto_ms"],
            "restore_loaded_ms": report["loaded_ms"],
            "recovery_from_copy_ms": recovered_ms,
        });
        fs::write(
            Path::new(&dir).join("offhost-copy.json"),
            serde_json::to_string_pretty(&evidence).unwrap(),
        )
        .unwrap();
    }
    lakespace_iceberg::catalog::connect(
        &stack.catalog_config(lakespace_testkit::catalog_stack::WRITER),
    )
    .await
    .unwrap()
    .drop_table(&ident)
    .await
    .unwrap();
}
