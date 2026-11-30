//! Session statements: `USE DATABASE`, `USE SCHEMA` and `ALTER SESSION`
//! (ADR-002 §2).

use std::sync::Arc;

use arrow::array::{Int32Array, RecordBatch};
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
            Ok(
                arrow::util::display::ArrayFormatter::try_new(col.as_ref(), &Default::default())
                    .unwrap()
                    .value(0)
                    .to_string(),
            )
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
    // A session without a policy store cannot check grants: refused.
    assert_eq!(
        run(&["use role analyst"]),
        Err(ErrorCode::PermissionDenied)
    );
}

/// Runs `statements` on one session; returns the last result's batches. A
/// statement starting with `!` must fail, and the session goes on after it.
fn batches(statements: &[&str]) -> Result<Vec<RecordBatch>, ErrorCode> {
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
                match sql.strip_prefix('!') {
                    Some(sql) => assert!(rt.block_on(s.execute(sql)).is_err(), "{sql}"),
                    None => last = rt.block_on(s.execute(sql)).map_err(|e| e.code)?,
                }
            }
            Ok(last)
        })
        .unwrap()
        .join()
        .unwrap()
}

/// The first value of the last statement as displayed, its Arrow type and
/// its stored instant in microseconds.
fn shown(statements: &[&str]) -> (String, DataType, i64) {
    let b = batches(statements).unwrap();
    let col = b[0].column(0);
    let text = arrow::util::display::ArrayFormatter::try_new(col.as_ref(), &Default::default())
        .unwrap()
        .value(0)
        .to_string();
    let micros = arrow::compute::cast(col, &DataType::Int64)
        .unwrap()
        .as_any()
        .downcast_ref::<arrow::array::Int64Array>()
        .unwrap()
        .value(0);
    (text, col.data_type().clone(), micros)
}

/// NSQL-SESS-003: `ALTER SESSION SET TIMEZONE` changes display and
/// `CURRENT_DATE`, not stored instants.
#[test]
fn nsql_sess_003_session_time_zone() {
    let instant = "select timestamptz '2024-07-01 12:00:00+00:00' as t";
    let (utc, utc_type, utc_micros) = shown(&[instant]);
    assert_eq!(utc, "2024-07-01T12:00:00Z");
    let (jakarta, jakarta_type, jakarta_micros) =
        shown(&["alter session set timezone = 'Asia/Jakarta'", instant]);
    assert_eq!(jakarta, "2024-07-01T19:00:00+07:00");
    assert_eq!(
        jakarta_micros, utc_micros,
        "the stored instant is unchanged"
    );
    assert_ne!(jakarta_type, utc_type);

    // A plain TIMESTAMP has no zone and is not shifted.
    let local = "select timestamp '2024-07-01 12:00:00' as t";
    assert_eq!(
        shown(&["alter session set timezone = 'Asia/Jakarta'", local]).0,
        "2024-07-01T12:00:00"
    );

    // Comparing instants is unaffected by the display zone.
    assert_eq!(
        run(&[
            "alter session set timezone = 'Asia/Jakarta'",
            "select count(*)::int from t \
             where timestamptz '2024-07-01 19:00:00+07:00' = timestamptz '2024-07-01 12:00:00+00:00'"
        ]),
        Ok("1".into())
    );

    // CURRENT_DATE reads the clock in the session zone. UTC+14 and UTC-11
    // are 25 hours apart, so their dates always differ.
    let date = |zone: &str| {
        run(&[
            &format!("alter session set timezone = '{zone}'"),
            "select current_date::varchar",
        ])
        .unwrap()
    };
    assert!(date("Pacific/Kiritimati") > date("Pacific/Pago_Pago"));

    // UNSET returns to UTC.
    assert_eq!(
        shown(&[
            "alter session set timezone = 'Asia/Jakarta'",
            "alter session unset timezone",
            instant
        ])
        .0,
        utc
    );

    // An unknown zone fails and leaves the session unchanged.
    assert_eq!(
        batches(&["alter session set timezone = 'Mars/Olympus'"]).err(),
        Some(ErrorCode::InvalidProperty)
    );
    assert_eq!(
        shown(&[
            "alter session set timezone = 'Asia/Jakarta'",
            "!alter session set query_tag = 'x' timezone = 'Mars/Olympus'",
            instant
        ])
        .0,
        jakarta
    );
}

/// NSQL-TYPE-008: a DST gap or overlap in a local time conversion fails
/// unless resolved explicitly.
#[test]
fn nsql_type_008_dst_gap_and_overlap() {
    let berlin = "alter session set timezone = 'Europe/Berlin'";
    let utc_of = |local: &str| {
        run(&[
            berlin,
            &format!("select convert_timezone('UTC', timestamp '{local}')::varchar"),
        ])
    };
    // A TIMESTAMP is read in the session zone: summer time is UTC+2.
    assert_eq!(
        utc_of("2024-07-01 12:00:00"),
        Ok("2024-07-01T10:00:00".into())
    );
    // 02:30 on 31 March is skipped, and on 27 October happens twice.
    assert_eq!(utc_of("2024-03-31 02:30:00"), Err(ErrorCode::InvalidCast));
    assert_eq!(utc_of("2024-10-27 02:30:00"), Err(ErrorCode::InvalidCast));
    // Writing the offset resolves the overlap explicitly.
    assert_eq!(
        run(&[
            berlin,
            "select convert_timezone('UTC', timestamptz '2024-10-27 02:30:00+01:00')::varchar"
        ]),
        Ok("2024-10-27T01:30:00".into())
    );
    // UTC has no gaps: without a session zone the same time converts.
    assert_eq!(
        run(&[
            "select convert_timezone('Europe/Berlin', timestamp '2024-03-31 02:30:00')::varchar"
        ]),
        Ok("2024-03-31T04:30:00".into())
    );
}

/// Runs `statements` on one session; returns each statement's query ID and
/// the last one's result or error.
fn with_ids(
    statements: &[&str],
) -> (
    Vec<String>,
    Result<Vec<RecordBatch>, nova_sql::error::NovaError>,
) {
    let statements: Vec<String> = statements.iter().map(|s| s.to_string()).collect();
    std::thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .build()
                .unwrap();
            let mut s = session();
            let mut ids = vec![];
            let mut last = Ok(vec![]);
            for sql in &statements {
                last = rt.block_on(s.execute(sql));
                ids.push(s.query_id().unwrap());
            }
            (ids, last)
        })
        .unwrap()
        .join()
        .unwrap()
}

/// `CURRENT_QUERY_ID()` is the ID of the running statement; every statement
/// gets its own.
#[test]
fn current_query_id_names_the_statement() {
    let (ids, last) = with_ids(&["select 1", "select current_query_id()"]);
    let b = last.unwrap();
    let shown =
        arrow::util::display::ArrayFormatter::try_new(b[0].column(0).as_ref(), &Default::default())
            .unwrap()
            .value(0)
            .to_string();
    assert_eq!(shown, ids[1]);
    assert_ne!(ids[0], ids[1]);
    // A UUID version 7: time-ordered.
    assert_eq!(ids[1].len(), 36);
    assert_eq!(&ids[1][14..15], "7");
}

/// NSQL-ERR-001: an error from a running statement carries its code,
/// SQLSTATE, line and column, the statement's query ID and its retry class.
#[test]
fn nsql_err_001_statement_errors_carry_query_id() {
    for sql in [
        "select nope from t",
        "select 1 / (v - v) from t",
        "select v from t where 1 = (select v from t union all select v from t)",
    ] {
        let (ids, last) = with_ids(&[sql]);
        let e = last.unwrap_err();
        let fields = e.fields();
        let get = |k: &str| {
            fields
                .iter()
                .find(|(n, _)| *n == k)
                .map(|(_, v)| v.clone())
                .unwrap_or_else(|| panic!("{sql}: no {k}"))
        };
        assert_eq!(get("query_id"), ids[0], "{sql}");
        assert_eq!(get("code"), e.code.as_str(), "{sql}");
        assert_eq!(get("sqlstate"), e.code.sqlstate(), "{sql}");
        assert_eq!(get("sqlstate").len(), 5, "{sql}");
        get("line");
        get("column");
        get("retryable");
    }
}
