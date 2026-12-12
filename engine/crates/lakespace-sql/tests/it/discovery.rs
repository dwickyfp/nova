//! Discovery (grammar/ddl.md §7): `information_schema`, `SHOW <kinds>` and
//! `DESCRIBE TABLE | VIEW` show what the active role may read, nothing more
//! (NSQL-SHOW-001, NSQL-SHOW-002, NSQL-SHOW-003, NSQL-SHOW-004, NSQL-SHOW-005).

use std::sync::Arc;

use arrow::array::{ArrayRef, Int32Array, RecordBatch, StringArray};
use arrow::datatypes::{DataType, Field, Schema};
use arrow::util::display::{ArrayFormatter, FormatOptions};
use datafusion::catalog::{MemoryCatalogProvider, MemorySchemaProvider};
use datafusion::common::{ScalarValue, TableReference};
use datafusion::datasource::MemTable;
use datafusion::prelude::lit;
use lakespace_sql::ErrorCode;
use lakespace_sql::error::LakeSpaceError;
use lakespace_sql::plan::discovery::WARNING;
use lakespace_sql::plan::policy::{PolicyProvider, TablePolicy};
use lakespace_sql::plan::{LakeSpaceSession, Output};

/// `analyst` reads `lakespace.public.emp` (salary masked) and `lakespace.hr.pay`;
/// `admin` reads everything; nobody else reads anything.
#[derive(Debug)]
struct Grants;

impl PolicyProvider for Grants {
    fn table_policy(
        &self,
        table: &TableReference,
        role: &str,
    ) -> lakespace_sql::error::Result<TablePolicy> {
        match (role, table.to_string().as_str()) {
            ("admin", _) => Ok(TablePolicy::default()),
            ("analyst", "lakespace.public.emp") => Ok(TablePolicy {
                row_filter: None,
                column_masks: vec![("salary".into(), lit(ScalarValue::Null))],
                bound: vec![],
            }),
            ("analyst", "lakespace.hr.pay") => Ok(TablePolicy::default()),
            _ => Err(LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                format!("role {role} cannot read table {table}"),
            )),
        }
    }

    fn may_activate(&self, _user: &str, _role: &str) -> lakespace_sql::error::Result<bool> {
        Ok(false)
    }

    fn revision(&self) -> lakespace_sql::error::Result<String> {
        Ok("r1".into())
    }
}

fn table() -> Arc<MemTable> {
    let schema = Arc::new(Schema::new(vec![
        Field::new("name", DataType::Utf8, false),
        Field::new("salary", DataType::Int32, false),
    ]));
    let cols: Vec<ArrayRef> = vec![
        Arc::new(StringArray::from(vec!["ana"])),
        Arc::new(Int32Array::from(vec![300])),
    ];
    let batch = RecordBatch::try_new(schema.clone(), cols).unwrap();
    Arc::new(MemTable::try_new(schema, vec![vec![batch]]).unwrap())
}

/// Tables `lakespace.public.emp`, `lakespace.public.Emp_Archive`, `lakespace.hr.pay`,
/// `other.public.secret`, and the view `lakespace.public.emp_names`.
async fn session(role: &str) -> LakeSpaceSession {
    let mut s = LakeSpaceSession::new();
    let ctx = s.context();
    for (database, schema, name) in [
        ("lakespace", "public", "emp"),
        ("lakespace", "public", "Emp_Archive"),
        ("lakespace", "hr", "pay"),
        ("other", "public", "secret"),
    ] {
        let catalog = match ctx.catalog(database) {
            Some(c) => c,
            None => {
                ctx.register_catalog(database, Arc::new(MemoryCatalogProvider::new()));
                ctx.catalog(database).unwrap()
            }
        };
        if catalog.schema(schema).is_none() {
            catalog
                .register_schema(schema, Arc::new(MemorySchemaProvider::new()))
                .unwrap();
        }
        catalog
            .schema(schema)
            .unwrap()
            .register_table(name.into(), table())
            .unwrap();
    }
    let view = ctx
        .sql("select name from lakespace.public.emp")
        .await
        .unwrap()
        .into_view();
    ctx.catalog("lakespace")
        .unwrap()
        .schema("public")
        .unwrap()
        .register_table("emp_names".into(), view)
        .unwrap();
    s.set_policy_provider(Arc::new(Grants));
    s.set_role(role);
    s
}

async fn rows(
    s: &mut LakeSpaceSession,
    sql: &str,
) -> lakespace_sql::error::Result<(Arc<Schema>, Vec<Vec<String>>)> {
    let batches = s.execute(sql).await?;
    let schema = batches
        .first()
        .map(|b| b.schema())
        .unwrap_or_else(|| Arc::new(Schema::empty()));
    Ok((schema, text(&batches)))
}

fn text(batches: &[RecordBatch]) -> Vec<Vec<String>> {
    let options = FormatOptions::default().with_null("NULL");
    let mut out = vec![];
    for b in batches {
        let formatters: Vec<_> = b
            .columns()
            .iter()
            .map(|c| ArrayFormatter::try_new(c.as_ref(), &options).unwrap())
            .collect();
        for row in 0..b.num_rows() {
            out.push(
                formatters
                    .iter()
                    .map(|f| f.value(row).to_string())
                    .collect(),
            );
        }
    }
    out
}

fn column_names(schema: &Schema) -> Vec<String> {
    schema.fields().iter().map(|f| f.name().clone()).collect()
}

async fn nsql_show_001_show_returns_its_information_schema_view_body() {
    let mut s = session("admin").await;
    for (show, view) in [
        (
            "show databases",
            "select * from information_schema.databases",
        ),
        (
            "show schemas in database lakespace",
            "select * from information_schema.schemata where database_name = 'lakespace'",
        ),
        (
            "show tables",
            "select * from information_schema.tables \
             where database_name = 'lakespace' and schema_name = 'public'",
        ),
        (
            "show views in account",
            "select * from information_schema.views",
        ),
        (
            "show columns in table emp",
            "select * from lakespace.information_schema.columns \
             where schema_name = 'public' and table_name = 'emp'",
        ),
    ] {
        let (shown_schema, shown) = rows(&mut s, show).await.unwrap();
        let (view_schema, viewed) = rows(&mut s, view).await.unwrap();
        assert_eq!(
            column_names(&shown_schema),
            column_names(&view_schema),
            "{show}"
        );
        assert_eq!(shown, viewed, "{show}");
        assert!(!shown.is_empty(), "{show}");
    }

    let (schema, tables) = rows(&mut s, "show tables in account").await.unwrap();
    assert_eq!(
        column_names(&schema),
        [
            "name",
            "database_name",
            "schema_name",
            "owner_role",
            "created_at",
            "comment"
        ]
    );
    let names: Vec<_> = tables.iter().map(|r| r[..3].join(".")).collect();
    assert_eq!(
        names,
        [
            "pay.lakespace.hr",
            "Emp_Archive.lakespace.public",
            "emp.lakespace.public",
            "secret.other.public"
        ]
    );
    // A view is not a table, and a table is not a view.
    let (_, views) = rows(&mut s, "show views in account").await.unwrap();
    assert_eq!(
        views.iter().map(|r| r[0].as_str()).collect::<Vec<_>>(),
        ["emp_names"]
    );

    // Views of objects the session lists through its hook hold the rows
    // SHOW lists for the database (none without one).
    for (show, view) in [
        (
            "show streams in database lakespace",
            "select * from information_schema.streams",
        ),
        (
            "show tasks in database lakespace",
            "select * from lakespace.information_schema.tasks",
        ),
        (
            "show loads in database lakespace",
            "select * from lakespace.information_schema.loads",
        ),
        (
            "show task runs in database lakespace",
            "select * from lakespace.information_schema.task_runs",
        ),
        (
            "show dynamic tables in database lakespace",
            "select * from information_schema.dynamic_tables",
        ),
    ] {
        let (shown_schema, shown) = rows(&mut s, show).await.unwrap();
        let (view_schema, viewed) = rows(&mut s, view).await.unwrap();
        assert_eq!(
            column_names(&shown_schema),
            column_names(&view_schema),
            "{show}"
        );
        assert_eq!(shown, viewed, "{show}");
    }

    let (task_schema, tasks) = rows(&mut s, "show tasks").await.unwrap();
    assert!(tasks.is_empty());
    assert!(column_names(&task_schema).contains(&"schedule".to_owned()));
    // A scope the kind does not take is refused.
    let e = s
        .execute("show databases in schema public")
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::SyntaxError);
    let e = s
        .execute("select * from information_schema.objects")
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::ObjectNotFound);
}

async fn nsql_show_002_like_is_case_insensitive_body() {
    let mut s = session("admin").await;
    let (_, shown) = rows(&mut s, "show tables like 'EMP%'").await.unwrap();
    assert_eq!(
        shown.iter().map(|r| r[0].as_str()).collect::<Vec<_>>(),
        ["Emp_Archive", "emp"]
    );
    let (_, shown) = rows(&mut s, "show tables like 'e_p'").await.unwrap();
    assert_eq!(
        shown.iter().map(|r| r[0].as_str()).collect::<Vec<_>>(),
        ["emp"]
    );
    let (_, shown) = rows(&mut s, "show databases like 'LAKESPACE'")
        .await
        .unwrap();
    assert_eq!(
        shown.iter().map(|r| r[0].as_str()).collect::<Vec<_>>(),
        ["lakespace"]
    );
}

async fn nsql_show_003_a_result_cut_by_the_server_limit_says_so_body() {
    let mut s = session("admin").await;
    s.set_show_limit(2);
    let batches = match s.execute_stream("show tables in account").await.unwrap() {
        Output::Rows { schema, stream } => {
            assert!(
                schema
                    .metadata()
                    .get(WARNING)
                    .is_some_and(|w| w.contains("server limit of 2")),
                "{:?}",
                schema.metadata()
            );
            futures::TryStreamExt::try_collect::<Vec<_>>(stream)
                .await
                .unwrap()
        }
        Output::Done => panic!("SHOW returns rows"),
    };
    assert_eq!(text(&batches).len(), 2);

    // A LIMIT the client wrote is no truncation, nor is a result that fits.
    for sql in ["show tables in account limit 1", "show databases"] {
        let Output::Rows { schema, .. } = s.execute_stream(sql).await.unwrap() else {
            panic!("SHOW returns rows")
        };
        assert!(schema.metadata().get(WARNING).is_none(), "{sql}");
    }
    let (_, one) = rows(&mut s, "show tables in account limit 1")
        .await
        .unwrap();
    assert_eq!(one.len(), 1);
    // A LIMIT above the server limit is cut and says so.
    let Output::Rows { schema, .. } = s
        .execute_stream("show tables in account limit 100")
        .await
        .unwrap()
    else {
        panic!("SHOW returns rows")
    };
    assert!(schema.metadata().get(WARNING).is_some());
}

async fn nsql_show_005_describe_returns_one_row_per_column_body() {
    let mut s = session("analyst").await;
    let (schema, described) = rows(&mut s, "describe table emp").await.unwrap();
    assert_eq!(
        column_names(&schema),
        ["name", "data_type", "is_nullable", "comment"]
    );
    // The masked column reads as NULL, so it describes as nullable.
    assert_eq!(
        described,
        [
            ["name", "VARCHAR", "false", "NULL"],
            ["salary", "INT", "true", "NULL"]
        ]
    );
    // DESCRIBE is the columns view of the table.
    let (_, viewed) = rows(
        &mut s,
        "select name, data_type, is_nullable, comment from information_schema.columns \
         where schema_name = 'public' and table_name = 'emp' order by ordinal_position",
    )
    .await
    .unwrap();
    assert_eq!(described, viewed);

    let mut admin = session("admin").await;
    let (_, view) = rows(&mut admin, "describe view emp_names").await.unwrap();
    assert_eq!(view, [["name", "VARCHAR", "false", "NULL"]]);
    let e = admin.execute("describe view emp").await.unwrap_err();
    assert_eq!(e.code, ErrorCode::ObjectNotFound);
    assert_eq!(e.hint.as_deref(), Some("use DESCRIBE TABLE"));
    let e = admin.execute("describe table missing").await.unwrap_err();
    assert_eq!(e.code, ErrorCode::ObjectNotFound);
    // Another kind: one row per property of its SHOW row.
    let (schema, database) = rows(&mut admin, "describe database lakespace")
        .await
        .unwrap();
    assert_eq!(
        column_names(&schema),
        ["property", "value", "default", "source"]
    );
    assert_eq!(
        database,
        [
            ["name", "lakespace", "NULL", "SYSTEM"],
            ["owner_role", "NULL", "NULL", "SYSTEM"],
            ["created_at", "NULL", "NULL", "SYSTEM"],
            ["comment", "NULL", "NULL", "DEFAULT"]
        ]
    );
    let (_, schema) = rows(&mut admin, "describe schema lakespace.hr")
        .await
        .unwrap();
    assert_eq!(
        schema.iter().map(|r| r[..2].join("=")).collect::<Vec<_>>(),
        [
            "name=hr",
            "database_name=lakespace",
            "owner_role=NULL",
            "created_at=NULL",
            "comment=NULL"
        ]
    );
    let (_, current) = rows(&mut admin, "describe schema hr").await.unwrap();
    assert_eq!(current, schema);
    // A database or schema the role reads nothing in is not found.
    let mut analyst = session("analyst").await;
    for sql in [
        "describe database other",
        "describe schema lakespace.nothing",
    ] {
        let e = analyst.execute(sql).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::ObjectNotFound, "{sql}");
    }
    let e = admin
        .execute("describe database lakespace.public")
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::SyntaxError);
    // A kind with no objects yet is not served.
    let e = admin.execute("describe connection c").await.unwrap_err();
    assert_eq!(e.code, ErrorCode::FeatureUnsupported);
}

/// NSQL-SHOW-004: `SHOW` and `information_schema` list only what the
/// active role may see.
async fn nsql_show_004_show_lists_only_what_the_role_may_see_body() {
    let mut s = session("analyst").await;
    let (_, databases) = rows(&mut s, "show databases").await.unwrap();
    assert_eq!(
        databases.iter().map(|r| r[0].as_str()).collect::<Vec<_>>(),
        ["lakespace"]
    );
    let (_, schemas) = rows(&mut s, "show schemas").await.unwrap();
    assert_eq!(
        schemas.iter().map(|r| r[0].as_str()).collect::<Vec<_>>(),
        ["hr", "public"]
    );
    let (_, tables) = rows(&mut s, "show tables in account").await.unwrap();
    assert_eq!(
        tables.iter().map(|r| r[..3].join(".")).collect::<Vec<_>>(),
        ["pay.lakespace.hr", "emp.lakespace.public"]
    );
    let (_, columns) = rows(
        &mut s,
        "select table_name, name, data_type, is_nullable from information_schema.columns \
         where table_name = 'emp'",
    )
    .await
    .unwrap();
    assert_eq!(
        columns,
        [
            ["emp", "name", "VARCHAR", "false"],
            ["emp", "salary", "INT", "true"]
        ]
    );
    // The information_schema of a database the role reads nothing in is
    // empty, whether or not the database exists.
    for sql in [
        "select * from other.information_schema.tables",
        "select * from nowhere.information_schema.tables",
    ] {
        let (_, none) = rows(&mut s, sql).await.unwrap();
        assert!(none.is_empty(), "{sql}");
    }
    // A table without a grant is refused, as a read of it is.
    let e = s
        .execute("describe table other.public.secret")
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::PermissionDenied);
    // A view reads as its tables do: the role reads emp, so it reads the view.
    let (_, view) = rows(&mut s, "describe view lakespace.public.emp_names")
        .await
        .unwrap();
    assert_eq!(view, [["name", "VARCHAR", "false", "NULL"]]);

    // EXPLAIN names the view as written, and no policy is noted for it.
    let (_, plan) = rows(&mut s, "explain select name from information_schema.tables")
        .await
        .unwrap();
    let plan = plan.concat().join("\n");
    assert!(
        plan.contains("lakespace.information_schema.tables"),
        "{plan}"
    );
    assert!(!plan.contains("lakespace$info"), "{plan}");
    assert!(!plan.contains("lakespace_policy"), "{plan}");
}

/// Runs a test on a thread with room for the planner's recursion.
fn big(f: impl std::future::Future<Output = ()> + Send + 'static) {
    let t = std::thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(move || {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(f)
        })
        .unwrap();
    if let Err(p) = t.join() {
        std::panic::resume_unwind(p);
    }
}

#[test]
fn nsql_show_001_show_returns_its_information_schema_view() {
    big(nsql_show_001_show_returns_its_information_schema_view_body());
}

#[test]
fn nsql_show_002_like_is_case_insensitive() {
    big(nsql_show_002_like_is_case_insensitive_body());
}

#[test]
fn nsql_show_003_a_result_cut_by_the_server_limit_says_so() {
    big(nsql_show_003_a_result_cut_by_the_server_limit_says_so_body());
}

#[test]
fn nsql_show_005_describe_returns_one_row_per_column() {
    big(nsql_show_005_describe_returns_one_row_per_column_body());
}

#[test]
fn nsql_show_004_show_lists_only_what_the_role_may_see() {
    big(nsql_show_004_show_lists_only_what_the_role_may_see_body());
}
