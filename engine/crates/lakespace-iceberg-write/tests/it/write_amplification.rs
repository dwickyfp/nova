//! M3-005: update write amplification, engine side, against the catalog
//! stack. No StarRocks baseline is run (owner, 2026-11-30).
//!
//! For each format (v2, v3) and mode (copy-on-write, merge-on-read), a
//! fresh table of `LAKESPACE_WA_ROWS` rows (default 200 000) in four data files
//! takes one UPDATE of a given shape; the gate records the bytes written
//! (data and delete files, each file once), the files rewritten, the wall
//! time, and the cost of a full read before and after (median of three). A second case runs ten
//! single-row updates in a row to show delete-file growth.
//!
//! Write amplification = bytes written / (rows updated x the table's
//! average stored bytes per row). Correctness is asserted (row count and
//! the sum of `qty` after each update); the numbers are evidence, not
//! thresholds.
//!
//! Run with `cargo test -p lakespace-iceberg-write --test it
//! -- --ignored write_amplification:: --nocapture` after setting up `engine/catalog-stack/`.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Instant;

use datafusion::arrow::array::{AsArray, BooleanArray, Int32Array};
use datafusion::arrow::datatypes::{Int32Type, Int64Type};
use datafusion::arrow::record_batch::RecordBatch;
use iceberg::spec::{DataContentType, FormatVersion};
use iceberg::table::Table;
use iceberg::{Catalog, NamespaceIdent, TableIdent};
use lakespace_iceberg::{StorageProfiles, catalog};
use lakespace_iceberg_write::actions::{self, RowPredicate, RowUpdate};
use lakespace_iceberg_write::intent::{IntentStore, TxnState};
use lakespace_iceberg_write::producer::{Change, live_files};
use lakespace_iceberg_write::rest::RestCommitPort;
use lakespace_iceberg_write::txn::Coordinator;
use lakespace_testkit::catalog_stack::{CatalogStack, WRITER};
use lakespace_testkit::write_support::*;
use serde_json::json;

const LAKE_WRITE: &str = "lake_write";
const FILES: i64 = 4;

fn rows() -> i64 {
    std::env::var("LAKESPACE_WA_ROWS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(200_000)
}

/// Which ids an update touches.
#[derive(Clone, Copy)]
enum Shape {
    /// One row.
    One,
    /// `n` consecutive ids (one data file).
    Clustered(i64),
    /// Every `rows / n`-th id (every data file).
    Scattered(i64),
}

impl Shape {
    fn name(self) -> String {
        match self {
            Shape::One => "1 row".into(),
            Shape::Clustered(n) => format!("{n} rows, one file"),
            Shape::Scattered(n) => format!("{n} rows, every file"),
        }
    }
    fn predicate(self, total: i64) -> (RowPredicate, i64) {
        let f: Arc<dyn Fn(i64) -> bool + Send + Sync> = match self {
            Shape::One => Arc::new(move |i| i == total / 2),
            Shape::Clustered(n) => Arc::new(move |i| (1_000..1_000 + n).contains(&i)),
            Shape::Scattered(n) => {
                let step = total / n;
                Arc::new(move |i| i % step == 0)
            }
        };
        let expected = (0..total).filter(|i| f(*i)).count() as i64;
        let pred: RowPredicate = Arc::new(move |b: &RecordBatch| {
            let id = b.column_by_name("id").unwrap().as_primitive::<Int64Type>();
            Ok(BooleanArray::from_iter(
                (0..b.num_rows()).map(|i| Some(f(id.value(i)))),
            ))
        });
        (pred, expected)
    }
}

/// `qty + 1` on the matched rows.
fn bump() -> RowUpdate {
    Arc::new(|b: &RecordBatch| {
        let i = b.schema().index_of("qty").unwrap();
        let qty = b.column(i).as_primitive::<Int32Type>();
        let mut cols = b.columns().to_vec();
        cols[i] = Arc::new(Int32Array::from_iter(qty.iter().map(|q| q.map(|q| q + 1))));
        RecordBatch::try_new(b.schema(), cols)
            .map_err(|e| iceberg::Error::new(iceberg::ErrorKind::Unexpected, e.to_string()))
    })
}

async fn append(c: &Coordinator, table: &str, ids: std::ops::Range<i64>) {
    let mut txn = c.begin(table, "append").await.unwrap();
    let files = c
        .write_local(&txn, "a", false, vec![orders(ids)])
        .await
        .unwrap();
    let r = c
        .commit(
            &mut txn,
            Change {
                added_data: files,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(r.state, TxnState::Done);
}

/// Distinct live files: (data files, data bytes, delete files, delete bytes).
async fn footprint(t: &Table) -> (usize, u64, usize, u64) {
    let live = live_files(t).await.unwrap();
    let sum = |es: &[lakespace_iceberg_write::producer::LiveEntry]| {
        let mut by_path = BTreeMap::new();
        for e in es {
            by_path.insert(e.file.file_path().to_string(), e.file.file_size_in_bytes());
        }
        (by_path.len(), by_path.values().sum::<u64>())
    };
    let (df, db) = sum(&live.data);
    let (xf, xb) = sum(&live.deletes);
    (df, db, xf, xb)
}

/// Bytes of the files the snapshot `snapshot` added, each file once.
async fn added_bytes(t: &Table, snapshot: i64) -> (u64, u64) {
    let live = live_files(t).await.unwrap();
    let mut data = BTreeMap::new();
    let mut deletes = BTreeMap::new();
    for e in live.data.iter().chain(&live.deletes) {
        if e.snapshot_id != snapshot {
            continue;
        }
        let m = if e.file.content_type() == DataContentType::Data {
            &mut data
        } else {
            &mut deletes
        };
        m.insert(e.file.file_path().to_string(), e.file.file_size_in_bytes());
    }
    (data.values().sum(), deletes.values().sum())
}

/// Full read: (rows, sum of qty, median wall ms of three reads).
async fn read_all(c: &Coordinator, ident: &TableIdent) -> (i64, i64, f64) {
    let mut times = Vec::new();
    let mut out = (0, 0);
    for _ in 0..3 {
        let (rows, qty, ms) = read_once(c, ident).await;
        times.push(ms);
        out = (rows, qty);
    }
    times.sort_by(f64::total_cmp);
    (out.0, out.1, times[1])
}

async fn read_once(c: &Coordinator, ident: &TableIdent) -> (i64, i64, f64) {
    let start = Instant::now();
    let t = c.load(ident).await.unwrap();
    let scan = t.scan().select(["qty"]).build().unwrap();
    let batches: Vec<RecordBatch> = futures::TryStreamExt::try_collect(
        scan.to_arrow(iceberg::arrow::ArrowReaderOptions::builder().build())
            .await
            .unwrap(),
    )
    .await
    .unwrap();
    let ms = start.elapsed().as_secs_f64() * 1e3;
    let rows = batches.iter().map(|b| b.num_rows() as i64).sum();
    let qty = batches
        .iter()
        .flat_map(|b| b.column(0).as_primitive::<Int32Type>().iter())
        .map(|q| q.unwrap_or(0) as i64)
        .sum();
    (rows, qty, ms)
}

struct Fixture {
    c: Coordinator,
    writer: Arc<iceberg_catalog_rest::RestCatalog>,
}

async fn fresh(f: &Fixture, fv: FormatVersion, total: i64) -> (String, TableIdent) {
    let name = format!("wa_v{}_{}", fv as u8, uuid::Uuid::now_v7().simple());
    let ident = fresh_table(&f.writer, &name, fv).await;
    let table = format!("{WRITE_NS}.{name}");
    let per = total / FILES;
    for k in 0..FILES {
        append(&f.c, &table, k * per..(k + 1) * per).await;
    }
    (table, ident)
}

async fn update(f: &Fixture, table: &str, mor: bool, pred: RowPredicate) -> (i64, f64) {
    let start = Instant::now();
    let r = if mor {
        actions::update_mor(&f.c, table, pred, bump()).await
    } else {
        actions::update_cow(&f.c, table, pred, bump()).await
    }
    .unwrap();
    assert_eq!(r.state, TxnState::Done);
    (r.snapshot_id.unwrap(), start.elapsed().as_secs_f64() * 1e3)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn update_write_amplification() {
    let stack = CatalogStack::load();
    let writer = catalog::connect(&stack.catalog_config(WRITER))
        .await
        .unwrap();
    let ns = NamespaceIdent::new(WRITE_NS.into());
    if !writer.namespace_exists(&ns).await.unwrap() {
        writer
            .create_namespace(&ns, Default::default())
            .await
            .unwrap();
    }
    let f = Fixture {
        c: Coordinator {
            port: Arc::new(
                RestCommitPort::connect(&stack.catalog_config(WRITER))
                    .await
                    .unwrap(),
            ),
            store: IntentStore::postgres(&stack.engine_db_config())
                .await
                .unwrap(),
            profiles: StorageProfiles::new()
                .with_profile(LAKE_WRITE, stack.vended_profile(WRITER, None)),
            profile: LAKE_WRITE.into(),
        },
        writer,
    };
    let total = rows();
    let base_qty: i64 = (0..total).map(|i| i % 100).sum();
    let shapes = [
        Shape::One,
        Shape::Clustered(100),
        Shape::Scattered(100),
        Shape::Scattered(total / 100),
        Shape::Scattered(total / 10),
    ];
    let mut cases = Vec::new();
    for fv in [FormatVersion::V2, FormatVersion::V3] {
        for mor in [false, true] {
            for shape in shapes {
                let (table, ident) = fresh(&f, fv, total).await;
                let t = f.c.load(&ident).await.unwrap();
                let (_, data_bytes, _, _) = footprint(&t).await;
                let (_, _, read_before) = read_all(&f.c, &ident).await;
                let (pred, n) = shape.predicate(total);
                let (snap, ms) = update(&f, &table, mor, pred).await;
                let t = f.c.load(&ident).await.unwrap();
                let (wrote_data, wrote_deletes) = added_bytes(&t, snap).await;
                let (data_files, _, delete_files, _) = footprint(&t).await;
                let summary = &t
                    .metadata()
                    .current_snapshot()
                    .unwrap()
                    .summary()
                    .additional_properties;
                let removed_files: i64 = summary
                    .get("deleted-data-files")
                    .and_then(|v| v.parse().ok())
                    .unwrap_or(0);
                let (rows_after, qty_after, read_after) = read_all(&f.c, &ident).await;
                assert_eq!(rows_after, total);
                assert_eq!(qty_after, base_qty + n);
                let bytes_per_row = data_bytes as f64 / total as f64;
                let wa = (wrote_data + wrote_deletes) as f64 / (n as f64 * bytes_per_row);
                let case = json!({
                    "format": fv as u8,
                    "mode": if mor { "merge-on-read" } else { "copy-on-write" },
                    "shape": shape.name(),
                    "rows_updated": n,
                    "data_files_rewritten": removed_files,
                    "bytes_written_data": wrote_data,
                    "bytes_written_deletes": wrote_deletes,
                    "write_amplification": (wa * 10.0).round() / 10.0,
                    "update_ms": ms.round(),
                    "live_data_files_after": data_files,
                    "live_delete_files_after": delete_files,
                    "full_read_ms_before": read_before.round(),
                    "full_read_ms_after": read_after.round(),
                });
                println!("{case}");
                cases.push(case);
            }
        }
    }

    // Ten single-row updates in a row: delete-file growth and read cost.
    let mut repeated = Vec::new();
    for fv in [FormatVersion::V2, FormatVersion::V3] {
        let (table, ident) = fresh(&f, fv, total).await;
        let mut bytes = 0;
        for k in 0..10 {
            let target = k * (total / 10) + 7;
            let pred: RowPredicate = Arc::new(move |b: &RecordBatch| {
                let id = b.column_by_name("id").unwrap().as_primitive::<Int64Type>();
                Ok(BooleanArray::from_iter(
                    (0..b.num_rows()).map(|i| Some(id.value(i) == target)),
                ))
            });
            let (snap, _) = update(&f, &table, true, pred).await;
            let t = f.c.load(&ident).await.unwrap();
            let (d, x) = added_bytes(&t, snap).await;
            bytes += d + x;
        }
        let t = f.c.load(&ident).await.unwrap();
        let (data_files, _, delete_files, delete_bytes) = footprint(&t).await;
        let (rows_after, qty_after, read_ms) = read_all(&f.c, &ident).await;
        assert_eq!(rows_after, total);
        assert_eq!(qty_after, base_qty + 10);
        let case = json!({
            "format": fv as u8,
            "mode": "merge-on-read",
            "updates": 10,
            "bytes_written": bytes,
            "live_data_files_after": data_files,
            "live_delete_files_after": delete_files,
            "live_delete_bytes_after": delete_bytes,
            "full_read_ms_after": read_ms.round(),
        });
        println!("{case}");
        repeated.push(case);
        let _ = actions::compact(&f.c, &table).await.unwrap();
        let t = f.c.load(&ident).await.unwrap();
        assert_eq!(footprint(&t).await.2, 0);
    }

    std::fs::write(
        lakespace_testkit::cluster::evidence_dir().join("write-amplification.json"),
        serde_json::to_string_pretty(&json!({
            "gate": "M3-005: update write amplification (engine side; no StarRocks baseline)",
            "rows": total,
            "data_files": FILES,
            "cases": cases,
            "repeated_single_row_mor": repeated,
        }))
        .unwrap(),
    )
    .unwrap();
}
