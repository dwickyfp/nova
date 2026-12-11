//! `WHEN MATCHED THEN UPDATE ALL BY NAME` and `WHEN NOT MATCHED THEN INSERT
//! ALL BY NAME` (grammar/dml.md §4): the frontend and session half of
//! NSQL-DML-010. Source columns bind to target columns by name; the update
//! keeps the columns the source does not name, the insert gives them their
//! write default or NULL, and a source column without a target column is
//! refused before anything is written. The gateway's catalog-stack test
//! runs the whole case on Iceberg tables.

use arrow::array::{Int32Array, Int64Array, RecordBatch, StringArray, UInt32Array};
use arrow::compute::{concat_batches, take_record_batch};
use arrow::datatypes::{DataType, Field, Schema};
use lakespace_sql::LakeSpaceParser;

use super::{Arc, ErrorCode, MatchedAction, Store, code, format_rows, ok, run};

const BY_NAME: &str = "merge into t dst using (
    select cast(1 as bigint) as id, name from src
) s on dst.id = s.id
when matched then update all by name
when not matched then insert all by name";

#[test]
fn all_by_name_parses_and_writes_back_as_written() {
    let parser = LakeSpaceParser::new();
    let parsed = parser.parse_one(BY_NAME).unwrap();
    let sql = parsed.to_sql();
    assert!(
        sql.contains("WHEN MATCHED THEN UPDATE ALL BY NAME"),
        "{sql}"
    );
    assert!(
        sql.contains("WHEN NOT MATCHED THEN INSERT ALL BY NAME"),
        "{sql}"
    );
    assert_eq!(parser.parse_one(&sql).unwrap().statement, parsed.statement);
    assert!(
        parsed
            .features
            .iter()
            .any(|(id, _)| *id == "dml.merge_by_name")
    );
    // Conditions and mixed forms keep their place.
    parser
        .parse_one(
            "merge into t using s on t.k = s.k
             when matched and s.v = 0 then delete
             when matched then update all by name
             when not matched and s.v > 0 then insert all by name",
        )
        .unwrap();
}

#[test]
fn the_wildcard_spellings_are_not_lakespace_sql() {
    let parser = LakeSpaceParser::new();
    for (sql, hint) in [
        (
            "merge into t using s on t.k = s.k when matched then update set *",
            "use UPDATE ALL BY NAME",
        ),
        (
            "merge into t using s on t.k = s.k when not matched then insert *",
            "use INSERT ALL BY NAME",
        ),
    ] {
        let e = parser.parse_one(sql).unwrap_err();
        assert_eq!(e.code, ErrorCode::SynonymNotAllowed, "{sql}");
        assert_eq!(e.hint.as_deref(), Some(hint), "{sql}");
    }
    // `ALL BY NAME` stays the set operation's outside MERGE.
    parser
        .parse_one("select 1 as a union all by name select 2 as a")
        .unwrap();
}

/// Applies the bound update to target rows `id|name|qty`, each matched by
/// the source row `at`.
fn updated(request: &lakespace_sql::plan::merge::BoundMerge, at: u32) -> Vec<String> {
    let Some(MatchedAction::Update(update)) = &request.matched else {
        panic!("expected an update, got {:?}", request.matched)
    };
    assert_eq!(
        update.columns,
        ["id", "name"],
        "every source column, by name"
    );
    let target = RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new("name", DataType::Utf8, true),
            Field::new("qty", DataType::Int32, true),
        ])),
        vec![
            Arc::new(Int64Array::from(vec![1])),
            Arc::new(StringArray::from(vec![Some("old")])),
            Arc::new(Int32Array::from(vec![Some(7)])),
        ],
    )
    .unwrap();
    let source = concat_batches(&request.source[0].schema(), &request.source).unwrap();
    let aligned = take_record_batch(&source, &UInt32Array::from(vec![at])).unwrap();
    format_rows(&[(update.apply)(&target, &aligned).unwrap()])
}

#[test]
fn update_keeps_unnamed_columns_and_insert_gives_them_their_default() {
    // `w.qty` has the write default 5; `t.qty` has none and gets NULL.
    for (table, qty) in [("t", "NULL"), ("w", "5")] {
        let store = Arc::new(Store::default());
        let sql = BY_NAME.replace("merge into t ", &format!("merge into {table} "));
        assert_eq!(ok(&store, "owner", &sql), ["5"]);
        let merges = store.merges.lock().unwrap();
        let [request] = merges.as_slice() else {
            panic!("expected one commit request")
        };
        assert!(request.insert);
        assert_eq!(request.keys, ["id"]);
        let source = concat_batches(&request.source[0].schema(), &request.source).unwrap();
        let mut rows = format_rows(&[source.project(&[0, 1, 2]).unwrap()]);
        rows.sort();
        // `src` as the owner reads it: ana, bo, cy; the insert's columns
        // are named for the target's.
        let names: Vec<String> = source
            .schema()
            .fields()
            .iter()
            .take(3)
            .map(|f| f.name().clone())
            .collect();
        assert_eq!(names, ["id", "name", "qty"], "{table}");
        assert_eq!(
            rows,
            [
                format!("1|ana|{qty}"),
                format!("1|bo|{qty}"),
                format!("1|cy|{qty}")
            ],
            "{table}"
        );
        // The update sets id and name and keeps the target's qty.
        let names = source
            .column(1)
            .as_any()
            .downcast_ref::<StringArray>()
            .unwrap();
        let ana = (0..source.num_rows())
            .find(|&i| names.value(i) == "ana")
            .unwrap() as u32;
        assert_eq!(updated(request, ana), ["1|ana|7"], "{table}");
    }
}

#[test]
fn a_source_column_without_a_target_column_writes_nothing() {
    let store = Arc::new(Store::default());
    for action in [
        "when matched then update all by name",
        "when not matched then insert all by name",
        "when matched then delete when not matched then insert all by name",
    ] {
        let sql = format!(
            "merge into t dst using (select cast(1 as bigint) as id, salary from src) s
             on dst.id = s.id {action}"
        );
        let e = run(&store, "owner", &sql).unwrap_err();
        assert_eq!(e.code, ErrorCode::ColumnNotFound, "{action}");
        assert!(e.message.contains("salary"), "{}", e.message);
    }
    assert!(store.merges.lock().unwrap().is_empty());
}

#[test]
fn by_name_refusals_never_submit_a_write() {
    let store = Arc::new(Store::default());
    for (role, sql, expected) in [
        // The privileges of the explicit form: writer may insert but not
        // update; reader may do neither.
        (
            "writer",
            "merge into t dst using (select cast(1 as bigint) as id from src) s
             on dst.id = s.id when matched then update all by name",
            ErrorCode::PermissionDenied,
        ),
        (
            "reader",
            "merge into t dst using (select cast(1 as bigint) as id from src) s
             on dst.id = s.id when not matched then insert all by name",
            ErrorCode::PermissionDenied,
        ),
        // A default the store cannot give as a value is not guessed.
        (
            "owner",
            "merge into d dst using (select cast(1 as bigint) as id from src) s
             on dst.id = s.id when not matched then insert all by name",
            ErrorCode::FeatureUnsupported,
        ),
        // The key's source column must also name a target column.
        (
            "owner",
            "merge into t dst using (select cast(1 as bigint) as k from src) s
             on dst.id = s.k when not matched then insert all by name",
            ErrorCode::ColumnNotFound,
        ),
        // The insert binds without casts, as the explicit form does.
        (
            "owner",
            "merge into t dst using (
                select cast(1 as bigint) as id, cast(2 as bigint) as qty from src
             ) s on dst.id = s.id when not matched then insert all by name",
            ErrorCode::TypeMismatch,
        ),
    ] {
        assert_eq!(code(run(&store, role, sql)), expected, "{role}: {sql}");
    }
    assert!(store.merges.lock().unwrap().is_empty());
}
