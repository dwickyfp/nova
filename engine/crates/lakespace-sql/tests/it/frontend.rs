//! Conformance cases for the parser and the admission validator, keyed by
//! the ADR-002 IDs. A case is claimed `pass` in `conformance/registry.tsv`
//! when the frontend is the whole case, and `frontend` when binding,
//! planning or execution still owes its half.

use crate::support;

use lakespace_sql::ast::{Scope, Show, Statement};
use lakespace_sql::features::Phase;
use lakespace_sql::{
    ErrorCode, LakeSpaceError, ParsedStatement, Position, ValidationContext, parse, validate,
};

fn run(
    sql: &str,
    release: Phase,
    in_transaction: bool,
) -> Result<Vec<ParsedStatement>, LakeSpaceError> {
    let ctx = ValidationContext {
        release,
        in_transaction,
    };
    let stmts = parse(sql)?;
    for s in &stmts {
        validate(s, &ctx)?;
    }
    Ok(stmts)
}

/// Admitted under the v1.x release.
#[track_caller]
fn ok(sql: &str) -> Vec<ParsedStatement> {
    run(sql, Phase::V1x, false).unwrap_or_else(|e| panic!("{sql}\n  rejected: {e}"))
}

#[track_caller]
fn err(sql: &str) -> LakeSpaceError {
    match run(sql, Phase::V1x, false) {
        Ok(_) => panic!("{sql}\n  was admitted"),
        Err(e) => e,
    }
}

#[track_caller]
fn rejects(sql: &str, code: ErrorCode) -> LakeSpaceError {
    let e = err(sql);
    assert_eq!(e.code, code, "{sql}\n  {e}");
    assert!(e.position.is_some(), "{sql}: no position\n  {e}");
    e
}

#[track_caller]
fn rejects_with_hint(sql: &str, code: ErrorCode, hint: &str) -> LakeSpaceError {
    let e = rejects(sql, code);
    let h = e.hint.clone().unwrap_or_default();
    assert!(h.contains(hint), "{sql}\n  hint {h:?} lacks {hint:?}");
    e
}

#[track_caller]
fn at(e: &LakeSpaceError, line: u64, column: u64) {
    assert_eq!(e.position, Some(Position::new(line, column)), "{e}");
}

fn sql_of(sql: &str) -> String {
    ok(sql)
        .iter()
        .map(|s| s.to_sql())
        .collect::<Vec<_>>()
        .join("; ")
}

// ---------------------------------------------------------------------------
// LEX and NAME

/// NSQL-LEX-001 (frontend half): unquoted names fold to lowercase in DDL.
/// Query names are folded by the binder.
#[test]
fn nsql_lex_001_unquoted_names_fold() {
    for sql in [
        "CREATE TABLE Orders (a INT)",
        "create table ORDERS (A int)",
        "create table orders (a INT)",
    ] {
        assert_eq!(sql_of(sql), "CREATE TABLE orders (a INT)");
    }
}

/// NSQL-LEX-002 (frontend half): a quoted name keeps its case and quotes.
#[test]
fn nsql_lex_002_quoted_names_keep_case() {
    assert_eq!(
        sql_of("create table \"Orders\" (\"A\" int)"),
        "CREATE TABLE \"Orders\" (\"A\" INT)"
    );
    assert_ne!(
        sql_of("create table \"Orders\" (a int)"),
        sql_of("create table orders (a int)")
    );
}

/// NSQL-LEX-003: `''` is one quote and a backslash is a literal character.
#[test]
fn nsql_lex_003_string_literals() {
    use sqlparser::ast::{Expr, SelectItem, SetExpr, Value};
    let stmts = ok(r"select 'it''s', 'a\nb'");
    let Statement::Query(q) = &stmts[0].statement else {
        panic!()
    };
    let SetExpr::Select(s) = q.body.as_ref() else {
        panic!()
    };
    let values: Vec<String> = s
        .projection
        .iter()
        .map(|i| match i {
            SelectItem::UnnamedExpr(Expr::Value(v)) => match &v.value {
                Value::SingleQuotedString(s) => s.clone(),
                other => panic!("{other:?}"),
            },
            other => panic!("{other:?}"),
        })
        .collect();
    assert_eq!(values, ["it's", r"a\nb"]);
}

/// NSQL-LEX-005: unterminated constructs report where they start.
#[test]
fn nsql_lex_005_unterminated_reports_start() {
    let e = rejects("select 'abc", ErrorCode::SyntaxError);
    at(&e, 1, 8);
    assert!(e.message.contains("string"), "{e}");
    let e = rejects("select \"abc from t", ErrorCode::SyntaxError);
    at(&e, 1, 8);
    assert!(e.message.contains("quoted identifier"), "{e}");
    let e = rejects("select 1 /* open", ErrorCode::SyntaxError);
    at(&e, 1, 10);
    let e = rejects(
        "select /* closed */ 1\n -- /* in a line comment\n  /* open",
        ErrorCode::SyntaxError,
    );
    at(&e, 3, 3);
    assert!(e.message.contains("block comment"), "{e}");
}

/// NSQL-LEX-006: user names starting with `lakespace$` are reserved.
#[test]
fn nsql_lex_006_lakespace_prefix_is_reserved() {
    rejects("create table t (lakespace$x int)", ErrorCode::SyntaxError);
    rejects(
        "alter table t add column lakespace$x int",
        ErrorCode::SyntaxError,
    );
    rejects("select 1 as lakespace$x", ErrorCode::SyntaxError);
    rejects("select lakespace$type$0 from t", ErrorCode::SyntaxError);
    // Reading a system column is allowed.
    ok("select lakespace$is_update from s");
}

/// NSQL-LEX-007 (frontend half): non-reserved keywords are column names.
#[test]
fn nsql_lex_007_non_reserved_keywords_as_names() {
    ok("create table t (stream int, task int, snapshot int, policy int, stage int)");
    ok("select stream, task, snapshot from t where policy = 1");
}

/// NSQL-LEX-008 (frontend half): `?` and `$1` are parameters; the SQL text
/// keeps the placeholder, never a value.
#[test]
fn nsql_lex_008_parameters() {
    assert_eq!(
        sql_of("select a from t where b = ? and c = $1"),
        "SELECT a FROM t WHERE b = ? AND c = $1"
    );
}

/// NSQL-NAME-005 (frontend half): `IDENTIFIER(:p)` is a bound name; a
/// string argument is rejected. Binding the parameter is the binder's half.
#[test]
fn nsql_name_005_identifier_binds_a_parameter() {
    ok("select * from identifier(:t)");
    ok("drop table identifier(:t)");
    rejects_with_hint(
        "select * from identifier('t')",
        ErrorCode::SyntaxError,
        "IDENTIFIER(:name)",
    );
    rejects_with_hint(
        "drop table identifier('t')",
        ErrorCode::SyntaxError,
        "IDENTIFIER(:name)",
    );
}

/// NSQL-NAME-006: a string in a name position is a syntax error with a hint.
#[test]
fn nsql_name_006_string_in_name_position() {
    let e = rejects_with_hint(
        "create task t2 after 't1' as select 1",
        ErrorCode::SyntaxError,
        "write t1 without quotes",
    );
    at(&e, 1, 22);
    rejects_with_hint(
        "drop table 'my table'",
        ErrorCode::SyntaxError,
        "double quotes",
    );
}

// ---------------------------------------------------------------------------
// DDL

/// NSQL-DDL-004: `OR REPLACE` with `IF NOT EXISTS`.
#[test]
fn nsql_ddl_004_or_replace_with_if_not_exists() {
    rejects(
        "create or replace table if not exists t (a int)",
        ErrorCode::PropertyConflict,
    );
}

/// NSQL-DDL-006: unknown and repeated properties.
#[test]
fn nsql_ddl_006_unknown_and_repeated_properties() {
    rejects("alter table t set foo = 1", ErrorCode::InvalidProperty);
    rejects("create table t (a int) foo = 1", ErrorCode::InvalidProperty);
    let e = rejects(
        "alter table t set comment = 'a' comment = 'b'",
        ErrorCode::PropertyConflict,
    );
    at(&e, 1, 33);
}

/// NSQL-DDL-011 (frontend half): each Iceberg partition transform parses.
#[test]
fn nsql_ddl_011_partition_transforms() {
    assert_eq!(
        sql_of(
            "create table t (a int, b varchar, ts timestamptz) partition by (a, year(ts), month(ts), day(ts), hour(ts), bucket(16, a), truncate(4, b))"
        ),
        "CREATE TABLE t (a INT, b VARCHAR, ts TIMESTAMPTZ) PARTITION BY (a, YEAR(ts), MONTH(ts), DAY(ts), HOUR(ts), BUCKET(16, a), TRUNCATE(4, b))"
    );
    rejects_with_hint(
        "create table t (a date) partition by (week(a))",
        ErrorCode::SyntaxError,
        "BUCKET",
    );
}

/// NSQL-DDL-016: `CLONE` is reserved and points to CTAS.
#[test]
fn nsql_ddl_016_clone_is_rejected() {
    for sql in [
        "create table t2 clone t",
        "create schema s2 clone s",
        "create database d2 clone d",
    ] {
        let e = rejects_with_hint(
            sql,
            ErrorCode::FeatureUnsupported,
            "CREATE TABLE ... AS SELECT",
        );
        assert_eq!(e.feature_id.as_deref(), Some("ddl.clone"));
    }
}

/// NSQL-DDL-017: `CREATE OR ALTER` is rejected, never run as `CREATE`.
#[test]
fn nsql_ddl_017_create_or_alter_is_rejected() {
    let e = rejects(
        "create or alter table t (a int)",
        ErrorCode::FeatureUnsupported,
    );
    assert_eq!(e.feature_id.as_deref(), Some("ddl.create_or_alter"));
}

/// NSQL-DDL-018: `COMMENT ON` is a syntax error with a hint.
#[test]
fn nsql_ddl_018_comment_on() {
    rejects_with_hint(
        "comment on table t is 'x'",
        ErrorCode::SyntaxError,
        "SET COMMENT =",
    );
}

// ---------------------------------------------------------------------------
// SHOW, DESCRIBE, USE and session

/// NSQL-SHOW-006: `DESC` is a synonym.
#[test]
fn nsql_show_006_desc_is_a_synonym() {
    rejects_with_hint("desc table t", ErrorCode::SynonymNotAllowed, "DESCRIBE");
    ok("describe table t");
}

/// NSQL-SESS-002: one active role.
#[test]
fn nsql_sess_002_secondary_roles() {
    rejects_with_hint(
        "use secondary roles all",
        ErrorCode::SyntaxError,
        "USE ROLE",
    );
    ok("use role analyst");
}

/// NSQL-SESS-004: an unknown session parameter.
#[test]
fn nsql_sess_004_unknown_session_parameter() {
    rejects("alter session set foo = 1", ErrorCode::InvalidProperty);
    ok("alter session set timezone = 'UTC'");
}

/// NSQL-SESS-006 (frontend half): `EXPLAIN ANALYZE` runs queries only.
/// Policy redaction is the planner's half.
#[test]
fn nsql_sess_006_explain_analyze_on_dml() {
    for sql in [
        "explain analyze delete from t",
        "explain analyze insert into t select 1",
        "explain analyze create table t (a int)",
    ] {
        rejects(sql, ErrorCode::FeatureUnsupported);
    }
    ok("explain analyze select 1");
    ok("explain delete from t");
}

// ---------------------------------------------------------------------------
// QRY

/// NSQL-QRY-001, NSQL-QRY-002, NSQL-QRY-003, NSQL-QRY-005, NSQL-QRY-006
/// (frontend half): the forms are admitted. Their results are the planner's
/// half.
#[test]
fn nsql_qry_query_forms_are_admitted() {
    ok("select a, b from t qualify row_number() over (partition by a order by b) = 1");
    ok("select a, sum(b) from t group by all");
    ok("select * exclude (a, b) from t");
    ok("select * replace (a + 1 as a) from t");
    ok("select * rename (a as x) from t");
    ok("select * ilike 'a%' from t");
    ok("select * ilike 'a%' replace (a + 1 as a) rename (a as x) from t");
    ok("select a from t union all by name select a from s");
    ok("select a, b, sum(c) from t group by rollup (a, b)");
    ok("select a, b, sum(c) from t group by cube (a, b)");
    ok("select a, b, sum(c) from t group by grouping sets ((a), (b), ())");
}

/// NSQL-QRY-004: `* ILIKE ... EXCLUDE` is a syntax error.
#[test]
fn nsql_qry_004_ilike_with_exclude() {
    rejects(
        "select * ilike 'a%' exclude a from t",
        ErrorCode::SyntaxError,
    );
}

/// NSQL-QRY-007: a self-referencing CTE without `RECURSIVE`.
#[test]
fn nsql_qry_007_self_reference_needs_recursive() {
    let e = rejects_with_hint(
        "with x as (select * from x) select * from x",
        ErrorCode::SyntaxError,
        "add RECURSIVE",
    );
    at(&e, 1, 26);
    for sql in [
        r#"with "Orders" as (select * from "Orders") select * from "Orders""#,
        r#"with "orders" as (select * from ORDERS) select * from orders"#,
    ] {
        rejects_with_hint(sql, ErrorCode::SyntaxError, "add RECURSIVE");
    }
    ok(
        "with recursive x as (select 1 as n union all select n + 1 from x where n < 3) select n from x",
    );
    ok("with x as (select 1 as a), y as (select a from x) select a from y");
}

/// NSQL-QRY-009: other dialects' forms are rejected with hints.
#[test]
fn nsql_qry_009_foreign_forms() {
    rejects_with_hint("select top 1 a from t", ErrorCode::SyntaxError, "LIMIT");
    rejects_with_hint(
        "select a from t minus select a from s",
        ErrorCode::SynonymNotAllowed,
        "EXCEPT",
    );
    rejects_with_hint(
        "select a from t fetch first 1 rows only",
        ErrorCode::SyntaxError,
        "LIMIT",
    );
    rejects_with_hint(
        "select a from t connect by prior a = b",
        ErrorCode::SyntaxError,
        "WITH RECURSIVE",
    );
    rejects_with_hint(
        "select a from t natural join s",
        ErrorCode::SyntaxError,
        "USING",
    );
}

/// NSQL-QRY-013: `TABLESAMPLE` is a synonym of `SAMPLE`.
#[test]
fn nsql_qry_013_tablesample() {
    rejects_with_hint(
        "select * from t tablesample (10)",
        ErrorCode::SynonymNotAllowed,
        "SAMPLE",
    );
}

/// NSQL-QRY-015: table functions take named arguments.
#[test]
fn nsql_qry_015_positional_table_function_arguments() {
    rejects_with_hint(
        "select * from table(flatten(t.v))",
        ErrorCode::SyntaxError,
        "INPUT =>",
    );
    rejects_with_hint(
        "select * from t, lateral flatten(t.v)",
        ErrorCode::SyntaxError,
        "INPUT =>",
    );
    ok("select * from table(flatten(input => t.v))");
    ok("select f.value from t, lateral flatten(input => t.v, outer => true) f");
}

/// NSQL-QRY-017 (frontend): the PIVOT and UNPIVOT forms of query.md §2.4
/// validate; the forms outside it are syntax errors.
#[test]
fn nsql_qry_017_pivot_forms() {
    ok("select * from t pivot (sum(a) for b in (1, 2 as two)) as p");
    ok("select * from t pivot (count(*) for b in (any))");
    ok("select * from t pivot (max(a) for b in (any order by b desc))");
    ok("select * from t pivot (avg(a) for b in (select b from s))");
    ok("select * from t unpivot (v for k in (c, d as dd)) u");
    ok("select * from t unpivot include nulls (v for k in (c, d))");
    ok("select * from t unpivot exclude nulls (v for k in (c, d))");
    for sql in [
        "select * from t pivot (sum(a), max(a) for b in (1))",
        "select * from t pivot (a + 1 for b in (1))",
        "select * from t pivot (sum(a) for (b, c) in ((1, 2)))",
        "select * from t pivot (sum(a) for b in (1) default on null (0))",
        "select * from t unpivot (v for k in (c + 1))",
    ] {
        rejects(sql, ErrorCode::SyntaxError);
    }
}

// ---------------------------------------------------------------------------
// EXPR and TYPE

/// NSQL-EXPR-008: `!=` and chained comparisons.
#[test]
fn nsql_expr_008_not_equal_and_chained_comparisons() {
    let e = rejects_with_hint("select 1 != 2", ErrorCode::SynonymNotAllowed, "<>");
    at(&e, 1, 10);
    rejects("select a < b < c from t", ErrorCode::SyntaxError);
    rejects("select a = b = c from t", ErrorCode::SyntaxError);
    ok("select (a < b) = c from t");
    ok("select a <> b from t");
}

/// NSQL-TYPE-004: `DECIMAL` needs precision and scale.
#[test]
fn nsql_type_004_decimal_without_precision() {
    rejects_with_hint(
        "create table t (a decimal)",
        ErrorCode::SyntaxError,
        "DECIMAL(p,s)",
    );
    rejects_with_hint(
        "select a::decimal from t",
        ErrorCode::SyntaxError,
        "DECIMAL(p,s)",
    );
    ok("create table t (a decimal(18,2))");
}

/// NSQL-TYPE-012: every rejected type spelling in ADR-002 §3, in DDL and in
/// casts, returns `LAKESPACE_SYNONYM_NOT_ALLOWED` with the canonical name.
#[test]
fn nsql_type_012_rejected_type_spellings() {
    let adr = support::read_doc("ADR-002-lakespace-sql-dialect.md");
    let start = adr
        .find("Rejected type spellings")
        .expect("ADR-002 §3 table");
    let rows = support::table_rows(&adr[start..], |c| c.starts_with('`'));
    let mut checked = 0;
    for row in rows.iter().take_while(|r| r.len() == 2) {
        let canonical: Vec<String> = row[1]
            .split('`')
            .skip(1)
            .step_by(2)
            .map(|c| c.split('(').next().unwrap_or_default().to_owned())
            .collect();
        for written in row[0].split(", ").map(|w| w.trim()) {
            // `DECIMAL` without `(p,s)` is NSQL-TYPE-004; untyped `ARRAY` is
            // checked below.
            let Some(name) = written.strip_prefix('`').and_then(|w| w.strip_suffix('`')) else {
                continue;
            };
            if name.contains('`') || name == "DECIMAL" {
                continue;
            }
            for sql in [
                format!("create table t (a {name})"),
                format!("select a::{name} from t"),
            ] {
                let e = rejects(&sql, ErrorCode::SynonymNotAllowed);
                let hint = e.hint.unwrap_or_default();
                assert!(
                    canonical.iter().any(|c| hint.contains(c.as_str())),
                    "{sql}: hint {hint:?} names none of {canonical:?}"
                );
            }
            checked += 1;
        }
    }
    assert!(
        checked >= 30,
        "only {checked} spellings found in ADR-002 §3"
    );
    rejects_with_hint(
        "create table t (a array)",
        ErrorCode::SynonymNotAllowed,
        "ARRAY(T)",
    );
}

// ---------------------------------------------------------------------------
// DML and TXN

/// NSQL-DML-002 (frontend half): `INSERT ... BY NAME` parses into the LakeSpace
/// AST. Matching columns by name is the planner's half.
#[test]
fn nsql_dml_002_insert_by_name() {
    let s = ok("insert into db.s.t by name select 1 as a");
    assert!(matches!(
        s[0].statement,
        Statement::InsertByName {
            overwrite: false,
            ..
        }
    ));
    let s = ok("insert overwrite into t by name select 1 as a");
    assert!(matches!(
        s[0].statement,
        Statement::InsertByName {
            overwrite: true,
            ..
        }
    ));
}

/// NSQL-DML-011: multi-table insert is reserved.
#[test]
fn nsql_dml_011_multi_table_insert() {
    for sql in [
        "insert all into t select 1",
        "insert first when a > 1 then into t select 1 as a",
    ] {
        let e = rejects(sql, ErrorCode::FeatureUnsupported);
        assert_eq!(e.feature_id.as_deref(), Some("dml.insert_multi_table"));
    }
}

/// NSQL-DML-012: `TRUNCATE` is rejected with a hint.
#[test]
fn nsql_dml_012_truncate() {
    rejects_with_hint("truncate table t", ErrorCode::SyntaxError, "DELETE FROM");
}

/// NSQL-TXN-003 (frontend half): DDL in an open transaction is
/// `LAKESPACE_DDL_IN_TRANSACTION`. Aborting the transaction is the session's half.
#[test]
fn nsql_txn_003_ddl_in_transaction() {
    for sql in [
        "create table t (a int)",
        "drop table t",
        "grant select on table t to role r",
        "alter session set timezone = 'UTC'",
        "begin",
    ] {
        let e = run(sql, Phase::V1x, true).expect_err(sql);
        assert_eq!(e.code, ErrorCode::DdlInTransaction, "{sql}");
    }
    for sql in [
        "select 1",
        "insert into t values (1)",
        "update t set a = 1",
        "delete from t",
        "commit",
        "rollback",
    ] {
        run(sql, Phase::V1x, true).unwrap_or_else(|e| panic!("{sql}: {e}"));
    }
}

/// NSQL-TXN-009: other transaction spellings.
#[test]
fn nsql_txn_009_transaction_synonyms() {
    for (sql, hint) in [
        ("start transaction", "BEGIN"),
        ("begin work", "BEGIN"),
        ("begin transaction", "BEGIN"),
        ("end", "COMMIT"),
        ("commit work", "COMMIT"),
    ] {
        rejects_with_hint(sql, ErrorCode::SynonymNotAllowed, hint);
    }
    assert_eq!(
        sql_of("begin; insert into t values (1); commit"),
        "BEGIN; INSERT INTO t VALUES (1); COMMIT"
    );
}

// ---------------------------------------------------------------------------
// Pipelines

/// NSQL-STG-008: `FILE_FORMAT =` is a synonym.
#[test]
fn nsql_stg_008_file_format_synonym() {
    rejects_with_hint(
        "copy into t from @st file_format = (type = csv)",
        ErrorCode::SynonymNotAllowed,
        "FORMAT =",
    );
    ok("copy into t from @st/in/ format = (type = csv)");
}

/// NSQL-STRM-007: a stream's mode cannot change.
#[test]
fn nsql_strm_007_alter_stream_mode() {
    rejects("alter stream s set mode = all", ErrorCode::InvalidProperty);
}

/// NSQL-TASK-004 (frontend half): graph edges and the finalizer are distinct
/// triggers. The gateway validates object identity and cycles in PostgreSQL.
#[test]
fn nsql_task_004_graph_triggers() {
    ok("create task child after db.s.lhs, db.s.rhs as select 1");
    ok("create task finish finalizer_of = db.s.root as select 1");
    ok("alter task child add after db.s.other");
    ok("alter task child remove after db.s.other");
    rejects(
        "create task t after a finalizer_of = r as select 1",
        ErrorCode::InvalidProperty,
    );
    rejects(
        "create task t finalizer_of = r schedule = every 1 day as select 1",
        ErrorCode::InvalidProperty,
    );
}

/// NSQL-TASK-006 (frontend half): `EXECUTE TASK` is a LakeSpace statement, never a
/// prepared-statement execution.
#[test]
fn nsql_task_006_execute_task() {
    let s = ok("execute task db.s.nightly");
    assert!(matches!(s[0].statement, Statement::ExecuteTask(_)));
}

/// W5 R7: `ALTER TASK t RESUME AFTER '<instant>'` and `SET RUN_AS_USER`
/// parse and print back as written; a pipe takes no `RESUME AFTER`.
#[test]
fn task_resume_after_and_run_as_user() {
    let s = ok("alter task db.s.nightly resume after '2026-12-06T09:00:00Z'");
    assert_eq!(
        s[0].statement.to_string(),
        "ALTER TASK db.s.nightly RESUME AFTER '2026-12-06T09:00:00Z'"
    );
    ok("alter task db.s.nightly set run_as_user = scheduler");
    let e = err("alter pipe db.s.p resume after '2026-12-06T09:00:00Z'");
    assert_eq!(e.code, ErrorCode::SyntaxError, "{e:?}");
}

/// NSQL-TASK-008 (frontend half): `BEGIN` inside a task block is rejected.
#[test]
fn nsql_task_008_begin_in_a_block() {
    let sql = "create task t schedule = every 5 minutes as begin begin; insert into a select 1; commit; end";
    rejects(sql, ErrorCode::SyntaxError);
    ok(
        "create task t schedule = every 5 minutes as begin insert into a select 1; delete from b; end",
    );
}

/// NSQL-TASK-009: a string duration is a syntax error with a hint.
#[test]
fn nsql_task_009_string_duration() {
    rejects_with_hint(
        "create task t schedule = '5 minutes' as select 1",
        ErrorCode::SyntaxError,
        "EVERY 5 MINUTES",
    );
    ok("create task t schedule = every 5 minutes as select 1");
    ok("create task t schedule = cron '0 * * * *' timezone 'UTC' as select 1");
}

// ---------------------------------------------------------------------------
// GOV and POL

/// NSQL-GOV-006 (frontend half): changes to `ACCOUNTADMIN` are refused before
/// planning. The audit event is the gateway's half.
#[test]
fn nsql_gov_006_accountadmin_is_protected() {
    for sql in [
        "drop role accountadmin",
        "alter role accountadmin rename to x",
        "alter role ACCOUNTADMIN set comment = 'x'",
        "create or replace role accountadmin",
        "revoke select on table t from role accountadmin",
    ] {
        rejects(sql, ErrorCode::PermissionDenied);
    }
}

/// NSQL-GOV-007: a privilege that does not apply to the kind.
#[test]
fn nsql_gov_007_privilege_kind() {
    rejects(
        "grant usage on table t to role r",
        ErrorCode::InvalidProperty,
    );
    rejects(
        "grant insert on view v to role r",
        ErrorCode::InvalidProperty,
    );
    rejects(
        "grant create table on database d to role r",
        ErrorCode::InvalidProperty,
    );
    ok("grant select, insert on table t to role r");
    ok("grant create table on schema s to role r");
    ok("grant select on future tables in schema db.s to role r");
}

/// NSQL-GOV-008 (frontend half): a password in SQL text is a syntax error.
#[test]
fn nsql_gov_008_password_in_sql() {
    rejects_with_hint(
        "create user u password = 'x'",
        ErrorCode::SyntaxError,
        "RESET PASSWORD",
    );
    rejects_with_hint(
        "alter user u set password = 'x'",
        ErrorCode::SyntaxError,
        "RESET PASSWORD",
    );
    ok("alter user u reset password");
}

/// NSQL-POL-004: one role in one branch.
#[test]
fn nsql_pol_004_role_in_two_branches() {
    rejects_with_hint(
        "create row access policy p on (r varchar) as case when current_role() = a then true when current_role() in (b, a) then false else false end",
        ErrorCode::SyntaxError,
        "one branch",
    );
}

/// NSQL-POL-005: the body is a `CASE` on `CURRENT_ROLE()`.
#[test]
fn nsql_pol_005_body_form() {
    for sql in [
        "create row access policy p on (r varchar) as r = 'x'",
        "create row access policy p on (r varchar) as case when r = 'x' then true else false end",
        "create masking policy m on (v varchar) as case current_role() when 'a' then v else null end",
    ] {
        rejects(sql, ErrorCode::FeatureUnsupported);
    }
    ok(
        "create masking policy m on (v varchar) as case when current_role() in (analyst) then v else '***' end",
    );
}

/// NSQL-POL-006: subqueries, UDFs and identity functions in a branch.
#[test]
fn nsql_pol_006_forbidden_branch_expressions() {
    for sql in [
        "create row access policy p on (r varchar) as case when current_role() = a then r in (select r from x) else false end",
        "create masking policy m on (v varchar) as case when current_role() = a then my.udf(v) else null end",
        "create masking policy m on (v varchar) as case when current_role() = a then current_user() else null end",
        "create row access policy p on (r varchar) as case when current_role() = a then is_role_in_session('b') else false end",
    ] {
        let e = err(sql);
        assert!(
            matches!(
                e.code,
                ErrorCode::FeatureUnsupported | ErrorCode::SynonymNotAllowed
            ),
            "{sql}: {e}"
        );
    }
    // Only functions marked for policies in ADR-002 §4: no aggregates, window
    // or volatile functions.
    for body in [
        "count(v)",
        "random()",
        "row_number() over (order by v)",
        "current_timestamp()",
    ] {
        let sql = format!(
            "create masking policy m on (v varchar) as case when current_role() = a then {body} else null end"
        );
        rejects(&sql, ErrorCode::FeatureUnsupported);
    }
    ok(
        "create masking policy m on (v varchar) as case when current_role() = a then v else mask_hash(sha2(v, 256)) end",
    );
}

/// NSQL-POL-011: tags are reserved for P2.
#[test]
fn nsql_pol_011_tags() {
    for sql in [
        "create tag cost_center",
        "create table t (a int) tags = (x = 'y')",
        "alter table t set tags (x = 'y')",
    ] {
        let e = rejects(sql, ErrorCode::FeatureUnsupported);
        assert_eq!(e.feature_id.as_deref(), Some("gov.tag"), "{sql}");
    }
}

// ---------------------------------------------------------------------------
// MNT

/// NSQL-MNT-007: maintenance is an action on `ALTER TABLE`.
#[test]
fn nsql_mnt_007_optimize_table() {
    rejects_with_hint(
        "optimize table t",
        ErrorCode::SyntaxError,
        "ALTER TABLE <table> OPTIMIZE",
    );
    ok("alter table t optimize");
    ok("alter table t expire snapshots older than 7 days dry run");
}

/// NSQL-MNT-008: maintenance inside a transaction.
#[test]
fn nsql_mnt_008_maintenance_in_transaction() {
    for sql in [
        "alter table t optimize",
        "alter table t expire snapshots retain last 5",
        "alter table t remove orphan files",
    ] {
        let e = run(sql, Phase::V1, true).expect_err(sql);
        assert_eq!(e.code, ErrorCode::DdlInTransaction);
    }
}

// ---------------------------------------------------------------------------
// VAL: admission validator

/// NSQL-VAL-001, NSQL-VAL-002: allowed upstream nodes are destructured
/// without `..` in `validate.rs`, so a field added by an sqlparser upgrade
/// stops the build until it is reviewed; an unlisted variant is rejected.
/// This case checks the source keeps that rule and samples rejected nodes.
#[test]
fn nsql_val_001_002_allowlist_is_exhaustive() {
    let src = include_str!("../../src/validate.rs");
    for node in [
        "let Query {",
        "let Select {",
        "let Insert {",
        "let Update {",
        "let Delete {",
        "let Merge {",
        "let Function {",
    ] {
        let start = src
            .find(node)
            .unwrap_or_else(|| panic!("{node} is not destructured"));
        let end = start + src[start..].find("} =").expect("pattern end");
        assert!(!src[start..end].contains(".."), "{node} uses `..`");
    }
    for sql in [
        "select distinct on (a) a from t",
        "select a from t join s using (a) cross apply f(a)",
        "select a from t lateral view explode(b) x as c",
        "select a from t where a similar to 'x'",
        "select {'a': 1}",
        "select a from t for update",
        "select struct(1 as a)",
    ] {
        err(sql);
    }
}

/// NSQL-VAL-003: `AT` and `BEFORE` reach the planner only in the forms it
/// rewrites (query.md §2.1); every other point is held.
#[test]
fn nsql_val_003_time_travel_is_held() {
    for sql in [
        "select * from t at (snapshot => 1)",
        "select * from t before (snapshot => 1) as x",
        "select * from t at (offset => -1 hour)",
        "select * from t at (offset => -30 minutes)",
        "select * from t at (timestamp => timestamptz '2026-01-01 00:00:00 +07:00')",
    ] {
        ok(sql);
    }
    ok("select * from t at (query => 'q')");
    for sql in [
        "select * from t before (statement => 'q')",
        "select * from t at (offset => -3600)",
        "select * from t at (snapshot => 'x')",
        "select * from t at (snapshot => 1, offset => -1 hour)",
        "select * from t during (snapshot => 1)",
    ] {
        rejects(sql, ErrorCode::SyntaxError);
    }
    rejects_with_hint(
        "select * from t for system_time as of '2026-01-01'",
        ErrorCode::SyntaxError,
        "AT (",
    );
}

/// NSQL-VAL-004: `CHANGES` is admitted only in the form the planner
/// rewrites to a change scan; every other form is refused here.
#[test]
fn nsql_val_004_changes_is_held() {
    ok("select * from t changes (mode => all) at (offset => -1 hour)");
    ok("select * from t changes (mode => append_only) at (snapshot => 1) end (snapshot => 2) c");
    ok(
        "select * from t changes (mode => all) at (timestamp => timestamptz '2026-01-01 00:00:00 +00:00')",
    );
    for sql in [
        "select * from t changes (information => default) at (offset => -1 hour)",
        "select * from t changes (mode => delta) at (offset => -1 hour)",
        "select * from t changes (mode => 'all') at (offset => -1 hour)",
        "select * from t changes (mode => all) before (offset => -1 hour)",
    ] {
        rejects_with_hint(sql, ErrorCode::SyntaxError, "CHANGES (MODE => ALL)");
    }
    rejects_with_hint(
        "select * from t changes (mode => all) at (offset => -1 hour) end (version => 2)",
        ErrorCode::SyntaxError,
        "SNAPSHOT => n",
    );
    rejects(
        "select * from t changes (mode => all) at (offset => -1)",
        ErrorCode::SyntaxError,
    );
}

/// NSQL-VAL-005: `SAMPLE` reaches the planner only in the form it rewrites
/// to a sample operator; every other form is held.
#[test]
fn nsql_val_005_sample_is_held() {
    ok("select * from t sample (10 rows)");
    ok("select * from t sample (12.5 percent) seed (7) as x");
    rejects(
        "select * from (select a from t) sample (10 rows)",
        ErrorCode::FeatureUnsupported,
    );
    for sql in [
        "select * from t sample (10)",
        "select * from t sample (150 percent)",
        "select * from t sample (1.5 rows)",
        "select * from t sample bernoulli (10 percent)",
    ] {
        rejects_with_hint(sql, ErrorCode::SyntaxError, "SAMPLE (n ROWS)");
    }
    rejects(
        "select * from t sample (10 rows) repeatable (1)",
        ErrorCode::SynonymNotAllowed,
    );
}

/// NSQL-VAL-006: `CONNECT BY` is rejected.
#[test]
fn nsql_val_006_connect_by() {
    rejects(
        "select a from t start with a = 1 connect by prior a = b",
        ErrorCode::SyntaxError,
    );
}

/// NSQL-VAL-008: the validator never looks up objects. It has no catalog or
/// policy input, so a rejection cannot depend on what exists.
#[test]
fn nsql_val_008_no_lookups_before_rejection() {
    let src = include_str!("../../src/validate.rs");
    for word in ["catalog", "Catalog", "authoriz", "lookup("] {
        assert!(
            !src.lines()
                .filter(|l| !l.trim_start().starts_with("//"))
                .any(|l| l.contains(word)),
            "validate.rs mentions {word}"
        );
    }
    // The same rejection for a name that cannot exist.
    let a = err("select top 1 a from t");
    let b = err("select top 1 a from \"no such table anywhere\"");
    assert_eq!((a.code, a.message), (b.code, b.message));
}

/// Forms of a later phase are rejected by the release gate.
#[test]
fn release_gate() {
    run(
        "create task t schedule = every 5 minutes as select 1",
        Phase::V1,
        false,
    )
    .unwrap();
    run(
        "create dynamic table dt target_lag = 5 minutes as select 1",
        Phase::V1,
        false,
    )
    .unwrap();
    // COPY INTO a table and a pipe are served in v1; a database refresh
    // is not yet.
    run("copy into t from @st", Phase::V1, false).unwrap();
    run("create pipe p as copy into t from @st", Phase::V1, false).unwrap();
    let sql = "alter database d refresh";
    let e = run(sql, Phase::V1, false).expect_err(sql);
    assert_eq!(e.code, ErrorCode::FeatureUnsupported);
    assert!(e.feature_id.is_some());
    run(sql, Phase::V1x, false).unwrap();
}

// ---------------------------------------------------------------------------
// PARSE and ERR

/// NSQL-PARSE-002: lossy upstream cases are parsed by `LakeSpaceParser`.
#[test]
fn nsql_parse_002_lossy_cases_are_intercepted() {
    assert!(matches!(
        ok("execute task t")[0].statement,
        Statement::ExecuteTask(_)
    ));
    assert!(matches!(
        ok("show tables like 'a%' in schema db.s")[0].statement,
        Statement::Show(_)
    ));
    assert!(matches!(
        ok("show grants to role r")[0].statement,
        Statement::ShowGrants(_)
    ));
    rejects(
        "create or alter table t (a int)",
        ErrorCode::FeatureUnsupported,
    );
}

/// QA D15: as in Snowflake, a bare name after `IN` names a schema.
#[test]
fn show_in_a_bare_name_means_in_schema() {
    for sql in [
        "show tables in lake.sales",
        "show tables like 'o%' in sales limit 5",
        "show views in \"lake\".\"sales\"",
    ] {
        let Statement::Show(show) = &ok(sql)[0].statement else {
            panic!("{sql} is not a SHOW");
        };
        assert!(matches!(show.scope, Some(Scope::Schema(_))), "{sql}");
    }
    assert_eq!(
        ok("show tables in lake.sales")[0].statement.to_string(),
        ok("show tables in schema lake.sales")[0]
            .statement
            .to_string()
    );
    assert!(matches!(
        ok("show tables in account")[0].statement,
        Statement::Show(Show {
            scope: Some(Scope::Account),
            ..
        })
    ));
}

/// NSQL-PARSE-003: the display of a parsed statement parses back to the
/// same statement.
#[test]
fn nsql_parse_003_round_trip() {
    let corpus = [
        "create or replace table db.s.t (id BIGINT NOT NULL DEFAULT 0 COMMENT = 'k', v VARCHAR(10), ts TIMESTAMPTZ(9), tags ARRAY(VARCHAR), m MAP(VARCHAR, INT), st STRUCT(a INT, b VARCHAR), PRIMARY KEY (id)) PARTITION BY (DAY(ts), BUCKET(16, id)) CLUSTER BY (v) RETENTION = 7 DAYS COMMENT = 'x'",
        "create table t2 as select a::array(int) as a from t",
        "create or replace stream s on table t at (offset => -1 hour) mode = append_only",
        "create task t when stream s has data schedule = every 5 minutes as merge into a using s on a.k = s.k when matched then update set v = s.v",
        "create task c after t as begin insert into a select 1; delete from b; end",
        "create dynamic table d target_lag = 1 minute refresh_mode = auto as select a, count(*) from t group by all",
        "create row access policy p on (r varchar) as case when current_role() in (analyst, admin) then true when current_role() = viewer then r = 'eu' else false end",
        "alter table t add column if not exists c VARCHAR DEFAULT 'x'",
        "alter table t alter column c set data type VARCHAR(20)",
        "alter table t expire snapshots older than 7 days dry run",
        "alter table t optimize where d > 1 target_file_size = 134217728",
        "alter task t set schedule = every 1 hour",
        "alter table t unset comment, retention",
        "grant select on all tables in schema db.s to role r with grant option",
        "grant ownership on table t to role r keep current grants",
        "revoke role r from user u",
        "show tables like 'a%' in schema db.s limit 10",
        "describe table t",
        "use schema db.s",
        "copy into @st/out/ from (select a from t) format = (type = parquet)",
        "list @db.s.st/a/b like '%.csv'",
        "undrop table t rename to t_old",
        "insert overwrite into t by name select 1 as a",
        "select a::struct(x int) from t where b <> 1 qualify row_number() over (order by a) = 1",
    ];
    for sql in corpus {
        let first = sql_of(sql);
        let second = sql_of(&first);
        assert_eq!(
            first, second,
            "display does not parse back to itself:\n  {sql}"
        );
        assert_eq!(
            format!("{:?}", strip_spans(&ok(&first)[0].statement)),
            format!("{:?}", strip_spans(&ok(&second)[0].statement)),
            "{sql}"
        );
    }
}

/// The debug form of a statement without source positions.
fn strip_spans(s: &Statement) -> String {
    let dbg = format!("{s:?}");
    let mut out = String::with_capacity(dbg.len());
    let mut rest = dbg.as_str();
    while let Some(i) = rest.find("Span(") {
        out.push_str(&rest[..i]);
        let tail = &rest[i..];
        let mut depth = 0;
        let mut end = tail.len();
        for (j, c) in tail.char_indices() {
            match c {
                '(' => depth += 1,
                ')' => {
                    depth -= 1;
                    if depth == 0 {
                        end = j + 1;
                        break;
                    }
                }
                _ => {}
            }
        }
        rest = &tail[end..];
    }
    out.push_str(rest);
    out
}

/// NSQL-ERR-002 (frontend half): messages never include literal values.
#[test]
fn nsql_err_002_no_values_in_messages() {
    for sql in [
        "select a from t limit 1 'secret-value'",
        "select a from t where b in 'secret-value'",
        "create table t (a int) comment = 'secret-value' comment = 'secret-value'",
        "alter session set timezone = 'secret-value' foo = 1",
        "create user u password = 'secret-value'",
        "select 4242424242 4242424242",
    ] {
        let e = err(sql);
        let text = e.to_string();
        assert!(
            !text.contains("secret-value") && !text.contains("4242424242"),
            "{sql}\n  {text}"
        );
    }
}

/// NSQL-ERR-005: a script error reports the statement index and position.
#[test]
fn nsql_err_005_statement_index() {
    let e = err("select 1;\nselect 2;\nselect x from");
    assert_eq!(e.statement_index, Some(2), "{e}");
    assert_eq!(e.position.map(|p| p.line), Some(3), "{e}");
    assert!(e.to_string().contains("in statement 3"), "{e}");
}

// ---------------------------------------------------------------------------
// FN

/// NSQL-FN-002: every rejected spelling in ADR-002 §4 returns
/// `LAKESPACE_SYNONYM_NOT_ALLOWED` and names a canonical call of its row.
#[test]
fn nsql_fn_002_rejected_function_spellings() {
    let adr = support::read_doc("ADR-002-lakespace-sql-dialect.md");
    let start = adr
        .find("The v1 canonical list.")
        .expect("ADR-002 §4 table");
    let end = start + adr[start..].find("\n## ").expect("end of §4");
    let rows = support::table_rows(&adr[start..end], |c| {
        c.starts_with('`') || c.is_empty() || c.chars().next().is_some_and(char::is_alphabetic)
    });
    let ticks = |cell: &str| -> Vec<String> {
        cell.split('`')
            .skip(1)
            .step_by(2)
            .map(str::to_owned)
            .collect()
    };
    let mut checked = 0;
    for row in rows.iter().filter(|r| r.len() == 4) {
        let canonical: Vec<String> = ticks(row[1])
            .into_iter()
            .chain(ticks(row[3]).into_iter().filter(|_| row[3].contains('→')))
            .map(|c| c.split(['(', ' ']).next().unwrap_or_default().to_owned())
            .collect();
        for written in ticks(row[3]) {
            let name = written.trim_end_matches("()");
            let is_name = name
                .chars()
                .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
                && !name.is_empty();
            // Contextual (`TRUNC` on a date) and arrow targets are canonical.
            if !is_name || lakespace_sql::functions::lookup(name).is_some() {
                continue;
            }
            let probes = [
                format!("select {name}(a, b) from t"),
                format!("select * from t, lateral {name}(input => t.v)"),
            ];
            let hit = probes
                .iter()
                .find_map(|sql| match run(sql, Phase::V1x, false) {
                    Err(e) if e.code == ErrorCode::SynonymNotAllowed => Some(e),
                    _ => None,
                });
            let e = hit.unwrap_or_else(|| panic!("{name} is not rejected as a synonym"));
            let hint = e.hint.clone().unwrap_or_default();
            assert!(
                canonical
                    .iter()
                    .any(|c| !c.is_empty() && hint.contains(c.as_str())),
                "{name}: hint {hint:?} names none of {canonical:?}"
            );
            checked += 1;
        }
    }
    assert!(checked >= 100, "only {checked} spellings checked");
    // Forms that are not function calls.
    for (sql, hint) in [
        ("select a <=> b from t", "EQUAL_NULL"),
        ("select a regexp 'x' from t", "REGEXP_LIKE"),
        ("select a at time zone 'UTC' from t", "CONVERT_TIMEZONE"),
        ("select extract(year from a) from t", "DATE_PART"),
        ("select convert(a, int) from t", "CAST"),
        ("select [1, 2]", "ARRAY_CONSTRUCT"),
        ("select array[1, 2]", "ARRAY_CONSTRUCT"),
        ("select substr(a, 1) from t", "SUBSTRING"),
        ("select * from unnest(a)", "FLATTEN"),
    ] {
        rejects_with_hint(sql, ErrorCode::SynonymNotAllowed, hint);
    }
}

/// NSQL-FN-003: date units are keywords.
#[test]
fn nsql_fn_003_date_units_are_keywords() {
    let e = rejects_with_hint(
        "select date_trunc('month', ts) from t",
        ErrorCode::SyntaxError,
        "MONTH",
    );
    at(&e, 1, 19);
    rejects_with_hint(
        "select date_add('fortnight', 1, ts) from t",
        ErrorCode::SyntaxError,
        "DATE_ADD(MONTH",
    );
    rejects_with_hint(
        "select date_trunc(months, ts) from t",
        ErrorCode::SynonymNotAllowed,
        "MONTH",
    );
    rejects_with_hint(
        "select date_diff(mm, a, b) from t",
        ErrorCode::SyntaxError,
        "MONTH",
    );
    rejects("select date_part(1, ts) from t", ErrorCode::SyntaxError);
    ok(
        "select date_trunc(month, ts), date_add(day, 7, ts), date_diff(hour, a, b), date_part(year, ts), last_day(ts, quarter) from t",
    );
}
