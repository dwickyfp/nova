//! ALTER TABLE schema and partition evolution (M3-003) against the catalog
//! stack, for v2 and v3:
//! - add, rename and widen columns; new rows use the new schema;
//! - add a bucket partition field and remove the identity one; new files use
//!   the new spec, old files keep theirs;
//! - the LakeSpace scan reads the current table and every older snapshot with
//!   that snapshot's schema (time travel), with the right rows;
//! - copy-on-write DML across files of both specs;
//! - invalid changes are refused: dropping a partition source column,
//!   narrowing a type, adding an existing name;
//! - concurrent ALTERs serialize on the commit gate and both apply;
//! - a lost response is resent and applied exactly once;
//! - a current read follows the current schema right after an ALTER, before
//!   any new commit, time travel keeps the snapshot's schema, a
//!   current-schema read of a superseded snapshot reads its rows under the
//!   current columns (an added column as NULL), and a table without a
//!   snapshot reads empty;
//! - an added column with a constant default (NSQL-DDL-013) reads the
//!   default in existing rows on v3; v2, or a default of another type, is
//!   refused.
//!
//! Run with `cargo test -p lakespace-iceberg-write --test it -- --ignored alter::`
//! after setting up `engine/catalog-stack/`.

use std::sync::Arc;

use datafusion::arrow::array::{AsArray, Int64Array, StringArray};
use datafusion::arrow::datatypes::{DataType, Field, Int64Type, Schema};
use datafusion::arrow::record_batch::RecordBatch;
use datafusion::prelude::{SessionConfig, SessionContext};
use iceberg::spec::{FormatVersion, Literal, PrimitiveType, Transform};
use iceberg::{Catalog, NamespaceIdent};
use lakespace_iceberg::{
    BindOptions, LakeSpaceIcebergTableProvider, ReadSchema, StorageProfiles, catalog,
};
use lakespace_iceberg_write::actions;
use lakespace_iceberg_write::alter::{
    INVALID_ALTER, SchemaChange, SpecChange, alter_partitioning, alter_schema,
};
use lakespace_iceberg_write::intent::{IntentStore, TxnState};
use lakespace_iceberg_write::producer::Change;
use lakespace_iceberg_write::rest::{Fault, FaultyPort, RestCommitPort};
use lakespace_iceberg_write::txn::Coordinator;
use lakespace_testkit::catalog_stack::{CatalogStack, WRITER};
use lakespace_testkit::write_support::*;

const LAKE_WRITE: &str = "lake_write";

fn evolved(ids: std::ops::Range<i64>, quantity: impl Fn(i64) -> i64, note: &str) -> RecordBatch {
    let regions = ["north", "south", "east", "west"];
    RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new("region", DataType::Utf8, true),
            Field::new("quantity", DataType::Int64, true),
            Field::new("note", DataType::Utf8, true),
        ])),
        vec![
            Arc::new(Int64Array::from_iter_values(ids.clone())),
            Arc::new(StringArray::from_iter_values(
                ids.clone().map(|i| regions[(i % 4) as usize]),
            )),
            Arc::new(Int64Array::from_iter_values(ids.clone().map(quantity))),
            Arc::new(StringArray::from_iter_values(ids.map(|_| note))),
        ],
    )
    .unwrap()
}

/// `orders` rows with the region and qty columns renamed, as the table
/// names them now.
fn named(batch: RecordBatch, region: &str, qty: &str) -> RecordBatch {
    let fields: Vec<Field> = batch
        .schema()
        .fields()
        .iter()
        .map(|f| match f.name().as_str() {
            "region" => f.as_ref().clone().with_name(region),
            "qty" => f.as_ref().clone().with_name(qty),
            _ => f.as_ref().clone(),
        })
        .collect();
    RecordBatch::try_new(Arc::new(Schema::new(fields)), batch.columns().to_vec()).unwrap()
}

async fn append(c: &Coordinator, table: &str, batch: RecordBatch) -> i64 {
    let mut txn = c.begin(table, "append").await.unwrap();
    let files = c.write_local(&txn, "a", false, vec![batch]).await.unwrap();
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
    r.snapshot_id.unwrap()
}

/// One `SELECT` over `table` bound at `snapshot` through the LakeSpace scan;
/// returns the first row's Int64 columns and the bound column names.
async fn query(
    stack: &CatalogStack,
    profiles: &StorageProfiles,
    table: &str,
    snapshot: Option<i64>,
    sql: &str,
) -> (Vec<Option<i64>>, Vec<String>) {
    let options = BindOptions {
        snapshot_id: snapshot,
        ..Default::default()
    };
    query_with(stack, profiles, table, &options, sql)
        .await
        .unwrap()
}

/// [`query`] with explicit bind options; a bind or plan error is returned.
async fn query_with(
    stack: &CatalogStack,
    profiles: &StorageProfiles,
    table: &str,
    options: &BindOptions,
    sql: &str,
) -> datafusion::error::Result<(Vec<Option<i64>>, Vec<String>)> {
    let cat = catalog::connect(&stack.catalog_config(WRITER))
        .await
        .unwrap();
    let provider = LakeSpaceIcebergTableProvider::bind_from_catalog(
        cat.as_ref(),
        profiles,
        LAKE_WRITE,
        table,
        options,
    )
    .await?;
    let ctx = SessionContext::new_with_config(
        SessionConfig::new().with_extension(Arc::new(profiles.clone())),
    );
    let names: Vec<String> = {
        use datafusion::catalog::TableProvider;
        provider
            .schema()
            .fields()
            .iter()
            .map(|f| f.name().clone())
            .collect()
    };
    ctx.register_table("t", Arc::new(provider)).unwrap();
    let out = ctx.sql(sql).await?.collect().await?;
    let b = &out[0];
    let vals = (0..b.num_columns())
        .map(|i| {
            let c = datafusion::arrow::compute::cast(b.column(i), &DataType::Int64).unwrap();
            let c = c.as_primitive::<Int64Type>();
            (!datafusion::arrow::array::Array::is_null(c, 0)).then(|| c.value(0))
        })
        .collect();
    Ok((vals, names))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn schema_and_partition_evolution_with_time_travel() {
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
    let profiles =
        StorageProfiles::new().with_profile(LAKE_WRITE, stack.vended_profile(WRITER, None));
    let store = IntentStore::postgres(&stack.engine_db_config())
        .await
        .unwrap();
    let faulty = Arc::new(FaultyPort::new(
        RestCommitPort::connect(&stack.catalog_config(WRITER))
            .await
            .unwrap(),
    ));
    let c = Arc::new(Coordinator {
        port: faulty.clone(),
        store,
        profiles: profiles.clone(),
        profile: LAKE_WRITE.into(),
    });
    let mut evidence = Vec::new();

    for fv in [FormatVersion::V2, FormatVersion::V3] {
        let name = format!("alter_v{}_{}", fv as u8, uuid::Uuid::now_v7().simple());
        let ident = fresh_partitioned_table(
            &writer,
            &name,
            fv,
            &[("region", "region", Transform::Identity)],
        )
        .await;
        let table = format!("{WRITE_NS}.{name}");
        let s1 = append(&c, &table, orders(0..100)).await;

        // Schema evolution: add, rename, widen.
        let r = alter_schema(
            &c,
            &table,
            &[
                SchemaChange::AddColumn {
                    name: "note".into(),
                    ty: PrimitiveType::String,
                    doc: Some("free text".into()),
                    default: None,
                    declared: None,
                },
                SchemaChange::RenameColumn {
                    from: "qty".into(),
                    to: "quantity".into(),
                },
                SchemaChange::WidenColumn {
                    name: "quantity".into(),
                    to: PrimitiveType::Long,
                    declared: None,
                },
            ],
        )
        .await
        .unwrap();
        let s2 = append(&c, &table, evolved(100..140, |i| i * 10, "mid")).await;

        // Invalid changes are refused and change nothing.
        let schemas = c
            .load(&ident)
            .await
            .unwrap()
            .metadata()
            .schemas_iter()
            .count();
        for bad in [
            SchemaChange::DropColumn {
                name: "region".into(),
            },
            SchemaChange::WidenColumn {
                name: "quantity".into(),
                to: PrimitiveType::Int,
                declared: None,
            },
            SchemaChange::AddColumn {
                name: "note".into(),
                ty: PrimitiveType::Int,
                doc: None,
                default: None,
                declared: None,
            },
        ] {
            let e = alter_schema(&c, &table, std::slice::from_ref(&bad))
                .await
                .unwrap_err();
            assert!(e.to_string().contains(INVALID_ALTER), "{bad:?}: {e}");
        }
        assert_eq!(
            c.load(&ident)
                .await
                .unwrap()
                .metadata()
                .schemas_iter()
                .count(),
            schemas
        );

        // Partition evolution: bucket(4, id) replaces identity(region).
        let spec = alter_partitioning(
            &c,
            &table,
            &[
                SpecChange::AddField {
                    source: "id".into(),
                    name: "id_bucket".into(),
                    transform: Transform::Bucket(4),
                },
                SpecChange::RemoveField {
                    name: "region".into(),
                },
            ],
        )
        .await
        .unwrap();
        let s3 = append(&c, &table, evolved(300..340, |_| 1, "late")).await;
        let t = c.load(&ident).await.unwrap();
        let live = lakespace_iceberg_write::producer::live_files(&t)
            .await
            .unwrap();
        let new_spec_files = live
            .data
            .iter()
            .filter(|e| e.spec_id == spec.new_id)
            .count();
        let old_spec_files = live
            .data
            .iter()
            .filter(|e| e.spec_id != spec.new_id)
            .count();
        assert!(
            new_spec_files > 0 && old_spec_files > 0,
            "{new_spec_files} {old_spec_files}"
        );

        // Current snapshot: every row, the new names and types.
        let all_qty: i64 = 4950 + (100..140).map(|i| i * 10).sum::<i64>() + 40;
        let (v, cols) = query(
            &stack,
            &profiles,
            &table,
            None,
            "SELECT count(*), sum(quantity), count(note) FROM t",
        )
        .await;
        assert_eq!(v, vec![Some(180), Some(all_qty), Some(80)]);
        assert_eq!(cols, ["id", "region", "quantity", "note"]);
        // Time travel: each snapshot with its own schema.
        let (v, cols) = query(
            &stack,
            &profiles,
            &table,
            Some(s1),
            "SELECT count(*), sum(qty) FROM t",
        )
        .await;
        assert_eq!(v, vec![Some(100), Some(4950)]);
        assert_eq!(cols, ["id", "region", "qty"]);
        let (v, cols) = query(
            &stack,
            &profiles,
            &table,
            Some(s2),
            "SELECT count(*), sum(quantity), count(note) FROM t",
        )
        .await;
        assert_eq!(
            v,
            vec![
                Some(140),
                Some(4950 + (100..140).map(|i| i * 10).sum::<i64>()),
                Some(40)
            ]
        );
        assert_eq!(cols, ["id", "region", "quantity", "note"]);
        let _ = s3;

        // DML across both specs.
        let pred: actions::RowPredicate = Arc::new(|b: &RecordBatch| {
            let id = b.column_by_name("id").unwrap().as_primitive::<Int64Type>();
            Ok((0..b.num_rows())
                .map(|i| Some(id.value(i) < 10 || id.value(i) >= 330))
                .collect())
        });
        actions::delete_cow(&c, &table, pred).await.unwrap();
        let (v, _) = query(&stack, &profiles, &table, None, "SELECT count(*) FROM t").await;
        assert_eq!(v, vec![Some(160)]);

        // Concurrent ALTERs serialize on the gate; both apply.
        let pre_concurrent_schema = c.load(&ident).await.unwrap().metadata().current_schema_id();
        let add = |name: &str| {
            [SchemaChange::AddColumn {
                name: name.into(),
                ty: PrimitiveType::Int,
                doc: None,
                default: None,
                declared: None,
            }]
        };
        let (add_a, add_b) = (add("a"), add("b"));
        let (a, b) = tokio::join!(
            alter_schema(&c, &table, &add_a),
            alter_schema(&c, &table, &add_b),
        );
        a.unwrap();
        b.unwrap();
        let t = c.load(&ident).await.unwrap();
        let s = t.metadata().current_schema();
        assert!(s.field_by_name("a").is_some() && s.field_by_name("b").is_some());

        // A lost response: resent, applied once.
        let before = t.metadata().schemas_iter().count();
        faulty.script([Some(Fault::LoseResponse)]);
        let r2 = alter_schema(&c, &table, &[SchemaChange::DropColumn { name: "a".into() }])
            .await
            .unwrap();
        assert_eq!(r2.sends, 2, "{r2:?}");
        let t = c.load(&ident).await.unwrap();
        assert!(t.metadata().schemas_iter().count() <= before + 1);
        assert!(t.metadata().current_schema().field_by_name("a").is_none());

        // Dropping the other new column returns to the schema before both
        // adds: the catalog's existing schema is selected, none is added.
        let before = t.metadata().schemas_iter().count();
        let r3 = alter_schema(&c, &table, &[SchemaChange::DropColumn { name: "b".into() }])
            .await
            .unwrap();
        let t = c.load(&ident).await.unwrap();
        assert_eq!(t.metadata().schemas_iter().count(), before);
        assert_eq!(r3.new_id, pre_concurrent_schema);
        assert_eq!(t.metadata().current_schema_id(), pre_concurrent_schema);

        evidence.push(serde_json::json!({
            "version": fv as u8,
            "schema_after_first_alter": r.new_id,
            "spec_after_evolution": spec.new_id,
            "files_new_spec": new_spec_files,
            "files_old_spec": old_spec_files,
            "lost_response_sends": r2.sends,
        }));
    }
    std::fs::write(
        lakespace_testkit::cluster::evidence_dir().join("alter.json"),
        serde_json::to_string_pretty(&serde_json::json!({
            "gate": "M3-003: schema and partition evolution with time travel",
            "cases": evidence,
        }))
        .unwrap(),
    )
    .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn current_reads_use_the_current_schema() {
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
    let profiles =
        StorageProfiles::new().with_profile(LAKE_WRITE, stack.vended_profile(WRITER, None));
    let c = Coordinator {
        port: Arc::new(
            RestCommitPort::connect(&stack.catalog_config(WRITER))
                .await
                .unwrap(),
        ),
        store: IntentStore::postgres(&stack.engine_db_config())
            .await
            .unwrap(),
        profiles: profiles.clone(),
        profile: LAKE_WRITE.into(),
    };

    for fv in [FormatVersion::V2, FormatVersion::V3] {
        let name = format!("current_v{}_{}", fv as u8, uuid::Uuid::now_v7().simple());
        fresh_table(&writer, &name, fv).await;
        let table = format!("{WRITE_NS}.{name}");

        // No snapshot: the table reads empty, with its columns.
        let (v, cols) = query(
            &stack,
            &profiles,
            &table,
            None,
            "SELECT count(*), sum(qty) FROM t",
        )
        .await;
        assert_eq!(v, vec![Some(0), None]);
        assert_eq!(cols, ["id", "region", "qty"]);
        // Its columns may change before the first commit.
        alter_schema(
            &c,
            &table,
            &[SchemaChange::RenameColumn {
                from: "region".into(),
                to: "area".into(),
            }],
        )
        .await
        .unwrap();
        let (v, cols) = query(&stack, &profiles, &table, None, "SELECT count(area) FROM t").await;
        assert_eq!(v, vec![Some(0)]);
        assert_eq!(cols, ["id", "area", "qty"]);

        // A rename without a later commit: the current read uses the new
        // name; time travel to the snapshot keeps the name it was written with.
        let s1 = append(&c, &table, named(orders(0..100), "area", "qty")).await;
        alter_schema(
            &c,
            &table,
            &[
                SchemaChange::RenameColumn {
                    from: "qty".into(),
                    to: "quantity".into(),
                },
                SchemaChange::AddColumn {
                    name: "note".into(),
                    ty: PrimitiveType::String,
                    doc: None,
                    default: None,
                    declared: None,
                },
            ],
        )
        .await
        .unwrap();
        let (v, cols) = query(
            &stack,
            &profiles,
            &table,
            None,
            "SELECT count(*), sum(quantity), count(note) FROM t",
        )
        .await;
        assert_eq!(v, vec![Some(100), Some(4950), Some(0)]);
        assert_eq!(cols, ["id", "area", "quantity", "note"]);
        let (v, cols) = query(
            &stack,
            &profiles,
            &table,
            Some(s1),
            "SELECT count(*), sum(qty) FROM t",
        )
        .await;
        assert_eq!(v, vec![Some(100), Some(4950)]);
        assert_eq!(cols, ["id", "area", "qty"]);

        // The current snapshot named explicitly, with the current schema (a
        // rewrite of the current state).
        let current = |snapshot| BindOptions {
            snapshot_id: Some(snapshot),
            schema: ReadSchema::Current,
            ..Default::default()
        };
        let (v, cols) = query_with(
            &stack,
            &profiles,
            &table,
            &current(s1),
            "SELECT sum(quantity) FROM t",
        )
        .await
        .unwrap();
        assert_eq!(v, vec![Some(4950)]);
        assert_eq!(cols, ["id", "area", "quantity", "note"]);
        // Once a later commit supersedes it, the same request still reads
        // that snapshot's rows under the current columns (a rewrite planned
        // before the commit): the column added since reads as NULL.
        append(&c, &table, named(orders(100..110), "area", "quantity")).await;
        let (v, cols) = query_with(
            &stack,
            &profiles,
            &table,
            &current(s1),
            "SELECT count(*), sum(quantity), count(note), count(area) FROM t",
        )
        .await
        .unwrap();
        assert_eq!(v, vec![Some(100), Some(4950), Some(0), Some(100)]);
        assert_eq!(cols, ["id", "area", "quantity", "note"]);
        let (v, _) = query(
            &stack,
            &profiles,
            &table,
            None,
            "SELECT count(*), count(area), sum(quantity) FROM t",
        )
        .await;
        assert_eq!(v, vec![Some(110), Some(110), Some(4950 + 45)]);
        // Time travel to the same snapshot keeps its own columns.
        let (v, cols) = query(
            &stack,
            &profiles,
            &table,
            Some(s1),
            "SELECT count(*), sum(qty) FROM t",
        )
        .await;
        assert_eq!(v, vec![Some(100), Some(4950)]);
        assert_eq!(cols, ["id", "area", "qty"]);

        // An added column with a default: existing rows read it on v3; v2
        // has no column defaults, and a default of another type is refused.
        let add = |default| {
            [SchemaChange::AddColumn {
                name: "bonus".into(),
                ty: PrimitiveType::Long,
                doc: None,
                default: Some(default),
                declared: None,
            }]
        };
        let mismatched = alter_schema(&c, &table, &add(Literal::string("7")))
            .await
            .unwrap_err();
        assert!(
            mismatched.to_string().contains(INVALID_ALTER),
            "{mismatched}"
        );
        let added = alter_schema(&c, &table, &add(Literal::long(7))).await;
        if fv == FormatVersion::V2 {
            let e = added.unwrap_err();
            assert!(e.to_string().contains("format version 3"), "{e}");
            continue;
        }
        added.unwrap();
        let (v, cols) = query(
            &stack,
            &profiles,
            &table,
            None,
            "SELECT count(*), count(bonus), sum(bonus) FROM t",
        )
        .await;
        assert_eq!(v, vec![Some(110), Some(110), Some(770)]);
        assert_eq!(cols, ["id", "area", "quantity", "note", "bonus"]);
    }
}
