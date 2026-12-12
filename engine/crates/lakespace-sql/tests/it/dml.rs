//! `INSERT` in the session (grammar/dml.md §1): the frontend half of
//! NSQL-DML-001, NSQL-DML-003 and NSQL-DML-004, and `BY NAME` through the
//! session (NSQL-DML-002). The hook here keeps the target's rows in memory
//! and commits only when every row arrived; the gateway's catalog-stack test
//! writes real Iceberg tables.

use std::sync::{Arc, Mutex};

use arrow::array::{Array, AsArray, Int32Array, RecordBatch, StringArray};
use arrow::datatypes::{DataType, Field, Schema};
use arrow::util::display::{ArrayFormatter, FormatOptions};
use async_trait::async_trait;
use datafusion::common::{ScalarValue, TableReference};
use datafusion::datasource::MemTable;
use datafusion::execution::SendableRecordBatchStream;
use datafusion::prelude::{col, lit};
use futures::StreamExt;
use lakespace_sql::ErrorCode;
use lakespace_sql::error::{LakeSpaceError, Result};
use lakespace_sql::plan::LakeSpaceSession;
use lakespace_sql::plan::dml::{InsertColumn, ROWS_AFFECTED, ROWS_INSERTED, TableWrite};
use lakespace_sql::plan::merge::{BoundMerge, MatchedAction, MergeBase, MergeTarget};
use lakespace_sql::plan::policy::{PolicyProvider, Privilege, Securable, TablePolicy};

mod merge_authorization;
mod merge_by_name;
mod merge_clauses;
mod merge_values;

/// `owner` owns `t`; `writer` may insert into `t` and reads `src`;
/// `analyst` reads `src` through a row filter and a mask, may insert into
/// and delete from `t`, and reads `t` through a row filter; `overwriter` may
/// insert and delete and reads `t` whole but not `src`; `reader` reads
/// `src` only.
#[derive(Debug)]
struct Grants;

impl PolicyProvider for Grants {
    fn table_policy(&self, table: &TableReference, role: &str) -> Result<TablePolicy> {
        match (role, table.table()) {
            ("analyst" | "merger", "src") => Ok(TablePolicy {
                row_filter: Some(col("dept").eq(lit("eng"))),
                column_masks: vec![("salary".into(), lit(ScalarValue::Int32(None)))],
                bound: vec![],
            }),
            ("analyst", "t") => Ok(TablePolicy {
                row_filter: Some(col("id").gt(lit(0i64))),
                column_masks: vec![],
                bound: vec![],
            }),
            ("masked_reader" | "masked_updater", "t") => Ok(TablePolicy {
                column_masks: vec![("name".into(), lit("***"))],
                ..TablePolicy::default()
            }),
            ("owner" | "writer" | "reader", "src")
            | ("owner" | "overwriter" | "merger", "t")
            | ("owner", "d" | "w") => Ok(TablePolicy::default()),
            _ => Err(LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                format!("role {role} cannot read {table}"),
            )),
        }
    }

    fn may_activate(&self, _: &str, _: &str) -> Result<bool> {
        Ok(false)
    }

    fn revision(&self) -> Result<String> {
        Ok("r".into())
    }

    fn may(&self, role: &str, privilege: Privilege, _: &Securable) -> Result<bool> {
        Ok(match role {
            "owner" => privilege == Privilege::Ownership,
            "writer" => privilege == Privilege::Insert,
            "masked_updater" => privilege == Privilege::Update,
            "merger" => matches!(privilege, Privilege::Insert | Privilege::Update),
            "analyst" | "overwriter" => matches!(privilege, Privilege::Insert | Privilege::Delete),
            _ => false,
        })
    }
}

/// The target `t (id BIGINT NOT NULL, name VARCHAR, qty INT)`, `d` with a
/// column default the store cannot give as a value, `w` with the write
/// default 5 for `qty`, and `v`, a view.
#[derive(Debug, Default)]
struct Store {
    /// `t`'s rows as `id|name|qty`.
    rows: Mutex<Vec<String>>,
    merges: Mutex<Vec<BoundMerge>>,
    /// Commits made: one per successful INSERT with rows.
    commits: Mutex<Vec<(bool, u64)>>,
}

fn t_columns() -> Vec<InsertColumn> {
    vec![
        InsertColumn {
            name: "id".into(),
            data_type: DataType::Int64,
            nullable: false,
            has_default: false,
            write_default: None,
            extension: Default::default(),
        },
        InsertColumn {
            name: "name".into(),
            data_type: DataType::Utf8,
            nullable: true,
            has_default: false,
            write_default: None,
            extension: Default::default(),
        },
        InsertColumn {
            name: "qty".into(),
            data_type: DataType::Int32,
            nullable: true,
            has_default: false,
            write_default: None,
            extension: Default::default(),
        },
    ]
}

fn format_rows(batches: &[RecordBatch]) -> Vec<String> {
    let options = FormatOptions::default().with_null("NULL");
    let mut rows = vec![];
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

#[async_trait]
impl TableWrite for Store {
    async fn merge_target(&self, table: &TableReference) -> Result<Option<MergeTarget>> {
        Ok(self.insert_target(table).await?.map(|columns| MergeTarget {
            columns,
            base: MergeBase {
                table_uuid: "t-uuid".into(),
                schema_id: 3,
                snapshot_id: Some(7),
            },
        }))
    }

    async fn merge(&self, table: &TableReference, merge: BoundMerge) -> Result<u64> {
        assert!(
            ["lakespace.public.t", "lakespace.public.w"].contains(&table.to_string().as_str()),
            "{table}"
        );
        self.merges.lock().unwrap().push(merge);
        // The count belongs to the writer, independent of source row count.
        Ok(5)
    }

    async fn insert_target(&self, table: &TableReference) -> Result<Option<Vec<InsertColumn>>> {
        Ok(match table.to_string().as_str() {
            "lakespace.public.t" => Some(t_columns()),
            "lakespace.public.d" => {
                let mut c = t_columns();
                c[2].has_default = true;
                Some(c)
            }
            "lakespace.public.w" => {
                let mut c = t_columns();
                c[2].has_default = true;
                c[2].write_default = Some(ScalarValue::Int32(Some(5)));
                Some(c)
            }
            "lakespace.public.v" => {
                return Err(LakeSpaceError::new(
                    ErrorCode::FeatureUnsupported,
                    "v is not a table",
                ));
            }
            _ => None,
        })
    }

    async fn insert(
        &self,
        table: &TableReference,
        overwrite: bool,
        mut rows: SendableRecordBatchStream,
        consumes: &[lakespace_sql::plan::streams::ConsumedStream],
    ) -> Result<u64> {
        assert!(consumes.is_empty());
        assert_eq!(table.to_string(), "lakespace.public.t");
        let schema = rows.schema();
        let names: Vec<&str> = schema.fields().iter().map(|f| f.name().as_str()).collect();
        assert_eq!(names, ["id", "name", "qty"]);
        assert!(!schema.field(0).is_nullable());
        let mut batches = vec![];
        while let Some(b) = rows.next().await {
            // A failed row stream commits nothing.
            batches.push(b.map_err(lakespace_sql::plan::engine_error)?);
        }
        let new = format_rows(&batches);
        let n = new.len() as u64;
        let mut stored = self.rows.lock().unwrap();
        if overwrite {
            stored.clear();
        }
        stored.extend(new);
        self.commits.lock().unwrap().push((overwrite, n));
        Ok(n)
    }
}

impl Store {
    fn rows(&self) -> Vec<String> {
        let mut r = self.rows.lock().unwrap().clone();
        r.sort();
        r
    }

    fn commits(&self) -> Vec<(bool, u64)> {
        self.commits.lock().unwrap().clone()
    }
}

/// `src (dept, name, salary)`: ana and bo in eng, cy in ops.
fn src() -> Arc<MemTable> {
    let schema = Arc::new(Schema::new(vec![
        Field::new("dept", DataType::Utf8, false),
        Field::new("name", DataType::Utf8, false),
        Field::new("salary", DataType::Int32, false),
    ]));
    let batch = RecordBatch::try_new(
        schema.clone(),
        vec![
            Arc::new(StringArray::from(vec!["eng", "eng", "ops"])),
            Arc::new(StringArray::from(vec!["ana", "bo", "cy"])),
            Arc::new(Int32Array::from(vec![300, 200, 100])),
        ],
    )
    .unwrap();
    Arc::new(MemTable::try_new(schema, vec![vec![batch]]).unwrap())
}

/// `t` as a query reads it. Its rows live in the hook, not here.
fn t_read() -> Arc<MemTable> {
    let schema = Arc::new(Schema::new(
        t_columns()
            .into_iter()
            .map(|c| Field::new(c.name, c.data_type, c.nullable))
            .collect::<Vec<_>>(),
    ));
    Arc::new(MemTable::try_new(schema, vec![vec![]]).unwrap())
}

/// Runs `sqls` in order as `role` in one session; returns the last one's
/// rows, `|`-joined, with whether its schema names an affected-row count.
fn session_run(store: &Arc<Store>, role: &str, sqls: &[&str]) -> Result<(Vec<String>, bool)> {
    let (store, role) = (store.clone(), role.to_owned());
    let sqls: Vec<String> = sqls.iter().map(|s| s.to_string()).collect();
    std::thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            let mut s = LakeSpaceSession::new();
            s.context().register_table("src", src()).unwrap();
            // `t` is read to plan MERGE's `UPDATE SET` values.
            s.context().register_table("t", t_read()).unwrap();
            s.context().register_table("w", t_read()).unwrap();
            s.set_policy_provider(Arc::new(Grants));
            s.set_role(&role);
            s.set_table_write(store);
            let mut last = (vec![], false);
            for sql in &sqls {
                let batches = rt.block_on(s.execute(sql))?;
                let counted = batches.first().is_some_and(|b| {
                    b.schema()
                        .metadata()
                        .get(ROWS_AFFECTED)
                        .map(String::as_str)
                        .is_some_and(|name| name == ROWS_INSERTED || name == "rows_merged")
                });
                last = (format_rows(&batches), counted);
            }
            Ok(last)
        })
        .unwrap()
        .join()
        .unwrap()
}

fn run(store: &Arc<Store>, role: &str, sql: &str) -> Result<Vec<String>> {
    session_run(store, role, &[sql]).map(|(r, _)| r)
}

fn ok(store: &Arc<Store>, role: &str, sql: &str) -> Vec<String> {
    run(store, role, sql).unwrap_or_else(|e| panic!("{role}: {sql}: {e}"))
}

fn code(r: Result<Vec<String>>) -> ErrorCode {
    match r {
        Ok(rows) => panic!("expected an error, got {rows:?}"),
        Err(e) => e.code,
    }
}

/// `j (id BIGINT NOT NULL, v VARIANT)` as the gateway gives it: the variant
/// in the table's storage (two binaries), tagged with its extension type.
#[derive(Debug, Default)]
struct Variants {
    rows: Mutex<Vec<RecordBatch>>,
}

#[async_trait]
impl TableWrite for Variants {
    async fn insert_target(&self, _: &TableReference) -> Result<Option<Vec<InsertColumn>>> {
        let storage = DataType::Struct(
            vec![
                Field::new("metadata", DataType::Binary, false),
                Field::new("value", DataType::Binary, true),
            ]
            .into(),
        );
        Ok(Some(vec![
            InsertColumn {
                name: "id".into(),
                data_type: DataType::Int64,
                nullable: false,
                has_default: false,
                write_default: None,
                extension: Default::default(),
            },
            InsertColumn {
                name: "v".into(),
                data_type: storage,
                nullable: true,
                has_default: false,
                write_default: None,
                extension: [(
                    "ARROW:extension:name".to_string(),
                    "arrow.parquet.variant".to_string(),
                )]
                .into(),
            },
        ]))
    }

    async fn insert(
        &self,
        _: &TableReference,
        _: bool,
        mut rows: SendableRecordBatchStream,
        _: &[lakespace_sql::plan::streams::ConsumedStream],
    ) -> Result<u64> {
        let mut n = 0;
        while let Some(b) = rows.next().await {
            let b = b.map_err(lakespace_sql::plan::engine_error)?;
            n += b.num_rows() as u64;
            self.rows.lock().unwrap().push(b);
        }
        Ok(n)
    }
}

/// NSQL-TYPE-009 (frontend half): values written to a `VARIANT` column
/// become variants in the column's storage; a JSON `null` stays a variant
/// null and SQL `NULL` stays null.
#[test]
fn values_written_to_a_variant_column_become_variants() {
    let store = Arc::new(Variants::default());
    let writer = store.clone();
    std::thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            let mut s = LakeSpaceSession::new();
            s.set_policy_provider(Arc::new(Grants));
            s.set_role("writer");
            s.set_table_write(writer);
            for sql in [
                r#"insert into j values (1, parse_json('{"a":[1,true]}')), (2, parse_json('null'))"#,
                "insert into j values (3, null)",
                "insert into j values (4, 'text')",
            ] {
                rt.block_on(s.execute(sql)).unwrap_or_else(|e| panic!("{sql}: {e}"));
            }
        })
        .unwrap()
        .join()
        .unwrap();
    let batches = store.rows.lock().unwrap().clone();
    let mut rows = vec![];
    for b in &batches {
        let ids = b.column(0).as_primitive::<arrow::datatypes::Int64Type>();
        let v = b.column(1);
        assert_eq!(v.data_type(), &store_type());
        let json = parquet_variant_compute::variant_to_json(v).unwrap();
        for i in 0..b.num_rows() {
            rows.push(format!(
                "{}|{}",
                ids.value(i),
                if v.is_null(i) { "NULL" } else { json.value(i) }
            ));
        }
    }
    rows.sort();
    assert_eq!(
        rows,
        [r#"1|{"a":[1,true]}"#, "2|null", "3|NULL", r#"4|"text""#]
    );
}

fn store_type() -> DataType {
    DataType::Struct(
        vec![
            Field::new("metadata", DataType::Binary, false),
            Field::new("value", DataType::Binary, true),
        ]
        .into(),
    )
}

/// NSQL-DML-001: `INSERT ... VALUES` and `INSERT ... SELECT` each commit
/// once and report how many rows they added.
#[test]
fn insert_values_and_select_commit_once_each() {
    let store = Arc::new(Store::default());
    let (rows, counted) = session_run(
        &store,
        "writer",
        &["insert into t values (1, 'ana', 5), (2, 'bo', null)"],
    )
    .unwrap();
    assert_eq!((rows, counted), (vec!["2".to_owned()], true));
    assert_eq!(
        ok(
            &store,
            "writer",
            "insert into t select salary, name, 1 from src where dept = 'ops'"
        ),
        ["1"]
    );
    assert_eq!(store.rows(), ["100|cy|1", "1|ana|5", "2|bo|NULL"]);
    assert_eq!(store.commits(), [(false, 2), (false, 1)]);
    // Values are cast to the column types; one that does not fit fails.
    ok(&store, "writer", "insert into t values ('7', 'x', '3')");
    assert!(store.rows().contains(&"7|x|3".to_owned()));
    assert_eq!(
        code(run(
            &store,
            "writer",
            "insert into t values ('seven', 'x', 3)"
        )),
        ErrorCode::InvalidCast
    );
}

#[test]
fn a_column_list_names_the_values_and_the_rest_are_null() {
    let store = Arc::new(Store::default());
    ok(&store, "writer", "insert into t (qty, id) values (9, 3)");
    ok(
        &store,
        "writer",
        "insert into public.t (\"id\", name) values (4, default)",
    );
    assert_eq!(store.rows(), ["3|NULL|9", "4|NULL|NULL"]);
    for (sql, want) in [
        (
            "insert into t (id, nope) values (1, 2)",
            ErrorCode::ColumnNotFound,
        ),
        (
            "insert into t (id, id) values (1, 2)",
            ErrorCode::AmbiguousName,
        ),
        ("insert into t (id) values (1, 2)", ErrorCode::TypeMismatch),
        ("insert into t values (1, 'a')", ErrorCode::TypeMismatch),
    ] {
        assert_eq!(code(run(&store, "writer", sql)), want, "{sql}");
    }
    assert_eq!(store.commits().len(), 2);
}

/// NSQL-DML-002 through the session: `BY NAME` matches the query's columns
/// to the table's.
#[test]
fn by_name_matches_columns_by_name() {
    let store = Arc::new(Store::default());
    ok(
        &store,
        "writer",
        "insert into t by name select name, salary as id from src where name = 'bo'",
    );
    assert_eq!(store.rows(), ["200|bo|NULL"]);
    assert_eq!(
        code(run(
            &store,
            "writer",
            "insert into t by name select name as nope, 1 as id from src"
        )),
        ErrorCode::ColumnNotFound
    );
}

/// NSQL-DML-004: a `NOT NULL` column without a value fails before any data
/// is written, whether it is left out or given `NULL`.
#[test]
fn not_null_without_a_value_writes_nothing() {
    let store = Arc::new(Store::default());
    for sql in [
        "insert into t (name) values ('ana')",
        "insert into t values (default, 'ana', 1)",
        "insert into t values (1, 'a', 1), (null, 'b', 2)",
        "insert into t select null, name, 1 from src",
    ] {
        assert_eq!(
            code(run(&store, "writer", sql)),
            ErrorCode::ConstraintViolation,
            "{sql}"
        );
    }
    assert!(store.commits().is_empty());
    assert!(store.rows().is_empty());
    // A column default is not served yet, and never silently NULL.
    assert_eq!(
        code(run(&store, "writer", "insert into d (id) values (1)")),
        ErrorCode::FeatureUnsupported
    );
}

/// NSQL-DML-003: `INSERT OVERWRITE` replaces every row in one commit.
#[test]
fn insert_overwrite_replaces_every_row() {
    let store = Arc::new(Store::default());
    ok(
        &store,
        "owner",
        "insert into t values (1, 'a', 1), (2, 'b', 2)",
    );
    assert_eq!(
        ok(
            &store,
            "overwriter",
            "insert overwrite into t values (3, 'c', 3)"
        ),
        ["1"]
    );
    assert_eq!(store.rows(), ["3|c|3"]);
    assert_eq!(store.commits(), [(false, 2), (true, 1)]);
}

#[test]
fn writes_need_their_privileges_and_read_under_the_source_policy() {
    let store = Arc::new(Store::default());
    let insert = "insert into t values (1, 'a', 1)";
    assert_eq!(
        code(run(&store, "reader", insert)),
        ErrorCode::PermissionDenied
    );
    // INSERT needs no read grant on the target; OVERWRITE needs DELETE...
    ok(&store, "writer", insert);
    assert_eq!(
        code(run(
            &store,
            "writer",
            "insert overwrite into t values (2, 'b', 2)"
        )),
        ErrorCode::PermissionDenied
    );
    // ...and a read of the target without a row filter: it never removes
    // rows the role cannot see.
    let e = run(
        &store,
        "analyst",
        "insert overwrite into t values (2, 'b', 2)",
    )
    .unwrap_err();
    assert_eq!(e.code, ErrorCode::PermissionDenied, "{e}");
    assert!(e.to_string().contains("cannot see"), "{e}");
    assert_eq!(store.rows(), ["1|a|1"]);
    // The source is read under the role's policy: filter and mask apply.
    ok(
        &store,
        "analyst",
        "insert into t select 10 + row_number() over (order by name), name, salary from src",
    );
    assert_eq!(store.rows(), ["11|ana|NULL", "12|bo|NULL", "1|a|1"]);
    // A source the role cannot read fails before anything is written.
    assert_eq!(
        code(run(
            &store,
            "overwriter",
            "insert into t select 1, name, 2 from src"
        )),
        ErrorCode::PermissionDenied
    );
}

#[test]
fn merge_binds_the_target_version_and_only_the_visible_source() {
    let store = Arc::new(Store::default());
    let sql = "merge into t dst using (
        select cast(1 as bigint) as k, name as person, salary from src
    ) s on s.k = dst.id
    when matched then update set qty = s.salary
    when not matched then insert (qty, name, id) values (s.salary, s.person, s.k)";
    assert_eq!(
        session_run(&store, "merger", &[sql]).unwrap(),
        (vec!["5".into()], true)
    );
    let merges = store.merges.lock().unwrap();
    let [request] = merges.as_slice() else {
        panic!("expected one commit request")
    };
    assert_eq!(
        request.base,
        MergeBase {
            table_uuid: "t-uuid".into(),
            schema_id: 3,
            snapshot_id: Some(7)
        }
    );
    assert_eq!(request.keys, ["id"]);
    let Some(MatchedAction::Update(update)) = &request.matched else {
        panic!("expected an update, got {:?}", request.matched)
    };
    assert_eq!(update.columns, ["qty"]);
    assert!(request.insert);
    // The key and insert values, then the source column the update reads.
    let mut rows = format_rows(&request.source);
    rows.sort();
    assert_eq!(rows, ["1|ana|NULL|NULL", "1|bo|NULL|NULL"]);
}

#[test]
fn merge_refusals_never_submit_a_write() {
    let store = Arc::new(Store::default());
    let prefix = "merge into t d using src s on d.name = s.name";
    for (role, sql, expected) in [
        (
            "merger",
            format!("{prefix} when matched then delete"),
            ErrorCode::PermissionDenied,
        ),
        (
            "owner",
            format!("{prefix} when matched then delete when matched then delete"),
            ErrorCode::SyntaxError,
        ),
        (
            "analyst",
            format!("{prefix} when matched then delete"),
            ErrorCode::PermissionDenied,
        ),
        (
            "overwriter",
            format!("{prefix} when matched then delete"),
            ErrorCode::PermissionDenied,
        ),
        (
            "owner",
            format!("{prefix} when matched then update set qty = s.missing"),
            ErrorCode::ColumnNotFound,
        ),
        (
            "owner",
            format!("{prefix} when not matched then insert (id) values (s.salary)"),
            ErrorCode::TypeMismatch,
        ),
        (
            "owner",
            format!("{prefix} when matched then update set qty = s.salary, qty = s.salary"),
            ErrorCode::AmbiguousName,
        ),
        (
            "owner",
            "merge into t s using src s on s.name = s.name when matched then delete".into(),
            ErrorCode::AmbiguousName,
        ),
        (
            "owner",
            "merge into t d using src s on d.qty > s.salary when matched then delete".into(),
            ErrorCode::FeatureUnsupported,
        ),
    ] {
        assert_eq!(code(run(&store, role, &sql)), expected, "{sql}");
    }
    assert_eq!(
        session_run(
            &store,
            "owner",
            &["begin", &format!("{prefix} when matched then delete")]
        )
        .unwrap_err()
        .code,
        ErrorCode::FeatureUnsupported
    );
    assert!(store.merges.lock().unwrap().is_empty());
}

#[test]
fn other_targets_and_forms_are_refused() {
    let store = Arc::new(Store::default());
    for (sql, want) in [
        ("insert into nope values (1)", ErrorCode::ObjectNotFound),
        ("insert into v values (1)", ErrorCode::FeatureUnsupported),
    ] {
        assert_eq!(code(run(&store, "owner", sql)), want, "{sql}");
    }
    // DML runs in autocommit only for now.
    let e = session_run(
        &store,
        "owner",
        &["begin", "insert into t values (1, 'a', 1)"],
    )
    .unwrap_err();
    assert_eq!(e.code, ErrorCode::FeatureUnsupported, "{e}");
    assert!(store.commits().is_empty());
}
