//! The query inspector (M6-004): `SHOW QUERIES`, `DESCRIBE QUERY` and
//! `CANCEL QUERY` see and stop a user's own statements, and every
//! statement only under the active role `accountadmin`. A statement the
//! caller may not see is answered as if it did not exist.

use std::sync::{Arc, Mutex};

use arrow::array::RecordBatch;
use arrow::util::display::{ArrayFormatter, FormatOptions};
use async_trait::async_trait;
use lakespace_sql::ErrorCode;
use lakespace_sql::error::Result;
use lakespace_sql::plan::LakeSpaceSession;
use lakespace_sql::plan::queries::{
    COLUMNS, FUNCTION_CALLS, QueryInspector, QueryRow, Statistics, Whose,
};

const ALICE_1: &str = "0193a3c0-0000-7000-8000-000000000001";
const BOB_1: &str = "0193a3c0-0000-7000-8000-000000000002";
const ALICE_2: &str = "0193a3c0-0000-7000-8000-000000000003";

fn row(id: &str, user: &str, state: &str, started: i64) -> QueryRow {
    QueryRow {
        query_id: id.into(),
        user: user.into(),
        role: "analyst".into(),
        pool: "default".into(),
        kind: "read".into(),
        state: state.into(),
        error_code: (state == "failed").then(|| "LAKESPACE_DIVISION_BY_ZERO".into()),
        reason: None,
        started_at_ms: started,
        finished_at_ms: (state != "running").then_some(started + 5),
        // A finished statement's counts; a running one's are live (gateway).
        statistics: (state != "running").then_some(Statistics {
            rows_scanned: 3,
            bytes_read: 1024,
            estimated_rows: None,
            peak_memory_bytes: 2048,
            cpu_time_ms: Some(7),
            rows_produced: Some(2),
        }),
        // A failed statement keeps the calls it reached; a running one's are
        // live (gateway).
        function_calls: (state != "running").then(|| {
            [
                ("sales.classify".to_owned(), 2),
                ("sales.mask".to_owned(), 3),
            ]
            .into_iter()
            .collect()
        }),
    }
}

/// Three records, newest first: alice's running one, bob's running one and
/// alice's failed one. Calls are logged.
#[derive(Debug, Default)]
struct Records {
    calls: Mutex<Vec<String>>,
}

#[async_trait]
impl QueryInspector for Records {
    async fn queries(&self, whose: Whose<'_>, limit: usize) -> Result<Vec<QueryRow>> {
        self.calls
            .lock()
            .unwrap()
            .push(format!("queries {whose:?} {limit}"));
        let all = [
            row(ALICE_2, "alice", "running", 3_000),
            row(BOB_1, "bob", "running", 2_000),
            row(ALICE_1, "alice", "failed", 1_000),
        ];
        // A hook that returns more than it was asked for is narrowed.
        Ok(all.into_iter().take(limit).collect())
    }

    async fn query(&self, query_id: &str) -> Result<Option<QueryRow>> {
        Ok(self
            .queries(Whose::Everyone, 10)
            .await?
            .into_iter()
            .find(|r| r.query_id == query_id))
    }

    async fn cancel(
        &self,
        query_id: &str,
        whose: Whose<'_>,
        actor: &str,
        active_role: Option<&str>,
    ) -> Result<bool> {
        self.calls.lock().unwrap().push(format!(
            "cancel {query_id} {whose:?} by {actor} {active_role:?}"
        ));
        let running = match query_id {
            ALICE_2 => "alice",
            BOB_1 => "bob",
            _ => return Ok(false),
        };
        Ok(match whose {
            Whose::Everyone => true,
            Whose::User(u) => u == running,
        })
    }
}

/// Runs `sql` as `user` under `role`; returns each row as `|`-joined text
/// and the hook's calls.
fn run(
    user: &str,
    role: &str,
    sql: &str,
) -> (std::result::Result<Vec<String>, ErrorCode>, Vec<String>) {
    let (user, role, sql) = (user.to_owned(), role.to_owned(), sql.to_owned());
    std::thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .build()
                .unwrap();
            let records = Arc::new(Records::default());
            let mut s = LakeSpaceSession::new();
            s.set_user(user);
            s.set_role(role);
            s.set_query_inspector(records.clone());
            let out = rt
                .block_on(s.execute(&sql))
                .map(|b| lines(&b))
                .map_err(|e| e.code);
            let calls = records.calls.lock().unwrap().clone();
            (out, calls)
        })
        .unwrap()
        .join()
        .unwrap()
}

fn lines(batches: &[RecordBatch]) -> Vec<String> {
    let mut out = vec![];
    for b in batches {
        let options = FormatOptions::default().with_null("NULL");
        let f: Vec<_> = b
            .columns()
            .iter()
            .map(|c| ArrayFormatter::try_new(c.as_ref(), &options).unwrap())
            .collect();
        for r in 0..b.num_rows() {
            out.push(
                f.iter()
                    .map(|f| f.value(r).to_string())
                    .collect::<Vec<_>>()
                    .join("|"),
            );
        }
    }
    out
}

fn ids(out: &[String]) -> Vec<&str> {
    out.iter().map(|l| l.split('|').next().unwrap()).collect()
}

#[test]
fn show_queries_lists_the_users_own_newest_first() {
    let (out, calls) = run("alice", "analyst", "show queries");
    assert_eq!(ids(&out.unwrap()), [ALICE_2, ALICE_1]);
    assert_eq!(calls, ["queries User(\"alice\") 10001"]);
    let (out, _) = run("alice", "analyst", "show queries in user alice limit 1");
    assert_eq!(ids(&out.unwrap()), [ALICE_2]);
}

#[test]
fn show_queries_columns_and_values() {
    let (out, _) = run("alice", "analyst", "show queries limit 5");
    assert_eq!(
        out.unwrap()[1],
        format!(
            "{ALICE_1}|alice|analyst|default|read|failed|LAKESPACE_DIVISION_BY_ZERO|NULL|\
             1970-01-01T00:00:01Z|1970-01-01T00:00:01.005Z|3|1024|NULL|2048|7|2"
        )
    );
    assert_eq!(
        COLUMNS,
        [
            "query_id",
            "user_name",
            "role_name",
            "pool",
            "kind",
            "state",
            "error_code",
            "reason",
            "started_at",
            "finished_at",
            "rows_scanned",
            "bytes_read",
            "estimated_rows",
            "peak_memory_bytes",
            "cpu_time_ms",
            "rows_produced"
        ]
    );
}

/// NSQL-SHOW-009: a statement's record carries `cpu_time_ms`, the
/// milliseconds its operators spent computing; `NULL` for a record written
/// before CPU time was counted, like the other counts of a statement
/// without rows.
#[test]
fn nsql_show_009_queries_carry_their_cpu_time() {
    use lakespace_sql::plan::progress::Progress;
    let counted = Statistics::from(Progress {
        cpu_time_ns: 7_900_000,
        ..Progress::default()
    });
    assert_eq!(counted.cpu_time_ms, Some(7), "whole milliseconds");
    let (out, _) = run("alice", "analyst", &format!("describe query '{ALICE_1}'"));
    let out = out.unwrap();
    let fields: Vec<&str> = out[0].split('|').collect();
    let cpu = COLUMNS.iter().position(|c| *c == "cpu_time_ms").unwrap();
    assert_eq!(fields[cpu], "7");
    // A running statement of the hook has no counts yet.
    let (out, _) = run("alice", "analyst", &format!("describe query '{ALICE_2}'"));
    let fields: Vec<String> = out.unwrap()[0].split('|').map(str::to_owned).collect();
    assert_eq!(fields[cpu], "NULL");
}

/// NSQL-SHOW-010: a statement's record carries `rows_produced`, the rows
/// it returned, beside `rows_scanned`; `NULL` for a record written before
/// they were counted, like the other counts of a statement without rows.
#[test]
fn nsql_show_010_queries_carry_the_rows_they_produced() {
    use lakespace_sql::plan::progress::Progress;
    let counted = Statistics::from(Progress {
        rows_scanned: 1000,
        rows_produced: Some(2),
        ..Progress::default()
    });
    assert_eq!(
        (counted.rows_scanned, counted.rows_produced),
        (1000, Some(2))
    );
    let uncounted = Statistics::from(Progress::default());
    assert_eq!(uncounted.rows_produced, None);
    let (out, _) = run("alice", "analyst", &format!("describe query '{ALICE_1}'"));
    let fields: Vec<String> = out.unwrap()[0].split('|').map(str::to_owned).collect();
    let produced = COLUMNS.iter().position(|c| *c == "rows_produced").unwrap();
    let scanned = COLUMNS.iter().position(|c| *c == "rows_scanned").unwrap();
    assert_eq!(
        (fields[scanned].as_str(), fields[produced].as_str()),
        ("3", "2")
    );
    let (out, _) = run("alice", "analyst", "show queries");
    let shown = out.unwrap();
    assert!(
        shown.iter().all(|l| l.split('|').count() == COLUMNS.len()),
        "SHOW QUERIES carries it too: {shown:?}"
    );
    let (out, _) = run("alice", "analyst", &format!("describe query '{ALICE_2}'"));
    let fields: Vec<String> = out.unwrap()[0].split('|').map(str::to_owned).collect();
    assert_eq!(fields[produced], "NULL");
}

#[test]
fn accountadmin_sees_everyone_and_other_users_do_not() {
    for sql in ["show queries", "show queries in account"] {
        let (out, calls) = run("root", "accountadmin", sql);
        assert_eq!(ids(&out.unwrap()), [ALICE_2, BOB_1, ALICE_1], "{sql}");
        assert_eq!(calls, ["queries Everyone 10001"], "{sql}");
    }
    let (out, calls) = run("alice", "ACCOUNTADMIN", "show queries in account");
    assert_eq!(out.unwrap_err(), ErrorCode::PermissionDenied);
    assert!(calls.is_empty());
    let (out, _) = run("root", "accountadmin", "show queries in user bob");
    assert_eq!(ids(&out.unwrap()), [BOB_1]);
    for sql in ["show queries in user bob", "show queries in account"] {
        let (out, calls) = run("alice", "analyst", sql);
        assert_eq!(out.unwrap_err(), ErrorCode::PermissionDenied, "{sql}");
        assert!(calls.is_empty(), "{sql}");
    }
    for sql in ["show queries like '%'", "show queries in session"] {
        assert_eq!(
            run("alice", "analyst", sql).0.unwrap_err(),
            ErrorCode::FeatureUnsupported,
            "{sql}"
        );
    }
}

#[test]
fn describe_query_shows_one_visible_statement() {
    let (out, _) = run("alice", "analyst", &format!("describe query '{ALICE_1}'"));
    assert_eq!(ids(&out.unwrap()), [ALICE_1]);
    // An upper-case ID names the same statement.
    let upper = ALICE_1.to_uppercase();
    let (out, _) = run("alice", "analyst", &format!("describe query '{upper}'"));
    assert_eq!(ids(&out.unwrap()), [ALICE_1]);
    // Another user's statement, an unknown one and a malformed ID read alike.
    for id in [BOB_1, "0193a3c0-0000-7000-8000-00000000ffff", "nope"] {
        let (out, _) = run("alice", "analyst", &format!("describe query '{id}'"));
        assert_eq!(out.unwrap_err(), ErrorCode::ObjectNotFound, "{id}");
    }
    let (out, _) = run("root", "accountadmin", &format!("describe query '{BOB_1}'"));
    assert_eq!(ids(&out.unwrap()), [BOB_1]);
}

/// NSQL-SHOW-008: `DESCRIBE QUERY` adds `function_calls`, a JSON object
/// of the rows each user function was evaluated for; `SHOW QUERIES` keeps
/// its columns.
#[test]
fn describe_query_adds_the_function_calls() {
    let (out, _) = run("alice", "analyst", &format!("describe query '{ALICE_1}'"));
    let out = out.unwrap();
    let fields: Vec<&str> = out[0].split('|').collect();
    assert_eq!(fields.len(), COLUMNS.len() + 1);
    assert_eq!(
        fields[COLUMNS.len()],
        r#"{"sales.classify":2,"sales.mask":3}"#
    );
    assert_eq!(FUNCTION_CALLS, "function_calls");
    // Not known for a running statement of the hook: NULL.
    let (out, _) = run("alice", "analyst", &format!("describe query '{ALICE_2}'"));
    assert!(out.unwrap()[0].ends_with("|NULL"));
    let (out, _) = run("alice", "analyst", "show queries limit 5");
    assert_eq!(out.unwrap()[1].split('|').count(), COLUMNS.len());
}

#[test]
fn cancel_query_stops_own_statements_and_accountadmin_any() {
    let (out, calls) = run("alice", "analyst", &format!("cancel query '{ALICE_2}'"));
    assert_eq!(out.unwrap(), ["cancelled"]);
    assert_eq!(
        calls,
        [format!(
            "cancel {ALICE_2} User(\"alice\") by alice Some(\"analyst\")"
        )]
    );
    // Bob's, a finished one and a malformed ID: all not found.
    for id in [BOB_1, ALICE_1] {
        let (out, _) = run("alice", "analyst", &format!("cancel query '{id}'"));
        assert_eq!(out.unwrap_err(), ErrorCode::ObjectNotFound, "{id}");
    }
    let (out, calls) = run("alice", "analyst", "cancel query 'x'");
    assert_eq!(out.unwrap_err(), ErrorCode::ObjectNotFound);
    assert!(calls.is_empty());
    let (out, calls) = run("root", "accountadmin", &format!("cancel query '{BOB_1}'"));
    assert_eq!(out.unwrap(), ["cancelled"]);
    assert_eq!(
        calls,
        [format!(
            "cancel {BOB_1} Everyone by root Some(\"accountadmin\")"
        )]
    );
}

#[test]
fn operations_role_inspects_and_cancels_another_users_statement() {
    let (out, _) = run("operator", "ops_admin", "show queries in user bob");
    assert!(out.is_ok());
    let (out, calls) = run("operator", "ops_admin", &format!("cancel query '{BOB_1}'"));
    assert_eq!(out.unwrap(), ["cancelled"]);
    assert_eq!(
        calls,
        [format!(
            "cancel {BOB_1} Everyone by operator Some(\"ops_admin\")"
        )]
    );
}

#[test]
fn without_records_the_inspector_statements_are_unsupported() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .build()
        .unwrap();
    let mut s = LakeSpaceSession::new();
    s.set_user("alice");
    for sql in [
        "show queries",
        &format!("describe query '{ALICE_1}'"),
        &format!("cancel query '{ALICE_1}'"),
    ] {
        let e = rt.block_on(s.execute(sql)).unwrap_err();
        assert_eq!(e.code, ErrorCode::FeatureUnsupported, "{sql}");
    }
}

#[test]
fn cancel_query_parses_and_prints() {
    use lakespace_sql::parser::LakeSpaceParser;
    let s = LakeSpaceParser::new()
        .parse_one(&format!("cancel query '{ALICE_1}'"))
        .unwrap();
    assert_eq!(s.statement.to_string(), format!("CANCEL QUERY '{ALICE_1}'"));
    for bad in ["cancel query", "cancel statement 'x'", "cancel query x"] {
        let e = LakeSpaceParser::new().parse_one(bad).unwrap_err();
        assert_eq!(e.code, ErrorCode::SyntaxError, "{bad}");
    }
}
