//! Ordered `WHEN MATCHED [AND <condition>]` clauses and a conditional
//! `WHEN NOT MATCHED AND <condition> THEN INSERT` (NSQL-DML-008,
//! analytical-sql.md): each matched row takes the first clause whose
//! condition holds; a row no clause takes stays as it is; a NULL condition
//! does not hold. The session binds the conditions; the writer applies them.

use arrow::array::{BooleanArray, Int32Array, Int64Array, RecordBatch, StringArray, UInt32Array};
use arrow::compute::{concat_batches, take_record_batch};
use arrow::datatypes::{DataType, Field, Schema};
use lakespace_sql::plan::merge::{INSERT_WHEN, MatchedClause};

use super::{Arc, ErrorCode, MatchedAction, Store, code, format_rows, ok, run, session_run};

/// Target rows as the writer reads them: `id|name|qty`.
fn target(ids: &[i64], qty: &[Option<i32>]) -> RecordBatch {
    RecordBatch::try_new(
        Arc::new(Schema::new(vec![
            Field::new("id", DataType::Int64, false),
            Field::new("name", DataType::Utf8, true),
            Field::new("qty", DataType::Int32, true),
        ])),
        vec![
            Arc::new(Int64Array::from(ids.to_vec())),
            Arc::new(StringArray::from(vec![Some("x"); ids.len()])),
            Arc::new(Int32Array::from(qty.to_vec())),
        ],
    )
    .unwrap()
}

const SOURCE: &str = "merge into t dst using (
    select cast(1 as bigint) as k, name as person, salary from src
) s on s.k = dst.id";

#[test]
fn matched_rows_take_the_first_clause_whose_condition_holds() {
    let store = Arc::new(Store::default());
    let sql = format!(
        "{SOURCE}
        when matched and s.salary = 300 then delete
        when matched and dst.qty > 10 then update set qty = s.salary + dst.qty
        when not matched and s.person <> 'bo' then insert (id, name, qty) values (s.k, s.person, s.salary)"
    );
    assert_eq!(ok(&store, "owner", &sql), ["5"]);
    let merges = store.merges.lock().unwrap();
    let [request] = merges.as_slice() else {
        panic!("expected one commit request")
    };
    let Some(MatchedAction::Clauses { choose, clauses }) = &request.matched else {
        panic!("expected conditional clauses, got {:?}", request.matched)
    };
    assert!(matches!(
        clauses.as_slice(),
        [MatchedClause::Delete, MatchedClause::Update(update)] if update.columns == ["qty"]
    ));
    assert!(request.insert);
    assert_eq!(request.insert_where.as_deref(), Some(INSERT_WHEN));

    let source = concat_batches(&request.source[0].schema(), &request.source).unwrap();
    let flag = source.column_by_name(INSERT_WHEN).unwrap();
    let names = source.column_by_name("name").unwrap();
    let names = names.as_any().downcast_ref::<StringArray>().unwrap();
    let flag = flag.as_any().downcast_ref::<BooleanArray>().unwrap();
    for i in 0..source.num_rows() {
        assert_eq!(flag.value(i), names.value(i) != "bo", "{}", names.value(i));
    }

    // ana (300) deletes; bo (200) updates qty 20 but not qty 3.
    let ana = (0..source.num_rows())
        .find(|&i| names.value(i) == "ana")
        .unwrap() as u32;
    let bo = (0..source.num_rows())
        .find(|&i| names.value(i) == "bo")
        .unwrap() as u32;
    let rows = target(&[1, 1, 1, 1], &[Some(20), Some(20), Some(3), None]);
    let aligned = take_record_batch(&source, &UInt32Array::from(vec![ana, bo, bo, bo])).unwrap();
    assert_eq!(
        choose(&rows, &aligned).unwrap(),
        [Some(0), Some(1), None, None],
        "a NULL condition does not hold"
    );
    let MatchedClause::Update(update) = &clauses[1] else {
        unreachable!()
    };
    let one = UInt32Array::from(vec![1]);
    let out = (update.apply)(
        &take_record_batch(&rows, &one).unwrap(),
        &take_record_batch(&aligned, &one).unwrap(),
    )
    .unwrap();
    assert_eq!(format_rows(&[out]), ["1|x|220"]);
}

#[test]
fn a_last_unconditional_clause_takes_the_remaining_rows() {
    let store = Arc::new(Store::default());
    let sql = format!(
        "{SOURCE}
        when matched and s.salary = 300 then delete
        when matched then update set qty = s.salary"
    );
    ok(&store, "owner", &sql);
    let merges = store.merges.lock().unwrap();
    let Some(MatchedAction::Clauses { choose, .. }) = &merges[0].matched else {
        panic!("expected conditional clauses, got {:?}", merges[0].matched)
    };
    assert_eq!(merges[0].insert_where, None);
    let source = concat_batches(&merges[0].source[0].schema(), &merges[0].source).unwrap();
    let rows = target(&[1, 1, 1], &[None, None, None]);
    let chosen = choose(&rows, &source).unwrap();
    assert_eq!(source.num_rows(), 3);
    // One source row is ana (300): it deletes; the others update.
    assert_eq!(chosen.iter().filter(|c| **c == Some(0)).count(), 1);
    assert_eq!(chosen.iter().filter(|c| **c == Some(1)).count(), 2);
}

#[test]
fn conditional_clause_refusals_never_submit_a_write() {
    let store = Arc::new(Store::default());
    for (sql, expected) in [
        (
            format!("{SOURCE} when matched then delete when matched and s.salary = 1 then delete"),
            ErrorCode::SyntaxError,
        ),
        (
            format!(
                "{SOURCE} when not matched and dst.qty = 1 then insert (id, name, qty) values (s.k, s.person, s.salary)"
            ),
            ErrorCode::ColumnNotFound,
        ),
        (
            format!("{SOURCE} when matched and s.salary then delete"),
            ErrorCode::TypeMismatch,
        ),
        (
            format!(
                "{SOURCE} when not matched then insert (id, name, qty) values (s.k, s.person, s.salary)
                when not matched then insert (id, name, qty) values (s.k, s.person, s.salary)"
            ),
            ErrorCode::FeatureUnsupported,
        ),
    ] {
        assert_eq!(code(run(&store, "owner", &sql)), expected, "{sql}");
    }
    assert_eq!(
        session_run(
            &store,
            "owner",
            &[
                "begin",
                &format!("{SOURCE} when matched and s.salary = 1 then delete")
            ]
        )
        .unwrap_err()
        .code,
        ErrorCode::FeatureUnsupported
    );
    assert!(store.merges.lock().unwrap().is_empty());
}
