//! An executor treats a plan as untrusted input: tampered, foreign-build or
//! out-of-profile plans fail with explicit errors, and nothing is read without
//! the executor's own storage profile.

use std::sync::Arc;

use datafusion::execution::TaskContext;
use datafusion::physical_plan::ExecutionPlan;
use datafusion::prelude::{SessionConfig, SessionContext};
use datafusion_proto::physical_plan::{DefaultPhysicalProtoConverter, PhysicalExtensionCodec};
use futures::TryStreamExt;
use lakespace_iceberg::descriptor::{FORMAT_PUFFIN, KIND_SCAN_EXEC, ScanDescriptor, seal};
use lakespace_iceberg::{
    BindOptions, LakeSpaceDistributedIcebergScanExec, LakeSpacePhysicalCodec, StorageProfiles,
    planner,
};
use lakespace_testkit::cluster::{self, WAREHOUSE_PROFILE};
use lakespace_testkit::fixtures::Manifest;
use prost::Message;

async fn planned(m: &Manifest) -> ScanDescriptor {
    let profiles = cluster::profiles(&m.warehouse(), "x");
    let t = m.table("ice003_dv");
    let table = planner::load_table(
        &profiles,
        WAREHOUSE_PROFILE,
        &t.metadata_location,
        "lakespace.ice003_dv",
    )
    .await
    .unwrap();
    let binding = planner::bind(
        &table,
        &t.metadata_location,
        WAREHOUSE_PROFILE,
        &BindOptions::default(),
    )
    .unwrap();
    planner::plan_scan(&table, &binding, None)
        .await
        .unwrap()
        .descriptor
}

fn task_ctx(profiles: Option<StorageProfiles>) -> Arc<TaskContext> {
    let mut config = SessionConfig::new();
    if let Some(p) = profiles {
        config = config.with_extension(Arc::new(p));
    }
    SessionContext::new_with_config(config).task_ctx()
}

async fn run(
    exec: Arc<dyn ExecutionPlan>,
    ctx: Arc<TaskContext>,
) -> datafusion::error::Result<usize> {
    let mut n = 0;
    for p in 0..exec.properties().partitioning.partition_count() {
        let batches: Vec<_> = exec.execute(p, ctx.clone())?.try_collect().await?;
        n += batches.iter().map(|b| b.num_rows()).sum::<usize>();
    }
    Ok(n)
}

fn decode(bytes: &[u8]) -> datafusion::error::Result<Arc<dyn ExecutionPlan>> {
    LakeSpacePhysicalCodec::default().try_decode(
        bytes,
        &[],
        &task_ctx(None),
        &DefaultPhysicalProtoConverter {},
    )
}

#[tokio::test]
#[ignore = "needs the Iceberg Java fixtures: engine/fixtures/generate.sh, then cargo test -- --ignored"]
async fn a_valid_plan_reads_with_the_executor_profile() {
    let m = Manifest::load();
    let desc = planned(&m).await;
    let mut bytes = Vec::new();
    seal(KIND_SCAN_EXEC, desc.encode_to_vec(), &mut bytes);
    let exec = decode(&bytes).unwrap();
    let rows = run(exec, task_ctx(Some(cluster::profiles(&m.warehouse(), "x"))))
        .await
        .unwrap();
    let expected = m.table("ice003_dv").snapshots.last().unwrap().rows;
    assert_eq!(rows, expected);
}

#[tokio::test]
#[ignore = "needs the Iceberg Java fixtures: engine/fixtures/generate.sh, then cargo test -- --ignored"]
async fn an_executor_without_storage_profiles_refuses_to_read() {
    let m = Manifest::load();
    let exec = Arc::new(LakeSpaceDistributedIcebergScanExec::try_new(planned(&m).await).unwrap());
    let err = run(exec, task_ctx(None)).await.unwrap_err().to_string();
    assert!(err.contains("no storage profiles"), "{err}");
}

#[tokio::test]
#[ignore = "needs the Iceberg Java fixtures: engine/fixtures/generate.sh, then cargo test -- --ignored"]
async fn an_unknown_profile_is_refused() {
    let m = Manifest::load();
    let mut desc = planned(&m).await;
    desc.table.as_mut().unwrap().storage_profile = "admin".into();
    let exec = Arc::new(LakeSpaceDistributedIcebergScanExec::try_new(desc).unwrap());
    let err = run(exec, task_ctx(Some(cluster::profiles(&m.warehouse(), "x"))))
        .await
        .unwrap_err()
        .to_string();
    assert!(
        err.contains("storage profile 'admin' is not configured"),
        "{err}"
    );
}

#[tokio::test]
#[ignore = "needs the Iceberg Java fixtures: engine/fixtures/generate.sh, then cargo test -- --ignored"]
async fn a_file_outside_the_profile_is_refused() {
    let m = Manifest::load();
    let mut desc = planned(&m).await;
    // Point one range outside the warehouse.
    desc.partitions[0].work[0].data_file_path = "file:/etc/hosts".into();
    let exec = Arc::new(LakeSpaceDistributedIcebergScanExec::try_new(desc).unwrap());
    let err = run(exec, task_ctx(Some(cluster::profiles(&m.warehouse(), "x"))))
        .await
        .unwrap_err()
        .to_string();
    assert!(err.contains("outside the storage profile"), "{err}");
}

#[tokio::test]
#[ignore = "needs the Iceberg Java fixtures: engine/fixtures/generate.sh, then cargo test -- --ignored"]
async fn a_range_naming_a_delete_file_outside_the_plan_is_refused() {
    let m = Manifest::load();
    let mut desc = planned(&m).await;
    desc.partitions[0].work[0].delete_indexes.push(999);
    let exec = Arc::new(LakeSpaceDistributedIcebergScanExec::try_new(desc).unwrap());
    let err = run(exec, task_ctx(Some(cluster::profiles(&m.warehouse(), "x"))))
        .await
        .unwrap_err()
        .to_string();
    assert!(err.contains("not in the plan"), "{err}");
}

#[tokio::test]
#[ignore = "needs the Iceberg Java fixtures: engine/fixtures/generate.sh, then cargo test -- --ignored"]
async fn a_deletion_vector_moved_to_another_data_file_is_refused() {
    let m = Manifest::load();
    let mut desc = planned(&m).await;
    let puffin: Vec<u32> = (0..desc.delete_files.len() as u32)
        .filter(|&i| desc.delete_files[i as usize].format == FORMAT_PUFFIN)
        .collect();
    assert!(!puffin.is_empty(), "ice003 has deletion vectors");
    // Attach a DV to a range of a file it does not reference.
    let dv = puffin[0];
    let referenced = desc.delete_files[dv as usize]
        .referenced_data_file
        .clone()
        .unwrap();
    let work = desc
        .partitions
        .iter_mut()
        .flat_map(|p| p.work.iter_mut())
        .find(|w| w.data_file_path != referenced)
        .expect("another data file");
    work.delete_indexes.push(dv);
    let exec = Arc::new(LakeSpaceDistributedIcebergScanExec::try_new(desc).unwrap());
    let err = run(exec, task_ctx(Some(cluster::profiles(&m.warehouse(), "x"))))
        .await
        .unwrap_err()
        .to_string();
    assert!(err.contains("LAKESPACE_INVALID_DELETE_FILE"), "{err}");
}

#[tokio::test]
#[ignore = "needs the Iceberg Java fixtures: engine/fixtures/generate.sh, then cargo test -- --ignored"]
async fn tampered_plan_bytes_fail_the_checksum() {
    let m = Manifest::load();
    let mut bytes = Vec::new();
    seal(
        KIND_SCAN_EXEC,
        planned(&m).await.encode_to_vec(),
        &mut bytes,
    );
    let n = bytes.len();
    bytes[n - 20] ^= 0x20;
    let err = decode(&bytes).unwrap_err().to_string();
    assert!(err.contains("LAKESPACE_SCAN_CODEC"), "{err}");
}

#[tokio::test]
#[ignore = "needs the Iceberg Java fixtures: engine/fixtures/generate.sh, then cargo test -- --ignored"]
async fn a_missing_snapshot_is_refused_at_planning() {
    let m = Manifest::load();
    let profiles = cluster::profiles(&m.warehouse(), "x");
    let t = m.table("ice003_dv");
    let table = planner::load_table(
        &profiles,
        WAREHOUSE_PROFILE,
        &t.metadata_location,
        "lakespace.ice003_dv",
    )
    .await
    .unwrap();
    let mut binding = planner::bind(
        &table,
        &t.metadata_location,
        WAREHOUSE_PROFILE,
        &BindOptions::default(),
    )
    .unwrap();
    binding.snapshot_id = 42;
    let err = planner::plan_scan(&table, &binding, None)
        .await
        .unwrap_err()
        .to_string();
    assert!(err.contains("missing or expired"), "{err}");
    binding.snapshot_id = t.snapshots[0].snapshot_id;
    binding.table_uuid = "00000000-0000-0000-0000-000000000000".into();
    let err = planner::plan_scan(&table, &binding, None)
        .await
        .unwrap_err()
        .to_string();
    assert!(err.contains("UUID changed"), "{err}");
}

#[tokio::test]
#[ignore = "needs the Iceberg Java fixtures: engine/fixtures/generate.sh, then cargo test -- --ignored"]
async fn row_lineage_on_a_v2_table_is_refused() {
    let m = Manifest::load();
    let profiles = cluster::profiles(&m.warehouse(), "x");
    let t = m.table("ice002_v2_compat");
    let table = planner::load_table(
        &profiles,
        WAREHOUSE_PROFILE,
        &t.metadata_location,
        "lakespace.ice002_v2_compat",
    )
    .await
    .unwrap();
    let opts = BindOptions {
        row_lineage: true,
        ..BindOptions::default()
    };
    let err = planner::bind(&table, &t.metadata_location, WAREHOUSE_PROFILE, &opts)
        .unwrap_err()
        .to_string();
    assert!(err.contains("only on Iceberg format v3"), "{err}");
}
