//! Planner conformance: LakeSpace queries run through DataFusion with the LakeSpace
//! planner hooks and return the expected rows (ADR-002 §6.3).

use std::sync::Arc;

use arrow::array::{ArrayRef, Int32Array, Int64Array, RecordBatch, StringArray};
use arrow::datatypes::{DataType, Field, Schema, TimeUnit};
use arrow::util::display::{ArrayFormatter, FormatOptions};
use datafusion::datasource::MemTable;
use lakespace_sql::ErrorCode;
use lakespace_sql::plan::LakeSpaceSession;

/// A session with `emp(dept, name, salary)`, `n(x)`, `sales(emp, quarter,
/// amount)` and `wide(id, a, b, c)` in `lakespace.public`.
fn session() -> LakeSpaceSession {
    let s = LakeSpaceSession::new();
    let emp = Arc::new(Schema::new(vec![
        Field::new("dept", DataType::Utf8, true),
        Field::new("name", DataType::Utf8, true),
        Field::new("salary", DataType::Int32, true),
    ]));
    let cols: Vec<ArrayRef> = vec![
        Arc::new(StringArray::from(vec!["eng", "eng", "ops", "ops", "ops"])),
        Arc::new(StringArray::from(vec!["ana", "bo", "cy", "di", "ed"])),
        Arc::new(Int32Array::from(vec![300, 200, 100, 250, 150])),
    ];
    register(&s, "emp", emp, cols);
    let n = Arc::new(Schema::new(vec![Field::new("x", DataType::Int32, true)]));
    register(
        &s,
        "n",
        n,
        vec![Arc::new(Int32Array::from(vec![Some(2), None, Some(1)]))],
    );
    let sales = Arc::new(Schema::new(vec![
        Field::new("emp", DataType::Utf8, true),
        Field::new("quarter", DataType::Utf8, true),
        Field::new("amount", DataType::Int32, true),
    ]));
    register(
        &s,
        "sales",
        sales,
        vec![
            Arc::new(StringArray::from(vec!["a", "a", "a", "b", "b", "c"])),
            Arc::new(StringArray::from(vec![
                Some("Q1"),
                Some("Q1"),
                Some("Q2"),
                Some("Q1"),
                Some("Q3"),
                None,
            ])),
            Arc::new(Int32Array::from(vec![10, 5, 7, 3, 4, 6])),
        ],
    );
    let wide = Arc::new(Schema::new(vec![
        Field::new("id", DataType::Int32, true),
        Field::new("a", DataType::Int32, true),
        Field::new("b", DataType::Int32, true),
        Field::new("c", DataType::Int64, true),
    ]));
    register(
        &s,
        "wide",
        wide,
        vec![
            Arc::new(Int32Array::from(vec![1, 2])),
            Arc::new(Int32Array::from(vec![Some(10), None])),
            Arc::new(Int32Array::from(vec![None, None])),
            Arc::new(Int64Array::from(vec![Some(30), Some(5)])),
        ],
    );
    s
}

fn register(s: &LakeSpaceSession, name: &str, schema: Arc<Schema>, cols: Vec<ArrayRef>) {
    let batch = RecordBatch::try_new(schema.clone(), cols).unwrap();
    let table = MemTable::try_new(schema, vec![vec![batch]]).unwrap();
    s.context().register_table(name, Arc::new(table)).unwrap();
}

/// Runs a query to completion. Unoptimized DataFusion builds need more stack
/// than a test thread has, so the query runs on its own thread.
fn execute(sql: &str) -> lakespace_sql::error::Result<Vec<RecordBatch>> {
    let sql = sql.to_owned();
    std::thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .build()
                .unwrap();
            rt.block_on(session().collect(&sql))
        })
        .unwrap()
        .join()
        .unwrap()
}

/// Column names and rows, each row as `a|b|c` with `NULL` for SQL NULL.
fn run(sql: &str) -> (Vec<String>, Vec<String>) {
    let batches = execute(sql).unwrap_or_else(|e| panic!("{sql}: {e}"));
    let names = batches
        .first()
        .map(|b| {
            b.schema()
                .fields()
                .iter()
                .map(|f| f.name().clone())
                .collect()
        })
        .unwrap_or_default();
    let options = FormatOptions::default().with_null("NULL");
    let mut rows = Vec::new();
    for b in &batches {
        let fmts: Vec<_> = b
            .columns()
            .iter()
            .map(|c| ArrayFormatter::try_new(c.as_ref(), &options).unwrap())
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
    (names, rows)
}

/// The result column types.
fn types(sql: &str) -> Vec<DataType> {
    let batches = execute(sql).unwrap_or_else(|e| panic!("{sql}: {e}"));
    batches[0]
        .schema()
        .fields()
        .iter()
        .map(|f| f.data_type().clone())
        .collect()
}

fn rows(sql: &str) -> Vec<String> {
    run(sql).1
}

fn sorted(sql: &str) -> Vec<String> {
    let mut r = rows(sql);
    r.sort();
    r
}

fn fails(sql: &str) -> ErrorCode {
    match execute(sql) {
        Ok(_) => panic!("{sql} succeeded"),
        Err(e) => e.code,
    }
}

/// NSQL-QRY-001: `QUALIFY` on `ROW_NUMBER()` keeps one row per partition.
#[test]
fn nsql_qry_001_qualify_keeps_one_row_per_partition() {
    assert_eq!(
        rows(
            "select dept, name from emp \
             qualify row_number() over (partition by dept order by salary desc) = 1 \
             order by dept"
        ),
        ["eng|ana", "ops|di"]
    );
    // QUALIFY may reference a select alias.
    assert_eq!(
        rows(
            "select name, rank() over (order by salary) as r from emp \
             qualify r <= 2 order by r"
        ),
        ["cy|1", "ed|2"]
    );
}

#[test]
fn window_and_qualify_can_follow_the_select_list() {
    assert_eq!(
        rows("select row_number() over w window w as (order by 1) qualify row_number() over w = 1"),
        ["1"]
    );
    assert_eq!(rows("select 42 qualify row_number() over () = 1"), ["42"]);
    assert_eq!(
        rows(r#"select "window"."qualify" from (select 7 "qualify") "window""#),
        ["7"]
    );
}

/// NSQL-QRY-002: `GROUP BY ALL` groups by every non-aggregate select item.
#[test]
fn nsql_qry_002_group_by_all() {
    assert_eq!(
        sorted("select dept, count(*) as n, sum(salary) as total from emp group by all"),
        ["eng|2|500", "ops|3|500"]
    );
    assert_eq!(
        sorted(
            "select upper(dept) as d, salary > 150 as high, count(*) as n \
             from emp group by all"
        ),
        ["ENG|true|2", "OPS|false|2", "OPS|true|1"]
    );
}

/// NSQL-QRY-003: `* EXCLUDE`, `* REPLACE`, `* RENAME` and `* ILIKE` produce
/// the expected columns in order.
#[test]
fn nsql_qry_003_star_modifiers() {
    let q = |sql: &str| run(&format!("{sql} from emp e where name = 'ana'"));
    assert_eq!(
        q("select * exclude (salary)"),
        (vec!["dept".into(), "name".into()], vec!["eng|ana".into()])
    );
    assert_eq!(
        q("select * replace (salary * 2 as salary)"),
        (
            vec!["dept".into(), "name".into(), "salary".into()],
            vec!["eng|ana|600".into()]
        )
    );
    assert_eq!(
        q("select * rename (salary as pay, dept as team)"),
        (
            vec!["team".into(), "name".into(), "pay".into()],
            vec!["eng|ana|300".into()]
        )
    );
    assert_eq!(
        q("select * ilike '%A%'"),
        (vec!["name".into(), "salary".into()], vec!["ana|300".into()])
    );
    assert_eq!(
        q("select * ilike 's%' replace (salary + 1 as salary) rename (salary as pay)"),
        (vec!["pay".into()], vec!["301".into()])
    );
    assert_eq!(
        q("select e.* exclude (dept) rename (name as who), 1 as one"),
        (
            vec!["who".into(), "salary".into(), "one".into()],
            vec!["ana|300|1".into()]
        )
    );
    // Nested: the expansion sees the columns the inner query produces.
    assert_eq!(
        run("with w as (select * rename (name as who) from emp) \
             select * ilike 'w%' from w where who = 'bo'"),
        (vec!["who".into()], vec!["bo".into()])
    );
    assert_eq!(
        run(
            r#"with Orders as (select 1 as a), "Orders" as (select 2 as b)
               select * ilike '%' from orders cross join "Orders""#
        ),
        (vec!["a".into(), "b".into()], vec!["1|2".into()])
    );
    assert_eq!(
        fails("select * rename (nope as x) from emp"),
        ErrorCode::ColumnNotFound
    );
}

/// NSQL-QRY-005: `UNION BY NAME` aligns by name and fills missing columns with
/// NULL.
#[test]
fn nsql_qry_005_union_by_name() {
    let (names, mut r) = run("select 1 as a, 2 as b union all by name select 3 as b, 4 as c");
    r.sort();
    assert_eq!(names, ["a", "b", "c"]);
    assert_eq!(r, ["1|2|NULL", "NULL|3|4"]);
    assert_eq!(
        sorted("select 1 as a, 2 as b union by name select 2 as b, 1 as a"),
        ["1|2"]
    );
}

/// NSQL-QRY-006: `ROLLUP`, `CUBE` and `GROUPING SETS` match the expanded
/// `UNION ALL` result.
#[test]
fn nsql_qry_006_grouping_sets_match_union_all() {
    let by = |keys: &str| {
        format!("select dept, salary > 150 as high, count(*) as n from emp group by {keys}")
    };
    let union = |parts: &[&str]| {
        parts
            .iter()
            .map(|p| format!("select {p}, count(*) as n from emp group by all"))
            .collect::<Vec<_>>()
            .join(" union all ")
    };
    let all = "dept, salary > 150 as high";
    let dept = "dept, cast(null as boolean) as high";
    let high = "cast(null as varchar) as dept, salary > 150 as high";
    let none = "cast(null as varchar) as dept, cast(null as boolean) as high";
    assert_eq!(
        sorted(&by("rollup (dept, salary > 150)")),
        sorted(&union(&[all, dept, none]))
    );
    assert_eq!(
        sorted(&by("cube (dept, salary > 150)")),
        sorted(&union(&[all, dept, high, none]))
    );
    assert_eq!(
        sorted(&by("grouping sets ((dept), (salary > 150))")),
        sorted(&union(&[dept, high]))
    );
}

/// NSQL-QRY-008: the default null order is `ASC NULLS LAST` and
/// `DESC NULLS FIRST`.
#[test]
fn nsql_qry_008_default_null_order() {
    assert_eq!(rows("select x from n order by x"), ["1", "2", "NULL"]);
    assert_eq!(rows("select x from n order by x desc"), ["NULL", "2", "1"]);
    assert_eq!(
        rows("select x from n order by x asc nulls first"),
        ["NULL", "1", "2"]
    );
}

/// NSQL-EXPR-001: `::` binds tighter than unary minus and binary operators.
#[test]
fn nsql_expr_001_cast_binds_tightest() {
    // Negating or multiplying the string first would fail.
    assert_eq!(
        rows("select -'5'::int as a, 2 * '3'::int as b, '1'::int + '2'::int * 2 as c"),
        ["-5|6|5"]
    );
    assert_eq!(rows("select 7 - 2::bigint * 3"), ["1"]);
}

const DOC: &str = r#"{"customer": {"address": [{"city": "Oslo"}, {"city": "Bergen"}], "first name": "Ada", "amount": 12.5, "none": null}, "Customer": "upper"}"#;

fn variant(select: &str) -> Vec<String> {
    rows(&format!(
        "with t as (select parse_json('{}') as v) select {select} from t",
        DOC.replace('\'', "''")
    ))
}

/// NSQL-EXPR-005: variant colon, dot, bracket and quoted-key paths return the
/// same values.
#[test]
fn nsql_expr_005_variant_path_forms_agree() {
    let forms = [
        "v:customer.address[1].city",
        "v['customer']['address'][1]['city']",
        "v:\"customer\".\"address\"[1].\"city\"",
        "v:customer['address'][1].city",
    ];
    for f in forms {
        assert_eq!(variant(&format!("({f})::varchar")), ["Bergen"], "{f}");
    }
    assert_eq!(variant("(v:customer.\"first name\")::varchar"), ["Ada"]);
    assert_eq!(variant("(v:customer.amount)::decimal(18,2)"), ["12.50"]);
    // A path result is a VARIANT until cast.
    assert_eq!(
        variant("(v:customer.address[0])['city']::varchar"),
        ["Oslo"]
    );
}

/// A variant column as an Iceberg table reads it: binary `metadata` and
/// `value`, not the string views `PARSE_JSON` returns.
#[test]
fn paths_read_a_variant_stored_in_binaries() {
    let json: ArrayRef = Arc::new(StringArray::from(vec![
        r#"{"a":[1,true,null],"b":{"c":"x"}}"#,
    ]));
    let v: ArrayRef = Arc::new(
        parquet_variant_compute::json_to_variant(&json)
            .unwrap()
            .into_inner(),
    );
    let storage = DataType::Struct(
        vec![
            Field::new("metadata", DataType::Binary, false),
            Field::new("value", DataType::Binary, true),
        ]
        .into(),
    );
    let v = arrow::compute::cast(&v, &storage).unwrap();
    let field = Field::new("v", storage, true).with_metadata(std::collections::HashMap::from([(
        "ARROW:extension:name".to_string(),
        "arrow.parquet.variant".to_string(),
    )]));
    let sql = "select cast(v:a[0] as int), cast(v:b.c as varchar), to_json(v) from docs";
    let out = std::thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .build()
                .unwrap();
            let s = session();
            register(&s, "docs", Arc::new(Schema::new(vec![field])), vec![v]);
            rt.block_on(s.collect(sql))
        })
        .unwrap()
        .join()
        .unwrap();
    let batches = out.unwrap_or_else(|e| panic!("{sql}: {e}"));
    let options = FormatOptions::default().with_null("NULL");
    let row: Vec<String> = batches[0]
        .columns()
        .iter()
        .map(|c| {
            ArrayFormatter::try_new(c.as_ref(), &options)
                .unwrap()
                .value(0)
                .to_string()
        })
        .collect();
    assert_eq!(row, ["1", "x", r#"{"a":[1,true,null],"b":{"c":"x"}}"#]);
}

/// NSQL-EXPR-006: a missing path is SQL NULL; JSON null is a variant null;
/// `IS_VARIANT_NULL` separates them.
#[test]
fn nsql_expr_006_missing_path_and_variant_null() {
    assert_eq!(
        variant(
            "v:customer.missing is null, v:customer.none is null, \
             is_variant_null(v:customer.none), is_variant_null(v:customer.missing), \
             v:customer.address[9] is null"
        ),
        ["true|false|true|NULL|true"]
    );
}

/// NSQL-EXPR-007: path keys are case-sensitive.
#[test]
fn nsql_expr_007_path_keys_are_case_sensitive() {
    assert_eq!(
        variant("(v:Customer)::varchar, v:CUSTOMER is null, v:customer:City is null"),
        ["upper|true|true"]
    );
}

#[test]
fn casts_from_variant_fail_or_return_null() {
    assert_eq!(
        variant("try_cast(v:customer.\"first name\" as int)"),
        ["NULL"]
    );
    assert_eq!(
        fails(&format!(
            "with t as (select parse_json('{}') as v) select (v:customer.\"first name\")::int from t",
            DOC.replace('\'', "''")
        )),
        ErrorCode::InvalidCast
    );
}

#[test]
fn engine_errors_map_to_the_catalog() {
    assert_eq!(fails("select nope from emp"), ErrorCode::ColumnNotFound);
    assert_eq!(fails("select 1 from nope"), ErrorCode::ObjectNotFound);
    assert_eq!(fails("select cast('x' as int)"), ErrorCode::InvalidCast);
    assert_eq!(
        fails("create table t (a int)"),
        ErrorCode::FeatureUnsupported
    );
    // Internal functions are not callable from SQL.
    assert_eq!(
        fails("select lakespace$variant_get(parse_json('{}'), 'a')"),
        ErrorCode::SyntaxError
    );
}

#[test]
fn lakespace_types_plan_to_their_arrow_types() {
    let batches = execute(
        "select 1::smallint as a, '2026-11-30 10:00:00'::timestamp as b, \
         '2026-11-30 10:00:00'::timestamptz(9) as c, 1.5::decimal(10,2) as d, \
         'x'::varchar as e, cast(null as array(bigint)) as f",
    )
    .unwrap();
    let schema = batches[0].schema();
    let types: Vec<String> = schema
        .fields()
        .iter()
        .map(|f| f.data_type().to_string())
        .collect();
    assert_eq!(types[0], "Int16");
    assert_eq!(types[1], "Timestamp(µs)");
    assert_eq!(types[2], "Timestamp(ns, \"UTC\")");
    assert_eq!(types[3], "Decimal128(10, 2)");
    assert_eq!(types[4], "Utf8View");
    assert!(types[5].starts_with("List(Int64"), "{}", types[5]);
}

/// The full error for a failing query.
fn error(sql: &str) -> lakespace_sql::LakeSpaceError {
    match execute(sql) {
        Ok(_) => panic!("{sql} succeeded"),
        Err(e) => e,
    }
}

/// NSQL-EXPR-004: `'1' + 1` is `LAKESPACE_TYPE_MISMATCH`; strings never convert
/// implicitly to numbers, dates or timestamps.
#[test]
fn nsql_expr_004_no_implicit_string_conversion() {
    for sql in [
        "select '1' + 1",
        "select 1 = '1'",
        "select salary from emp where salary > '100'",
        "select date '2026-11-30' = '2026-11-30'",
        "select 2 between '1' and 3",
    ] {
        let e = error(sql);
        assert_eq!(e.code, ErrorCode::TypeMismatch, "{sql}");
        assert!(e.hint.is_some(), "{sql}");
    }
    // Explicit casts and typed literals are the fix.
    assert_eq!(
        rows("select '1'::int + 1 as a, date '2026-11-30' = '2026-11-30'::date as b"),
        ["2|true"]
    );
}

/// NSQL-EXPR-009: integer division returns DECIMAL; division by zero is
/// `LAKESPACE_DIVISION_BY_ZERO`.
#[test]
fn nsql_expr_009_integer_division_is_decimal() {
    let batches = execute("select 7 / 2 as q, 1::smallint / 3::int as r").unwrap();
    let schema = batches[0].schema();
    for f in schema.fields() {
        assert!(
            matches!(f.data_type(), DataType::Decimal128(..)),
            "{}: {}",
            f.name(),
            f.data_type()
        );
    }
    let r = rows("select 7 / 2, -7 / 2, salary / 1000 from emp where name = 'ana'");
    assert_eq!(r.len(), 1);
    let parts: Vec<f64> = r[0].split('|').map(|v| v.parse().unwrap()).collect();
    assert_eq!(parts[..2], [3.5, -3.5]);
    assert!((parts[2] - 0.3).abs() < 1e-9);
    for sql in [
        "select 1 / 0",
        "select salary / (salary - salary) from emp",
        "select 1.5 / 0",
    ] {
        assert_eq!(fails(sql), ErrorCode::DivisionByZero, "{sql}");
    }
}

/// NSQL-EXPR-010: `IS [NOT] DISTINCT FROM` and `EQUAL_NULL` agree on NULL
/// inputs.
#[test]
fn nsql_expr_010_distinct_from_and_equal_null_agree() {
    let pairs = [
        ("1", "1"),
        ("1", "2"),
        ("1", "null"),
        ("null", "1"),
        ("null", "null"),
    ];
    for (a, b) in pairs {
        let sql = format!(
            "select {a}::int is not distinct from {b}::int as x, \
             equal_null({a}::int, {b}::int) as y, {a}::int is distinct from {b}::int as z"
        );
        let r = rows(&sql);
        let v: Vec<&str> = r[0].split('|').collect();
        assert_eq!(v[0], v[1], "{sql}");
        assert_ne!(v[0], v[2], "{sql}");
        assert_ne!(v[0], "NULL", "{sql}");
    }
    assert_eq!(rows("select equal_null(null::int, null::int)"), ["true"]);
}

/// NSQL-TYPE-002: `INT`, `BIGINT` and `SMALLINT` overflow is
/// `LAKESPACE_NUMERIC_OUT_OF_RANGE` and never wraps.
#[test]
fn nsql_type_002_integer_overflow_fails() {
    for sql in [
        "select 2147483647::int + 1::int",
        "select 9223372036854775807::bigint + 1::bigint",
        "select (-9223372036854775807)::bigint - 2::bigint",
        "select 32767::smallint + 1::smallint",
        "select 200::smallint * 200::smallint",
        "select salary * 10000000 * 10000000 * 1000 from emp",
        "select 3000000000::bigint::int",
        "select -x from (values ((-9223372036854775807)::bigint - 1::bigint)) as v(x)",
        "select abs(x) from (values ((-2147483647)::int - 1::int)) as v(x)",
    ] {
        assert_eq!(fails(sql), ErrorCode::NumericOutOfRange, "{sql}");
    }
    assert_eq!(
        rows("select 2147483646::int + 1::int as a, 32766::smallint + 1::smallint as b"),
        ["2147483647|32767"]
    );
    // SUM over an integer widens to DECIMAL(38,0) instead of wrapping.
    let sum = "select sum(x) as s from (values (9223372036854775807::bigint), (1::bigint)) as v(x)";
    assert_eq!(rows(sum), ["9223372036854775808"]);
    assert_eq!(
        execute(sum).unwrap()[0].schema().field(0).data_type(),
        &DataType::Decimal128(38, 0)
    );
}

/// NSQL-TYPE-005: decimal rounding is half away from zero at the target
/// scale.
#[test]
fn nsql_type_005_decimal_rounds_half_away_from_zero() {
    assert_eq!(
        rows(
            "select 1.005::decimal(10,2), -1.005::decimal(10,2), 1.004::decimal(10,2), \
             2.5::decimal(10,0), -2.5::decimal(10,0), 0.125::decimal(10,2)"
        ),
        ["1.01|-1.01|1.00|3|-3|0.13"]
    );
    // A numeric literal with a decimal point is exact.
    assert_eq!(rows("select 0.1 + 0.2 = 0.3"), ["true"]);
}

/// NSQL-FN-004: `GREATEST` and `LEAST` return NULL when any argument is NULL.
#[test]
fn nsql_fn_004_greatest_least_null() {
    assert_eq!(
        rows(
            "select greatest(1, 3, 2), least(1, 3, 2), greatest(1, null, 2), \
             least(null::int, 1)"
        ),
        ["3|1|NULL|NULL"]
    );
    assert_eq!(
        rows("select greatest(x, 1) from n order by x"),
        ["1", "2", "NULL"]
    );
}

/// NSQL-QRY-014: `IGNORE NULLS` on `LAG`, `LEAD`, `FIRST_VALUE` and
/// `LAST_VALUE`.
#[test]
fn nsql_qry_014_ignore_nulls() {
    let sql = "with t as (select * from (values (1, 10), (2, null), (3, 30), (4, null)) as v(k, x)) \
               select k, \
               lag(x) ignore nulls over (order by k), \
               lead(x) ignore nulls over (order by k), \
               first_value(x) ignore nulls over (order by k desc rows between unbounded preceding and unbounded following), \
               last_value(x) ignore nulls over (order by k rows between unbounded preceding and unbounded following) \
               from t order by k";
    assert_eq!(
        rows(sql),
        [
            "1|NULL|30|30|30",
            "2|10|30|30|30",
            "3|10|NULL|30|30",
            "4|30|NULL|30|30"
        ]
    );
    // Without IGNORE NULLS the nulls are returned.
    assert_eq!(
        rows(
            "with t as (select * from (values (1, 10), (2, null), (3, 30)) as v(k, x)) \
             select lag(x) over (order by k) from t order by k"
        ),
        ["NULL", "10", "NULL"]
    );
}

/// NSQL-ERR-003: a misspelled column gets a `did you mean` hint.
#[test]
fn nsql_err_003_did_you_mean() {
    let e = error("select salry from emp");
    assert_eq!(e.code, ErrorCode::ColumnNotFound);
    assert_eq!(e.hint.as_deref(), Some("did you mean salary?"));
    assert_eq!(
        error("select naem from emp").hint.as_deref(),
        Some("did you mean name?")
    );
    assert_eq!(error("select zzzz from emp").hint, None);
}

/// Canonical functions DataFusion implements under another name run under
/// the LakeSpace name.
#[test]
fn renamed_canonical_functions() {
    assert_eq!(
        rows(
            "select sign(-3) as s, array_size(array_construct(1, 2, 3)) as n, \
             array_contains(array_construct(1, 2), 2) as c, split('a,b', ',') as p, \
             date_from_parts(2024, 2, 29) as d"
        ),
        ["-1|3|true|[a, b]|2024-02-29"]
    );
    assert_eq!(
        types("select sign(-3) as s, sign(2.5) as d"),
        [DataType::Int32, DataType::Int32]
    );
}

/// Canonical functions with another shape are lowered to what they mean.
#[test]
fn lowered_canonical_functions() {
    assert_eq!(
        rows(
            "select iff(1 < 2, 'yes', 'no') as i, equal_null(null, null) as e, mod(7, 3) as m, \
             date_trunc(month, date '2024-03-15') as t, date_part(year, date '2024-03-15') as y"
        ),
        ["yes|true|1|2024-03-01T00:00:00|2024"]
    );
    assert_eq!(
        sorted(
            "select dept, count_if(salary > 150) as c, min_by(name, salary) as lo, \
             max_by(name, salary) as hi, listagg(name, ',') within group (order by name) as l \
             from emp group by dept"
        ),
        ["eng|2|bo|ana|ana,bo", "ops|1|cy|di|cy,di,ed"]
    );
    assert_eq!(
        rows("select get_path(parse_json('{\"a\": {\"b\": [7, 8]}}'), 'a.b[1]')::int as g"),
        ["8"]
    );
}

/// The vector functions compare two numeric arrays of one length, as AI
/// Search ranks its projection on the gateway, and `REGEXP_LIKE` with the
/// `i` flag matches whole words in any case, as its lexical search does.
#[test]
fn vector_functions_and_word_match() {
    let a = "cast(array_construct(1.0, 0.0) as array(double))";
    let b = "cast(array_construct(0.0, 1.0) as array(double))";
    let o = "cast(array_construct(0.0, 0.0) as array(double))";
    let p = "cast(array_construct(3.0, 4.0) as array(double))";
    let sql = format!(
        "select vector_cosine_similarity({a}, {a}) as same, \
         vector_cosine_similarity({a}, {b}) as square, vector_l2_distance({o}, {p}) as l2"
    );
    assert_eq!(rows(&sql), ["1.0|0.0|5.0"]);
    assert_eq!(types(&sql), vec![DataType::Float64; 3]);
    assert_eq!(
        rows(
            "select regexp_like('Quarterly Revenue', '\\b(revenue|cost)\\b', 'i') as hit, \
             regexp_like('Revenues', '\\b(revenue)\\b', 'i') as part"
        ),
        ["true|false"]
    );
}

/// `AVG` over an integer is an exact `DECIMAL`, and `GROUPING` marks the
/// rolled-up rows.
#[test]
fn integer_average_and_grouping() {
    assert_eq!(rows("select avg(salary) as a from emp"), ["200.0000"]);
    assert_eq!(
        types("select avg(salary) as a from emp"),
        [DataType::Decimal128(38, 4)]
    );
    assert_eq!(
        sorted("select dept, grouping(dept) as g, count(*) as c from emp group by rollup (dept)"),
        ["NULL|1|5", "eng|0|2", "ops|0|3"]
    );
}

/// A name outside the registry is `LAKESPACE_OBJECT_NOT_FOUND` with a hint.
#[test]
fn unknown_functions() {
    let e = error("select uper(name) from emp");
    assert_eq!(e.code, ErrorCode::ObjectNotFound);
    assert_eq!(e.hint.as_deref(), Some("did you mean upper?"));
    assert_eq!(
        fails("select frobnicate(name) from emp"),
        ErrorCode::ObjectNotFound
    );
}

/// Variant functions: `TRY_PARSE_JSON`, `TO_JSON`, `VARIANT_TYPE`,
/// `IS_ARRAY` and `IS_OBJECT`.
#[test]
fn variant_functions() {
    assert_eq!(
        rows(
            "select to_json(try_parse_json(j)) as v, variant_type(try_parse_json(j)) as t, \
             is_array(try_parse_json(j)) as a, is_object(try_parse_json(j)) as o \
             from (values ('{\"k\": [1, 2]}'), ('[1]'), ('null'), ('3.5'), ('{bad')) as s(j)"
        ),
        [
            "{\"k\":[1,2]}|OBJECT|false|true",
            "[1]|ARRAY|true|false",
            "null|NULL|false|false",
            "3.5|DOUBLE|false|false",
            "NULL|NULL|NULL|NULL",
        ]
    );
    assert_eq!(fails("select parse_json('{bad')"), ErrorCode::InvalidCast);
    assert_eq!(fails("select to_json('x')"), ErrorCode::TypeMismatch);
    assert_eq!(fails("select is_array(1)"), ErrorCode::TypeMismatch);
    assert_eq!(
        fails("select ucase(name) from emp"),
        ErrorCode::SynonymNotAllowed
    );
}

/// Context functions and `UUID_RANDOM`.
#[test]
fn context_and_generation_functions() {
    assert_eq!(
        rows("select current_database() as d, current_schema() as s"),
        ["lakespace|public"]
    );
    assert_eq!(fails("select current_user()"), ErrorCode::PermissionDenied);
    assert_eq!(
        rows("select count(distinct uuid_random()) as n from emp"),
        ["5"]
    );
    assert_eq!(
        types("select uuid_random() as u"),
        [DataType::FixedSizeBinary(16)]
    );
}

/// `CURRENT_USER()` returns the signed-in user.
#[test]
fn current_user_is_the_signed_in_user() {
    let rows = std::thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(|| {
            let mut s = LakeSpaceSession::new();
            s.set_user("alice");
            let rt = tokio::runtime::Builder::new_current_thread()
                .build()
                .unwrap();
            rt.block_on(s.collect("select current_user() as u"))
                .unwrap()
        })
        .unwrap()
        .join()
        .unwrap();
    let col = rows[0].column(0);
    assert_eq!(
        col.as_any().downcast_ref::<StringArray>().unwrap().value(0),
        "alice"
    );
}

/// `DATE_ADD` is calendar arithmetic that clamps to the end of the month;
/// a sub-day unit on a `DATE` gives a `TIMESTAMP`.
#[test]
fn date_add() {
    assert_eq!(
        rows(
            "select date_add(month, 1, date '2024-01-31') as m, \
             date_add(year, -1, date '2024-02-29') as y, \
             date_add(day, 7, timestamp '2024-12-28 10:00:00') as d, \
             date_add(hour, 3, date '2024-01-01') as h"
        ),
        ["2024-02-29|2023-02-28|2025-01-04T10:00:00|2024-01-01T03:00:00"]
    );
    assert_eq!(
        types(
            "select date_add(hour, 3, date '2024-01-01') as h, date_add(day, 1, date '2024-01-01') as d"
        ),
        [
            DataType::Timestamp(TimeUnit::Microsecond, None),
            DataType::Date32
        ]
    );
    assert_eq!(
        rows("select date_add(day, null, date '2024-01-01') as n"),
        ["NULL"]
    );
    assert_eq!(
        fails("select date_add('day', 1, date '2024-01-01')"),
        ErrorCode::SyntaxError
    );
    assert_eq!(
        fails("select date_add(day, 1, 'x')"),
        ErrorCode::TypeMismatch
    );
}

/// `DATE_DIFF` counts unit boundaries crossed.
#[test]
fn date_diff() {
    assert_eq!(
        rows(
            "select date_diff(year, date '2024-12-31', date '2025-01-01') as y, \
             date_diff(month, timestamp '2024-01-31 23:00:00', date '2024-03-01') as m, \
             date_diff(day, date '2024-03-01', date '2024-02-28') as d, \
             date_diff(hour, timestamp '2024-01-01 10:59:00', timestamp '2024-01-01 11:00:00') as h"
        ),
        ["1|2|-2|1"]
    );
    assert_eq!(
        types("select date_diff(day, date '2024-01-01', date '2024-01-02') as d"),
        [DataType::Int64]
    );
}

/// `LAST_DAY`, `TIMESTAMP_FROM_PARTS` and `CONVERT_TIMEZONE`.
#[test]
fn last_day_parts_and_time_zones() {
    assert_eq!(
        rows(
            "select last_day(date '2024-02-10') as m, last_day(date '2024-02-10', quarter) as q, \
             last_day(timestamp '2024-02-10 08:00:00', week) as w"
        ),
        ["2024-02-29|2024-03-31|2024-02-11"]
    );
    assert_eq!(
        fails("select last_day(date '2024-02-10', hour)"),
        ErrorCode::SyntaxError
    );
    assert_eq!(
        rows("select timestamp_from_parts(2024, 2, 29, 13, 5, 9, 123456789) as t"),
        ["2024-02-29T13:05:09.123456"]
    );
    assert_eq!(
        fails("select timestamp_from_parts(2023, 2, 29, 0, 0, 0)"),
        ErrorCode::InvalidCast
    );
    assert_eq!(
        rows(
            "select convert_timezone('America/New_York', timestamptz '2024-07-01 12:00:00+00:00') as s, \
             convert_timezone('America/New_York', timestamp '2024-01-01 12:00:00') as w"
        ),
        ["2024-07-01T08:00:00|2024-01-01T07:00:00"]
    );
    assert_eq!(
        fails("select convert_timezone('Mars/Base', timestamp '2024-01-01 00:00:00')"),
        ErrorCode::InvalidCast
    );
}

/// `TO_DATE`, `TO_TIMESTAMP`, `TO_TIMESTAMPTZ` and their `TRY_` forms.
#[test]
fn text_to_dates_and_timestamps() {
    assert_eq!(
        rows(
            "select to_date('2024-03-05') as a, to_date('05/03/2024', '%d/%m/%Y') as b, \
             to_timestamp('2024-03-05 10:11:12') as c, \
             to_timestamp('05.03.2024 10:11', '%d.%m.%Y %H:%M') as d, \
             to_timestamptz('2024-03-05 10:00:00 +0200', '%Y-%m-%d %H:%M:%S %z') as e"
        ),
        ["2024-03-05|2024-03-05|2024-03-05T10:11:12|2024-03-05T10:11:00|2024-03-05T08:00:00Z"]
    );
    assert_eq!(
        rows(
            "select try_to_date('nope') as a, try_to_date('31/02/2024', '%d/%m/%Y') as b, \
             try_to_timestamp('2024-03-05', '%Y-%m-%d') as c"
        ),
        ["NULL|NULL|2024-03-05T00:00:00"]
    );
    let e = error("select to_date('31/02/2024', '%d/%m/%Y')");
    assert_eq!(e.code, ErrorCode::InvalidCast);
    assert!(!e.message.contains("31/02"), "{}", e.message);
    assert_eq!(fails("select to_date('nope')"), ErrorCode::InvalidCast);
}

/// `OBJECT_CONSTRUCT`, `OBJECT_KEYS`, `OBJECT_INSERT` and `OBJECT_DELETE`.
#[test]
fn object_functions() {
    assert_eq!(
        rows(
            "select to_json(object_construct('n', name, 's', salary, 'gone', null, \
             'j', parse_json('null'))) as o from emp where name = 'ana'"
        ),
        ["{\"j\":null,\"n\":\"ana\",\"s\":300}"]
    );
    assert_eq!(
        rows(
            "select object_keys(parse_json('{\"b\": 1, \"a\": {\"c\": 2}}')) as k, \
             object_keys(parse_json('[1]')) as n"
        ),
        ["[a, b]|NULL"]
    );
    assert_eq!(
        rows(
            "select to_json(object_insert(parse_json('{\"a\": 1}'), 'b', 2)) as i, \
             to_json(object_insert(parse_json('{\"a\": 1}'), 'a', 'x', true)) as u, \
             to_json(object_delete(parse_json('{\"a\": 1, \"b\": {\"c\": 2}, \"d\": 3}'), 'a', 'd')) as d"
        ),
        ["{\"a\":1,\"b\":2}|{\"a\":\"x\"}|{\"b\":{\"c\":2}}"]
    );
    assert_eq!(
        fails("select object_construct('a', 1, 'a', 2)"),
        ErrorCode::ConstraintViolation
    );
    let e = error("select object_insert(parse_json('{\"a\": 1}'), 'a', 2)");
    assert_eq!(e.code, ErrorCode::ConstraintViolation);
    assert!(e.hint.is_some());
    assert_eq!(
        fails("select object_delete(parse_json('[1]'), 'a')"),
        ErrorCode::TypeMismatch
    );
    assert_eq!(
        fails("select object_construct(1, 2)"),
        ErrorCode::TypeMismatch
    );
}

/// Ranger mask semantics: `MASK_SHAPE`, `MASK_HASH` and `MASK_YEAR`.
#[test]
fn mask_functions() {
    assert_eq!(
        rows(
            "select mask_shape('Ab-9 é') as s, mask_shape(null) as n, \
             mask_hash('abc') as h, mask_year(date '2024-07-19') as y, \
             mask_year(timestamp '2024-07-19 10:00:00') as t"
        ),
        [
            "Xx-0 é|NULL|ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad\
             |2024-01-01|2024-01-01T00:00:00"
        ]
    );
    // MASK_SHAPE keeps its argument's type, as StarRocks' Ranger MASK casts
    // back: a number masks to zero; text the type cannot read is NULL.
    assert_eq!(
        rows(
            "select mask_shape(80) as i, mask_shape(-5) as n, \
             mask_shape(cast(150.25 as decimal(10,2))) as d, \
             mask_shape(date '1990-05-17') as t, mask_shape(true) as b"
        ),
        ["0|0|0.00|NULL|NULL"]
    );
    assert_eq!(fails("select mask_year('2024')"), ErrorCode::TypeMismatch);
}

/// The masks keep the column's type, as the pinned StarRocks service
/// definition's transforms do: `MASK` casts its text back to `{type}`, and
/// `MASK_DATE_SHOW_YEAR` is `date_trunc('year', {col})`, a date for a date.
/// The D1.7 equivalence check compares which mask applies; these are its
/// output semantics.
#[test]
fn masks_keep_the_column_type() {
    let sql = |arguments: &str| {
        types(&format!(
            "select {}",
            arguments
                .split(';')
                .enumerate()
                .map(|(i, a)| format!("{a} as c{i}"))
                .collect::<Vec<_>>()
                .join(", ")
        ))
    };
    assert_eq!(
        sql(
            "mask_shape(cast(80 as int)); mask_shape(cast(80 as bigint)); \
             mask_shape(cast(1.5 as decimal(10,2))); mask_shape(date '1990-05-17'); \
             mask_shape('Ab')"
        ),
        sql(
            "cast(80 as int); cast(80 as bigint); cast(1.5 as decimal(10,2)); \
             date '1990-05-17'; 'Ab'"
        )
    );
    assert_eq!(
        sql("mask_year(date '2024-07-19'); mask_year(timestamp '2024-07-19 10:00:00')"),
        sql("date '2024-07-19'; timestamp '2024-07-19 10:00:00'")
    );
}

/// `PERCENTILE_DISC` returns an actual value of the group: the first whose
/// cumulative share reaches the fraction. NULLs are ignored.
#[test]
fn percentile_disc() {
    assert_eq!(
        sorted(
            "select dept, percentile_disc(0.5) within group (order by salary) as m, \
             percentile_disc(0) within group (order by salary) as lo, \
             percentile_disc(1) within group (order by salary desc) as d \
             from emp group by dept"
        ),
        ["eng|200|200|200", "ops|150|100|100"]
    );
    assert_eq!(
        rows("select percentile_disc(0.5) within group (order by x) as m from n"),
        ["1"]
    );
    assert_eq!(
        rows("select percentile_disc(0.5) within group (order by x) as m from n where x > 10"),
        ["NULL"]
    );
    assert_eq!(
        fails("select percentile_disc(1.5) within group (order by salary) from emp"),
        ErrorCode::InvalidProperty
    );
    assert_eq!(
        fails("select percentile_disc(0.5) from emp"),
        ErrorCode::SyntaxError
    );
}

/// `OBJECT_AGG` builds one object per group from its non-NULL pairs.
#[test]
fn object_agg() {
    assert_eq!(
        sorted("select dept, to_json(object_agg(name, salary)) as o from emp group by dept"),
        [
            "eng|{\"ana\":300,\"bo\":200}",
            "ops|{\"cy\":100,\"di\":250,\"ed\":150}"
        ]
    );
    assert_eq!(
        rows(
            "select to_json(object_agg(k, parse_json(v))) as o \
             from (values ('a', '[1]'), ('b', null), (null, '2')) as t(k, v)"
        ),
        ["{\"a\":[1]}"]
    );
    assert_eq!(
        fails("select object_agg(dept, salary) from emp"),
        ErrorCode::ConstraintViolation
    );
}

/// NSQL-LEX-007: non-reserved keywords work as column names in a query.
#[test]
fn nsql_lex_007_non_reserved_keywords_as_names() {
    assert_eq!(
        rows(
            "select stream, task, snapshot as stage from \
             (values (1, 2, 3)) as t(stream, task, snapshot) where stream = 1"
        ),
        ["1|2|3"]
    );
    assert_eq!(run("select 1 as policy, 2 as stage").0, ["policy", "stage"]);
}

/// NSQL-LEX-004: two quoted names equal after NFC normalization are the
/// same name, so they are duplicates where a name must be unique.
#[test]
fn nsql_lex_004_nfc_duplicate_names() {
    // "é" precomposed (U+00E9) and as e + combining acute (U+0065 U+0301).
    let (composed, decomposed) = ("\u{e9}", "e\u{301}");
    assert_ne!(composed, decomposed);
    assert_eq!(
        fails(&format!(
            "select 1 as \"{composed}\", 2 as \"{decomposed}\""
        )),
        ErrorCode::AmbiguousName
    );
    assert_eq!(
        fails(&format!(
            "select 1 from (values (1)) as \"{composed}\"(a), (values (2)) as \"{decomposed}\"(a)"
        )),
        ErrorCode::AmbiguousName
    );
    // Either spelling refers to the same column, which is named in NFC.
    let (names, values) = run(&format!(
        "select \"{decomposed}\" from (select 1 as \"{composed}\") as t"
    ));
    assert_eq!(names, [composed]);
    assert_eq!(values, ["1"]);
    // String literals are values, not names, and keep their code points.
    assert_eq!(rows(&format!("select length('{decomposed}')::int")), ["2"]);
}

/// Rows of `(id, v)` with `v` a VARIANT: an array, an empty array, an
/// object, a scalar and NULL.
const DOCS: &str = "(select 1 as id, parse_json('[10, 20]') as v \
     union all select 2, parse_json('[]') \
     union all select 3, parse_json('{\"b\": 2, \"a\": {\"c\": [1, {\"d\": 3}]}}') \
     union all select 4, parse_json('7') \
     union all select 5, parse_json(null)) as t";

/// NSQL-QRY-010: `LATERAL FLATTEN` over arrays, objects, nested paths and
/// `OUTER => TRUE`.
#[test]
fn nsql_qry_010_lateral_flatten() {
    let cols = "t.id, f.key, f.path, f.index, to_json(f.value), to_json(f.this)";
    // Arrays give one row per element with its index; objects one per key,
    // in key order. A scalar and NULL have no elements.
    assert_eq!(
        sorted(&format!(
            "select {cols} from {DOCS}, lateral flatten(input => t.v) f"
        )),
        [
            "1|NULL|[0]|0|10|[10,20]",
            "1|NULL|[1]|1|20|[10,20]",
            r#"3|a|a|NULL|{"c":[1,{"d":3}]}|{"a":{"c":[1,{"d":3}]},"b":2}"#,
            r#"3|b|b|NULL|2|{"a":{"c":[1,{"d":3}]},"b":2}"#,
        ]
    );
    // A nested path flattens the value there; paths start from it.
    assert_eq!(
        sorted(&format!(
            "select t.id, f.path, to_json(f.value) from {DOCS}, \
             lateral flatten(input => t.v, path => 'a.c') f"
        )),
        ["3|a.c[0]|1", r#"3|a.c[1]|{"d":3}"#]
    );
    // OUTER => TRUE keeps every input row: one row of NULLs where there is
    // nothing to expand, with `this` the value that was not expandable.
    assert_eq!(
        sorted(&format!(
            "select t.id, f.key, f.path, f.index, to_json(f.value), to_json(f.this) \
             from {DOCS}, lateral flatten(input => t.v, outer => true) f where t.id <> 1 and t.id <> 3"
        )),
        [
            "2|NULL|NULL|NULL|NULL|[]",
            "4|NULL|NULL|NULL|NULL|7",
            "5|NULL|NULL|NULL|NULL|NULL"
        ]
    );
    // RECURSIVE expands every level; MODE limits which containers expand.
    assert_eq!(
        sorted(&format!(
            "select f.path from {DOCS}, lateral flatten(input => t.v, recursive => true) f \
             where t.id = 3"
        )),
        ["a", "a.c", "a.c[0]", "a.c[1]", "a.c[1].d", "b"]
    );
    assert_eq!(
        sorted(&format!(
            "select f.path from {DOCS}, \
             lateral flatten(input => t.v, recursive => true, mode => object) f where t.id = 3"
        )),
        ["a", "a.c", "b"]
    );
    assert!(
        rows(&format!(
            "select f.path from {DOCS}, lateral flatten(input => t.v, mode => array) f where t.id = 3"
        ))
        .is_empty()
    );
    // `value` is a VARIANT: paths and casts work on it.
    assert_eq!(
        rows(&format!(
            "select f.value:c[1]:d::int from {DOCS}, lateral flatten(input => t.v) f \
             where f.key = 'a'"
        )),
        ["3"]
    );
    // `seq` tells the input rows apart; unqualified output names resolve.
    assert_eq!(
        rows(&format!(
            "select count(distinct seq)::int, count(*)::int from {DOCS}, \
             lateral flatten(input => t.v) where id in (1, 3)"
        )),
        ["2|4"]
    );
    // An ARRAY flattens like a variant array; flattens chain left to right.
    assert_eq!(
        sorted(
            "select a.index, b.index, to_json(b.value) from \
             table(flatten(input => array_construct(array_construct(1, 2), array_construct(3)))) a, \
             lateral flatten(input => a.value) b"
        ),
        ["0|0|1", "0|1|2", "1|0|3"]
    );
    // Errors.
    assert_eq!(
        fails("select flatten(input => parse_json('[1]'))"),
        ErrorCode::SyntaxError
    );
    assert_eq!(
        fails(&format!("select 1 from {DOCS}, flatten(input => t.v) f")),
        ErrorCode::SyntaxError
    );
    assert_eq!(
        fails(&format!(
            "select 1 from {DOCS}, lateral flatten(input => t.id) f"
        )),
        ErrorCode::TypeMismatch
    );
    assert_eq!(
        fails(&format!(
            "select 1 from {DOCS}, lateral flatten(input => t.v, path => 'a..b') f"
        )),
        ErrorCode::InvalidProperty
    );
    assert_eq!(
        fails(&format!(
            "select 1 from {DOCS}, lateral flatten(input => t.v, colour => true) f"
        )),
        ErrorCode::SyntaxError
    );
}

/// NSQL-QRY-011: `TABLE(FLATTEN(...))` returns the same rows as the lateral
/// form, and over a constant needs no other relation.
#[test]
fn nsql_qry_011_table_flatten() {
    let cols = "t.id, f.seq is not null, f.key, f.path, f.index, to_json(f.value), to_json(f.this)";
    for args in [
        "input => t.v",
        "input => t.v, outer => true",
        "input => t.v, recursive => true",
    ] {
        assert_eq!(
            sorted(&format!(
                "select {cols} from {DOCS}, table(flatten({args})) f"
            )),
            sorted(&format!(
                "select {cols} from {DOCS}, lateral flatten({args}) f"
            )),
            "{args}"
        );
    }
    assert_eq!(
        run(
            "select index, to_json(value) from table(flatten(input => parse_json('[\"x\", \"y\"]')))"
        ),
        (
            vec!["index".to_owned(), "to_json(flatten.value)".to_owned()],
            vec![r#"0|"x""#.to_owned(), r#"1|"y""#.to_owned()]
        )
    );
}

/// NSQL-FN-007: a call that matches a signature only through a cast from one
/// type family to another is rejected, not resolved by a hidden cast.
#[test]
fn nsql_fn_007_no_overload_by_hidden_cast() {
    for sql in [
        "select round('1.5')",
        "select abs('3')",
        "select upper(salary) from emp",
        "select lpad(salary, 5, '0') from emp",
        "select sum(name) from emp",
        "select ln('2')",
    ] {
        assert_eq!(fails(sql), ErrorCode::TypeMismatch, "{sql}");
    }
    // Widening inside a family stays implicit, and an explicit cast picks
    // the overload.
    assert_eq!(
        rows(
            "select round(salary)::int, round(1.25::double, 1)::varchar, upper(name) \
              from emp where name = 'ana'"
        ),
        ["300|1.3|ANA"]
    );
    assert_eq!(rows("select round('1.5'::decimal(2,1))::varchar"), ["2"]);
    assert_eq!(rows("select greatest(1, 2.5)::varchar"), ["2.5"]);
}

/// NSQL-FN-001: every canonical function of ADR-002 §4 resolves in a
/// session: a call may fail on its arguments, never on its name.
#[test]
fn nsql_fn_001_every_canonical_function_resolves() {
    use lakespace_sql::functions::{FUNCTIONS, Kind};
    let unresolved_name = |e: &lakespace_sql::error::LakeSpaceError| {
        e.code == ErrorCode::ObjectNotFound
            || e.message.contains("does not exist")
            || e.message.contains("not available")
    };
    // The check catches a name that does not resolve.
    assert!(unresolved_name(
        &execute("select frobnicate()").unwrap_err()
    ));
    let mut unresolved = Vec::new();
    for f in FUNCTIONS {
        let name = f.name.to_lowercase();
        let sql = match f.kind {
            Kind::Scalar => format!("select {name}()"),
            Kind::Aggregate => format!("select {name}() from emp"),
            Kind::Window => format!("select {name}() over (order by salary) from emp"),
            // FLATTEN is planned in FROM (NSQL-QRY-010).
            Kind::Table => continue,
        };
        if let Err(e) = execute(&sql)
            && unresolved_name(&e)
        {
            unresolved.push(format!("{name}: {}", e.message));
        }
    }
    assert!(unresolved.is_empty(), "{unresolved:#?}");
}

/// NSQL-EXPR-002: for every castable pair, a value that does not convert is
/// `NULL` under `TRY_CAST` and fails under `CAST`; a value that converts is
/// the same under both.
#[test]
fn nsql_expr_002_try_cast_matrix() {
    let failing = [
        ("'x'", "SMALLINT"),
        ("'x'", "INT"),
        ("'x'", "BIGINT"),
        ("'x'", "DECIMAL(10,2)"),
        ("'x'", "REAL"),
        ("'x'", "DOUBLE"),
        ("'x'", "BOOLEAN"),
        ("'x'", "DATE"),
        ("'x'", "TIME"),
        ("'x'", "TIMESTAMP"),
        ("'x'", "TIMESTAMPTZ"),
        ("'x'", "UUID"),
        ("'2024-02-30'", "DATE"),
        ("'99999999999'", "INT"),
        ("99999999999", "INT"),
        ("70000", "SMALLINT"),
        ("123.456", "DECIMAL(4,2)"),
        ("1e30", "BIGINT"),
        ("parse_json('\"x\"')", "INT"),
        ("parse_json('[1]')", "DATE"),
    ];
    for (value, to) in failing {
        assert_eq!(
            rows(&format!("select try_cast({value} as {to}) as v")),
            ["NULL"],
            "try_cast({value} as {to})"
        );
        let code = fails(&format!("select cast({value} as {to}) as v"));
        assert!(
            matches!(code, ErrorCode::InvalidCast | ErrorCode::NumericOutOfRange),
            "cast({value} as {to}): {code:?}"
        );
    }
    let converting = [
        ("'12'", "INT", "12"),
        ("'1.25'", "DECIMAL(10,2)", "1.25"),
        ("'true'", "BOOLEAN", "true"),
        ("'2024-02-29'", "DATE", "2024-02-29"),
        ("'10:11:12'", "TIME", "10:11:12"),
        ("'2024-02-29 10:11:12'", "TIMESTAMP", "2024-02-29T10:11:12"),
        ("12", "VARCHAR", "12"),
        ("parse_json('7')", "INT", "7"),
        (
            "cast('{A1A2A3A4-B1B2-C1C2-D1D2-D3D4D5D6D7D8}' as UUID)",
            "VARCHAR",
            "a1a2a3a4-b1b2-c1c2-d1d2-d3d4d5d6d7d8",
        ),
    ];
    for (value, to, want) in converting {
        for f in ["cast", "try_cast"] {
            assert_eq!(
                rows(&format!("select {f}({value} as {to}) as v")),
                [want],
                "{f}({value} as {to})"
            );
        }
    }
}

/// NSQL-QRY-012: `SAMPLE (n ROWS)` returns `n` rows (all, when there are
/// fewer); with `SEED` the sample repeats on the same data.
#[test]
fn nsql_qry_012_sample() {
    for (n, want) in [(0, "0"), (3, "3"), (5, "5"), (10, "5")] {
        assert_eq!(
            rows(&format!("select count(*) as c from emp sample ({n} rows)")),
            [want],
            "{n} rows"
        );
    }
    assert_eq!(
        rows("select count(*) as c from emp sample (100 percent)"),
        ["5"]
    );
    assert_eq!(
        rows("select count(*) as c from emp sample (0 percent)"),
        ["0"]
    );
    let seeded = |seed: i64| {
        sorted(&format!(
            "select e.name from emp sample (2 rows) seed ({seed}) as e"
        ))
    };
    for seed in [1, 7, 42] {
        let first = seeded(seed);
        assert_eq!(first.len(), 2);
        assert_eq!(seeded(seed), first, "seed {seed}");
    }
    let distinct: std::collections::BTreeSet<_> = (0..20).map(seeded).collect();
    assert!(distinct.len() > 1, "every seed chose the same rows");
    let percent = |seed: i64| {
        sorted(&format!(
            "select name from emp sample (50 percent) seed ({seed})"
        ))
    };
    assert_eq!(percent(3), percent(3));
    // The sample applies to its own table only.
    assert_eq!(
        rows(
            "select count(*) as c from emp sample (1 rows) seed (5) \
             join emp as all_emp on emp.dept = all_emp.dept"
        )
        .len(),
        1
    );
}

/// NSQL-QRY-017: `PIVOT` with a value list, `ANY [ORDER BY]` and a
/// subquery; `UNPIVOT [INCLUDE NULLS]`. Expected results are computed by
/// hand from `sales` and `wide`.
#[test]
fn nsql_qry_017_pivot_and_unpivot() {
    // A value list: the other columns group, a value without an alias is
    // named by its SQL text, NULL where no row matches.
    let (names, r) = run(
        "select * from sales pivot (sum(amount) for quarter in ('Q1', 'Q2' as second)) \
         order by emp",
    );
    assert_eq!(names, ["emp", "'Q1'", "second"]);
    assert_eq!(r, ["a|15|7", "b|3|NULL", "c|NULL|NULL"]);
    // ANY: every non-NULL value, ascending.
    let (names, r) =
        run("select * from sales pivot (sum(amount) for quarter in (any)) order by emp");
    assert_eq!(names, ["emp", "'Q1'", "'Q2'", "'Q3'"]);
    assert_eq!(r, ["a|15|7|NULL", "b|3|NULL|4", "c|NULL|NULL|NULL"]);
    let (names, _) =
        run("select * from sales pivot (sum(amount) for quarter in (any order by quarter desc))");
    assert_eq!(names, ["emp", "'Q3'", "'Q2'", "'Q1'"]);
    // A subquery, in its own order, without NULLs or duplicates.
    let (names, r) = run("select * from sales pivot (sum(amount) for quarter in \
         (select quarter from sales where amount > 4 order by quarter desc)) order by emp");
    assert_eq!(names, ["emp", "'Q2'", "'Q1'"]);
    assert_eq!(r, ["a|7|15", "b|NULL|3", "c|NULL|NULL"]);
    // COUNT(*), a table alias with column names, and a CTE read by ANY.
    let (names, r) = run("with s as (select emp, quarter from sales) \
         select p.who, q1, q2 from s pivot (count(*) for quarter in ('Q1', 'Q2')) \
         as p (who, q1, q2) order by p.who");
    assert_eq!(names, ["who", "q1", "q2"]);
    assert_eq!(r, ["a|2|1", "b|1|0", "c|0|0"]);
    assert_eq!(
        rows(
            "with s as (select quarter, amount from sales) \
             select * from s pivot (max(amount) for quarter in (any))"
        ),
        ["10|7|4"]
    );
    // Numeric values name their columns by their text.
    let (names, r) = run(
        "select * from (select emp, amount, case when quarter = 'Q1' then 1 else 2 end as qn \
         from sales) pivot (max(amount) for qn in (1, 2)) order by emp",
    );
    assert_eq!(names, ["emp", "1", "2"]);
    assert_eq!(r, ["a|10|7", "b|3|4", "c|NULL|6"]);

    // UNPIVOT drops NULL values unless INCLUDE NULLS; the values take one
    // common type; names are the column names or their aliases.
    let (names, r) = run("select * from wide unpivot (val for col in (a, b, c)) order by id, col");
    assert_eq!(names, ["id", "col", "val"]);
    assert_eq!(r, ["1|a|10", "1|c|30", "2|c|5"]);
    assert_eq!(
        types("select * from wide unpivot (val for col in (a, b, c))"),
        [DataType::Int32, DataType::Utf8, DataType::Int64]
    );
    assert_eq!(
        rows(
            "select * from wide unpivot include nulls (val for col in (a as first, b, c)) \
             order by id, col"
        ),
        [
            "1|b|NULL",
            "1|c|30",
            "1|first|10",
            "2|b|NULL",
            "2|c|5",
            "2|first|NULL"
        ]
    );
    // One into the other: unpivot, then pivot back.
    assert_eq!(
        rows(
            "select * from wide unpivot (val for col in (a, b, c)) \
             pivot (sum(val) for col in ('a', 'c')) order by id"
        ),
        ["1|10|30", "2|NULL|5"]
    );

    // Errors: an unknown column, and two output columns with one name.
    assert_eq!(
        fails("select * from wide unpivot (val for col in (a, nope))"),
        ErrorCode::ColumnNotFound
    );
    assert_eq!(
        fails("select * from sales pivot (sum(amount) for nope in ('Q1'))"),
        ErrorCode::ColumnNotFound
    );
    assert_eq!(
        fails("select * from sales pivot (sum(amount) for quarter in ('Q1' as emp))"),
        ErrorCode::AmbiguousName
    );
    assert_eq!(
        fails("select * from wide unpivot (id for col in (a, b))"),
        ErrorCode::AmbiguousName
    );
}
