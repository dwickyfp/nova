//! Session statements: `USE DATABASE` and `USE SCHEMA` (ADR-002 §2).

use std::sync::Arc;

use arrow::array::{Int32Array, RecordBatch, StringArray};
use arrow::datatypes::{DataType, Field, Schema};
use datafusion::catalog::{
    CatalogProvider, MemoryCatalogProvider, MemorySchemaProvider, SchemaProvider,
};
use datafusion::datasource::MemTable;
use nova_sql::ErrorCode;
use nova_sql::plan::NovaSession;

fn table(v: i32) -> Arc<MemTable> {
    let schema = Arc::new(Schema::new(vec![Field::new("v", DataType::Int32, true)]));
    let batch =
        RecordBatch::try_new(schema.clone(), vec![Arc::new(Int32Array::from(vec![v]))]).unwrap();
    Arc::new(MemTable::try_new(schema, vec![vec![batch]]).unwrap())
}

/// `nova.public.t` = 1, `sales.public.t` = 2, `sales.q1.t` = 3 and
/// `sales.q1.only_q1` = 4.
fn session() -> NovaSession {
    let s = NovaSession::new();
    s.context().register_table("t", table(1)).unwrap();
    let sales = MemoryCatalogProvider::new();
    for (schema, tables) in [
        ("public", vec![("t", 2)]),
        ("q1", vec![("t", 3), ("only_q1", 4)]),
    ] {
        let p = MemorySchemaProvider::new();
        for (name, v) in tables {
            p.register_table(name.into(), table(v)).unwrap();
        }
        sales.register_schema(schema, Arc::new(p)).unwrap();
    }
    s.context().register_catalog("sales", Arc::new(sales));
    s
}

/// Runs `statements` in order on one session; returns the first column of
/// the last one's first row, or the first error code.
fn run(statements: &[&str]) -> Result<String, ErrorCode> {
    let statements: Vec<String> = statements.iter().map(|s| s.to_string()).collect();
    std::thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .build()
                .unwrap();
            let mut s = session();
            let mut last = vec![];
            for sql in &statements {
                last = rt.block_on(s.execute(sql)).map_err(|e| e.code)?;
            }
            let col = last[0].column(0);
            Ok(match col.as_any().downcast_ref::<StringArray>() {
                Some(text) => text.value(0).to_owned(),
                None => col
                    .as_any()
                    .downcast_ref::<Int32Array>()
                    .unwrap()
                    .value(0)
                    .to_string(),
            })
        })
        .unwrap()
        .join()
        .unwrap()
}

/// NSQL-NAME-001: one-, two- and three-part names complete from
/// `USE DATABASE` and `USE SCHEMA`.
#[test]
fn nsql_name_001_names_complete_from_use() {
    assert_eq!(run(&["select v from t"]), Ok("1".into()));
    assert_eq!(
        run(&["use database sales", "select v from t"]),
        Ok("2".into())
    );
    assert_eq!(
        run(&["use database sales", "use schema q1", "select v from t"]),
        Ok("3".into())
    );
    assert_eq!(
        run(&["use schema sales.q1", "select v from t"]),
        Ok("3".into())
    );
    assert_eq!(
        run(&["use schema sales.q1", "select v from public.t"]),
        Ok("2".into())
    );
    assert_eq!(
        run(&["use schema sales.q1", "select v from nova.public.t"]),
        Ok("1".into())
    );
    assert_eq!(
        run(&[
            "use schema sales.q1",
            "select current_database() || '.' || current_schema()"
        ]),
        Ok("sales.q1".into())
    );
    assert_eq!(
        run(&["USE DATABASE SALES", "select v from T"]),
        Ok("2".into())
    );
}

/// NSQL-NAME-002: an unresolved name fails; no other schema is searched,
/// and `USE` of a missing database or schema fails without changing the
/// session.
#[test]
fn nsql_name_002_no_search_path() {
    assert_eq!(
        run(&["use database sales", "select v from only_q1"]),
        Err(ErrorCode::ObjectNotFound)
    );
    assert_eq!(
        run(&["use schema sales.q1", "select v from only_q1"]),
        Ok("4".into())
    );
    assert_eq!(run(&["use database nope"]), Err(ErrorCode::ObjectNotFound));
    assert_eq!(
        run(&["use schema sales.nope"]),
        Err(ErrorCode::ObjectNotFound)
    );
    assert_eq!(
        run(&["use database sales", "use schema nope", "select v from t"]),
        Err(ErrorCode::ObjectNotFound)
    );
    assert_eq!(
        run(&["use role analyst"]),
        Err(ErrorCode::FeatureUnsupported)
    );
}
