//! Time travel through the session (NSQL-TT-001..005) against a fake
//! history: snapshot 1 (x = 1, committed at 1 s) and snapshot 2 (x = 2,
//! committed at 2 s); the current table holds x = 3.

use std::sync::{Arc, Mutex};

use arrow::array::{Int32Array, RecordBatch};
use arrow::datatypes::{DataType, Field, Schema};
use async_trait::async_trait;
use datafusion::catalog::TableProvider;
use datafusion::common::TableReference;
use datafusion::datasource::MemTable;
use datafusion::prelude::{col, lit};
use lakespace_sql::plan::LakeSpaceSession;
use lakespace_sql::plan::policy::{PolicyProvider, TablePolicy};
use lakespace_sql::plan::travel::{TimeTravel, TravelPoint};
use lakespace_sql::{ErrorCode, LakeSpaceError};

fn table(x: i32) -> Arc<MemTable> {
    let schema = Arc::new(Schema::new(vec![Field::new("x", DataType::Int32, false)]));
    let batch =
        RecordBatch::try_new(schema.clone(), vec![Arc::new(Int32Array::from(vec![x]))]).unwrap();
    Arc::new(MemTable::try_new(schema, vec![vec![batch]]).unwrap())
}

#[derive(Debug, Default)]
struct History {
    calls: Mutex<Vec<(String, TravelPoint, bool)>>,
}

#[async_trait]
impl lakespace_sql::plan::travel::QueryHistory for History {
    async fn at_query(
        &self,
        t: &TableReference,
        current: Arc<dyn TableProvider>,
        id: uuid::Uuid,
        whose: lakespace_sql::plan::queries::Whose<'_>,
        before: bool,
    ) -> lakespace_sql::error::Result<Arc<dyn TableProvider>> {
        assert_eq!(id.to_string(), "12345678-1234-1234-1234-123456789abc");
        assert_eq!(whose, lakespace_sql::plan::queries::Whose::User("alice"));
        self.at(t, current, TravelPoint::Snapshot(2), before).await
    }
}

#[async_trait]
impl TimeTravel for History {
    async fn at(
        &self,
        t: &TableReference,
        _current: Arc<dyn TableProvider>,
        point: TravelPoint,
        before: bool,
    ) -> lakespace_sql::error::Result<Arc<dyn TableProvider>> {
        self.calls
            .lock()
            .unwrap()
            .push((t.to_string(), point, before));
        let expired =
            || LakeSpaceError::new(ErrorCode::SnapshotExpired, "the point is not retained");
        // The snapshot current at the point.
        let at = match point {
            TravelPoint::Snapshot(n @ (1 | 2)) => n,
            TravelPoint::Snapshot(_) => return Err(expired()),
            TravelPoint::Instant(ms) if ms >= 2_000 => 2,
            TravelPoint::Instant(ms) if ms >= 1_000 => 1,
            TravelPoint::Instant(_) => return Err(expired()),
        };
        let at = if before { at - 1 } else { at };
        if at < 1 {
            return Err(expired());
        }
        Ok(table(at as i32))
    }
}

/// `analyst` reads rows with x <> 2; `reader` has no grant.
#[derive(Debug)]
struct Grants;

impl PolicyProvider for Grants {
    fn table_policy(
        &self,
        t: &TableReference,
        role: &str,
    ) -> lakespace_sql::error::Result<TablePolicy> {
        match (role, t.to_string().as_str()) {
            ("analyst", "lakespace.public.t") => Ok(TablePolicy {
                row_filter: Some(col("x").not_eq(lit(2))),
                column_masks: vec![],
                bound: vec![],
            }),
            ("admin", _) => Ok(TablePolicy::default()),
            _ => Err(LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                format!("role {role} cannot read table {t}"),
            )),
        }
    }

    fn may_activate(&self, _: &str, _: &str) -> lakespace_sql::error::Result<bool> {
        Ok(false)
    }

    fn revision(&self) -> lakespace_sql::error::Result<String> {
        Ok("r".into())
    }
}

fn run(
    role: &str,
    history: Option<Arc<History>>,
    sql: &str,
) -> Result<Vec<String>, LakeSpaceError> {
    let (role, sql) = (role.to_owned(), sql.to_owned());
    std::thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            let mut s = LakeSpaceSession::new();
            s.context().register_table("t", table(3)).unwrap();
            s.set_policy_provider(Arc::new(Grants));
            s.set_user("alice");
            s.set_role(role);
            if let Some(h) = history {
                s.set_query_history(h.clone());
                s.set_time_travel(h);
            }
            let batches = rt.block_on(s.execute(&sql))?;
            let mut out = vec![];
            for b in &batches {
                for r in 0..b.num_rows() {
                    out.push(
                        (0..b.num_columns())
                            .map(|c| {
                                arrow::util::display::ArrayFormatter::try_new(
                                    b.column(c).as_ref(),
                                    &Default::default(),
                                )
                                .unwrap()
                                .value(r)
                                .to_string()
                            })
                            .collect::<Vec<_>>()
                            .join("|"),
                    );
                }
            }
            Ok(out)
        })
        .unwrap()
        .join()
        .unwrap()
}

fn rows(role: &str, sql: &str) -> Vec<String> {
    run(role, Some(Arc::new(History::default())), sql).unwrap_or_else(|e| panic!("{sql}: {e}"))
}

fn code(role: &str, sql: &str) -> ErrorCode {
    run(role, Some(Arc::new(History::default())), sql)
        .unwrap_err()
        .code
}

/// NSQL-TT-001: `AT (SNAPSHOT => n)` reads snapshot n, not current data;
/// `BEFORE` reads the one before. Both sides of a join keep their point.
#[test]
fn nsql_tt_001_at_snapshot_reads_that_snapshot() {
    assert_eq!(rows("admin", "select x from t at (snapshot => 1)"), ["1"]);
    assert_eq!(rows("admin", "select x from t at (snapshot => 2)"), ["2"]);
    assert_eq!(
        rows("admin", "select x from t before (snapshot => 2)"),
        ["1"]
    );
    assert_eq!(
        rows(
            "admin",
            "select a.x, t.x, b.x from t at (snapshot => 1) a, t, lakespace.public.t at (snapshot => 2) b"
        ),
        ["1|3|2"]
    );
    // The name the query wrote still qualifies the columns.
    assert_eq!(rows("admin", "select t.x from t at (snapshot => 2)"), ["2"]);
    // The history is asked with the table's full name.
    let h = Arc::new(History::default());
    run(
        "admin",
        Some(h.clone()),
        "select x from public.t before (snapshot => 2)",
    )
    .unwrap();
    assert_eq!(
        h.calls.lock().unwrap().as_slice(),
        [(
            "lakespace.public.t".to_owned(),
            TravelPoint::Snapshot(2),
            true
        )]
    );
}

/// NSQL-TT-002: `AT (TIMESTAMP => TIMESTAMPTZ '...')` resolves the instant,
/// in UTC, whatever offset it is written with.
#[test]
fn nsql_tt_002_at_timestamp_resolves_the_instant() {
    let h = Arc::new(History::default());
    let got = run(
        "admin",
        Some(h.clone()),
        "select x from t at (timestamp => timestamptz '1970-01-01 07:00:01.500 +07:00')",
    )
    .unwrap();
    assert_eq!(got, ["1"]);
    assert_eq!(h.calls.lock().unwrap()[0].1, TravelPoint::Instant(1_500));
    assert_eq!(
        rows(
            "admin",
            "select x from t before (timestamp => timestamptz '1970-01-01 00:00:02.5 +00:00')"
        ),
        ["1"]
    );
}

/// NSQL-TT-003: a wall-clock `TIMESTAMP` point is `LAKESPACE_TYPE_MISMATCH`
/// with a hint.
#[test]
fn nsql_tt_003_wall_clock_point_is_a_type_mismatch() {
    let e = run(
        "admin",
        Some(Arc::new(History::default())),
        "select x from t at (timestamp => timestamp '2026-01-01 00:00:00')",
    )
    .unwrap_err();
    assert_eq!(e.code, ErrorCode::TypeMismatch);
    assert!(
        e.hint.as_deref().unwrap_or("").contains("TIMESTAMPTZ"),
        "{e}"
    );
    assert_eq!(
        code(
            "admin",
            "select x from t at (timestamp => '2026-01-01 00:00:00')"
        ),
        ErrorCode::TypeMismatch
    );
}

/// NSQL-TT-004 (`OFFSET`): relative to the statement's start.
#[test]
fn nsql_tt_004_offset_is_relative_to_now() {
    let h = Arc::new(History::default());
    let before = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    let got = run(
        "admin",
        Some(h.clone()),
        "select x from t at (offset => -1 hour)",
    )
    .unwrap();
    assert_eq!(got, ["2"]);
    let TravelPoint::Instant(ms) = h.calls.lock().unwrap()[0].1 else {
        panic!("not an instant")
    };
    assert!((before - 3_600_000 - ms).abs() < 60_000, "{ms}");
    assert_eq!(
        code("admin", "select x from t before (query => '01a2')"),
        ErrorCode::ObjectNotFound
    );
    assert_eq!(
        code("reader", "select x from t before (query => '01a2')"),
        ErrorCode::PermissionDenied
    );
}

/// NSQL-TT-004: the query identifies snapshot 2. The analyst's current policy hides x=2.
#[test]
fn query_id_reads_the_recorded_snapshot_or_its_parent() {
    let point = "(query => '12345678-1234-1234-1234-123456789ABC')";
    assert_eq!(rows("admin", &format!("select x from t at {point}")), ["2"]);
    assert_eq!(
        rows("analyst", &format!("select x from t before {point}")),
        ["1"]
    );
    assert!(rows("analyst", &format!("select x from t at {point}")).is_empty());
}

/// NSQL-TT-005: a point outside retention is `LAKESPACE_SNAPSHOT_EXPIRED`; no
/// newer snapshot is substituted.
#[test]
fn nsql_tt_005_expired_points_fail() {
    for sql in [
        "select x from t at (snapshot => 7)",
        "select x from t before (snapshot => 1)",
        "select x from t at (timestamp => timestamptz '1970-01-01 00:00:00.5 +00:00')",
    ] {
        assert_eq!(code("admin", sql), ErrorCode::SnapshotExpired, "{sql}");
    }
}

/// Time travel is governed like the current table, and needs a history.
#[test]
fn time_travel_is_governed_and_needs_a_history() {
    // analyst's row filter (x <> 2) applies to the snapshot read.
    assert_eq!(rows("analyst", "select x from t at (snapshot => 1)"), ["1"]);
    assert!(rows("analyst", "select x from t at (snapshot => 2)").is_empty());
    // Refused before the history is read: an expired point says nothing.
    let h = Arc::new(History::default());
    for sql in [
        "select x from t at (snapshot => 1)",
        "select x from t at (snapshot => 7)",
    ] {
        let e = run("reader", Some(h.clone()), sql).unwrap_err();
        assert_eq!(e.code, ErrorCode::PermissionDenied, "{sql}");
    }
    assert!(h.calls.lock().unwrap().is_empty());
    let e = run("admin", None, "select x from t at (snapshot => 1)").unwrap_err();
    assert_eq!(e.code, ErrorCode::FeatureUnsupported);
    // The statement's tables do not outlive it.
    assert_eq!(
        code("admin", "select * from \"lakespace$travel\".s.t0"),
        ErrorCode::ObjectNotFound
    );
}

/// A table read through a policy bound to column `y`, which the table
/// gained after snapshot 1. `AT` snapshot 1 is refused: the policy cannot
/// be applied to columns it was not compiled against (fail closed).
#[test]
fn a_snapshot_before_a_bound_column_is_refused() {
    use lakespace_sql::plan::policy::BoundColumn;

    /// Snapshot 1 has only `x`.
    #[derive(Debug)]
    struct Before;

    #[async_trait]
    impl TimeTravel for Before {
        async fn at(
            &self,
            _: &TableReference,
            _: Arc<dyn TableProvider>,
            _: TravelPoint,
            _: bool,
        ) -> lakespace_sql::error::Result<Arc<dyn TableProvider>> {
            Ok(table(1))
        }
    }

    /// `steward` reads rows where `y` is not 0.
    #[derive(Debug)]
    struct Bound;

    impl PolicyProvider for Bound {
        fn table_policy(
            &self,
            _: &TableReference,
            _: &str,
        ) -> lakespace_sql::error::Result<TablePolicy> {
            Ok(TablePolicy {
                row_filter: Some(col("y").not_eq(lit(0))),
                column_masks: vec![],
                bound: vec![BoundColumn {
                    name: "y".into(),
                    field_id: None,
                }],
            })
        }

        fn may_activate(&self, _: &str, _: &str) -> lakespace_sql::error::Result<bool> {
            Ok(false)
        }

        fn revision(&self) -> lakespace_sql::error::Result<String> {
            Ok("r".into())
        }
    }

    let run = |sql: &'static str| {
        std::thread::Builder::new()
            .stack_size(16 << 20)
            .spawn(move || {
                let rt = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .unwrap();
                let schema = Arc::new(Schema::new(vec![
                    Field::new("x", DataType::Int32, false),
                    Field::new("y", DataType::Int32, false),
                ]));
                let batch = RecordBatch::try_new(
                    schema.clone(),
                    vec![
                        Arc::new(Int32Array::from(vec![3])),
                        Arc::new(Int32Array::from(vec![1])),
                    ],
                )
                .unwrap();
                let current = Arc::new(MemTable::try_new(schema, vec![vec![batch]]).unwrap());
                let mut s = LakeSpaceSession::new();
                s.context().register_table("t", current).unwrap();
                s.set_policy_provider(Arc::new(Bound));
                s.set_role("steward");
                s.set_time_travel(Arc::new(Before));
                rt.block_on(s.execute(sql)).map(|b| b.len())
            })
            .unwrap()
            .join()
            .unwrap()
    };
    assert!(run("select x from t").is_ok());
    let e = run("select x from t at(snapshot => 1)").unwrap_err();
    assert_eq!(e.code, ErrorCode::PermissionDenied, "{}", e.message);
}
