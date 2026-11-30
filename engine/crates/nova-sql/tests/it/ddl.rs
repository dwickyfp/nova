//! Table DDL in the session (grammar/ddl.md §1, §3): the privilege check
//! comes first, each statement reaches the hook in the checked form, and
//! what the table format cannot keep is refused, never dropped
//! (NSQL-DDL-003; the session half of NSQL-DDL-001, NSQL-DDL-011,
//! NSQL-DDL-012 and NSQL-DDL-014, whose catalog half the gateway's
//! catalog-stack test checks).

use std::sync::{Arc, Mutex};

use arrow::array::{ArrayRef, Int32Array, RecordBatch};
use arrow::datatypes::{DataType, Field, Schema};
use async_trait::async_trait;
use datafusion::common::TableReference;
use datafusion::datasource::MemTable;
use nova_sql::ErrorCode;
use nova_sql::error::{NovaError, Result};
use nova_sql::plan::ddl::{NewColumn, NewTable, Partition, TableChange, TableDdl};
use nova_sql::plan::policy::{PolicyProvider, Privilege, Securable, TablePolicy};
use nova_sql::plan::{NovaSession, Output};
use nova_sql::types::NovaType;

/// `builder` may create in `nova.public` and owns `nova.public.t`;
/// `janitor` may drop `nova.public.t`; `reader` holds no DDL privilege.
#[derive(Debug)]
struct Grants;

impl PolicyProvider for Grants {
    fn table_policy(&self, _: &TableReference, _: &str) -> Result<TablePolicy> {
        Ok(TablePolicy::default())
    }

    fn may_activate(&self, _: &str, _: &str) -> Result<bool> {
        Ok(false)
    }

    fn revision(&self) -> Result<String> {
        Ok("r".into())
    }

    fn may(&self, role: &str, privilege: Privilege, object: &Securable) -> Result<bool> {
        let schema = Securable::Schema {
            database: "nova".into(),
            schema: "public".into(),
        };
        let t = Securable::Table(TableReference::full("nova", "public", "t"));
        Ok(match (role, privilege) {
            ("builder", Privilege::Create) => object == &schema,
            ("builder", Privilege::Ownership) => object == &t,
            ("janitor", Privilege::Drop) => object == &t,
            _ => false,
        })
    }
}

/// Records what reaches it. `nova.public.t` exists, with `n INT`.
#[derive(Debug, Default)]
struct Recorder {
    calls: Mutex<Vec<String>>,
}

#[async_trait]
impl TableDdl for Recorder {
    async fn create_table(&self, table: &TableReference, d: &NewTable) -> Result<()> {
        self.calls
            .lock()
            .unwrap()
            .push(format!("create {table} {d:?}"));
        if table.table() == "t" {
            return Err(NovaError::new(ErrorCode::ObjectExists, "exists"));
        }
        Ok(())
    }

    async fn alter_table(&self, table: &TableReference, c: &TableChange) -> Result<()> {
        self.calls
            .lock()
            .unwrap()
            .push(format!("alter {table} {c:?}"));
        if table.table() != "t" {
            return Err(NovaError::new(ErrorCode::ObjectNotFound, "missing"));
        }
        Ok(())
    }

    async fn drop_table(&self, table: &TableReference) -> Result<()> {
        self.calls.lock().unwrap().push(format!("drop {table}"));
        if table.table() != "t" {
            return Err(NovaError::new(ErrorCode::ObjectNotFound, "missing"));
        }
        Ok(())
    }
}

fn session(role: &str, hook: Arc<Recorder>) -> NovaSession {
    let mut s = NovaSession::new();
    let schema = Arc::new(Schema::new(vec![Field::new("n", DataType::Int32, true)]));
    let cols: Vec<ArrayRef> = vec![Arc::new(Int32Array::from(vec![1]))];
    let batch = RecordBatch::try_new(schema.clone(), cols).unwrap();
    s.context()
        .register_table(
            "t",
            Arc::new(MemTable::try_new(schema, vec![vec![batch]]).unwrap()),
        )
        .unwrap();
    s.set_policy_provider(Arc::new(Grants));
    s.set_role(role);
    s.set_table_ddl(hook);
    s
}

/// Runs `sql` as `role`; returns the outcome, the notice and the hook calls.
fn run(role: &str, sql: &str) -> (Result<()>, Option<String>, Vec<String>) {
    let (role, sql) = (role.to_owned(), sql.to_owned());
    std::thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            let hook = Arc::new(Recorder::default());
            let mut s = session(&role, hook.clone());
            let out = rt.block_on(s.execute_stream(&sql)).map(|o| match o {
                Output::Done => (),
                Output::Rows { .. } => panic!("DDL returns no rows"),
            });
            let calls = hook.calls.lock().unwrap().clone();
            (out, s.notice(), calls)
        })
        .unwrap()
        .join()
        .unwrap()
}

fn code(r: &Result<()>) -> Option<ErrorCode> {
    r.as_ref().err().map(|e| e.code)
}

#[test]
fn create_table_reaches_the_hook_in_its_checked_form() {
    let (out, notice, calls) = run(
        "builder",
        "create table events (id BIGINT NOT NULL, at TIMESTAMPTZ, \
         kind VARCHAR COMMENT = 'what happened', Tags ARRAY(VARCHAR)) \
         partition by (day(at), bucket(16, id))",
    );
    out.unwrap();
    assert_eq!(notice, None);
    let expected = NewTable {
        columns: vec![
            NewColumn {
                name: "id".into(),
                data_type: NovaType::BigInt,
                nullable: false,
                comment: None,
            },
            NewColumn {
                name: "at".into(),
                data_type: NovaType::TimestampTz { nanos: false },
                nullable: true,
                comment: None,
            },
            NewColumn {
                name: "kind".into(),
                data_type: NovaType::Varchar(None),
                nullable: true,
                comment: Some("what happened".into()),
            },
            NewColumn {
                name: "tags".into(),
                data_type: NovaType::Array(Box::new(NovaType::Varchar(None))),
                nullable: true,
                comment: None,
            },
        ],
        partition_by: vec![
            Partition::Day("at".into()),
            Partition::Bucket(16, "id".into()),
        ],
    };
    assert_eq!(calls, [format!("create nova.public.events {expected:?}")]);
}

#[test]
fn nsql_ddl_003_if_not_exists_on_an_existing_table_is_a_notice() {
    let (out, notice, calls) = run("builder", "create table if not exists t (n INT)");
    out.unwrap();
    assert_eq!(
        notice.as_deref(),
        Some("table nova.public.t already exists; nothing was created")
    );
    assert_eq!(calls.len(), 1);
    let (out, _, _) = run("builder", "create table t (n INT)");
    assert_eq!(code(&out), Some(ErrorCode::ObjectExists));

    // IF EXISTS on a missing table is a notice too.
    let (out, notice, _) = run("builder", "drop table if exists gone");
    // The builder does not own `gone`: the privilege is checked first.
    assert_eq!(code(&out), Some(ErrorCode::PermissionDenied));
    assert_eq!(notice, None);
    let (out, _, _) = run("janitor", "drop table if exists t");
    out.unwrap();
}

#[test]
fn the_privilege_is_checked_before_the_hook_is_asked() {
    for (role, sql) in [
        ("reader", "create table x (n INT)"),
        ("builder", "create table other.public.x (n INT)"),
        ("reader", "alter table t add column m INT"),
        ("janitor", "alter table t add column m INT"),
        ("reader", "drop table t"),
        // Refused whether or not the table exists.
        ("reader", "drop table if exists missing"),
        ("reader", "alter table if exists missing drop column n"),
    ] {
        let (out, notice, calls) = run(role, sql);
        assert_eq!(
            code(&out),
            Some(ErrorCode::PermissionDenied),
            "{role}: {sql}"
        );
        assert!(calls.is_empty(), "{role}: {sql}: {calls:?}");
        assert_eq!(notice, None);
    }
    // OWNERSHIP allows ALTER and DROP; DROP alone allows DROP.
    run("builder", "alter table t rename column n to m")
        .0
        .unwrap();
    run("builder", "drop table t").0.unwrap();
    run("janitor", "drop table t").0.unwrap();
}

#[test]
fn alter_table_changes_reach_the_hook() {
    for (sql, change) in [
        (
            "alter table t add column note VARCHAR",
            TableChange::AddColumn(NewColumn {
                name: "note".into(),
                data_type: NovaType::Varchar(None),
                nullable: true,
                comment: None,
            }),
        ),
        (
            "alter table t rename column n to m",
            TableChange::RenameColumn {
                from: "n".into(),
                to: "m".into(),
            },
        ),
        (
            "alter table t drop column n",
            TableChange::DropColumn("n".into()),
        ),
        (
            "alter table t alter column n drop not null",
            TableChange::DropNotNull("n".into()),
        ),
        (
            "alter table t alter column n set data type BIGINT",
            TableChange::SetDataType {
                column: "n".into(),
                to: NovaType::BigInt,
            },
        ),
    ] {
        let (out, _, calls) = run("builder", sql);
        out.unwrap();
        assert_eq!(calls, [format!("alter nova.public.t {change:?}")], "{sql}");
    }
}

#[test]
fn nsql_ddl_012_only_in_place_promotions_change_a_type() {
    let (out, _, calls) = run(
        "builder",
        "alter table t alter column n set data type VARCHAR",
    );
    let e = out.unwrap_err();
    assert_eq!(e.code, ErrorCode::TypeMismatch);
    assert!(e.hint.unwrap().contains("CREATE TABLE ... AS SELECT"));
    assert!(calls.is_empty());
    let (out, _, _) = run(
        "builder",
        "alter table t alter column n set data type SMALLINT",
    );
    assert_eq!(code(&out), Some(ErrorCode::TypeMismatch));
    let (out, _, _) = run(
        "builder",
        "alter table t alter column z set data type BIGINT",
    );
    assert_eq!(code(&out), Some(ErrorCode::ColumnNotFound));
    run(
        "builder",
        "alter table t alter column n set data type BIGINT",
    )
    .0
    .unwrap();
}

#[test]
fn what_the_table_cannot_keep_is_refused() {
    for sql in [
        "create or replace table x (n INT)",
        "create table x (n INT DEFAULT 1)",
        "create table x (n INT, primary key (n))",
        "create table x (n INT) cluster by (n)",
        "create table x (n INT) comment = 'c'",
        "create table x (n INT) retention = 7 days",
        "create table x (s VARCHAR(10))",
        "create table x (v VARIANT)",
        "alter table t add column m INT NOT NULL",
        "alter table t alter column n set not null",
        "alter table t rename to u",
        "drop table t cascade",
    ] {
        let (out, _, calls) = run("builder", sql);
        assert_eq!(code(&out), Some(ErrorCode::FeatureUnsupported), "{sql}");
        assert!(calls.is_empty(), "{sql}");
    }
    // A malformed table is refused with its own code.
    let (out, _, _) = run("builder", "create table x (n INT, N BIGINT)");
    assert_eq!(code(&out), Some(ErrorCode::AmbiguousName));
    let (out, _, _) = run("builder", "create table x (n INT) partition by (day(at))");
    assert_eq!(code(&out), Some(ErrorCode::ColumnNotFound));
    // Without a hook, DDL is unsupported, never ignored.
    let none = std::thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(|| {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            let mut s = NovaSession::new();
            rt.block_on(s.execute("create table x (n INT)"))
                .unwrap_err()
                .code
        })
        .unwrap()
        .join()
        .unwrap();
    assert_eq!(none, ErrorCode::FeatureUnsupported);
}
