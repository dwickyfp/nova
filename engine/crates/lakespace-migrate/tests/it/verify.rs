use std::sync::Arc;

use datafusion::arrow::array::{
    ArrayRef, Decimal128Array, Int64Array, ListBuilder, StringArray, StringBuilder,
    TimestampMicrosecondArray, TimestampNanosecondArray,
};
use datafusion::arrow::datatypes::{DataType, Field, Schema};
use datafusion::arrow::record_batch::RecordBatch;
use iceberg::spec::FormatVersion;
use lakespace_migrate::export::Export;
use lakespace_migrate::mapping::map_table;
use lakespace_migrate::target::TargetsFile;
use lakespace_migrate::verify::{plan, verify};
use lakespace_sql::plan::ddl::NewColumn;
use serde_json::{Value, json};

use crate::support::{ExportSpec, Warehouse, write_export};

pub(crate) const ORDERS: &str = "CREATE TABLE `orders` (
  `id` bigint(20) NOT NULL COMMENT \"\",
  `Region` varchar(10) NULL COMMENT \"\",
  `amount` decimal(18, 2) NULL,
  `placed` datetime NULL,
  `tags` array<varchar(8)> NULL
) ENGINE=OLAP
DUPLICATE KEY(`id`)
DISTRIBUTED BY HASH(`id`) BUCKETS 4
PROPERTIES (\"replication_num\" = \"1\");";

/// How a test batch spells its columns and timestamps.
#[derive(Clone, Copy)]
pub(crate) enum Side {
    /// As a StarRocks export writes them: source names, nanoseconds.
    Export,
    /// As LakeSpace writes them: LakeSpace names, microseconds.
    Target,
}

fn region(id: i64) -> Option<String> {
    (id % 5 != 0).then(|| format!("r{}", id % 3))
}

/// Rows `ids`; `amount_of` gives each row's amount in cents.
pub(crate) fn batch_with(side: Side, ids: &[i64], amount_of: impl Fn(i64) -> i64) -> RecordBatch {
    let region_name = match side {
        Side::Export => "Region",
        Side::Target => "region",
    };
    let mut tags = ListBuilder::new(StringBuilder::new());
    for id in ids {
        match id % 4 {
            0 => tags.append_null(),
            1 => tags.append(true),
            _ => {
                tags.values().append_value(format!("t{id}"));
                tags.values().append_value("x");
                tags.append(true);
            }
        }
    }
    let placed: ArrayRef = match side {
        Side::Export => Arc::new(TimestampNanosecondArray::from_iter_values(
            ids.iter().map(|id| id * 1_000_000_000 + 1_000),
        )),
        Side::Target => Arc::new(TimestampMicrosecondArray::from_iter_values(
            ids.iter().map(|id| id * 1_000_000 + 1),
        )),
    };
    let columns: Vec<ArrayRef> = vec![
        Arc::new(Int64Array::from(ids.to_vec())),
        Arc::new(StringArray::from_iter(ids.iter().map(|id| region(*id)))),
        Arc::new(
            Decimal128Array::from_iter_values(ids.iter().map(|id| i128::from(amount_of(*id))))
                .with_precision_and_scale(18, 2)
                .unwrap(),
        ),
        placed,
        Arc::new(tags.finish()),
    ];
    let schema = Schema::new(vec![
        Field::new("id", DataType::Int64, false),
        Field::new(region_name, DataType::Utf8, true),
        Field::new("amount", DataType::Decimal128(18, 2), true),
        Field::new("placed", columns[3].data_type().clone(), true),
        Field::new("tags", columns[4].data_type().clone(), true),
    ]);
    RecordBatch::try_new(Arc::new(schema), columns).unwrap()
}

pub(crate) fn batch(side: Side, ids: &[i64]) -> RecordBatch {
    batch_with(side, ids, |id| id * 100 + 7)
}

pub(crate) fn ids(r: std::ops::Range<i64>) -> Vec<i64> {
    r.collect()
}

/// The LakeSpace columns `CREATE TABLE` would give `ddl`.
pub(crate) fn columns(ddl: &str) -> Vec<NewColumn> {
    match lakespace_migrate::ddl::parse(ddl).unwrap() {
        lakespace_migrate::ddl::SourceObject::Table(t) => map_table(&t)
            .columns
            .into_iter()
            .map(|c| c.column)
            .collect(),
        _ => unreachable!(),
    }
}

pub(crate) struct Fixture {
    _dir: tempfile::TempDir,
    pub(crate) export_dir: std::path::PathBuf,
    pub(crate) warehouse: Warehouse,
}

impl Fixture {
    pub(crate) async fn new() -> Fixture {
        let dir = tempfile::tempdir().unwrap();
        let export_dir = dir.path().join("export");
        let lake = dir.path().join("lake");
        std::fs::create_dir_all(&export_dir).unwrap();
        std::fs::create_dir_all(&lake).unwrap();
        let warehouse = Warehouse::new(&lake).await;
        Fixture {
            _dir: dir,
            export_dir,
            warehouse,
        }
    }

    pub(crate) fn export(&self, tables: &[ExportSpec]) -> Export {
        write_export(&self.export_dir, tables);
        Export::open(&self.export_dir).unwrap()
    }

    pub(crate) fn targets(&self, tables: Value) -> TargetsFile {
        serde_json::from_value(json!({
            "local_root": self.warehouse.root,
            "tables": tables,
        }))
        .unwrap()
    }
}

pub(crate) fn table<'a>(report: &'a Value, source: &str) -> &'a Value {
    report["tables"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["source"] == source)
        .unwrap_or_else(|| panic!("{source} not in {report:#}"))
}

/// The codes of a table's findings of one kind.
pub(crate) fn codes(t: &Value, kind: &str) -> Vec<String> {
    t[kind]
        .as_array()
        .map(|a| {
            a.iter()
                .map(|f| f["code"].as_str().unwrap().to_owned())
                .collect()
        })
        .unwrap_or_default()
}

/// Exports `orders` with rows 0..10 over two files, out of order.
pub(crate) fn orders_export(f: &Fixture, rows: u64) -> Export {
    let reversed: Vec<i64> = ids(5..10).into_iter().rev().collect();
    f.export(&[ExportSpec {
        table: "orders",
        ddl: ORDERS,
        rows,
        files: vec![
            vec![
                batch(Side::Export, &ids(0..3)),
                batch(Side::Export, &ids(3..5)),
            ],
            vec![batch(Side::Export, &reversed)],
        ],
    }])
}

async fn local_target(
    f: &Fixture,
    name: &str,
    cols: &[NewColumn],
    version: FormatVersion,
    b: RecordBatch,
) -> Value {
    let location = f.warehouse.table(name, cols, version, vec![b]).await;
    json!({"source": "sales.orders", "table": format!("sales.{name}"), "metadata_location": location})
}

#[tokio::test]
async fn a_faithful_copy_verifies_in_any_row_order() {
    let f = Fixture::new().await;
    let export = orders_export(&f, 10);
    let (planned, exact) = plan(&export);
    assert!(exact, "{planned:#}");
    assert_eq!(planned["result"], "EXACT");
    assert_eq!(
        table(&planned, "sales.orders")["columns_sql"],
        "id BIGINT NOT NULL, region VARCHAR(10), amount DECIMAL(18,2), placed TIMESTAMP, tags ARRAY(VARCHAR(8))"
    );

    let mut rotated = ids(0..10);
    rotated.rotate_left(4);
    let target = local_target(
        &f,
        "orders",
        &columns(ORDERS),
        FormatVersion::V3,
        batch(Side::Target, &rotated),
    )
    .await;
    let (report, ok) = verify(&export, &f.targets(json!([target]))).await.unwrap();
    let t = table(&report, "sales.orders");
    assert!(ok, "{report:#}");
    assert_eq!(report["result"], "VERIFIED");
    assert_eq!(t["status"], "verified");
    assert_eq!(
        (
            t["source_rows"].as_u64(),
            t["export_rows"].as_u64(),
            t["target_rows"].as_u64()
        ),
        (Some(10), Some(10), Some(10))
    );
    assert!(t["snapshot_id"].is_i64());
    assert_eq!(t["content_digest"].as_str().unwrap().len(), 64);
    assert!(codes(t, "info").contains(&"name_folded".to_owned()));
}

#[tokio::test]
async fn a_lost_row_or_a_changed_value_is_a_mismatch() {
    let f = Fixture::new().await;
    let export = orders_export(&f, 10);
    let cols = columns(ORDERS);

    let lost = local_target(
        &f,
        "lost",
        &cols,
        FormatVersion::V3,
        batch(Side::Target, &ids(0..9)),
    )
    .await;
    let (report, ok) = verify(&export, &f.targets(json!([lost]))).await.unwrap();
    let t = table(&report, "sales.orders");
    assert!(!ok);
    assert_eq!(report["result"], "NOT_VERIFIED");
    assert_eq!(t["status"], "mismatch");
    assert_eq!(codes(t, "mismatches"), ["row_count", "content"]);
    assert_eq!(t["target_rows"], 9);
    assert!(t.get("content_digest").is_none());

    let changed = batch_with(Side::Target, &ids(0..10), |id| {
        if id == 6 { 1 } else { id * 100 + 7 }
    });
    let changed = local_target(&f, "changed", &cols, FormatVersion::V3, changed).await;
    let (mut report, _) = verify(&export, &f.targets(json!([changed]))).await.unwrap();
    let t = table(&report, "sales.orders");
    assert_eq!(codes(t, "mismatches"), ["content"]);
    let detail = t["mismatches"][0]["detail"].as_str().unwrap();
    assert_eq!(detail, "the rows differ in columns amount");
    // A random snapshot ID can contain the same digits as a stored amount.
    assert!(report["tables"][0]["snapshot_id"].take().is_i64());
    assert!(!report.to_string().contains("607"), "{report:#}");
}

#[tokio::test]
async fn an_incomplete_export_is_caught() {
    let f = Fixture::new().await;
    let export = orders_export(&f, 11);
    let target = local_target(
        &f,
        "orders",
        &columns(ORDERS),
        FormatVersion::V3,
        batch(Side::Target, &ids(0..10)),
    )
    .await;
    let (report, ok) = verify(&export, &f.targets(json!([target]))).await.unwrap();
    assert!(!ok);
    assert_eq!(
        codes(table(&report, "sales.orders"), "mismatches"),
        ["export_incomplete"]
    );
}

#[tokio::test]
async fn the_target_must_be_iceberg_v3_with_the_mapped_columns() {
    let f = Fixture::new().await;
    let export = orders_export(&f, 10);
    let cols = columns(ORDERS);

    let v2 = local_target(
        &f,
        "v2",
        &cols,
        FormatVersion::V2,
        batch(Side::Target, &ids(0..10)),
    )
    .await;
    let (report, ok) = verify(&export, &f.targets(json!([v2]))).await.unwrap();
    assert!(!ok);
    assert_eq!(
        codes(table(&report, "sales.orders"), "mismatches"),
        ["target_format_version"]
    );

    // `amount` NOT NULL in the target, nullable in the source.
    let mut strict = cols.clone();
    strict[2].nullable = false;
    let other = local_target(
        &f,
        "other",
        &strict,
        FormatVersion::V3,
        batch(Side::Target, &ids(0..10)),
    )
    .await;
    let (report, _) = verify(&export, &f.targets(json!([other]))).await.unwrap();
    assert_eq!(
        codes(table(&report, "sales.orders"), "mismatches"),
        ["target_schema"]
    );

    // The same columns without the VARCHAR(n) declarations would accept
    // longer values than the source's columns.
    let location = f
        .warehouse
        .table_declaring(
            "undeclared",
            &cols,
            FormatVersion::V3,
            vec![batch(Side::Target, &ids(0..10))],
            false,
        )
        .await;
    let undeclared = json!({"source": "sales.orders", "table": "sales.undeclared", "metadata_location": location});
    let (report, _) = verify(&export, &f.targets(json!([undeclared])))
        .await
        .unwrap();
    assert_eq!(
        codes(table(&report, "sales.orders"), "mismatches"),
        ["target_schema"]
    );
}

#[tokio::test]
async fn decisions_block_verification_until_accepted() {
    let f = Fixture::new().await;
    // A primary key is dropped by rule: the plan is exact and says so.
    let keyed = ORDERS.replace("DUPLICATE KEY", "PRIMARY KEY");
    let export = f.export(&[ExportSpec {
        table: "orders",
        ddl: &keyed,
        rows: 10,
        files: vec![vec![batch(Side::Export, &ids(0..10))]],
    }]);
    let (planned, exact) = plan(&export);
    assert!(exact, "{planned:#}");
    let t = table(&planned, "sales.orders");
    assert_eq!(t["status"], "exact");
    assert!(
        codes(t, "info").contains(&"primary_key_dropped".to_owned()),
        "{t:#}"
    );
    assert!(t["columns_sql"].is_string());

    let ddl = ORDERS.replace("DUPLICATE KEY", "UNIQUE KEY");
    let export = f.export(&[ExportSpec {
        table: "orders",
        ddl: &ddl,
        rows: 10,
        files: vec![vec![batch(Side::Export, &ids(0..10))]],
    }]);
    let (planned, exact) = plan(&export);
    assert!(!exact);
    let t = table(&planned, "sales.orders");
    assert_eq!(t["status"], "decision_needed");
    assert_eq!(codes(t, "decisions"), ["unique_key"]);

    let target = local_target(
        &f,
        "orders",
        &columns(&ddl),
        FormatVersion::V3,
        batch(Side::Target, &ids(0..10)),
    )
    .await;
    let (report, ok) = verify(&export, &f.targets(json!([target.clone()])))
        .await
        .unwrap();
    assert!(!ok);
    let t = table(&report, "sales.orders");
    assert_eq!(t["status"], "decision_needed");
    assert!(
        t.get("target_rows").is_none(),
        "a table with a pending decision is not read"
    );

    let mut accepted = target;
    accepted["accept"] = json!(["unique_key"]);
    let (report, ok) = verify(&export, &f.targets(json!([accepted])))
        .await
        .unwrap();
    assert!(ok, "{report:#}");
    let t = table(&report, "sales.orders");
    assert_eq!(t["accepted"], json!(["unique_key"]));
    assert!(t.get("decisions").is_none());
}

#[tokio::test]
async fn export_values_must_convert_exactly() {
    let f = Fixture::new().await;
    let target = local_target(
        &f,
        "orders",
        &columns(ORDERS),
        FormatVersion::V3,
        batch(Side::Target, &ids(0..3)),
    )
    .await;

    // A DATETIME exported with a sub-microsecond fraction.
    let b = batch(Side::Export, &ids(0..3));
    let mut cols = b.columns().to_vec();
    cols[3] = Arc::new(TimestampNanosecondArray::from(vec![1, 2, 3]));
    let fraction = RecordBatch::try_new(b.schema(), cols).unwrap();
    // `id` exported as text.
    let mut fields: Vec<Field> = b
        .schema()
        .fields()
        .iter()
        .map(|f| f.as_ref().clone())
        .collect();
    fields[0] = Field::new("id", DataType::Utf8, false);
    let mut cols = b.columns().to_vec();
    cols[0] = Arc::new(StringArray::from(vec!["0", "1", "2"]));
    let text = RecordBatch::try_new(Arc::new(Schema::new(fields)), cols).unwrap();
    // A column the definition does not have.
    let mut fields: Vec<Field> = b
        .schema()
        .fields()
        .iter()
        .map(|f| f.as_ref().clone())
        .collect();
    fields.push(Field::new("extra", DataType::Int64, true));
    let mut cols = b.columns().to_vec();
    cols.push(Arc::new(Int64Array::from(vec![1, 2, 3])));
    let extra = RecordBatch::try_new(Arc::new(Schema::new(fields)), cols).unwrap();

    for (batch, column, code) in [
        (fraction, Some("placed"), "inexact_value"),
        (text, Some("id"), "column_type"),
        (extra, None, "export_schema"),
    ] {
        let export = f.export(&[ExportSpec {
            table: "orders",
            ddl: ORDERS,
            rows: 3,
            files: vec![vec![batch]],
        }]);
        let (report, ok) = verify(&export, &f.targets(json!([target.clone()])))
            .await
            .unwrap();
        assert!(!ok);
        let t = table(&report, "sales.orders");
        assert_eq!(codes(t, "mismatches"), [code], "{report:#}");
        assert_eq!(t["mismatches"][0]["column"].as_str(), column);
    }
}

#[tokio::test]
async fn every_export_table_needs_a_verified_target() {
    let f = Fixture::new().await;
    let export = f.export(&[
        ExportSpec {
            table: "orders",
            ddl: ORDERS,
            rows: 1,
            files: vec![vec![batch(Side::Export, &[0])]],
        },
        ExportSpec {
            table: "daily",
            ddl: "CREATE VIEW `daily` AS SELECT 1",
            rows: 0,
            files: vec![],
        },
        ExportSpec {
            table: "other",
            ddl: ORDERS,
            rows: 1,
            files: vec![vec![batch(Side::Export, &[0])]],
        },
    ]);
    let target = local_target(
        &f,
        "orders",
        &columns(ORDERS),
        FormatVersion::V3,
        batch(Side::Target, &[0]),
    )
    .await;
    let (report, ok) = verify(&export, &f.targets(json!([target]))).await.unwrap();
    assert!(!ok);
    assert_eq!(table(&report, "sales.orders")["status"], "verified");
    assert_eq!(
        codes(table(&report, "sales.daily"), "decisions"),
        ["not_a_table"]
    );
    assert_eq!(
        codes(table(&report, "sales.other"), "mismatches"),
        ["no_target"]
    );
    assert_eq!(
        report["counts"],
        json!({"decision_needed": 1, "mismatch": 1, "verified": 1})
    );
}

#[tokio::test]
async fn inputs_are_refused_before_anything_is_read() {
    let f = Fixture::new().await;
    let export = orders_export(&f, 10);
    let one =
        json!({"source": "sales.orders", "table": "sales.orders", "metadata_location": "/nowhere"});
    let mut bad_accept = one.clone();
    bad_accept["accept"] = json!(["no_exact_type"]);
    let mut unknown = one.clone();
    unknown["source"] = json!("sales.missing");
    for (tables, wants) in [
        (json!([bad_accept]), "cannot be accepted"),
        (json!([unknown]), "does not hold"),
        (json!([one.clone(), one.clone()]), "two targets"),
    ] {
        let e = verify(&export, &f.targets(tables)).await.unwrap_err();
        assert!(e.contains(wants), "{e}");
    }
    let neither: TargetsFile = serde_json::from_value(json!({"tables": [one]})).unwrap();
    let e = verify(&export, &neither).await.unwrap_err();
    assert!(e.contains("exactly one of catalog and local_root"), "{e}");

    // The manifest stays inside its directory and in its format.
    for (field, value, wants) in [
        ("ddl", json!("../outside.sql"), "not inside the export"),
        ("ddl", json!("/etc/hosts"), "not inside the export"),
        (
            "files",
            json!(["sales/../../x.parquet"]),
            "not inside the export",
        ),
    ] {
        let path = f.export_dir.join("manifest.json");
        let mut m: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        m["tables"][0][field] = value;
        std::fs::write(&path, m.to_string()).unwrap();
        let e = Export::open(&f.export_dir).unwrap_err();
        assert!(e.contains(wants), "{e}");
    }
    let path = f.export_dir.join("manifest.json");
    std::fs::write(
        &path,
        json!({"format": "other/1", "tables": []}).to_string(),
    )
    .unwrap();
    assert!(Export::open(&f.export_dir).unwrap_err().contains("is not"));
}
