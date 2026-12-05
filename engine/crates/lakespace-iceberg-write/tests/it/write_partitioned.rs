//! The partitioned write gate.
//!
//! LakeSpace's write actions run on partitioned tables in Polaris: a v3 table
//! partitioned by `identity(region), bucket(4, id)` and a v2 table partitioned
//! by `truncate(500, id)`. After every snapshot:
//! - LakeSpace's reader returns the rows a simple model predicts;
//! - every live data file lies under its partition path, and a filter on a
//!   partition column plans only the files of the matching partitions (the
//!   pruning gate);
//! - Iceberg Java recomputes the partition of every row of every data file and
//!   finds each file in its recorded partition, re-reads every snapshot and
//!   returns the rows LakeSpace returns.
//!
//! Run with `cargo test -p lakespace-iceberg-write --test it -- --ignored write_partitioned::`.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use iceberg::expr::{Predicate, Reference};
use iceberg::spec::{Datum, FormatVersion, Transform};
use iceberg_catalog_rest::RestCatalog;
use lakespace_iceberg::{BindOptions, catalog, planner};
use lakespace_iceberg_write::actions;
use lakespace_iceberg_write::producer::Change;
use lakespace_iceberg_write::txn::Coordinator;
use lakespace_testkit::cluster;
use lakespace_testkit::test_stack::{LAKE_PROFILE, TestStack};
use lakespace_testkit::write_support::*;
use serde_json::{Value, json};

type Row = (String, i32); // region, qty

const REGIONS: [&str; 4] = ["north", "south", "east", "west"];

fn model(ids: std::ops::Range<i64>) -> BTreeMap<i64, Row> {
    ids.map(|i| (i, (REGIONS[(i % 4) as usize].into(), (i % 100) as i32)))
        .collect()
}

/// The table as LakeSpace reads it.
async fn rows(stack: &TestStack, polaris: &RestCatalog, table: &str) -> BTreeMap<i64, Row> {
    lakespace_rows(stack, polaris, table, None, false)
        .await
        .iter()
        .map(|r| {
            let v: Value = serde_json::from_str(r).unwrap();
            (
                v["id"].as_i64().unwrap(),
                (
                    v["region"].as_str().unwrap().to_string(),
                    v["qty"].as_i64().unwrap() as i32,
                ),
            )
        })
        .collect()
}

/// Files LakeSpace's planner reads for `predicate` (all files when `None`), and
/// the live data files of the snapshot.
async fn planned(
    stack: &TestStack,
    polaris: &RestCatalog,
    table: &str,
    predicate: Option<&Predicate>,
) -> (BTreeSet<String>, usize) {
    let profiles = stack.reader_profiles();
    let location = catalog::current_metadata_location(polaris, table)
        .await
        .unwrap();
    let t = planner::load_table(&profiles, LAKE_PROFILE, &location, table)
        .await
        .unwrap();
    let binding = planner::bind(&t, &location, LAKE_PROFILE, &BindOptions::default()).unwrap();
    let scan = planner::plan_scan_filtered(&t, &binding, None, predicate)
        .await
        .unwrap();
    let files = scan
        .descriptor
        .partitions
        .iter()
        .flat_map(|p| p.work.iter().map(|w| w.data_file_path.clone()))
        .collect();
    (files, scan.metrics.live_data_files)
}

/// Pruning on `identity(region)`: each region's scan reads exactly the files
/// under that region's partition path, and fewer files than the full scan.
async fn check_region_pruning(
    stack: &TestStack,
    polaris: &RestCatalog,
    table: &str,
    step: &str,
    m: &BTreeMap<i64, Row>,
) -> Value {
    let (all, live) = planned(stack, polaris, table, None).await;
    assert_eq!(
        all.len(),
        live,
        "{step}: full scan must read every live file"
    );
    let regions: BTreeSet<&str> = m.values().map(|(r, _)| r.as_str()).collect();
    let mut per_region = serde_json::Map::new();
    for region in &regions {
        let p = Reference::new("region").equal_to(Datum::string(*region));
        let (files, _) = planned(stack, polaris, table, Some(&p)).await;
        let dir = format!("/region={region}/");
        let expected: BTreeSet<String> = all.iter().filter(|f| f.contains(&dir)).cloned().collect();
        assert!(!expected.is_empty(), "{step}: no files for region {region}");
        assert_eq!(
            files, expected,
            "{step}: region = '{region}' planned other files"
        );
        assert!(
            files.len() < all.len(),
            "{step}: region = '{region}' pruned nothing"
        );
        per_region.insert(region.to_string(), json!(files.len()));
    }
    json!({"step": step, "live_files": live, "files_per_region": per_region})
}

/// Pruning on `truncate(500, id)`: a range inside one truncation bucket reads
/// only that bucket's files.
async fn check_truncate_pruning(
    stack: &TestStack,
    polaris: &RestCatalog,
    table: &str,
    step: &str,
    m: &BTreeMap<i64, Row>,
) -> Value {
    let (all, live) = planned(stack, polaris, table, None).await;
    assert_eq!(
        all.len(),
        live,
        "{step}: full scan must read every live file"
    );
    let Some(&first) = m.keys().next() else {
        return json!({"step": step, "live_files": live});
    };
    let lo = first - first % 500;
    let p = Reference::new("id")
        .greater_than_or_equal_to(Datum::long(lo))
        .and(Reference::new("id").less_than(Datum::long(lo + 500)));
    let (files, _) = planned(stack, polaris, table, Some(&p)).await;
    let dir = format!("/id_trunc={lo}/");
    let expected: BTreeSet<String> = all.iter().filter(|f| f.contains(&dir)).cloned().collect();
    assert_eq!(
        files,
        expected,
        "{step}: id in [{lo}, {}) planned other files",
        lo + 500
    );
    json!({"step": step, "live_files": live, "files_in_range": files.len()})
}

async fn append(c: &Coordinator, table: &str, ids: std::ops::Range<i64>) {
    let mut txn = c.begin(table, "append").await.unwrap();
    let files = c
        .write_local(&txn, "append", false, vec![orders(ids)])
        .await
        .unwrap();
    assert!(
        files
            .iter()
            .all(|f| !f.file.partition().fields().is_empty()),
        "an appended file has no partition values"
    );
    c.commit(
        &mut txn,
        Change {
            added_data: files,
            ..Default::default()
        },
    )
    .await
    .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the Polaris + MinIO test stack (LAKESPACE_ENGINE_TEST_STACK_ENV) and a JDK 17"]
async fn partitioned_writes_prune_and_read_back_in_iceberg_java() {
    let stack = TestStack::load();
    let polaris = catalog::connect(&stack.catalog_config()).await.unwrap();
    let c = coordinator(
        &stack,
        Arc::new(rest_port(&stack).await),
        intent_dir("partitioned"),
    );
    let mut steps = Vec::new();

    // ---- v3: identity(region), bucket(4, id) ----
    fresh_partitioned_table(
        &polaris,
        "parts_v3",
        FormatVersion::V3,
        &[
            ("region", "region", Transform::Identity),
            ("id", "id_bucket", Transform::Bucket(4)),
        ],
    )
    .await;
    let t3 = format!("{WRITE_NS}.parts_v3");
    let mut m = BTreeMap::new();
    macro_rules! step3 {
        ($name:expr) => {{
            assert_eq!(rows(&stack, &polaris, &t3).await, m, "{}", $name);
            steps.push(check_region_pruning(&stack, &polaris, &t3, $name, &m).await);
        }};
    }

    m.extend(model(0..1000));
    append(&c, &t3, 0..1000).await;
    step3!("v3 append-1");
    m.extend(model(1000..2000));
    append(&c, &t3, 1000..2000).await;
    step3!("v3 append-2");

    m.retain(|i, _| i % 10 != 0);
    actions::delete_mor(&c, &t3, pred(|i, _| i % 10 == 0))
        .await
        .unwrap();
    step3!("v3 delete-mor (DVs)");

    for (i, r) in m.iter_mut() {
        if i % 13 == 0 {
            r.1 += 1000;
        }
    }
    actions::update_mor(&c, &t3, pred(|i, _| i % 13 == 0), set(None, 1000))
        .await
        .unwrap();
    step3!("v3 update-mor");

    m.retain(|i, (r, _)| !(r == "west" && *i < 500));
    actions::delete_cow(&c, &t3, pred(|i, r| r == "west" && i < 500))
        .await
        .unwrap();
    step3!("v3 delete-cow");

    // Moves rows into a new partition (region = 'moved').
    for (i, r) in m.iter_mut() {
        if (1500..1600).contains(i) {
            r.0 = "moved".into();
        }
    }
    actions::update_cow(
        &c,
        &t3,
        pred(|i, _| (1500..1600).contains(&i)),
        set(Some("moved"), 0),
    )
    .await
    .unwrap();
    step3!("v3 update-cow (rows change partition)");

    actions::compact(&c, &t3).await.unwrap();
    step3!("v3 compact");

    // ---- v2: truncate(500, id) ----
    fresh_partitioned_table(
        &polaris,
        "parts_v2",
        FormatVersion::V2,
        &[("id", "id_trunc", Transform::Truncate(500))],
    )
    .await;
    let t2 = format!("{WRITE_NS}.parts_v2");
    let mut m2 = BTreeMap::new();
    macro_rules! step2 {
        ($name:expr) => {{
            assert_eq!(rows(&stack, &polaris, &t2).await, m2, "{}", $name);
            steps.push(check_truncate_pruning(&stack, &polaris, &t2, $name, &m2).await);
        }};
    }

    m2.extend(model(0..1800));
    append(&c, &t2, 0..1800).await;
    step2!("v2 append");

    m2.retain(|i, _| i % 2 != 0);
    actions::delete_mor(&c, &t2, pred(|i, _| i % 2 == 0))
        .await
        .unwrap();
    step2!("v2 delete-mor (position deletes)");

    for (i, r) in m2.iter_mut() {
        if i % 11 == 3 {
            r.0 = "v2-mor".into();
        }
    }
    actions::update_mor(&c, &t2, pred(|i, _| i % 11 == 3), set(Some("v2-mor"), 0))
        .await
        .unwrap();
    step2!("v2 update-mor");

    m2.retain(|i, _| i % 3 != 0);
    actions::delete_cow(&c, &t2, pred(|i, _| i % 3 == 0))
        .await
        .unwrap();
    step2!("v2 delete-cow");

    actions::compact(&c, &t2).await.unwrap();
    step2!("v2 compact");

    m2 = model(5000..5300);
    actions::insert_overwrite(&c, &t2, vec![orders(5000..5300)])
        .await
        .unwrap();
    step2!("v2 insert-overwrite");

    // Iceberg Java: partition membership of every data file, and every snapshot's rows.
    let java = java_gate(
        &stack,
        &polaris,
        "java-readback-partitioned",
        &[&t3, &t2],
        None,
    )
    .await;
    for t in java["report"]["tables"].as_array().unwrap() {
        assert!(
            t["partition_checked_files"].as_u64().unwrap() > 0,
            "{}: Iceberg Java checked no partitioned file",
            t["table"]
        );
    }

    let dir = cluster::evidence_dir();
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        dir.join("write-partitioned.json"),
        serde_json::to_vec_pretty(&json!({"steps": steps, "java": java})).unwrap(),
    )
    .unwrap();
}
