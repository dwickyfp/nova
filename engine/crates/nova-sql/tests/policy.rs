//! The policy-injection hook: row filters and column masks from a
//! `PolicyProvider`, keyed by the active role, fail closed.

use std::sync::Arc;

use arrow::array::{ArrayRef, Int32Array, RecordBatch, StringArray};
use arrow::datatypes::{DataType, Field, Schema};
use arrow::util::display::{ArrayFormatter, FormatOptions};
use datafusion::common::{ScalarValue, TableReference};
use datafusion::datasource::MemTable;
use datafusion::prelude::{col, lit};
use nova_sql::plan::NovaSession;
use nova_sql::plan::policy::{PolicyProvider, TablePolicy};
use nova_sql::{ErrorCode, NovaError};

#[derive(Debug)]
struct Rules;

impl PolicyProvider for Rules {
    fn table_policy(
        &self,
        table: &TableReference,
        role: &str,
    ) -> nova_sql::error::Result<TablePolicy> {
        if table.table() != "emp" {
            return Ok(TablePolicy::default());
        }
        match role {
            "admin" => Ok(TablePolicy::default()),
            "analyst" => Ok(TablePolicy {
                row_filter: Some(col("dept").eq(lit("eng"))),
                column_masks: vec![("salary".into(), lit(ScalarValue::Null))],
            }),
            "auditor" => Ok(TablePolicy {
                row_filter: None,
                column_masks: vec![("name".into(), lit("***"))],
            }),
            "misconfigured" => Ok(TablePolicy {
                row_filter: None,
                column_masks: vec![("nope".into(), lit(1))],
            }),
            "unreachable" => Err(NovaError::new(
                ErrorCode::StorageUnavailable,
                "the policy store cannot be reached",
            )),
            // A role with no policy branch sees no rows.
            _ => Ok(TablePolicy {
                row_filter: Some(lit(false)),
                column_masks: vec![],
            }),
        }
    }
}

fn session(role: Option<&str>) -> NovaSession {
    let mut s = NovaSession::new();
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

fn execute(role: Option<&str>, sql: &str) -> nova_sql::error::Result<Vec<String>> {
    let (role, sql) = (role.map(str::to_owned), sql.to_owned());
    std::thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .build()
                .unwrap();
            let batches = rt.block_on(session(role.as_deref()).collect(&sql))?;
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
fn current_role_is_the_active_role() {
    assert_eq!(rows("analyst", "select current_role()"), ["analyst"]);
    let mut s = NovaSession::new();
    s.set_role("admin");
    assert_eq!(s.role(), Some("admin"));
}
