//! Planner conformance: Nova queries run through DataFusion with the Nova
//! planner hooks and return the expected rows (ADR-002 §6.3).

use std::sync::Arc;

use arrow::array::{ArrayRef, Int32Array, RecordBatch, StringArray};
use arrow::datatypes::{DataType, Field, Schema};
use arrow::util::display::{ArrayFormatter, FormatOptions};
use datafusion::datasource::MemTable;
use nova_sql::ErrorCode;
use nova_sql::plan::NovaSession;

/// A session with `emp(dept, name, salary)` and `n(x)` in `nova.public`.
fn session() -> NovaSession {
    let s = NovaSession::new();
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
    s
}

fn register(s: &NovaSession, name: &str, schema: Arc<Schema>, cols: Vec<ArrayRef>) {
    let batch = RecordBatch::try_new(schema.clone(), cols).unwrap();
    let table = MemTable::try_new(schema, vec![vec![batch]]).unwrap();
    s.context().register_table(name, Arc::new(table)).unwrap();
}

/// Runs a query to completion. Unoptimized DataFusion builds need more stack
/// than a test thread has, so the query runs on its own thread.
fn execute(sql: &str) -> nova_sql::error::Result<Vec<RecordBatch>> {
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
        fails("select nova$variant_get(parse_json('{}'), 'a')"),
        ErrorCode::SyntaxError
    );
}

#[test]
fn nova_types_plan_to_their_arrow_types() {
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
