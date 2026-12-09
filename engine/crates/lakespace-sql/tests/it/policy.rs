//! The policy-injection hook: row filters and column masks from a
//! `PolicyProvider`, keyed by the active role, fail closed.

use std::sync::{Arc, Mutex};

use arrow::array::{ArrayRef, Int32Array, RecordBatch, StringArray};
use arrow::datatypes::{DataType, Field, Schema};
use arrow::util::display::{ArrayFormatter, FormatOptions};
use datafusion::common::{ScalarValue, TableReference};
use datafusion::datasource::MemTable;
use datafusion::prelude::{col, lit};
use lakespace_sql::plan::LakeSpaceSession;
use lakespace_sql::plan::policy::{
    Actor, GrantLookup, Inspection, OwnerLookup, PolicyProvider, Privilege, Securable, TablePolicy,
};
use lakespace_sql::{ErrorCode, LakeSpaceError};

#[derive(Debug)]
struct Rules;

impl PolicyProvider for Rules {
    fn table_policy(
        &self,
        table: &TableReference,
        role: &str,
    ) -> lakespace_sql::error::Result<TablePolicy> {
        // The planner asks with the full name, whatever the query wrote.
        if table.to_string() != "lakespace.public.emp" {
            return Ok(TablePolicy::default());
        }
        match role {
            "admin" => Ok(TablePolicy::default()),
            "analyst" => Ok(TablePolicy {
                row_filter: Some(col("dept").eq(lit("eng"))),
                column_masks: vec![("salary".into(), lit(ScalarValue::Null))],
                bound: vec![],
            }),
            "auditor" => Ok(TablePolicy {
                row_filter: None,
                column_masks: vec![("name".into(), lit("***"))],
                bound: vec![],
            }),
            "misconfigured" => Ok(TablePolicy {
                row_filter: None,
                column_masks: vec![("nope".into(), lit(1))],
                bound: vec![],
            }),
            "unreachable" => Err(LakeSpaceError::new(
                ErrorCode::StorageUnavailable,
                "the policy store cannot be reached",
            )),
            // A role with no policy branch sees no rows.
            _ => Ok(TablePolicy {
                row_filter: Some(lit(false)),
                column_masks: vec![],
                bound: vec![],
            }),
        }
    }

    /// alice holds analyst and auditor; "Mixed" is a quoted role name.
    fn may_activate(&self, user: &str, role: &str) -> lakespace_sql::error::Result<bool> {
        if role == "unreachable" {
            return Err(LakeSpaceError::new(
                ErrorCode::StorageUnavailable,
                "the policy store cannot be reached",
            ));
        }
        Ok(user == "alice" && matches!(role, "analyst" | "auditor" | "Mixed"))
    }

    fn revision(&self) -> lakespace_sql::error::Result<String> {
        Ok("r42".into())
    }
}

fn session(role: Option<&str>) -> LakeSpaceSession {
    let mut s = LakeSpaceSession::new();
    let schema = Arc::new(Schema::new(vec![
        Field::new("dept", DataType::Utf8, false),
        Field::new("name", DataType::Utf8, false),
        Field::new("salary", DataType::Int32, false),
    ]));
    let cols: Vec<ArrayRef> = vec![
        Arc::new(StringArray::from(vec!["eng", "eng", "ops"])),
        Arc::new(StringArray::from(vec!["ana", "bo", "cy"])),
        Arc::new(Int32Array::from(vec![300, 200, 100])),
    ];
    let batch = RecordBatch::try_new(schema.clone(), cols).unwrap();
    let table = MemTable::try_new(schema, vec![vec![batch]]).unwrap();
    s.context().register_table("emp", Arc::new(table)).unwrap();
    s.set_policy_provider(Arc::new(Rules));
    if let Some(r) = role {
        s.set_role(r);
    }
    s
}

fn execute(role: Option<&str>, sql: &str) -> lakespace_sql::error::Result<Vec<String>> {
    let (role, sql) = (role.map(str::to_owned), sql.to_owned());
    std::thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .build()
                .unwrap();
            // The statement path clients use, which also runs EXPLAIN.
            let mut s = session(role.as_deref());
            let batches = rt.block_on(s.execute(&sql))?;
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
            Ok(rows)
        })
        .unwrap()
        .join()
        .unwrap()
}

fn rows(role: &str, sql: &str) -> Vec<String> {
    execute(Some(role), sql).unwrap_or_else(|e| panic!("{role}: {sql}: {e}"))
}

#[test]
fn row_filters_and_masks_follow_the_active_role() {
    let q = "select name, salary from emp order by name";
    assert_eq!(rows("admin", q), ["ana|300", "bo|200", "cy|100"]);
    assert_eq!(rows("analyst", q), ["ana|NULL", "bo|NULL"]);
    assert_eq!(rows("auditor", q), ["***|300", "***|200", "***|100"]);
    assert!(rows("guest", q).is_empty());
}

#[test]
fn policies_apply_wherever_the_table_is_read() {
    // Aggregates, aliases, predicates on masked columns, subqueries and
    // self-joins all read the filtered, masked rows.
    assert_eq!(
        rows("analyst", "select count(*), sum(salary) from emp"),
        ["2|NULL"]
    );
    // A partial or full name is the same table under the same policy.
    for name in ["public.emp", "lakespace.public.emp"] {
        assert_eq!(
            rows(
                "analyst",
                &format!("select count(*), sum(salary) from {name}")
            ),
            ["2|NULL"],
            "{name}"
        );
    }
    assert_eq!(
        rows("analyst", "select e.salary from emp e where e.name = 'ana'"),
        ["NULL"]
    );
    assert!(rows("analyst", "select name from emp where salary > 0").is_empty());
    assert!(rows("analyst", "select name from emp where dept = 'ops'").is_empty());
    assert_eq!(
        rows(
            "analyst",
            "select count(*) from emp a join emp b on a.name = b.name \
             where exists (select 1 from emp c where c.name = a.name)"
        ),
        ["2"]
    );
    assert_eq!(
        rows("auditor", "select * from (select name from emp) t limit 1"),
        ["***"]
    );
}

/// NSQL-QRY-001: the window counts visible rows and ranks by the salary
/// the active role can read, even though salary is absent from the output.
#[test]
fn qualify_ranks_rows_after_role_filters_and_masks() {
    let top = "select dept, name, count(*) over (), count(salary) over () from emp \
               window by_salary as (order by salary, name) \
               qualify row_number() over by_salary = 1";
    assert_eq!(rows("admin", top), ["ops|cy|3|3"]);

    let result = script(
        Some("alice"),
        Some("analyst"),
        &[top, "use role auditor", top, "use role analyst", top],
    );
    // Only engineering rows reach the analyst's window. Their masked
    // salaries tie, so ana wins on name even though bo earns less.
    let analyst = Ok(vec!["eng|ana|2|0".to_owned()]);
    let auditor = Ok(vec!["ops|***|3|3".to_owned()]);
    assert_eq!(
        result,
        [analyst.clone(), Ok(vec![]), auditor, Ok(vec![]), analyst]
    );
    assert_eq!(
        execute(Some("unreachable"), top).unwrap_err().code,
        ErrorCode::StorageUnavailable
    );
}

/// NSQL-QRY-017 (policy): PIVOT and UNPIVOT read the source under the
/// role's row filter and masks, and so do the values `ANY` finds: a value
/// the role cannot see never becomes a column name.
#[test]
fn pivot_and_unpivot_follow_the_role_policy() {
    let any = "select * from emp pivot (sum(salary) for dept in (any)) order by name";
    assert_eq!(
        rows("admin", any),
        ["ana|300|NULL", "bo|200|NULL", "cy|NULL|100"]
    );
    // The row filter leaves only 'eng', and its salaries are masked.
    assert_eq!(rows("analyst", any), ["ana|NULL", "bo|NULL"]);
    // Masked names are one value, not the real names.
    assert_eq!(
        rows(
            "auditor",
            "select * from emp pivot (max(salary) for name in (any)) order by dept"
        ),
        ["eng|300", "ops|100"]
    );
    let unpivot = "select count(*) from emp unpivot (v for k in (salary))";
    assert_eq!(rows("admin", unpivot), ["3"]);
    assert_eq!(rows("analyst", unpivot), ["0"]);
}

#[test]
fn the_hook_fails_closed() {
    let err = |role: Option<&str>| execute(role, "select name from emp").unwrap_err();
    let e = err(None);
    assert_eq!(e.code, ErrorCode::PermissionDenied);
    assert_eq!(e.hint.as_deref(), Some("USE ROLE <role> first"));
    assert_eq!(err(Some("unreachable")).code, ErrorCode::StorageUnavailable);
    let e = err(Some("misconfigured"));
    assert_eq!(e.code, ErrorCode::PermissionDenied);
    assert!(!e.message.contains("nope"), "{}", e.message);
}

#[test]
fn asof_matches_only_rows_and_values_visible_to_the_role() {
    let sql = "select a.name, b.name from emp a asof join emp b \
               match_condition (a.salary >= b.salary) on a.dept = b.dept order by a.name";
    assert_eq!(rows("admin", sql), ["ana|ana", "bo|bo", "cy|cy"]);
    // The probe drops ops. The masked salaries on either side cannot match.
    assert_eq!(rows("analyst", sql), ["ana|NULL", "bo|NULL"]);
    assert_eq!(rows("auditor", sql), ["***|***", "***|***", "***|***"]);
    // A public probe sees neither the filtered ops row nor the masked salary.
    let right = "select p.d, e.salary, e.dept from (values ('eng'), ('ops')) p(d) \
                 asof join emp e match_condition (p.d >= e.dept) on p.d = e.dept order by p.d";
    assert_eq!(rows("analyst", right), ["eng|NULL|eng", "ops|NULL|NULL"]);
}

#[test]
fn current_role_is_the_active_role() {
    assert_eq!(rows("analyst", "select current_role()"), ["analyst"]);
    let mut s = LakeSpaceSession::new();
    s.set_role("admin");
    assert_eq!(s.role(), Some("admin"));
}

/// Runs statements in order on one session for `user` with `role` active;
/// returns each statement's rows or error code.
fn script(
    user: Option<&str>,
    role: Option<&str>,
    statements: &[&str],
) -> Vec<Result<Vec<String>, ErrorCode>> {
    script_with(user, role, false, statements)
}

/// As [`script`]; with `fixed`, the session's role is fixed as for a
/// session opened by an identity assertion.
fn script_with(
    user: Option<&str>,
    role: Option<&str>,
    fixed: bool,
    statements: &[&str],
) -> Vec<Result<Vec<String>, ErrorCode>> {
    let user = user.map(str::to_owned);
    let role = role.map(str::to_owned);
    let statements: Vec<String> = statements.iter().map(|s| s.to_string()).collect();
    std::thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .build()
                .unwrap();
            let mut s = session(role.as_deref());
            if let Some(u) = user {
                s.set_user(u);
            }
            if fixed {
                s.fix_role();
            }
            statements
                .iter()
                .map(|sql| {
                    rt.block_on(s.execute(sql))
                        .map(|b| show(&b))
                        .map_err(|e| e.code)
                })
                .collect()
        })
        .unwrap()
        .join()
        .unwrap()
}

/// NSQL-SESS-001: `USE ROLE` switches the active role when it is granted;
/// a role not granted, or one that does not exist, fails closed and leaves
/// the session as it was.
#[test]
fn nsql_sess_001_use_role_switches_only_to_granted_roles() {
    let out = script(
        Some("alice"),
        Some("analyst"),
        &[
            "select name from emp order by name",
            "use role auditor",
            "select current_role(), name from emp order by salary",
            "use role admin",
            "use role no_such_role",
            "select current_role()",
            "use role \"Mixed\"",
            "select current_role()",
            "use role unreachable",
            "select current_role()",
        ],
    );
    assert_eq!(out[0], Ok(vec!["ana".into(), "bo".into()]));
    assert_eq!(out[1], Ok(vec![]));
    assert_eq!(
        out[2],
        Ok(vec![
            "auditor|***".into(),
            "auditor|***".into(),
            "auditor|***".into()
        ])
    );
    // Not granted and not existing are the same refusal.
    assert_eq!(out[3], Err(ErrorCode::PermissionDenied));
    assert_eq!(out[4], Err(ErrorCode::PermissionDenied));
    assert_eq!(out[5], Ok(vec!["auditor".into()]));
    // A quoted role keeps its case.
    assert_eq!(out[6], Ok(vec![]));
    assert_eq!(out[7], Ok(vec!["Mixed".into()]));
    // A store that cannot answer fails the statement, not open.
    assert_eq!(out[8], Err(ErrorCode::StorageUnavailable));
    assert_eq!(out[9], Ok(vec!["Mixed".into()]));

    // Without a signed-in user there is nobody to check grants for.
    let out = script(
        None,
        Some("analyst"),
        &["use role auditor", "select current_role()"],
    );
    assert_eq!(out[0], Err(ErrorCode::PermissionDenied));
    assert_eq!(out[1], Ok(vec!["analyst".into()]));
}

/// A session whose role an identity assertion fixed refuses `USE ROLE`,
/// even to a granted role, and keeps its role.
#[test]
fn a_fixed_role_refuses_use_role() {
    let out = script_with(
        Some("alice"),
        Some("analyst"),
        true,
        &["use role auditor", "select current_role()"],
    );
    assert_eq!(out[0], Err(ErrorCode::PermissionDenied));
    assert_eq!(out[1], Ok(vec!["analyst".into()]));
}

/// NSQL-SHOW-007: `DESCRIBE SESSION` shows exactly one active role and the
/// policy revision.
#[test]
fn nsql_show_007_describe_session() {
    let out = script(
        Some("alice"),
        Some("analyst"),
        &[
            "describe session",
            "use role auditor",
            "alter session set timezone = 'Asia/Jakarta'",
            "describe session",
        ],
    );
    let before = out[0].clone().unwrap();
    assert!(before.contains(&"USER|alice".to_string()), "{before:?}");
    assert!(before.contains(&"ROLE|analyst".to_string()), "{before:?}");
    assert!(
        before.contains(&"POLICY_REVISION|r42".to_string()),
        "{before:?}"
    );
    let after = out[3].clone().unwrap();
    let roles: Vec<_> = after.iter().filter(|r| r.starts_with("ROLE|")).collect();
    assert_eq!(roles, ["ROLE|auditor"]);
    assert!(
        after.contains(&"TIMEZONE|Asia/Jakarta".to_string()),
        "{after:?}"
    );
    assert!(
        after.contains(&"DATABASE|lakespace".to_string()),
        "{after:?}"
    );
    assert!(after.contains(&"SCHEMA|public".to_string()), "{after:?}");

    // No active role is shown as NULL, never as another role.
    let out = script(Some("alice"), None, &["describe session"]);
    assert!(out[0].clone().unwrap().contains(&"ROLE|NULL".to_string()));
}

fn show(batches: &[RecordBatch]) -> Vec<String> {
    let options = FormatOptions::default().with_null("NULL");
    let mut rows = Vec::new();
    for b in batches {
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
    rows
}

/// NSQL-EXPR-003 (permission half): `TRY_CAST` turns only conversion
/// failures into `NULL`; a refused policy, a missing role or an unreachable
/// policy store still fails the query.
#[test]
fn nsql_expr_003_try_cast_still_fails_on_permission_errors() {
    let sql = "select try_cast(name as int) from emp";
    // A conversion failure is NULL under a role that may read the table.
    assert_eq!(
        execute(Some("admin"), sql).unwrap(),
        ["NULL", "NULL", "NULL"]
    );
    for (role, code) in [
        (Some("misconfigured"), ErrorCode::PermissionDenied),
        (None, ErrorCode::PermissionDenied),
        (Some("unreachable"), ErrorCode::StorageUnavailable),
    ] {
        assert_eq!(execute(role, sql).unwrap_err().code, code, "{role:?}");
    }
}

/// NSQL-SESS-006: `EXPLAIN` shows the query's own plan. A policy's row
/// filter and masks never appear; a `lakespace_policy` row names the table it
/// applies to. It is authorized like the query and fails closed.
#[test]
fn nsql_sess_006_explain_redacts_policy_expressions() {
    let sql = "explain select name, salary from emp where salary > 150";
    let plan = rows("analyst", sql);
    let text = plan.join("\n");
    assert!(plan[0].starts_with("logical_plan|"), "{text}");
    assert!(
        text.contains("TableScan: emp projection=[name, salary]"),
        "{text}"
    );
    // The query's own filter shows; the analyst row filter (dept = 'eng')
    // and the salary mask do not.
    assert!(text.contains("150"), "{text}");
    assert!(!text.contains("eng") && !text.contains("dept"), "{text}");
    assert!(!text.to_lowercase().contains("null"), "{text}");
    assert_eq!(
        plan.iter()
            .filter(|r| r.starts_with("lakespace_policy|"))
            .collect::<Vec<_>>(),
        ["lakespace_policy|the active role's access policy applies to lakespace.public.emp"]
    );
    // Same for EXPLAIN LOGICAL; a role without policy gets no policy row.
    assert_eq!(
        rows("analyst", &sql.replace("explain", "explain logical")),
        plan
    );
    assert!(
        rows("admin", sql)
            .iter()
            .all(|r| !r.starts_with("lakespace_policy|"))
    );

    // Fails closed as the query would.
    let code = |role: Option<&str>, sql: &str| execute(role, sql).unwrap_err().code;
    assert_eq!(
        code(Some("unreachable"), sql),
        ErrorCode::StorageUnavailable
    );
    assert_eq!(code(None, sql), ErrorCode::PermissionDenied);
    // Plans that name storage, and ANALYZE, are not served yet.
    for sql in [
        "explain physical select * from emp",
        "explain distributed select * from emp",
        "explain analyze select * from emp",
        "explain delete from emp",
    ] {
        assert_eq!(
            code(Some("admin"), sql),
            ErrorCode::FeatureUnsupported,
            "{sql}"
        );
    }
}

fn run_policy_test<F: Future<Output = ()>>(f: impl FnOnce() -> F + Send + 'static) {
    std::thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(move || {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(f())
        })
        .unwrap()
        .join()
        .unwrap();
}

/// NSQL-FN-006. Reuse requires a complete immutable result, bound parameters
/// and the same active session context at lookup and fetch.
#[test]
fn result_cache_binds_inputs_and_checks_access_at_fetch() {
    run_policy_test(|| async {
        use datafusion_proto::logical_plan::DefaultLogicalExtensionCodec;
        use futures::StreamExt;
        use lakespace_sql::plan::{Output, Parameters, result_cache::ResultCache};

        let cache = Arc::new(ResultCache::new(
            Arc::new(DefaultLogicalExtensionCodec {}),
            |_, _| None,
        ));
        let mut s = session(Some("analyst"));
        s.set_user("alice");
        s.set_result_cache(cache.clone(), "first".into());
        let query = "select 40 + 2";
        drop(s.execute_stream(query).await.unwrap());
        s.execute(query).await.unwrap();
        assert_eq!(cache.hits(), 0);
        s.execute(query).await.unwrap();
        assert_eq!(cache.hits(), 1);

        for query in [
            "select uuid_random()",
            "select random()",
            "select repeat('x', 1100000)",
            "select current_timestamp()",
            "select count(*) from emp",
        ] {
            for _ in 0..2 {
                s.execute(query).await.unwrap();
            }
            assert_eq!(cache.hits(), 1, "{query}");
        }
        s.execute("begin").await.unwrap();
        s.execute(query).await.unwrap();
        s.execute("rollback").await.unwrap();
        assert_eq!(cache.hits(), 1);

        for (value, hits) in [(7, 1), (9, 1), (7, 2)] {
            let params = Parameters::values([ScalarValue::Int32(Some(value))]);
            let batches = s.execute_with("select $1::int", &params).await.unwrap();
            assert_eq!(
                batches[0]
                    .column(0)
                    .as_any()
                    .downcast_ref::<Int32Array>()
                    .unwrap()
                    .value(0),
                value
            );
            assert_eq!(cache.hits(), hits);
        }
        let Output::Rows { mut stream, .. } = s.execute_stream(query).await.unwrap() else {
            panic!("expected rows")
        };
        s.execute("use role auditor").await.unwrap();
        assert_eq!(
            stream.next().await.unwrap().unwrap_err().code,
            ErrorCode::PermissionDenied
        );
        assert_eq!(cache.hits(), 3);
        s.execute(query).await.unwrap();
        s.execute("alter session set timezone = 'Asia/Jakarta'")
            .await
            .unwrap();
        s.execute(query).await.unwrap();
        assert_eq!(cache.hits(), 3);
        s.set_result_cache(cache.clone(), "second".into());
        s.execute(query).await.unwrap();
        assert_eq!(cache.hits(), 3);
    });
}

#[test]
fn changed_policy_blocks_cache_fetch_and_stale_lookup() {
    run_policy_test(|| async {
        use datafusion_proto::logical_plan::DefaultLogicalExtensionCodec;
        use futures::StreamExt;
        use lakespace_sql::plan::{Output, result_cache::ResultCache};
        use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

        #[derive(Debug, Default)]
        struct Changing {
            revoked: AtomicBool,
            revision: AtomicU64,
        }
        impl PolicyProvider for Changing {
            fn table_policy(
                &self,
                _: &TableReference,
                _: &str,
            ) -> lakespace_sql::error::Result<TablePolicy> {
                Ok(TablePolicy::default())
            }
            fn may_activate(&self, _: &str, _: &str) -> lakespace_sql::error::Result<bool> {
                Ok(!self.revoked.load(Ordering::Acquire))
            }
            fn revision(&self) -> lakespace_sql::error::Result<String> {
                Ok(self.revision.load(Ordering::Acquire).to_string())
            }
        }
        let cache = Arc::new(ResultCache::new(
            Arc::new(DefaultLogicalExtensionCodec {}),
            |_, _| None,
        ));
        let policy = Arc::new(Changing::default());
        let mut s = session(Some("analyst"));
        s.set_user("alice");
        s.set_policy_provider(policy.clone());
        s.set_result_cache(cache.clone(), "alice-session".into());
        let query = "select 42";
        s.execute(query).await.unwrap();
        let Output::Rows { mut stream, .. } = s.execute_stream(query).await.unwrap() else {
            panic!("expected rows")
        };
        assert_eq!(cache.hits(), 1);
        policy.revision.fetch_add(1, Ordering::Release);
        assert_eq!(
            stream.next().await.unwrap().unwrap_err().code,
            ErrorCode::PermissionDenied
        );
        s.execute(query).await.unwrap();
        assert_eq!(cache.hits(), 1);
        let Output::Rows { mut stream, .. } = s.execute_stream(query).await.unwrap() else {
            panic!("expected rows")
        };
        policy.revoked.store(true, Ordering::Release);
        assert_eq!(
            stream.next().await.unwrap().unwrap_err().code,
            ErrorCode::PermissionDenied
        );
        assert_eq!(
            s.execute(query).await.unwrap_err().code,
            ErrorCode::PermissionDenied
        );
        assert_eq!(cache.hits(), 2);
    });
}

#[test]
fn materialized_aggregates_use_the_producing_source_policy() {
    run_policy_test(check_materialized_aggregate_access);
}

async fn check_materialized_aggregate_access() {
    use lakespace_sql::plan::materialized::{PublishedTable, SourceAccess};
    use lakespace_sql::plan::policy::BoundColumn;
    use std::sync::atomic::{AtomicUsize, Ordering};
    #[derive(Debug, Default)]
    struct Grants {
        revision: AtomicUsize,
    }
    impl PolicyProvider for Grants {
        fn table_policy(
            &self,
            table: &TableReference,
            role: &str,
        ) -> lakespace_sql::error::Result<TablePolicy> {
            let revision = self.revision.load(Ordering::Acquire);
            if table.table() == "zoned" {
                let timestamp = DataType::Timestamp(
                    arrow::datatypes::TimeUnit::Microsecond,
                    Some("UTC".into()),
                );
                return Ok(TablePolicy {
                    row_filter: Some(
                        datafusion::logical_expr::expr_fn::cast(col("dept"), timestamp)
                            .is_not_null(),
                    ),
                    ..Default::default()
                });
            }
            if table.table() != "pay" || revision == 3 {
                return Err(LakeSpaceError::new(
                    ErrorCode::PermissionDenied,
                    "source SELECT was revoked",
                ));
            }
            Ok(TablePolicy {
                row_filter: Some(col("dept").eq(lit(if role == "sales" || revision == 1 {
                    "sales"
                } else {
                    "eng"
                }))),
                column_masks: vec![(
                    "amount".into(),
                    lit(if role == "masked" || revision == 2 {
                        0i32
                    } else {
                        7i32
                    }),
                )],
                bound: vec![
                    BoundColumn {
                        name: "dept".into(),
                        field_id: Some(10),
                    },
                    BoundColumn {
                        name: "amount".into(),
                        field_id: Some(11),
                    },
                ],
            })
        }
        fn dynamic_table_policy(
            &self,
            table: &TableReference,
            role: &str,
        ) -> lakespace_sql::error::Result<TablePolicy> {
            if role == "no_target" || (table.table() == "intermediate" && role == "no_intermediate")
            {
                return Err(LakeSpaceError::new(
                    ErrorCode::PermissionDenied,
                    "dynamic table SELECT was revoked",
                ));
            }
            Ok(if table.table() == "report" {
                TablePolicy {
                    column_masks: vec![("total".into(), lit(2i32))],
                    ..Default::default()
                }
            } else {
                TablePolicy::default()
            })
        }
        fn may_activate(&self, _: &str, _: &str) -> lakespace_sql::error::Result<bool> {
            Ok(true)
        }
        fn revision(&self) -> lakespace_sql::error::Result<String> {
            Ok(self.revision.load(Ordering::Acquire).to_string())
        }
    }
    let mut session = LakeSpaceSession::new();
    let grants = Arc::new(Grants::default());
    session.set_user("alice");
    session.set_role("builder");
    session.set_policy_provider(grants.clone());
    let source = TableReference::full("lakespace", "public", "pay");
    let field = |name: &str, ty, id: &str| {
        Field::new(name, ty, false).with_metadata([(
            datafusion::parquet::arrow::PARQUET_FIELD_ID_META_KEY.to_owned(),
            id.to_owned(),
        )])
    };
    let schema = Arc::new(Schema::new(vec![
        field("dept", DataType::Utf8, "10"),
        field("amount", DataType::Int32, "11"),
    ]));
    let digest = session
        .source_policy_digest(&source, &schema, false)
        .unwrap();
    let zoned = TableReference::full("lakespace", "public", "zoned");
    let original_zone = session
        .source_policy_digest(&zoned, &schema, false)
        .unwrap();
    let intermediate = TableReference::full("lakespace", "public", "intermediate");
    let result_schema = Arc::new(Schema::new(vec![field("total", DataType::Int32, "1")]));
    let intermediate_policy = session
        .source_policy_digest(&intermediate, &result_schema, true)
        .unwrap();
    let aggregate = RecordBatch::try_new(
        result_schema.clone(),
        vec![Arc::new(Int32Array::from(vec![21]))],
    )
    .unwrap();
    let inner = Arc::new(MemTable::try_new(result_schema.clone(), vec![vec![aggregate]]).unwrap());
    let access = vec![
        SourceAccess {
            name: intermediate,
            schema: result_schema,
            digest: intermediate_policy,
            dynamic: true,
        },
        SourceAccess {
            name: source,
            schema: schema.clone(),
            digest,
            dynamic: false,
        },
    ];
    session
        .context()
        .register_table(
            "report",
            Arc::new(PublishedTable::new(inner.clone(), access.clone())),
        )
        .unwrap();
    session.set_user("bob");
    session.set_role("audit");
    session
        .execute("ALTER SESSION SET TIMEZONE = 'Asia/Jakarta'")
        .await
        .unwrap();
    assert_ne!(
        original_zone,
        session
            .source_policy_digest(&zoned, &schema, false)
            .unwrap()
    );
    let deferred = session.sql("SELECT MAX(total) FROM report").await.unwrap();
    assert_eq!(deferred.clone().collect().await.unwrap().len(), 1);
    grants.revision.store(3, Ordering::Release);
    assert_eq!(
        lakespace_sql::plan::engine_error(deferred.collect().await.unwrap_err()).code,
        ErrorCode::PermissionDenied
    );
    grants.revision.store(0, Ordering::Release);
    let deferred = session.sql("SELECT total FROM report").await.unwrap();
    session.set_role("no_target");
    assert_eq!(
        lakespace_sql::plan::engine_error(deferred.collect().await.unwrap_err()).code,
        ErrorCode::PermissionDenied
    );
    session.set_role("audit");
    let rows = session
        .execute("SELECT MAX(total) FROM report")
        .await
        .unwrap();
    assert_eq!(
        rows[0]
            .column(0)
            .as_any()
            .downcast_ref::<Int32Array>()
            .unwrap()
            .value(0),
        2
    );
    for role in ["sales", "masked", "no_target", "no_intermediate"] {
        session.set_role(role);
        assert_eq!(
            session
                .execute("SELECT COUNT(*) FROM report")
                .await
                .unwrap_err()
                .code,
            ErrorCode::PermissionDenied
        );
    }
    session.set_role("audit");
    for revision in 1..=3 {
        grants.revision.store(revision, Ordering::Release);
        assert_eq!(
            session
                .execute("SELECT MAX(total) FROM report")
                .await
                .unwrap_err()
                .code,
            ErrorCode::PermissionDenied
        );
    }
    grants.revision.store(4, Ordering::Release);
    assert!(
        session
            .execute("SELECT MAX(total) FROM report")
            .await
            .is_ok()
    );
    let mut stale = access;
    stale[1].schema = Arc::new(Schema::new(vec![
        field("dept", DataType::Utf8, "19"),
        field("amount", DataType::Int32, "11"),
    ]));
    session
        .context()
        .register_table("old_report", Arc::new(PublishedTable::new(inner, stale)))
        .unwrap();
    assert_eq!(
        session
            .execute("SELECT COUNT(*) FROM old_report")
            .await
            .unwrap_err()
            .code,
        ErrorCode::PermissionDenied
    );
}

/// Grants `reader` the table; refuses every other role. The owner reads
/// through `owner_table_policy`, which masks the salary.
#[derive(Debug)]
struct StoreOwned(Arc<StoreOwners>);

impl PolicyProvider for StoreOwned {
    fn table_policy(
        &self,
        table: &TableReference,
        role: &str,
    ) -> lakespace_sql::error::Result<TablePolicy> {
        match role {
            "reader" => Ok(TablePolicy::default()),
            _ => Err(LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                format!("role {role} cannot read table {table}"),
            )),
        }
    }

    fn owner_table_policy(
        &self,
        table: &TableReference,
        _: &str,
    ) -> lakespace_sql::error::Result<TablePolicy> {
        assert_eq!(table.to_string(), "lakespace.public.emp");
        Ok(TablePolicy {
            row_filter: None,
            column_masks: vec![("salary".into(), lit(ScalarValue::Null))],
            bound: vec![],
        })
    }

    fn may_activate(&self, _: &str, _: &str) -> lakespace_sql::error::Result<bool> {
        Ok(false)
    }

    fn revision(&self) -> lakespace_sql::error::Result<String> {
        Ok("r".into())
    }

    fn owners(&self) -> Option<Arc<dyn OwnerLookup>> {
        Some(self.0.clone())
    }
}

/// `builder` owns `lakespace.public.emp` in the policy store; with `broken`,
/// every lookup fails.
#[derive(Debug, Default)]
struct StoreOwners {
    broken: bool,
    asked: Mutex<Vec<String>>,
}

#[async_trait::async_trait]
impl OwnerLookup for StoreOwners {
    async fn owner(&self, object: &Securable) -> lakespace_sql::error::Result<Option<String>> {
        self.asked.lock().unwrap().push(object.to_string());
        if self.broken {
            return Err(LakeSpaceError::new(
                ErrorCode::StorageUnavailable,
                "the policy store cannot be reached",
            ));
        }
        let emp = Securable::Table(TableReference::full("lakespace", "public", "emp"));
        Ok((*object == emp).then(|| "builder".to_owned()))
    }
}

fn execute_with(
    provider: Arc<dyn PolicyProvider>,
    role: &str,
    sql: &str,
) -> lakespace_sql::error::Result<Vec<String>> {
    let (role, sql) = (role.to_owned(), sql.to_owned());
    std::thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .build()
                .unwrap();
            let mut s = session(Some(&role));
            s.set_policy_provider(provider);
            let batches = rt.block_on(s.execute(&sql))?;
            let options = FormatOptions::default().with_null("NULL");
            let mut rows = Vec::new();
            for b in &batches {
                for r in 0..b.num_rows() {
                    rows.push(
                        b.columns()
                            .iter()
                            .map(|c| {
                                ArrayFormatter::try_new(c.as_ref(), &options)
                                    .unwrap()
                                    .value(r)
                                    .to_string()
                            })
                            .collect::<Vec<_>>()
                            .join("|"),
                    );
                }
            }
            Ok(rows)
        })
        .unwrap()
        .join()
        .unwrap()
}

/// The role that owns a table in the policy store reads it without a grant
/// (grammar/governance.md section 2), with the table's masks applied; a
/// role neither granted nor owning it is refused. The store is asked only
/// for a refused table.
#[test]
fn the_owner_in_the_policy_store_reads_its_table_under_its_policies() {
    let owners = Arc::new(StoreOwners::default());
    let provider: Arc<dyn PolicyProvider> = Arc::new(StoreOwned(owners.clone()));
    let q = "select name, salary from emp order by name";
    assert_eq!(
        execute_with(provider.clone(), "builder", q).unwrap(),
        ["ana|NULL", "bo|NULL", "cy|NULL"]
    );
    assert_eq!(
        *owners.asked.lock().unwrap(),
        ["table lakespace.public.emp".to_owned()]
    );
    // Through a subquery too.
    assert_eq!(
        execute_with(
            provider.clone(),
            "builder",
            "select count(*) from (select * from emp) e where e.name in (select name from emp)",
        )
        .unwrap(),
        ["3"]
    );
    let refused = execute_with(provider.clone(), "stranger", q).unwrap_err();
    assert_eq!(refused.code, ErrorCode::PermissionDenied, "{refused}");
    owners.asked.lock().unwrap().clear();
    assert_eq!(
        execute_with(provider.clone(), "reader", q).unwrap(),
        ["ana|300", "bo|200", "cy|100"]
    );
    assert!(owners.asked.lock().unwrap().is_empty());
}

/// A listing shows what a read allows: the owner of a table in the policy
/// store sees it in `SHOW TABLES` and `information_schema.tables` with no
/// grant (the role that created it), and a role neither granted nor owning
/// it does not.
#[test]
fn the_owner_in_the_policy_store_lists_its_table() {
    let provider: Arc<dyn PolicyProvider> = Arc::new(StoreOwned(Arc::new(StoreOwners::default())));
    let names = |role: &str, sql: &str| -> Vec<String> {
        execute_with(provider.clone(), role, sql)
            .unwrap()
            .into_iter()
            .map(|row| row.split('|').next().unwrap_or_default().to_owned())
            .collect()
    };
    for sql in ["SHOW TABLES", "SELECT name FROM information_schema.tables"] {
        assert!(names("builder", sql).contains(&"emp".to_owned()), "{sql}");
        assert!(names("reader", sql).contains(&"emp".to_owned()), "{sql}");
        assert!(!names("stranger", sql).contains(&"emp".to_owned()), "{sql}");
    }
}

/// [`StoreOwned`] whose store holds no `SELECT` and answers whether the
/// owner has `USAGE` on the table's database and schema: the gateway's
/// store-only mode, where no governance script holds that `USAGE`.
#[derive(Debug)]
struct StoreOwnedWithUsage {
    owners: Arc<StoreOwners>,
    usage: Arc<OwnerUsage>,
}

impl PolicyProvider for StoreOwnedWithUsage {
    fn table_policy(
        &self,
        table: &TableReference,
        role: &str,
    ) -> lakespace_sql::error::Result<TablePolicy> {
        StoreOwned(self.owners.clone()).table_policy(table, role)
    }

    fn owner_table_policy(
        &self,
        table: &TableReference,
        role: &str,
    ) -> lakespace_sql::error::Result<TablePolicy> {
        StoreOwned(self.owners.clone()).owner_table_policy(table, role)
    }

    fn may_activate(&self, _: &str, _: &str) -> lakespace_sql::error::Result<bool> {
        Ok(false)
    }

    fn revision(&self) -> lakespace_sql::error::Result<String> {
        Ok("r".into())
    }

    fn owners(&self) -> Option<Arc<dyn OwnerLookup>> {
        Some(self.owners.clone())
    }

    fn grants(&self) -> Option<Arc<dyn GrantLookup>> {
        Some(self.usage.clone())
    }
}

/// Grants nothing; answers the owner's `USAGE` with its value.
#[derive(Debug)]
struct OwnerUsage(Option<bool>);

#[async_trait::async_trait]
impl GrantLookup for OwnerUsage {
    async fn may(
        &self,
        _: &str,
        _: Privilege,
        _: &Securable,
    ) -> lakespace_sql::error::Result<bool> {
        Ok(false)
    }

    async fn owner_may_read(
        &self,
        role: &str,
        table: &TableReference,
    ) -> lakespace_sql::error::Result<Option<bool>> {
        assert_eq!(
            (role, table.to_string().as_str()),
            ("builder", "lakespace.public.emp")
        );
        Ok(self.0)
    }
}

/// An owner reads its table only when the grants hold `USAGE` on its
/// database and schema; grants that leave it to the provider (`None`) keep
/// the provider's answer.
#[test]
fn an_owner_without_usage_in_the_policy_store_is_refused() {
    let q = "select name, salary from emp order by name";
    for (usage, reads) in [(Some(false), false), (Some(true), true), (None, true)] {
        let provider: Arc<dyn PolicyProvider> = Arc::new(StoreOwnedWithUsage {
            owners: Arc::new(StoreOwners::default()),
            usage: Arc::new(OwnerUsage(usage)),
        });
        match execute_with(provider, "builder", q) {
            Ok(rows) => {
                assert!(reads, "{usage:?} read {rows:?}");
                assert_eq!(rows, ["ana|NULL", "bo|NULL", "cy|NULL"]);
            }
            Err(e) => {
                assert!(!reads, "{usage:?}: {e}");
                assert_eq!(e.code, ErrorCode::PermissionDenied, "{e}");
            }
        }
    }
}

#[test]
fn an_unreachable_policy_store_lets_no_owner_read() {
    let provider: Arc<dyn PolicyProvider> = Arc::new(StoreOwned(Arc::new(StoreOwners {
        broken: true,
        ..StoreOwners::default()
    })));
    let e = execute_with(provider.clone(), "builder", "select name from emp").unwrap_err();
    assert_eq!(e.code, ErrorCode::StorageUnavailable, "{e}");
    // A granted role is not held up by the store.
    execute_with(provider, "reader", "select name from emp").unwrap();
}

/// Grants `reader` the table; refuses every other role. A role granted
/// `SELECT` in the policy store reads through `granted_table_policy`, which
/// masks the salary.
#[derive(Debug)]
struct StoreGranted(Arc<StoreSelects>);

impl PolicyProvider for StoreGranted {
    fn table_policy(
        &self,
        table: &TableReference,
        role: &str,
    ) -> lakespace_sql::error::Result<TablePolicy> {
        StoreOwned(Arc::default()).table_policy(table, role)
    }

    fn granted_table_policy(
        &self,
        table: &TableReference,
        _: &str,
    ) -> lakespace_sql::error::Result<TablePolicy> {
        assert_eq!(table.to_string(), "lakespace.public.emp");
        Ok(TablePolicy {
            row_filter: None,
            column_masks: vec![("salary".into(), lit(ScalarValue::Null))],
            bound: vec![],
        })
    }

    fn may_activate(&self, _: &str, _: &str) -> lakespace_sql::error::Result<bool> {
        Ok(false)
    }

    fn revision(&self) -> lakespace_sql::error::Result<String> {
        Ok("r".into())
    }

    fn grants(&self) -> Option<Arc<dyn GrantLookup>> {
        Some(self.0.clone())
    }
}

/// `analyst` holds `SELECT` on `lakespace.public.emp` in the policy store; with
/// `broken`, every lookup fails.
#[derive(Debug, Default)]
struct StoreSelects {
    broken: bool,
    asked: Mutex<Vec<String>>,
}

#[async_trait::async_trait]
impl GrantLookup for StoreSelects {
    async fn may(
        &self,
        role: &str,
        privilege: Privilege,
        object: &Securable,
    ) -> lakespace_sql::error::Result<bool> {
        self.asked
            .lock()
            .unwrap()
            .push(format!("{role} {} {object}", privilege.as_str()));
        if self.broken {
            return Err(LakeSpaceError::new(
                ErrorCode::StorageUnavailable,
                "the policy store cannot be reached",
            ));
        }
        let emp = Securable::Table(TableReference::full("lakespace", "public", "emp"));
        Ok(role == "analyst" && privilege == Privilege::Select && *object == emp)
    }
}

/// A role granted `SELECT` in the policy store reads the table with the
/// table's policies applied; a role without the grant is refused, and a
/// role the provider grants is read as before without asking the store.
#[test]
fn a_select_granted_in_the_policy_store_reads_under_the_tables_policies() {
    let grants = Arc::new(StoreSelects::default());
    let provider: Arc<dyn PolicyProvider> = Arc::new(StoreGranted(grants.clone()));
    let q = "select name, salary from emp order by name";
    assert_eq!(
        execute_with(provider.clone(), "analyst", q).unwrap(),
        ["ana|NULL", "bo|NULL", "cy|NULL"]
    );
    assert_eq!(
        *grants.asked.lock().unwrap(),
        ["analyst SELECT table lakespace.public.emp".to_owned()]
    );
    let refused = execute_with(provider.clone(), "stranger", q).unwrap_err();
    assert_eq!(refused.code, ErrorCode::PermissionDenied, "{refused}");
    grants.asked.lock().unwrap().clear();
    assert_eq!(
        execute_with(provider, "reader", q).unwrap(),
        ["ana|300", "bo|200", "cy|100"]
    );
    assert!(grants.asked.lock().unwrap().is_empty());
}

#[test]
fn a_policy_store_that_cannot_answer_lets_no_grant_read() {
    let provider: Arc<dyn PolicyProvider> = Arc::new(StoreGranted(Arc::new(StoreSelects {
        broken: true,
        ..StoreSelects::default()
    })));
    let e = execute_with(provider.clone(), "analyst", "select name from emp").unwrap_err();
    assert_eq!(e.code, ErrorCode::StorageUnavailable, "{e}");
    execute_with(provider, "reader", "select name from emp").unwrap();
}

/// `analyst` is refused `emp` by the provider but holds `SELECT` and
/// `INSERT` on it in the policy store, and reads it filtered and masked.
/// `securityadmin` sees any role's access with the policies' expressions; a
/// role sees its own without them.
#[derive(Debug)]
struct Inspected;

impl PolicyProvider for Inspected {
    fn table_policy(
        &self,
        table: &TableReference,
        role: &str,
    ) -> lakespace_sql::error::Result<TablePolicy> {
        Err(LakeSpaceError::new(
            ErrorCode::PermissionDenied,
            format!("role {role} may not read {table}"),
        ))
    }

    fn granted_table_policy(
        &self,
        _: &TableReference,
        _: &str,
    ) -> lakespace_sql::error::Result<TablePolicy> {
        Ok(TablePolicy {
            row_filter: Some(col("dept").eq(lit("eng"))),
            column_masks: vec![("salary".into(), lit(0))],
            bound: vec![],
        })
    }

    fn may_activate(&self, _: &str, _: &str) -> lakespace_sql::error::Result<bool> {
        Ok(false)
    }

    fn revision(&self) -> lakespace_sql::error::Result<String> {
        Ok("r".into())
    }

    fn grants(&self) -> Option<Arc<dyn GrantLookup>> {
        Some(Arc::new(InspectedGrants))
    }
}

#[derive(Debug)]
struct InspectedGrants;

#[async_trait::async_trait]
impl GrantLookup for InspectedGrants {
    async fn may(
        &self,
        role: &str,
        privilege: Privilege,
        object: &Securable,
    ) -> lakespace_sql::error::Result<bool> {
        let emp = Securable::Table(TableReference::full("lakespace", "public", "emp"));
        Ok(role == "analyst"
            && *object == emp
            && matches!(privilege, Privilege::Select | Privilege::Insert))
    }

    async fn inspection(
        &self,
        role: &str,
        actor: &Actor,
    ) -> lakespace_sql::error::Result<Inspection> {
        Ok(match actor.role.as_str() {
            "securityadmin" => Inspection::Expressions,
            own if own == role => Inspection::Effects,
            _ => Inspection::Refused,
        })
    }
}

/// [`execute_with`] for a signed-in user, as `role`.
fn inspect_as(role: &str, sql: &str) -> lakespace_sql::error::Result<Vec<String>> {
    let (role, sql) = (role.to_owned(), sql.to_owned());
    std::thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .build()
                .unwrap();
            let mut s = session(None);
            s.set_policy_provider(Arc::new(Inspected));
            s.set_user("ana");
            s.set_role(&role);
            let batches = rt.block_on(s.execute(&sql))?;
            let options = FormatOptions::default().with_null("NULL");
            let mut rows = Vec::new();
            for b in &batches {
                for r in 0..b.num_rows() {
                    rows.push(
                        b.columns()
                            .iter()
                            .map(|c| {
                                ArrayFormatter::try_new(c.as_ref(), &options)
                                    .unwrap()
                                    .value(r)
                                    .to_string()
                            })
                            .collect::<Vec<_>>()
                            .join("|"),
                    );
                }
            }
            Ok(rows)
        })
        .unwrap()
        .join()
        .unwrap()
}

/// `SHOW EFFECTIVE ACCESS` answers with the checks that authorize a
/// statement and govern a scan: the privileges the role holds, how a scan
/// reads the table, and its filter and masks, with their expressions for an
/// administrator role only. Anyone else is refused, and so is a table that
/// does not exist.
#[test]
fn show_effective_access_reports_what_a_scan_and_a_statement_would_decide() {
    let sql = "show effective access to role Analyst on table emp";
    let admin = inspect_as("securityadmin", sql).unwrap();
    assert_eq!(
        admin[..3],
        [
            "privilege|SELECT|NULL",
            "privilege|INSERT|NULL",
            "read|grant|NULL",
        ]
    );
    assert_eq!(admin.len(), 5, "{admin:?}");
    assert!(
        admin[3].starts_with("row_filter|NULL|") && admin[3].contains("dept"),
        "{admin:?}"
    );
    assert!(
        admin[4].starts_with("mask|salary|") && admin[4] != "mask|salary|NULL",
        "{admin:?}"
    );

    // The role itself: the same findings without the expressions.
    assert_eq!(
        inspect_as("analyst", sql).unwrap(),
        [
            "privilege|SELECT|NULL",
            "privilege|INSERT|NULL",
            "read|grant|NULL",
            "row_filter|NULL|NULL",
            "mask|salary|NULL",
        ]
    );
    // A role nothing is granted to reads nothing.
    assert_eq!(
        inspect_as(
            "securityadmin",
            "show effective access to role stranger on table emp"
        )
        .unwrap(),
        ["read|refused|NULL"]
    );

    let e = inspect_as("reader", sql).unwrap_err();
    assert_eq!(e.code, ErrorCode::PermissionDenied, "{e}");
    let e = inspect_as(
        "securityadmin",
        "show effective access to role analyst on table nothing",
    )
    .unwrap_err();
    assert_eq!(e.code, ErrorCode::ObjectNotFound, "{e}");
    let e = inspect_as("securityadmin", "show effective access to role analyst").unwrap_err();
    assert_eq!(e.code, ErrorCode::SyntaxError, "{e}");
}
