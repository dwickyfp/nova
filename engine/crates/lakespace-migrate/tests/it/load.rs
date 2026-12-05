//! `load`: the export into empty targets, once, repeatably, then `verify`.

use std::sync::Arc;

use iceberg::io::{FileIOBuilder, LocalFsStorageFactory};
use iceberg::spec::{FormatVersion, TableMetadata};
use lakespace_migrate::export::Export;
use lakespace_migrate::load::{EXPORT_DIGEST, SOURCE, load};
use lakespace_migrate::verify::verify;
use serde_json::{Value, json};

use crate::support::ExportSpec;
use crate::verify::{
    Fixture, ORDERS, Side, batch, batch_with, codes, columns, ids, orders_export, table,
};

/// The target `sales.<name>` of `sales.orders`, from `location`.
fn target(name: &str, location: &str, accept: &[&str]) -> Value {
    json!({
        "source": "sales.orders",
        "table": format!("sales.{name}"),
        "metadata_location": location,
        "accept": accept,
    })
}

async fn metadata(location: &str) -> TableMetadata {
    let io = FileIOBuilder::new(Arc::new(LocalFsStorageFactory)).build();
    TableMetadata::read_from(&io, location).await.unwrap()
}

/// Loads `export` into the target and returns the report.
async fn load_into(f: &Fixture, export: &Export, target: Value) -> (Value, bool) {
    load(export, &f.targets(json!([target]))).await.unwrap()
}

#[tokio::test]
async fn a_load_writes_one_snapshot_that_verifies_and_a_rerun_writes_nothing() {
    let f = Fixture::new().await;
    let export = orders_export(&f, 10);
    let cols = columns(ORDERS);
    let empty = f.warehouse.empty("orders", &cols, FormatVersion::V3).await;

    let (report, ok) = load_into(&f, &export, target("orders", &empty, &[])).await;
    assert!(ok, "{report:#}");
    assert_eq!(report["kind"], "load");
    assert_eq!(report["result"], "LOADED");
    let t = table(&report, "sales.orders");
    assert_eq!(t["status"], "loaded");
    assert_eq!(t["export_rows"], 10);
    let snapshot = t["snapshot_id"].as_i64().unwrap();
    let digest = t["content_digest"].as_str().unwrap().to_owned();
    let loaded = t["metadata_location"].as_str().unwrap().to_owned();
    assert_ne!(loaded, empty);
    // The table's first metadata file is kept as it was.
    assert_eq!(metadata(&empty).await.snapshots().count(), 0);

    // One snapshot, marked with the export it holds.
    let md = metadata(&loaded).await;
    assert_eq!(md.snapshots().count(), 1);
    let s = md.current_snapshot().unwrap();
    assert_eq!(s.snapshot_id(), snapshot);
    let props = &s.summary().additional_properties;
    assert_eq!(props[EXPORT_DIGEST], digest);
    assert_eq!(props[SOURCE], "sales.orders");
    assert_eq!(props["total-records"], "10");
    // v3 row lineage: the snapshot assigned the table's first ten row IDs.
    assert_eq!(md.next_row_id(), 10);

    // `verify` reads the loaded table and finds the same rows.
    let file = f.targets(json!([target("orders", &loaded, &[])]));
    let (verified, ok) = verify(&export, &file).await.unwrap();
    assert!(ok, "{verified:#}");
    let v = table(&verified, "sales.orders");
    assert_eq!(v["status"], "verified");
    assert_eq!(v["snapshot_id"], snapshot);
    assert_eq!(v["content_digest"], digest.as_str());

    // A rerun finds its own load and writes nothing.
    let (again, ok) = load_into(&f, &export, target("orders", &loaded, &[])).await;
    assert!(ok, "{again:#}");
    let a = table(&again, "sales.orders");
    assert_eq!(a["status"], "loaded");
    assert!(codes(a, "info").contains(&"already_loaded".to_owned()));
    assert_eq!(a["snapshot_id"], snapshot);
    assert_eq!(a["metadata_location"], loaded.as_str());
    assert_eq!(metadata(&loaded).await.snapshots().count(), 1);
}

#[tokio::test]
async fn a_target_with_rows_or_another_export_is_refused_and_left_unchanged() {
    let f = Fixture::new().await;
    let export = orders_export(&f, 10);
    let cols = columns(ORDERS);

    // Rows written by someone else.
    let full = f
        .warehouse
        .table(
            "full",
            &cols,
            FormatVersion::V3,
            vec![batch(Side::Target, &ids(0..3))],
        )
        .await;
    let (report, ok) = load_into(&f, &export, target("full", &full, &[])).await;
    assert!(!ok);
    assert_eq!(report["result"], "NOT_VERIFIED");
    let t = table(&report, "sales.orders");
    assert_eq!(t["status"], "mismatch");
    assert_eq!(codes(t, "mismatches"), ["target_not_empty"]);
    assert_eq!(metadata(&full).await.snapshots().count(), 1);

    // A table loaded from this export refuses another export of the table.
    let empty = f.warehouse.empty("orders", &cols, FormatVersion::V3).await;
    let (first, ok) = load_into(&f, &export, target("orders", &empty, &[])).await;
    assert!(ok, "{first:#}");
    let loaded = table(&first, "sales.orders")["metadata_location"]
        .as_str()
        .unwrap()
        .to_owned();
    let changed = f.export(&[ExportSpec {
        table: "orders",
        ddl: ORDERS,
        rows: 10,
        files: vec![vec![batch_with(Side::Export, &ids(0..10), |id| id)]],
    }]);
    let (report, ok) = load_into(&f, &changed, target("orders", &loaded, &[])).await;
    assert!(!ok);
    let t = table(&report, "sales.orders");
    assert_eq!(codes(t, "mismatches"), ["target_loaded_from_other_export"]);
    assert_eq!(metadata(&loaded).await.snapshots().count(), 1);
}

#[tokio::test]
async fn nothing_is_written_for_an_incomplete_export_a_decision_or_a_wrong_target() {
    let f = Fixture::new().await;
    let cols = columns(ORDERS);

    // The source counted more rows than the files hold.
    let export = orders_export(&f, 11);
    let empty = f.warehouse.empty("orders", &cols, FormatVersion::V3).await;
    let (report, ok) = load_into(&f, &export, target("orders", &empty, &[])).await;
    assert!(!ok);
    let t = table(&report, "sales.orders");
    assert_eq!(codes(t, "mismatches"), ["export_incomplete"]);
    assert_eq!(metadata(&empty).await.snapshots().count(), 0);

    // A format 2 table is not a migration target.
    let export = orders_export(&f, 10);
    let v2 = f
        .warehouse
        .empty("orders_v2", &cols, FormatVersion::V2)
        .await;
    let (report, _) = load_into(&f, &export, target("orders_v2", &v2, &[])).await;
    let t = table(&report, "sales.orders");
    assert_eq!(codes(t, "mismatches"), ["target_format_version"]);
    assert_eq!(metadata(&v2).await.snapshots().count(), 0);

    // A primary-key table loads only once its decision is accepted.
    let keyed = ORDERS.replace("DUPLICATE KEY", "PRIMARY KEY");
    let export = f.export(&[ExportSpec {
        table: "orders",
        ddl: &keyed,
        rows: 3,
        files: vec![vec![batch(Side::Export, &ids(0..3))]],
    }]);
    let pk = f
        .warehouse
        .empty("orders_pk", &cols, FormatVersion::V3)
        .await;
    let (report, ok) = load_into(&f, &export, target("orders_pk", &pk, &[])).await;
    assert!(!ok);
    let t = table(&report, "sales.orders");
    assert_eq!(t["status"], "decision_needed");
    assert_eq!(codes(t, "decisions"), ["primary_key"]);
    assert_eq!(metadata(&pk).await.snapshots().count(), 0);
    let (report, ok) = load_into(&f, &export, target("orders_pk", &pk, &["primary_key"])).await;
    assert!(ok, "{report:#}");
    assert_eq!(
        table(&report, "sales.orders")["accepted"],
        json!(["primary_key"])
    );
}

#[tokio::test]
async fn an_empty_export_loads_without_a_snapshot() {
    let f = Fixture::new().await;
    let export = f.export(&[ExportSpec {
        table: "orders",
        ddl: ORDERS,
        rows: 0,
        files: vec![],
    }]);
    let cols = columns(ORDERS);
    let empty = f.warehouse.empty("orders", &cols, FormatVersion::V3).await;
    for _ in 0..2 {
        let (report, ok) = load_into(&f, &export, target("orders", &empty, &[])).await;
        assert!(ok, "{report:#}");
        let t = table(&report, "sales.orders");
        assert!(codes(t, "info").contains(&"empty_export".to_owned()));
        assert!(t.get("snapshot_id").is_none());
    }
    assert_eq!(metadata(&empty).await.snapshots().count(), 0);
}

#[tokio::test]
async fn a_catalog_load_needs_the_writer_credential() {
    let f = Fixture::new().await;
    let export = orders_export(&f, 10);
    let file = serde_json::from_value(json!({
        "catalog": {"name": "lake", "iceberg": {
            "uri": "http://127.0.0.1:9", "warehouse": "w",
            "credential": "reader:secret-value", "lake_root": "s3://b/w"}},
        "tables": [{"source": "sales.orders", "table": "sales.orders"}],
    }))
    .unwrap();
    let e = load(&export, &file).await.err().unwrap();
    assert!(e.contains("ddl_credential"), "{e}");
    assert!(!e.contains("secret-value"), "{e}");
}

#[tokio::test]
async fn the_binary_loads_and_exits_by_the_result() {
    let f = Fixture::new().await;
    let _export = orders_export(&f, 10);
    let cols = columns(ORDERS);
    let empty = f.warehouse.empty("orders", &cols, FormatVersion::V3).await;
    let targets = f.export_dir.with_file_name("targets.json");
    let run = |location: &str| {
        let file = json!({
            "local_root": f.warehouse.root,
            "tables": [target("orders", location, &[])],
        });
        std::fs::write(&targets, file.to_string()).unwrap();
        let out = std::process::Command::new(env!("CARGO_BIN_EXE_lakespace-migrate"))
            .args(["load", "--export"])
            .arg(&f.export_dir)
            .arg("--targets")
            .arg(&targets)
            .output()
            .unwrap();
        let report: Value = serde_json::from_slice(&out.stdout).unwrap();
        (out.status.code().unwrap(), report)
    };
    let (code, report) = run(&empty);
    assert_eq!(code, 0, "{report:#}");
    assert_eq!(report["result"], "LOADED");
    let loaded = table(&report, "sales.orders")["metadata_location"]
        .as_str()
        .unwrap()
        .to_owned();
    // Carried forward, the reported metadata file makes a rerun a no-op.
    let (code, report) = run(&loaded);
    assert_eq!(code, 0, "{report:#}");
    assert_eq!(table(&report, "sales.orders")["snapshot_id"], {
        let md = metadata(&loaded).await;
        json!(md.current_snapshot().unwrap().snapshot_id())
    });
}
