//! Session statements: `USE DATABASE`, `USE SCHEMA` and `ALTER SESSION`
//! (ADR-002 §2).

use std::sync::Arc;

use arrow::array::{Int32Array, RecordBatch};
use arrow::datatypes::{DataType, Field, Schema};
use datafusion::catalog::{
    CatalogProvider, MemoryCatalogProvider, MemorySchemaProvider, SchemaProvider,
};
use datafusion::datasource::MemTable;
use lakespace_sql::ErrorCode;
use lakespace_sql::plan::LakeSpaceSession;

fn table(v: i32) -> Arc<MemTable> {
    let schema = Arc::new(Schema::new(vec![Field::new("v", DataType::Int32, true)]));
    let batch =
        RecordBatch::try_new(schema.clone(), vec![Arc::new(Int32Array::from(vec![v]))]).unwrap();
    Arc::new(MemTable::try_new(schema, vec![vec![batch]]).unwrap())
}

/// `lakespace.public.t` = 1, `sales.public.t` = 2, `sales.q1.t` = 3 and
/// `sales.q1.only_q1` = 4.
fn session() -> LakeSpaceSession {
    let s = LakeSpaceSession::new();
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
        run(&["use schema sales.q1", "select v from lakespace.public.t"]),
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
    assert_eq!(run(&["use role analyst"]), Err(ErrorCode::PermissionDenied));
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
    Result<Vec<RecordBatch>, lakespace_sql::error::LakeSpaceError>,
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

/// A caller may choose the next statement's query ID (to record it before
/// it runs); it is used once, by the statement's result and its errors.
#[test]
fn a_chosen_query_id_names_the_next_statement_only() {
    std::thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(|| {
            let rt = tokio::runtime::Builder::new_current_thread()
                .build()
                .unwrap();
            let mut s = session();
            let chosen = uuid::Uuid::now_v7();
            s.set_next_query_id(chosen);
            let b = rt.block_on(s.execute("select current_query_id()")).unwrap();
            let shown = arrow::util::display::ArrayFormatter::try_new(
                b[0].column(0).as_ref(),
                &Default::default(),
            )
            .unwrap()
            .value(0)
            .to_string();
            assert_eq!(shown, chosen.to_string());
            assert_eq!(s.query_id().unwrap(), chosen.to_string());
            let failing = uuid::Uuid::now_v7();
            s.set_next_query_id(failing);
            let e = rt.block_on(s.execute("select nope from t")).unwrap_err();
            assert_eq!(e.query_id.as_deref(), Some(failing.to_string().as_str()));
            rt.block_on(s.execute("select 1")).unwrap();
            let next = s.query_id().unwrap();
            assert!(next != chosen.to_string() && next != failing.to_string());
        })
        .unwrap()
        .join()
        .unwrap();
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

/// Runs `statements` on a session with account and user parameter
/// defaults; returns each statement's rows, or its error code. Rows are `|`-joined columns, `;`-joined.
fn levels(
    account: &[(&str, &str)],
    user: &[(&str, &str)],
    statements: &[&str],
) -> Vec<Result<String, ErrorCode>> {
    use std::collections::BTreeMap;

    use lakespace_sql::ast::PropertyValue;
    let level = |pairs: &[(&str, &str)]| -> BTreeMap<String, PropertyValue> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), PropertyValue::String(v.to_string())))
            .collect()
    };
    let (account, user) = (level(account), level(user));
    let statements: Vec<String> = statements.iter().map(|s| s.to_string()).collect();
    std::thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .build()
                .unwrap();
            let mut s = session();
            if let Err(e) = s.set_parameter_levels(account, user) {
                return vec![Err(e.code)];
            }
            statements
                .iter()
                .map(|sql| {
                    let batches = rt.block_on(s.execute(sql)).map_err(|e| e.code)?;
                    let mut rows = vec![];
                    for b in &batches {
                        let fmts: Vec<_> = b
                            .columns()
                            .iter()
                            .map(|c| {
                                arrow::util::display::ArrayFormatter::try_new(
                                    c.as_ref(),
                                    &Default::default(),
                                )
                                .unwrap()
                            })
                            .collect();
                        for r in 0..b.num_rows() {
                            rows.push(
                                fmts.iter()
                                    .map(|f| f.value(r).to_string())
                                    .collect::<Vec<_>>()
                                    .join("|"),
                            );
                        }
                    }
                    Ok(rows.join(";"))
                })
                .collect()
        })
        .unwrap()
        .join()
        .unwrap()
}

/// NSQL-SESS-005: account, user and session parameter levels resolve in
/// that order: the session's own value, else the user's, else the account's.
#[test]
fn nsql_sess_005_parameter_levels() {
    let instant = "select timestamptz '2024-07-01 12:00:00+00:00'";
    let account = [("TIMEZONE", "America/New_York")];
    let user = [("TIMEZONE", "Asia/Tokyo")];
    // The account's value applies with no user or session value.
    assert_eq!(
        levels(&account, &[], &[instant]),
        [Ok("2024-07-01T08:00:00-04:00".to_string())]
    );
    // The user's over the account's, the session's over both, and UNSET
    // returns to the user's.
    assert_eq!(
        levels(
            &account,
            &user,
            &[
                instant,
                "alter session set timezone = 'Asia/Jakarta'",
                instant,
                "alter session unset timezone",
                instant,
            ]
        ),
        [
            Ok("2024-07-01T21:00:00+09:00".to_string()),
            Ok(String::new()),
            Ok("2024-07-01T19:00:00+07:00".to_string()),
            Ok(String::new()),
            Ok("2024-07-01T21:00:00+09:00".to_string()),
        ]
    );
    // DESCRIBE SESSION shows the resolved value of every level's parameter.
    let shown = levels(
        &[("QUERY_TAG", "account-tag"), ("TIMEZONE", "UTC")],
        &[("QUERY_TAG", "user-tag")],
        &[
            "describe session",
            "alter session set query_tag = 'session-tag'",
            "describe session",
        ],
    );
    let tag = |i: usize| {
        shown[i]
            .clone()
            .unwrap()
            .split(';')
            .find(|r| r.starts_with("QUERY_TAG|"))
            .map(str::to_owned)
    };
    assert_eq!(tag(0).as_deref(), Some("QUERY_TAG|'user-tag'"));
    assert_eq!(tag(2).as_deref(), Some("QUERY_TAG|'session-tag'"));
    // An invalid default fails and changes nothing.
    assert_eq!(
        levels(&[("TIMEZONE", "Mars/Olympus")], &[], &[instant]),
        [Err(ErrorCode::InvalidProperty)]
    );
}

/// NSQL-TYPE-007: a `TIMESTAMPTZ` is a UTC instant shown in the session time
/// zone. Wall-clock values cast to it are read in the session zone; it casts
/// to wall-clock values in the session zone.
#[test]
fn nsql_type_007_timestamptz_is_a_utc_instant() {
    let jakarta = "alter session set timezone = 'Asia/Jakarta'";
    let berlin = "alter session set timezone = 'Europe/Berlin'";
    let in_jakarta = |q: &str| run(&[jakarta, q]).unwrap();

    // Text without an offset is Jakarta wall-clock time: the stored instant
    // is 05:00 UTC, the same one a UTC session writes with an offset.
    let (shown_local, _, local) = shown(&[jakarta, "select timestamptz '2024-07-01 12:00:00'"]);
    let (_, _, utc) = shown(&["select timestamptz '2024-07-01 05:00:00+00:00'"]);
    assert_eq!(local, utc, "the stored instant is UTC");
    assert_eq!(shown_local, "2024-07-01T12:00:00+07:00");
    // Text with an offset keeps it.
    assert_eq!(
        in_jakarta("select '2024-07-01 12:00:00+00:00'::timestamptz::varchar"),
        "2024-07-01T19:00:00+07:00"
    );

    // TIMESTAMP to TIMESTAMPTZ reads the wall clock in the session zone, and
    // back again gives it unchanged.
    assert_eq!(
        in_jakarta("select (timestamp '2024-07-01 12:00:00')::timestamptz::varchar"),
        "2024-07-01T12:00:00+07:00"
    );
    assert_eq!(
        in_jakarta("select (timestamp '2024-07-01 12:00:00')::timestamptz::timestamp::varchar"),
        "2024-07-01T12:00:00"
    );
    // 20:00 UTC is the next day in Jakarta.
    for (q, want) in [
        ("::timestamp", "2024-07-02T03:00:00"),
        ("::date", "2024-07-02"),
        ("::time", "03:00:00"),
        ("", "2024-07-02T03:00:00+07:00"),
    ] {
        assert_eq!(
            in_jakarta(&format!(
                "select (timestamptz '2024-07-01 20:00:00+00:00'){q}::varchar"
            )),
            want,
            "{q}"
        );
    }
    // In UTC the same casts give the UTC wall clock.
    assert_eq!(
        run(&["select (timestamptz '2024-07-01 20:00:00+00:00')::date::varchar"]),
        Ok("2024-07-01".into())
    );

    // Comparing with a TIMESTAMP reads it in the session zone.
    assert_eq!(
        in_jakarta(
            "select count(*)::int from t \
             where timestamptz '2024-07-01 12:00:00+00:00' = timestamp '2024-07-01 19:00:00'"
        ),
        "1"
    );

    // TO_TIMESTAMPTZ without an offset reads the session zone too.
    for q in [
        "select to_timestamptz('2024-07-01 12:00:00')::varchar",
        "select to_timestamptz('2024-07-01 12:00', '%Y-%m-%d %H:%M')::varchar",
    ] {
        assert_eq!(in_jakarta(q), "2024-07-01T12:00:00+07:00", "{q}");
    }
    assert_eq!(
        in_jakarta("select to_timestamptz('2024-07-01 12:00 +0000', '%Y-%m-%d %H:%M %z')::varchar"),
        "2024-07-01T19:00:00+07:00"
    );

    // A wall-clock time that Berlin skips (31 March) or shows twice
    // (27 October) has no single instant: it fails, or is NULL under TRY_.
    for q in [
        "select timestamptz '2024-03-31 02:30:00'",
        "select (timestamp '2024-10-27 02:30:00')::timestamptz",
        "select to_timestamptz('2024-03-31 02:30:00')",
    ] {
        assert_eq!(run(&[berlin, q]), Err(ErrorCode::InvalidCast), "{q}");
    }
    for q in [
        "select try_cast('2024-03-31 02:30:00' as timestamptz) is null",
        "select try_cast(timestamp '2024-10-27 02:30:00' as timestamptz) is null",
        "select try_to_timestamptz('2024-03-31 02:30', '%Y-%m-%d %H:%M') is null",
    ] {
        assert_eq!(run(&[berlin, q]), Ok("true".into()), "{q}");
    }
    // The offset resolves it.
    assert_eq!(
        run(&[
            berlin,
            "select timestamptz '2024-03-31 02:30:00+01:00'::varchar"
        ]),
        Ok("2024-03-31T03:30:00+02:00".into())
    );
}

/// Runs every statement on one session; returns each one's outcome.
fn outcomes(statements: &[&str]) -> Vec<Result<(), ErrorCode>> {
    let statements: Vec<String> = statements.iter().map(|s| s.to_string()).collect();
    std::thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .build()
                .unwrap();
            let mut s = session();
            statements
                .iter()
                .map(|sql| rt.block_on(s.execute(sql)).map(|_| ()).map_err(|e| e.code))
                .collect()
        })
        .unwrap()
        .join()
        .unwrap()
}

/// NSQL-TXN-003 (session half): DDL in an open transaction is
/// `LAKESPACE_DDL_IN_TRANSACTION` and aborts the transaction.
#[test]
fn nsql_txn_003_ddl_aborts_the_transaction() {
    use ErrorCode::{DdlInTransaction, TransactionAborted};
    for ddl in [
        "use schema sales.q1",
        "alter session set timezone = 'UTC'",
        "begin",
    ] {
        assert_eq!(
            outcomes(&[
                "begin",
                "select * from t",
                ddl,
                "select * from t",
                "rollback",
                ddl
            ]),
            [
                Ok(()),
                Ok(()),
                Err(DdlInTransaction),
                Err(TransactionAborted),
                Ok(()),
                // Outside the transaction it runs (BEGIN opens a new one).
                Ok(()),
            ],
            "{ddl}"
        );
    }
}

/// NSQL-TXN-004: after a failed statement only `ROLLBACK` is accepted;
/// `COMMIT` rolls back and reports it. An error while rows stream counts.
#[test]
fn nsql_txn_004_only_rollback_after_a_failure() {
    use ErrorCode::TransactionAborted;
    let failed = outcomes(&["begin", "select * from no_such_table"]);
    assert!(failed[1].is_err());
    assert_eq!(
        outcomes(&[
            "begin",
            "select * from no_such_table",
            "select 1",
            "commit",
            // COMMIT ended the transaction: statements run again.
            "select 1",
        ])[2..],
        [Err(TransactionAborted), Err(TransactionAborted), Ok(())]
    );
    assert_eq!(
        outcomes(&[
            "begin",
            "select * from no_such_table",
            "rollback",
            "select 1"
        ])[2..],
        [Ok(()), Ok(())]
    );
    // A failure at run time, after planning, aborts it too.
    let runtime = outcomes(&[
        "begin",
        "select 10 / (a - a) from t",
        "select 1",
        "rollback",
    ]);
    assert!(runtime[1].is_err(), "{runtime:?}");
    assert_eq!(runtime[2..], [Err(TransactionAborted), Ok(())]);
    // A healthy transaction commits; COMMIT and ROLLBACK outside one do
    // nothing.
    assert_eq!(
        outcomes(&[
            "begin", "select 1", "commit", "commit", "rollback", "select 1"
        ]),
        [Ok(()), Ok(()), Ok(()), Ok(()), Ok(()), Ok(())]
    );
}

/// NSQL-ERR-002 (session half): errors raised while statements plan and
/// run over table data never carry the data: no value, in the message or
/// the hint. Names are quoted as written.
#[test]
fn nsql_err_002_run_time_errors_carry_no_values() {
    let failing = [
        "select cast(v as int) from secrets",
        "select v::int from secrets",
        "select v::boolean from secrets",
        "select v::date from secrets",
        "select cast(v as decimal(3,0)) from secrets",
        "select to_date(v) from secrets",
        "select to_timestamp(v) from secrets",
        "select parse_json(v) from secrets",
        "select n / 0 from secrets",
        "select n * 2147483647 * 2147483647 from secrets",
        "select cast(n as decimal(3,0)) from secrets",
        "select 'secret-literal'::int",
        "select * from secrets where v = 'secret-9137' and n = 9137 and no_such_column = 1",
    ];
    let statements: Vec<String> = failing
        .iter()
        .chain(&["select * from \"MyTable\""])
        .map(|s| s.to_string())
        .collect();
    let errors = std::thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .build()
                .unwrap();
            let mut s = session();
            let schema = Arc::new(Schema::new(vec![
                Field::new("v", DataType::Utf8, false),
                Field::new("n", DataType::Int32, false),
            ]));
            let batch = RecordBatch::try_new(
                schema.clone(),
                vec![
                    Arc::new(arrow::array::StringArray::from(vec!["secret-9137"])),
                    Arc::new(Int32Array::from(vec![9137])),
                ],
            )
            .unwrap();
            s.context()
                .register_table(
                    "secrets",
                    Arc::new(MemTable::try_new(schema, vec![vec![batch]]).unwrap()),
                )
                .unwrap();
            statements
                .iter()
                .map(|sql| rt.block_on(s.execute(sql)).expect_err(sql))
                .collect::<Vec<_>>()
        })
        .unwrap()
        .join()
        .unwrap();
    for (sql, e) in failing.iter().zip(&errors) {
        let text = format!("{e} {}", e.hint.as_deref().unwrap_or(""));
        assert!(
            !text.contains("secret") && !text.contains("9137"),
            "{sql}\n  {text}"
        );
    }
    // A name keeps the case it was written in.
    let missing = errors.last().unwrap();
    assert_eq!(missing.code, ErrorCode::ObjectNotFound);
    assert!(missing.message.contains("MyTable"), "{missing}");
}
