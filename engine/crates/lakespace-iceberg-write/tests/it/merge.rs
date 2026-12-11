//! MERGE (M3-002; NOVA-TXN-002 TX2-006) against the catalog stack, on a
//! table partitioned by `identity(region)`, for v2 and v3, copy-on-write and
//! merge-on-read. After every statement the table's rows equal a model's.
//!
//! - UPDATE + INSERT in one commit, including new partitions;
//! - an UPDATE computed from the target and source rows, and an INSERT that
//!   writes only the target's columns of a wider source;
//! - an UPDATE that moves rows to another partition (partition column set);
//! - DELETE when matched;
//! - NULL key parts match nothing: the source row is inserted, the target
//!   row with the same non-null parts is untouched;
//! - a target row matched by two source rows: cardinality violation,
//!   nothing committed, the transaction aborted;
//! - duplicate source keys that match nothing are all inserted;
//! - INSERT-only MERGE leaves matched target rows unrewritten;
//! - ordered conditional clauses (NSQL-DML-008): each matched row takes the
//!   first clause whose condition holds, a row no clause takes is untouched,
//!   and a conditional insert writes only the flagged not-matched rows.
//!
//! Run with `cargo test -p lakespace-iceberg-write --test it -- --ignored merge::`
//! after setting up `engine/catalog-stack/`.

mod recovery;

use std::sync::Arc;

use datafusion::arrow::array::{Array, AsArray, BooleanArray, Int32Array, Int64Array, StringArray};
use datafusion::arrow::compute::kernels::numeric;
use datafusion::arrow::datatypes::{DataType, Field, Int32Type, Int64Type, Schema};
use datafusion::arrow::record_batch::RecordBatch;
use iceberg::spec::{FormatVersion, Transform};
use iceberg::{Catalog, NamespaceIdent, TableIdent};
use lakespace_iceberg::{StorageProfiles, catalog};
use lakespace_iceberg_write::intent::{IntentStore, TxnState};
use lakespace_iceberg_write::merge::{
    MERGE_CARDINALITY, MatchedClause, Merge, MergeChoose, MergeUpdate, WhenMatched, merge,
    set_from_source,
};
use lakespace_iceberg_write::producer::Change;
use lakespace_iceberg_write::rest::RestCommitPort;
use lakespace_iceberg_write::txn::Coordinator;
use lakespace_testkit::catalog_stack::{CatalogStack, WRITER};
use lakespace_testkit::write_support::*;

const LAKE_WRITE: &str = "lake_write";

type Row = (i64, Option<String>, Option<i32>);

fn source(rows: &[(Option<i64>, Option<&str>, Option<i32>)]) -> RecordBatch {
    RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, true),
            Field::new("region", DataType::Utf8, true),
            Field::new("qty", DataType::Int32, true),
        ])),
        vec![
            Arc::new(Int64Array::from(
                rows.iter().map(|r| r.0).collect::<Vec<_>>(),
            )),
            Arc::new(StringArray::from(
                rows.iter().map(|r| r.1).collect::<Vec<_>>(),
            )),
            Arc::new(Int32Array::from(
                rows.iter().map(|r| r.2).collect::<Vec<_>>(),
            )),
        ],
    )
    .unwrap()
}

fn region(i: i64) -> &'static str {
    ["north", "south", "east", "west"][(i % 4) as usize]
}

async fn rows(c: &Coordinator, ident: &TableIdent) -> Vec<Row> {
    let t = c.load(ident).await.unwrap();
    let scan = t.scan().select(["id", "region", "qty"]).build().unwrap();
    let batches: Vec<RecordBatch> = futures::TryStreamExt::try_collect(
        scan.to_arrow(iceberg::arrow::ArrowReaderOptions::builder().build())
            .await
            .unwrap(),
    )
    .await
    .unwrap();
    let mut out = Vec::new();
    for b in &batches {
        let id = b.column(0).as_primitive::<Int64Type>();
        let r = b.column(1).as_string::<i32>();
        let q = b.column(2).as_primitive::<Int32Type>();
        for i in 0..b.num_rows() {
            out.push((
                id.value(i),
                (!r.is_null(i)).then(|| r.value(i).to_string()),
                (!q.is_null(i)).then(|| q.value(i)),
            ));
        }
    }
    out.sort();
    out
}

fn sorted(mut v: Vec<Row>) -> Vec<Row> {
    v.sort();
    v
}

fn m(
    on: &[&str],
    src: RecordBatch,
    when_matched: Option<WhenMatched>,
    insert: bool,
    mor: bool,
) -> Merge {
    Merge {
        on: on.iter().map(|s| s.to_string()).collect(),
        source: vec![src],
        when_matched,
        insert_not_matched: insert,
        insert_where: None,
        merge_on_read: mor,
    }
}

async fn case(
    stack: &CatalogStack,
    c: &Coordinator,
    fv: FormatVersion,
    mor: bool,
) -> serde_json::Value {
    let writer = catalog::connect(&stack.catalog_config(WRITER))
        .await
        .unwrap();
    let name = format!(
        "merge_v{}_{}_{}",
        fv as u8,
        if mor { "mor" } else { "cow" },
        uuid::Uuid::now_v7().simple()
    );
    let ident = fresh_partitioned_table(
        &writer,
        &name,
        fv,
        &[("region", "region", Transform::Identity)],
    )
    .await;
    let table = format!("{WRITE_NS}.{name}");
    let label = format!("v{} {}", fv as u8, if mor { "MoR" } else { "CoW" });

    // Base: ids 0..100.
    let mut txn = c.begin(&table, "append").await.unwrap();
    let files = c
        .write_local(&txn, "a", false, vec![orders(0..100)])
        .await
        .unwrap();
    c.commit(
        &mut txn,
        Change {
            added_data: files,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let mut model: Vec<Row> = (0..100)
        .map(|i| (i, Some(region(i).to_string()), Some((i % 100) as i32)))
        .collect();
    assert_eq!(
        rows(c, &ident).await,
        sorted(model.clone()),
        "{label}: base"
    );

    // 1. UPDATE qty when matched, INSERT otherwise (new ids in a new partition).
    let src: Vec<_> = (90..110_i64)
        .map(|i| {
            (
                Some(i),
                Some(if i < 100 { region(i) } else { "central" }),
                Some(1000 + i as i32),
            )
        })
        .collect();
    merge(
        c,
        &table,
        m(
            &["id"],
            source(&src),
            Some(WhenMatched::Update(set_from_source(&["qty"]))),
            true,
            mor,
        ),
    )
    .await
    .unwrap();
    for r in model.iter_mut().filter(|r| r.0 >= 90) {
        r.2 = Some(1000 + r.0 as i32);
    }
    model.extend((100..110).map(|i| (i, Some("central".to_string()), Some(1000 + i as i32))));
    assert_eq!(
        rows(c, &ident).await,
        sorted(model.clone()),
        "{label}: update+insert"
    );

    // 1b. Values computed from the target row and its source row. Source
    // columns the target lacks are not inserted, whatever the column order.
    let extra = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("bonus", DataType::Int32, true),
            Field::new("qty", DataType::Int32, true),
            Field::new("region", DataType::Utf8, true),
            Field::new("id", DataType::Int64, true),
        ])),
        vec![
            Arc::new(Int32Array::from(vec![5, 5])),
            Arc::new(Int32Array::from(vec![None, Some(7)])),
            Arc::new(StringArray::from(vec![None, Some("central")])),
            Arc::new(Int64Array::from(vec![90, 110])),
        ],
    )
    .unwrap();
    let add_bonus: MergeUpdate = Arc::new(|target: &RecordBatch, source: &RecordBatch| {
        let schema = target.schema();
        let i = schema.index_of("qty").unwrap();
        let mut columns = target.columns().to_vec();
        columns[i] = numeric::add(&columns[i], source.column_by_name("bonus").unwrap()).unwrap();
        Ok(RecordBatch::try_new(schema, columns).unwrap())
    });
    merge(
        c,
        &table,
        m(
            &["id"],
            extra,
            Some(WhenMatched::Update(add_bonus)),
            true,
            mor,
        ),
    )
    .await
    .unwrap();
    for r in model.iter_mut().filter(|r| r.0 == 90) {
        r.2 = r.2.map(|q| q + 5);
    }
    model.push((110, Some("central".into()), Some(7)));
    assert_eq!(
        rows(c, &ident).await,
        sorted(model.clone()),
        "{label}: computed update, projected insert"
    );

    // 2. Move rows to another partition: SET region (and qty).
    let src: Vec<_> = (0..6_i64)
        .map(|i| (Some(i), Some("moved"), Some(-(i as i32))))
        .collect();
    merge(
        c,
        &table,
        m(
            &["id"],
            source(&src),
            Some(WhenMatched::Update(set_from_source(&["region", "qty"]))),
            false,
            mor,
        ),
    )
    .await
    .unwrap();
    for r in model.iter_mut().filter(|r| r.0 < 6) {
        r.1 = Some("moved".into());
        r.2 = Some(-(r.0 as i32));
    }
    assert_eq!(
        rows(c, &ident).await,
        sorted(model.clone()),
        "{label}: partition move"
    );

    // 3. DELETE when matched.
    let src: Vec<_> = (10..20_i64).map(|i| (Some(i), None, None)).collect();
    merge(
        c,
        &table,
        m(&["id"], source(&src), Some(WhenMatched::Delete), false, mor),
    )
    .await
    .unwrap();
    model.retain(|r| !(10..20).contains(&r.0));
    assert_eq!(
        rows(c, &ident).await,
        sorted(model.clone()),
        "{label}: delete"
    );

    // 4. NULL key parts match nothing (key: id, region).
    let src = vec![
        (Some(20), None, Some(7)),
        (Some(21), Some(region(21)), Some(8)),
    ];
    merge(
        c,
        &table,
        m(
            &["id", "region"],
            source(&src),
            Some(WhenMatched::Update(set_from_source(&["qty"]))),
            true,
            mor,
        ),
    )
    .await
    .unwrap();
    model.push((20, None, Some(7)));
    for r in model.iter_mut().filter(|r| r.0 == 21) {
        r.2 = Some(8);
    }
    assert_eq!(
        rows(c, &ident).await,
        sorted(model.clone()),
        "{label}: null keys"
    );

    // 5. Cardinality violation: nothing committed, transaction aborted.
    let before = c
        .load(&ident)
        .await
        .unwrap()
        .metadata()
        .current_snapshot_id();
    let src = vec![
        (Some(30), Some("x"), Some(1)),
        (Some(30), Some("y"), Some(2)),
        (Some(500), None, None),
    ];
    let e = merge(
        c,
        &table,
        m(
            &["id"],
            source(&src),
            Some(WhenMatched::Update(set_from_source(&["qty"]))),
            true,
            mor,
        ),
    )
    .await
    .unwrap_err();
    assert!(e.to_string().contains(MERGE_CARDINALITY), "{label}: {e}");
    assert_eq!(
        c.load(&ident)
            .await
            .unwrap()
            .metadata()
            .current_snapshot_id(),
        before
    );
    let aborted = c
        .store
        .all()
        .await
        .unwrap()
        .into_values()
        .filter(|i| i.table == table && i.state == TxnState::Aborted)
        .count();
    assert_eq!(
        aborted, 1,
        "{label}: the failed MERGE's transaction is aborted"
    );
    assert_eq!(
        rows(c, &ident).await,
        sorted(model.clone()),
        "{label}: unchanged"
    );

    // 6. Duplicate source keys that match nothing are all inserted;
    // 7. INSERT-only leaves matched target rows unrewritten.
    let src = vec![
        (Some(500), Some("dup"), Some(1)),
        (Some(500), Some("dup"), Some(2)),
        (Some(30), Some("x"), Some(9)),
    ];
    let r = merge(c, &table, m(&["id"], source(&src), None, true, mor))
        .await
        .unwrap();
    model.push((500, Some("dup".into()), Some(1)));
    model.push((500, Some("dup".into()), Some(2)));
    assert_eq!(
        rows(c, &ident).await,
        sorted(model.clone()),
        "{label}: insert-only"
    );
    let t = c.load(&ident).await.unwrap();
    let summary = &t
        .metadata()
        .snapshot_by_id(r.snapshot_id.unwrap())
        .unwrap()
        .summary()
        .additional_properties;
    assert!(
        summary.get("deleted-data-files").is_none_or(|v| v == "0")
            && summary.get("added-delete-files").is_none_or(|v| v == "0"),
        "{label}: insert-only rewrote rows: {summary:?}"
    );

    // 8. Ordered conditional clauses: DELETE when the source qty is 0,
    // UPDATE qty when it is positive, leave the row otherwise; insert only
    // the not-matched rows whose `ins` flag is true.
    let flagged = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, true),
            Field::new("region", DataType::Utf8, true),
            Field::new("qty", DataType::Int32, true),
            Field::new("ins", DataType::Boolean, true),
        ])),
        vec![
            Arc::new(Int64Array::from(vec![21, 22, 23, 600, 601])),
            Arc::new(StringArray::from(vec![
                None,
                None,
                None,
                Some("central"),
                Some("central"),
            ])),
            Arc::new(Int32Array::from(vec![0, 42, -1, 6, 7])),
            Arc::new(BooleanArray::from(vec![
                None,
                None,
                None,
                Some(true),
                Some(false),
            ])),
        ],
    )
    .unwrap();
    let choose: MergeChoose = Arc::new(|_target: &RecordBatch, source: &RecordBatch| {
        let qty = source
            .column_by_name("qty")
            .unwrap()
            .as_primitive::<Int32Type>();
        Ok((0..source.num_rows())
            .map(|i| match qty.value(i) {
                0 => Some(0),
                q if q > 0 => Some(1),
                _ => None,
            })
            .collect())
    });
    let mut conditional = m(
        &["id"],
        flagged,
        Some(WhenMatched::Clauses {
            choose,
            clauses: vec![
                MatchedClause::Delete,
                MatchedClause::Update(set_from_source(&["qty"])),
            ],
        }),
        true,
        mor,
    );
    conditional.insert_where = Some("ins".into());
    merge(c, &table, conditional).await.unwrap();
    model.retain(|r| r.0 != 21);
    for r in model.iter_mut().filter(|r| r.0 == 22) {
        r.2 = Some(42);
    }
    model.push((600, Some("central".into()), Some(6)));
    assert_eq!(
        rows(c, &ident).await,
        sorted(model.clone()),
        "{label}: conditional clauses"
    );
    serde_json::json!({"case": label, "final_rows": model.len()})
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn merge_semantics_on_partitioned_tables() {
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
    let mut evidence = Vec::new();
    for fv in [FormatVersion::V2, FormatVersion::V3] {
        for mor in [false, true] {
            evidence.push(case(&stack, &c, fv, mor).await);
        }
    }
    std::fs::write(
        lakespace_testkit::cluster::evidence_dir().join("merge.json"),
        serde_json::to_string_pretty(&serde_json::json!({
            "gate": "M3-002 / TX2-006: MERGE semantics on partitioned v2/v3 tables, CoW and MoR",
            "cases": evidence,
        }))
        .unwrap(),
    )
    .unwrap();
}
