//! Compaction after schema evolution, local and distributed, against the
//! catalog stack.
//!
//! On a v3 table of six small files, `ALTER TABLE` adds `note` and renames
//! `qty` to `quantity` with no data commit in between, so the current
//! snapshot was written with the old schema. Compaction must rewrite the
//! rows under the current schema: the renamed column keeps its values, the
//! added column reads NULL, every row keeps its `_row_id`. After five more
//! small appends that set `note`, a second compaction keeps both the NULLs
//! and the new values. Both rewriters (in process, and on three Ballista
//! executors through `ReadSchema::Current`) give the same rows.
//!
//! Run with `cargo test -p lakespace-iceberg-write --test it --
//! --ignored compaction_schema::` after setting up `engine/catalog-stack/`.

use std::collections::BTreeMap;
use std::sync::Arc;

use datafusion::arrow::array::{Array, AsArray, Int32Array, Int64Array, StringArray};
use datafusion::arrow::datatypes::{DataType, Field, Int32Type, Int64Type, Schema};
use datafusion::arrow::record_batch::RecordBatch;
use iceberg::metadata_columns::RESERVED_COL_NAME_ROW_ID;
use iceberg::spec::{FormatVersion, PrimitiveType};
use iceberg::table::Table;
use iceberg::{Catalog, NamespaceIdent};
use lakespace_iceberg::{StorageProfiles, catalog};
use lakespace_iceberg_write::alter::{SchemaChange, alter_schema};
use lakespace_iceberg_write::compaction::{
    CompactionOptions, DistributedRewrite, Rewriter, rewrite_data_files_with,
};
use lakespace_iceberg_write::intent::{IntentStore, TxnState};
use lakespace_iceberg_write::producer::{Change, live_files};
use lakespace_iceberg_write::rest::RestCommitPort;
use lakespace_iceberg_write::txn::Coordinator;
use lakespace_testkit::catalog_stack::{CatalogStack, EXECUTOR, PLANNER, WRITER};
use lakespace_testkit::cluster;
use lakespace_testkit::write_support::*;

const LAKE: &str = "lake";
const LAKE_WRITE: &str = "lake_write";

/// (region, quantity, note, row id) by id.
type Rows = BTreeMap<i64, (String, i32, Option<String>, i64)>;

async fn append(c: &Coordinator, table: &str, b: RecordBatch) {
    let mut txn = c.begin(table, "append").await.unwrap();
    let files = c.write_local(&txn, "a", false, vec![b]).await.unwrap();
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

/// Rows of the evolved table, `note` set to `n<id>`.
fn evolved(ids: std::ops::Range<i64>) -> RecordBatch {
    let regions = ["north", "south", "east", "west"];
    RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new("region", DataType::Utf8, true),
            Field::new("quantity", DataType::Int32, true),
            Field::new("note", DataType::Utf8, true),
        ])),
        vec![
            Arc::new(Int64Array::from_iter_values(ids.clone())),
            Arc::new(StringArray::from_iter_values(
                ids.clone().map(|i| regions[(i % 4) as usize]),
            )),
            Arc::new(Int32Array::from_iter_values(
                ids.clone().map(|i| (i % 100) as i32),
            )),
            Arc::new(StringArray::from_iter_values(ids.map(|i| format!("n{i}")))),
        ],
    )
    .unwrap()
}

async fn rows(t: &Table) -> Rows {
    let batches: Vec<RecordBatch> = futures::TryStreamExt::try_collect(
        t.scan()
            .select(["id", "region", "quantity", "note", RESERVED_COL_NAME_ROW_ID])
            .build()
            .unwrap()
            .to_arrow(iceberg::arrow::ArrowReaderOptions::builder().build())
            .await
            .unwrap(),
    )
    .await
    .unwrap();
    let mut out = Rows::new();
    for b in &batches {
        let id = b.column(0).as_primitive::<Int64Type>();
        let region = b.column(1).as_string::<i32>();
        let quantity = b.column(2).as_primitive::<Int32Type>();
        let note = b.column(3).as_string::<i32>();
        let row_id = b.column(4).as_primitive::<Int64Type>();
        for i in 0..b.num_rows() {
            out.insert(
                id.value(i),
                (
                    region.value(i).to_string(),
                    quantity.value(i),
                    (!note.is_null(i)).then(|| note.value(i).to_string()),
                    row_id.value(i),
                ),
            );
        }
    }
    out
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn compaction_rewrites_under_the_current_schema() {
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
    let c = Coordinator {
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
    };

    let planner = StorageProfiles::new().with_profile(LAKE, stack.vended_profile(PLANNER, None));
    let executors: Vec<StorageProfiles> = (0..3)
        .map(|_| {
            StorageProfiles::new()
                .with_profile(LAKE, stack.vended_profile(EXECUTOR, None))
                .with_profile(LAKE_WRITE, stack.vended_profile(WRITER, None))
        })
        .collect();
    let evidence_log = cluster::evidence_dir().join("compaction_schema.evidence.jsonl");
    std::fs::create_dir_all(cluster::evidence_dir()).unwrap();
    let _ = std::fs::remove_file(&evidence_log);
    let ctx = cluster::start_in_process_roles(
        planner.clone(),
        planner.clone(),
        |i| executors[i].clone(),
        3,
        2,
        &evidence_log,
        None,
    )
    .await
    .unwrap();
    let distributed = Rewriter::Distributed(Arc::new(DistributedRewrite {
        ctx,
        catalog: catalog::connect(&stack.catalog_config(PLANNER))
            .await
            .unwrap(),
        read_profiles: planner,
        read_profile: LAKE.into(),
        write_profile: LAKE_WRITE.into(),
        target_partitions: 6,
    }));
    let small = CompactionOptions {
        target_file_size: Some(64 << 20),
        ..Default::default()
    };
    let mut evidence = Vec::new();

    for (label, rewriter) in [("local", Rewriter::Local), ("distributed", distributed)] {
        let name = format!("compact_schema_{label}_{}", uuid::Uuid::now_v7().simple());
        let ident = fresh_table(&writer, &name, FormatVersion::V3).await;
        let table = format!("{WRITE_NS}.{name}");
        for k in 0..6 {
            append(&c, &table, orders(k * 100..(k + 1) * 100)).await;
        }
        alter_schema(
            &c,
            &table,
            &[
                SchemaChange::AddColumn {
                    name: "note".into(),
                    ty: PrimitiveType::String,
                    doc: None,
                    default: None,
                    declared: None,
                },
                SchemaChange::RenameColumn {
                    from: "qty".into(),
                    to: "quantity".into(),
                },
            ],
        )
        .await
        .unwrap();
        let before = rows(&c.load(&ident).await.unwrap()).await;
        assert_eq!(before.len(), 600);
        assert!(before.values().all(|r| r.2.is_none()));

        // 1. The current snapshot predates the ALTER.
        let r = rewrite_data_files_with(&c, &table, &small, &rewriter)
            .await
            .unwrap();
        assert_eq!((r.files_rewritten, r.files_added), (6, 1), "{label}: {r:?}");
        let t = c.load(&ident).await.unwrap();
        assert_eq!(
            rows(&t).await,
            before,
            "{label}: first compaction changed rows"
        );
        assert_eq!(live_files(&t).await.unwrap().data.len(), 1);

        // 2. New rows set the added column.
        for k in 6..11 {
            append(&c, &table, evolved(k * 100..(k + 1) * 100)).await;
        }
        let before = rows(&c.load(&ident).await.unwrap()).await;
        assert_eq!(before.len(), 1100);
        let r = rewrite_data_files_with(&c, &table, &small, &rewriter)
            .await
            .unwrap();
        assert_eq!((r.files_rewritten, r.files_added), (6, 1), "{label}: {r:?}");
        let t = c.load(&ident).await.unwrap();
        let after = rows(&t).await;
        assert_eq!(after, before, "{label}: second compaction changed rows");
        for (id, (_, quantity, note, _)) in &after {
            assert_eq!(*quantity, (id % 100) as i32);
            let want = (*id >= 600).then(|| format!("n{id}"));
            assert_eq!(note, &want, "{label}: id {id}");
        }
        evidence.push(serde_json::json!({
            "rewriter": label,
            "rows": after.len(),
            "first": "6 pre-ALTER files -> 1, renamed column kept, added column NULL, row ids kept",
            "second": "1 + 5 evolved files -> 1, NULLs and new values kept",
        }));
    }
    std::fs::write(
        cluster::evidence_dir().join("compaction_schema.json"),
        serde_json::to_string_pretty(&serde_json::json!({
            "gate": "compaction after ADD COLUMN and RENAME, local and distributed",
            "cases": evidence,
        }))
        .unwrap(),
    )
    .unwrap();
}
