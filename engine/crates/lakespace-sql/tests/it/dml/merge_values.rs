//! `WHEN MATCHED THEN UPDATE SET` values are expressions over the matched
//! target row and its source row (grammar/dml.md §4). The session binds
//! them; the writer applies them to the rows it matches.

use arrow::array::{Int32Array, Int64Array, RecordBatch, StringArray};
use arrow::compute::concat_batches;
use arrow::datatypes::{DataType, Field, Schema};

use super::{Arc, ErrorCode, MatchedAction, Store, code, format_rows, ok, run};

/// Target rows as the writer reads them: `id|name|qty`.
fn target(ids: &[i64], names: &[Option<&str>], qty: &[Option<i32>]) -> RecordBatch {
    RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new("name", DataType::Utf8, true),
            Field::new("qty", DataType::Int32, true),
        ])),
        vec![
            Arc::new(Int64Array::from(ids.to_vec())),
            Arc::new(StringArray::from(names.to_vec())),
            Arc::new(Int32Array::from(qty.to_vec())),
        ],
    )
    .unwrap()
}

/// Runs `sql` as `merger` and applies its update to `rows`, each matched by
/// the only source row.
fn applied(set: &str, rows: &RecordBatch) -> lakespace_sql::error::Result<Vec<String>> {
    let store = Arc::new(Store::default());
    let sql = format!(
        "merge into t dst using (
            select cast(1 as bigint) as k, name as person, cast(2 as int) as two
            from src where name = 'ana'
        ) s on s.k = dst.id when matched then update set {set}"
    );
    ok(&store, "merger", &sql);
    let merges = store.merges.lock().unwrap();
    let [request] = merges.as_slice() else {
        panic!("expected one commit request")
    };
    let Some(MatchedAction::Update(update)) = &request.matched else {
        panic!("expected an update, got {:?}", request.matched)
    };
    let source = concat_batches(&request.source[0].schema(), &request.source).unwrap();
    assert_eq!(source.num_rows(), 1);
    let aligned = arrow::compute::take_record_batch(
        &source,
        &arrow::array::UInt32Array::from(vec![0; rows.num_rows()]),
    )
    .unwrap();
    let out = (update.apply)(rows, &aligned)?;
    assert_eq!(out.schema(), rows.schema(), "the writer's types are kept");
    Ok(format_rows(&[out]))
}

#[test]
fn values_read_the_target_row_the_source_row_and_scalar_functions() {
    let rows = target(&[1, 1], &[Some("x"), None], &[Some(3), None]);
    // `qty = s.qty + 1`'s shape, a target column and a scalar function.
    assert_eq!(
        applied(
            "qty = dst.qty + s.two * 10, name = upper(s.person) || '-' || dst.name",
            &rows,
        )
        .unwrap(),
        ["1|ANA-x|23", "1|NULL|NULL"]
    );
    // Values are computed from the row before the update, in any order.
    assert_eq!(
        applied(
            "name = cast(dst.qty as varchar), qty = length(dst.name)",
            &rows
        )
        .unwrap(),
        ["1|3|1", "1|NULL|NULL"]
    );
    // A plain source column, a constant, and `DEFAULT` for a nullable
    // column without a default.
    assert_eq!(
        applied("qty = s.two", &rows).unwrap(),
        ["1|x|2", "1|NULL|2"]
    );
    assert_eq!(
        applied("name = 'n', qty = default", &rows).unwrap(),
        ["1|n|NULL", "1|n|NULL"]
    );
}

#[test]
fn a_value_that_breaks_its_column_fails_the_rows() {
    let rows = target(&[1], &[Some("x")], &[Some(3)]);
    // NULL for a NOT NULL column.
    let e = applied("id = dst.id + cast(null as bigint)", &rows).unwrap_err();
    assert_eq!(e.code, ErrorCode::ConstraintViolation, "{e}");
    // A value that does not convert to the column's type.
    let e = applied("qty = s.person", &rows).unwrap_err();
    assert_eq!(e.code, ErrorCode::InvalidCast, "{e}");
}

#[test]
fn values_the_merge_cannot_serve_are_refused_before_writing() {
    let store = Arc::new(Store::default());
    let prefix = "merge into t d using src s on d.name = s.name when matched then update set";
    for (sql, expected) in [
        ("qty = s.missing", ErrorCode::ColumnNotFound),
        ("qty = d.missing", ErrorCode::ColumnNotFound),
        ("missing = s.salary", ErrorCode::ColumnNotFound),
        ("id = default", ErrorCode::ConstraintViolation),
        (
            "qty = (select max(salary) from src)",
            ErrorCode::FeatureUnsupported,
        ),
        ("qty = s.salary, qty = d.qty", ErrorCode::AmbiguousName),
    ] {
        assert_eq!(
            code(run(&store, "owner", &format!("{prefix} {sql}"))),
            expected,
            "{sql}"
        );
    }
    assert!(store.merges.lock().unwrap().is_empty());
}
