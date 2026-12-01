//! R2: size of the scan descriptor with the Nova task message, against the
//! version 1 layout (iceberg-rust task JSON in every range).

use futures::TryStreamExt;
use iceberg::scan::FileScanTask;
use nova_iceberg::{BindOptions, planner};
use nova_spike::cluster::{self, WAREHOUSE_PROFILE};
use nova_spike::fixtures::Manifest;
use prost::Message;

#[tokio::test]
#[ignore = "needs the Iceberg Java fixtures: engine/fixtures/generate.sh, then cargo test -- --ignored"]
async fn task_message_is_smaller_than_task_json() {
    let m = Manifest::load();
    let profiles = cluster::profiles(&m.warehouse(), "x");
    let mut rows = Vec::new();
    for (table, split) in [
        ("ice001_large", 4 * 1024 * 1024),
        ("ice001_large", 1),
        ("ice005_evolve", 1),
        ("ice003_dv", 1),
    ] {
        let t = m.table(table);
        let ident = format!("nova.{table}");
        let tbl = planner::load_table(&profiles, WAREHOUSE_PROFILE, &t.metadata_location, &ident)
            .await
            .unwrap();
        let opts = BindOptions {
            target_split_bytes: split,
            ..BindOptions::default()
        };
        let binding = planner::bind(&tbl, &t.metadata_location, WAREHOUSE_PROFILE, &opts).unwrap();
        let planned = planner::plan_scan(&tbl, &binding, None).await.unwrap();
        let v2 = planned.descriptor.encode_to_vec().len();

        // Version 1 carried one task JSON per range.
        let tasks: Vec<FileScanTask> = tbl
            .scan()
            .snapshot_id(binding.snapshot_id)
            .select_all()
            .build()
            .unwrap()
            .plan_files()
            .await
            .unwrap()
            .try_collect()
            .await
            .unwrap();
        let json_bytes: usize = planned
            .descriptor
            .partitions
            .iter()
            .flat_map(|p| &p.work)
            .map(|w| {
                let task = tasks
                    .iter()
                    .find(|t| t.data_file_path() == w.data_file_path)
                    .unwrap();
                serde_json::to_vec(task).unwrap().len()
            })
            .sum();
        let v1_estimate = v2 + json_bytes;
        let ranges = planned.metrics.works;
        println!(
            "{table} split={split}: ranges={ranges} v2={v2} bytes, v1~{v1_estimate} bytes ({:.1}x)",
            v1_estimate as f64 / v2 as f64
        );
        rows.push(serde_json::json!({
            "table": table, "target_split_bytes": split, "ranges": ranges,
            "descriptor_bytes": v2, "v1_estimate_bytes": v1_estimate,
        }));
        assert!(v2 < v1_estimate);
    }
    let dir = cluster::evidence_dir();
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        dir.join("plan-size.json"),
        serde_json::to_string_pretty(&rows).unwrap(),
    )
    .unwrap();
}
