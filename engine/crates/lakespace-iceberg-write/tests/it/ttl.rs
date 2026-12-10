//! Row TTL (M4-008) against the catalog stack, for v2 (copy-on-write) and
//! v3 (merge-on-read).
//!
//! - A table without TTL properties is left alone.
//! - With `lakespace.row-ttl.column = ts` and 48 hours, the rows whose `ts` is
//!   more than 48 hours before "now" are deleted in one snapshot of the
//!   table's delete mode; a null `ts` never expires; a second run deletes
//!   nothing and commits nothing.
//! - On a `date` column a day expires only once all of it is past the
//!   cutoff.
//! - A TTL on a non-temporal column, or half a declaration, fails and
//!   changes nothing.
//! - Every run is in the maintenance audit.
//!
//! Run with `cargo test -p lakespace-iceberg-write --test it -- --ignored ttl::`
//! after setting up `engine/catalog-stack/`.

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

use datafusion::arrow::array::{AsArray, Date32Array, Int64Array, TimestampMicrosecondArray};
use datafusion::arrow::datatypes::{DataType, Field, Int64Type, Schema as ArrowSchema, TimeUnit};
use datafusion::arrow::record_batch::RecordBatch;
use iceberg::spec::{
    DataFileFormat, FormatVersion, NestedField, Operation, PrimitiveType, Schema, Type,
};
use iceberg::{Catalog, NamespaceIdent, TableCreation, TableIdent};
use lakespace_iceberg::{StorageProfiles, catalog};
use lakespace_iceberg_write::alter::set_properties;
use lakespace_iceberg_write::intent::{IntentStore, TxnState};
use lakespace_iceberg_write::producer::{Change, live_files};
use lakespace_iceberg_write::rest::RestCommitPort;
use lakespace_iceberg_write::ttl::{TTL_COLUMN, TTL_SECONDS, apply_row_ttl};
use lakespace_iceberg_write::txn::Coordinator;
use lakespace_testkit::catalog_stack::{CatalogStack, WRITER};
use lakespace_testkit::write_support::*;

const LAKE_WRITE: &str = "lake_write";
/// "Now" for every run: 2026-06-01T00:00:00Z.
const NOW_MS: i64 = 1_780_272_000_000;
const HOUR_US: i64 = 3_600_000_000;

fn schema() -> Schema {
    Schema::builder()
        .with_fields(vec![
            NestedField::required(1, "id", Type::Primitive(PrimitiveType::Long)).into(),
            NestedField::optional(2, "ts", Type::Primitive(PrimitiveType::Timestamptz)).into(),
            NestedField::optional(3, "day", Type::Primitive(PrimitiveType::Date)).into(),
        ])
        .build()
        .unwrap()
}

/// Row `i`: `ts` = now - i hours (null for 99), `day` = its UTC date.
fn rows() -> RecordBatch {
    let ids: Vec<i64> = (0..100).collect();
    let ts: Vec<Option<i64>> = ids
        .iter()
        .map(|i| (*i != 99).then(|| NOW_MS * 1_000 - i * HOUR_US))
        .collect();
    let day: Vec<Option<i32>> = ts
        .iter()
        .map(|t| t.map(|t| t.div_euclid(24 * HOUR_US) as i32))
        .collect();
    RecordBatch::try_new(
        Arc::new(ArrowSchema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new(
                "ts",
                DataType::Timestamp(TimeUnit::Microsecond, Some("+00:00".into())),
                true,
            ),
            Field::new("day", DataType::Date32, true),
        ])),
        vec![
            Arc::new(Int64Array::from(ids)),
            Arc::new(TimestampMicrosecondArray::from(ts).with_timezone("+00:00")),
            Arc::new(Date32Array::from(day)),
        ],
    )
    .unwrap()
}

async fn fresh(catalog: &impl Catalog, name: &str, fv: FormatVersion) -> TableIdent {
    let ns = NamespaceIdent::new(WRITE_NS.into());
    let ident = TableIdent::new(ns.clone(), name.into());
    let mut props = HashMap::from([("format-version".to_string(), (fv as u8).to_string())]);
    if fv == FormatVersion::V3 {
        props.insert("write.delete.mode".into(), "merge-on-read".into());
    }
    catalog
        .create_table(
            &ns,
            TableCreation::builder()
                .name(name.into())
                .schema(schema())
                .format_version(fv)
                .properties(props)
                .build(),
        )
        .await
        .unwrap();
    ident
}

async fn live_ids(c: &Coordinator, ident: &TableIdent) -> Vec<i64> {
    let t = c.load(ident).await.unwrap();
    let batches: Vec<RecordBatch> = futures::TryStreamExt::try_collect(
        t.scan()
            .select(["id"])
            .build()
            .unwrap()
            .to_arrow(iceberg::arrow::ArrowReaderOptions::builder().build())
            .await
            .unwrap(),
    )
    .await
    .unwrap();
    let mut ids: Vec<i64> = batches
        .iter()
        .flat_map(|b| b.column(0).as_primitive::<Int64Type>().values().to_vec())
        .collect();
    ids.sort();
    ids
}

async fn snapshot(c: &Coordinator, ident: &TableIdent) -> Option<i64> {
    c.load(ident)
        .await
        .unwrap()
        .metadata()
        .current_snapshot_id()
}

fn props(kv: &[(&str, &str)]) -> BTreeMap<String, String> {
    kv.iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn row_ttl_deletes_expired_rows_as_dml() {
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
    let store = IntentStore::postgres(&stack.engine_db_config())
        .await
        .unwrap();
    let c = Coordinator {
        port: Arc::new(
            RestCommitPort::connect(&stack.catalog_config(WRITER))
                .await
                .unwrap(),
        ),
        store: store.clone(),
        profiles: StorageProfiles::new()
            .with_profile(LAKE_WRITE, stack.vended_profile(WRITER, None)),
        profile: LAKE_WRITE.into(),
    };
    let mut evidence = Vec::new();

    for fv in [FormatVersion::V2, FormatVersion::V3] {
        let name = format!("ttl_v{}_{}", fv as u8, uuid::Uuid::now_v7().simple());
        let ident = fresh(writer.as_ref(), &name, fv).await;
        let table = format!("{WRITE_NS}.{name}");
        let mut txn = c.begin(&table, "append").await.unwrap();
        let files = c.write_local(&txn, "a", false, vec![rows()]).await.unwrap();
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
        let s0 = snapshot(&c, &ident).await;

        // No TTL declared: nothing happens.
        let r = apply_row_ttl(&c, &table, NOW_MS).await.unwrap();
        assert!(r.ttl.is_none() && r.snapshot_id.is_none());
        assert_eq!(snapshot(&c, &ident).await, s0);

        // Half a declaration, and a non-temporal column, fail.
        set_properties(&c, &table, &props(&[(TTL_COLUMN, "ts")]))
            .await
            .unwrap();
        let e = apply_row_ttl(&c, &table, NOW_MS).await.unwrap_err();
        assert!(e.to_string().contains(TTL_SECONDS), "{e}");
        set_properties(
            &c,
            &table,
            &props(&[(TTL_COLUMN, "id"), (TTL_SECONDS, "60")]),
        )
        .await
        .unwrap();
        let e = apply_row_ttl(&c, &table, NOW_MS).await.unwrap_err();
        assert!(e.to_string().contains("not a date or timestamp"), "{e}");
        assert_eq!(live_ids(&c, &ident).await, (0..100).collect::<Vec<_>>());

        // 48 hours on `ts`: rows 49..=98 expire, 99 (null) stays.
        set_properties(
            &c,
            &table,
            &props(&[(TTL_COLUMN, "ts"), (TTL_SECONDS, "172800")]),
        )
        .await
        .unwrap();
        let r = apply_row_ttl(&c, &table, NOW_MS).await.unwrap();
        assert!(r.snapshot_id.is_some(), "{r:?}");
        let mut want: Vec<i64> = (0..=48).collect();
        want.push(99);
        assert_eq!(live_ids(&c, &ident).await, want);
        let t = c.load(&ident).await.unwrap();
        let op = &t.metadata().current_snapshot().unwrap().summary().operation;
        let dvs = live_files(&t)
            .await
            .unwrap()
            .deletes
            .iter()
            .filter(|d| d.file.file_format() == DataFileFormat::Puffin)
            .count();
        match fv {
            // Copy-on-write rewrites the file.
            FormatVersion::V2 => assert_eq!((op, dvs), (&Operation::Overwrite, 0)),
            // Merge-on-read adds a deletion vector.
            _ => assert_eq!((op, dvs), (&Operation::Delete, 1)),
        }
        let s1 = snapshot(&c, &ident).await;
        let again = apply_row_ttl(&c, &table, NOW_MS).await.unwrap();
        assert!(again.snapshot_id.is_none());
        assert_eq!(snapshot(&c, &ident).await, s1);

        // One day on `day`. "Now" is midnight, so the cutoff is yesterday's
        // midnight: a day expires once its last microsecond is before it.
        set_properties(
            &c,
            &table,
            &props(&[(TTL_COLUMN, "day"), (TTL_SECONDS, "86400")]),
        )
        .await
        .unwrap();
        let r = apply_row_ttl(&c, &table, NOW_MS).await.unwrap();
        assert!(r.snapshot_id.is_some(), "{r:?}");
        // The day before yesterday (rows 25..=48) expires; yesterday (rows
        // 1..=24) ends just before now, after the cutoff, and stays.
        let mut want: Vec<i64> = (0..=24).collect();
        want.push(99);
        assert_eq!(live_ids(&c, &ident).await, want);
        // A day later yesterday has fully passed the cutoff too.
        let r = apply_row_ttl(&c, &table, NOW_MS + 24 * 3_600_000)
            .await
            .unwrap();
        assert!(r.snapshot_id.is_some(), "{r:?}");
        assert_eq!(live_ids(&c, &ident).await, vec![0, 99]);

        let runs = store.maintenance_runs(&table).await.unwrap();
        let outcomes: Vec<String> = runs.iter().rev().map(|r| r.outcome.clone()).collect();
        assert_eq!(
            outcomes,
            ["DONE", "FAILED", "FAILED", "DONE", "DONE", "DONE", "DONE"]
        );
        assert!(runs.iter().all(|r| r.kind == "ROW_TTL"));
        evidence.push(serde_json::json!({
            "format": fv as u8,
            "delete_mode": if fv == FormatVersion::V2 { "copy-on-write" } else { "merge-on-read" },
            "timestamp_ttl": "rows older than 48h deleted, null kept, rerun commits nothing",
            "date_ttl": "a day expires only once it has fully passed the cutoff",
            "invalid": ["half declaration", "non-temporal column"],
        }));
    }
    std::fs::write(
        lakespace_testkit::cluster::evidence_dir().join("ttl.json"),
        serde_json::to_string_pretty(&serde_json::json!({
            "gate": "M4-008: row TTL deletes expired rows as DML",
            "cases": evidence,
        }))
        .unwrap(),
    )
    .unwrap();
}
