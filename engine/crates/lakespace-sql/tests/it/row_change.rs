//! `UPDATE` and `DELETE` in the session (grammar/dml.md §2 and §3): the
//! session binds the statement against the target version, checks
//! privileges and the target's read policy, and hands the hook row
//! functions. The hook here applies them to the rows in memory the way the
//! gateway's writer applies them to each data file, with an extra column
//! the writer carries; the gateway's catalog-stack test writes real Iceberg
//! tables.

use std::sync::{Arc, Mutex};

use arrow::array::{Array, Int32Array, Int64Array, RecordBatch, StringArray};
use arrow::compute::filter_record_batch;
use arrow::datatypes::{DataType, Field, Schema, SchemaRef};
use arrow::util::display::{ArrayFormatter, FormatOptions};
use async_trait::async_trait;
use datafusion::common::TableReference;
use datafusion::datasource::MemTable;
use datafusion::execution::SendableRecordBatchStream;
use datafusion::prelude::{col, lit};
use lakespace_sql::ErrorCode;
use lakespace_sql::error::{LakeSpaceError, Result};
use lakespace_sql::plan::LakeSpaceSession;
use lakespace_sql::plan::dml::{InsertColumn, ROWS_AFFECTED, TableWrite};
use lakespace_sql::plan::merge::{MergeBase, MergeTarget};
use lakespace_sql::plan::policy::{PolicyProvider, Privilege, Securable, TablePolicy};
use lakespace_sql::plan::row_change::BoundRowChange;
use lakespace_sql::plan::transactions::TransactionalAppend;
use lakespace_sql::plan::txn_changes::{BaseChange, commit_functions};

/// `owner` owns `t` and reads `s`; `updater` may update and `deleter` may delete; `masked`
/// may update and delete but reads `name` masked; `filtered` may delete but
/// reads `t` through a row filter.
#[derive(Debug)]
struct Grants;

impl PolicyProvider for Grants {
    fn table_policy(&self, table: &TableReference, role: &str) -> Result<TablePolicy> {
        match (role, table.table()) {
            ("masked", "t") => Ok(TablePolicy {
                column_masks: vec![("name".into(), lit("***"))],
                ..TablePolicy::default()
            }),
            ("filtered", "t") => Ok(TablePolicy {
                row_filter: Some(col("id").gt(lit(1i64))),
                ..TablePolicy::default()
            }),
            ("owner" | "updater" | "deleter", "t") | ("owner", "s") => Ok(TablePolicy::default()),
            _ => Err(LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                format!("role {role} cannot read {table}"),
            )),
        }
    }

    fn may_activate(&self, user: &str, _: &str) -> Result<bool> {
        Ok(user == "alice")
    }

    fn revision(&self) -> Result<String> {
        Ok("r".into())
    }

    fn may(&self, role: &str, privilege: Privilege, _: &Securable) -> Result<bool> {
        Ok(match role {
            "owner" => privilege == Privilege::Ownership,
            "updater" => privilege == Privilege::Update,
            "deleter" | "filtered" => privilege == Privilege::Delete,
            "masked" => matches!(privilege, Privilege::Update | Privilege::Delete),
            _ => false,
        })
    }
}

const BASE: (&str, i32, i64) = ("t-uuid", 3, 7);

fn base() -> MergeBase {
    MergeBase {
        table_uuid: BASE.0.into(),
        schema_id: BASE.1,
        snapshot_id: Some(BASE.2),
    }
}

/// `t (id BIGINT NOT NULL, name VARCHAR, qty INT)` with three rows; the
/// writer's batches also carry `_pos`.
#[derive(Debug)]
struct Store {
    rows: Mutex<RecordBatch>,
    /// Bases of the changes the hook received.
    changes: Mutex<Vec<MergeBase>>,
    /// The version a statement binds against now.
    current: Mutex<MergeBase>,
    /// (inserted rows, staged changes) of each transaction COMMIT.
    commits: Mutex<Vec<(usize, usize)>>,
}

fn t_schema() -> SchemaRef {
    Arc::new(Schema::new(vec![
        Field::new("id", DataType::Int64, false),
        Field::new("name", DataType::Utf8, true),
        Field::new("qty", DataType::Int32, true),
    ]))
}

fn t_rows() -> RecordBatch {
    RecordBatch::try_new(
        t_schema(),
        vec![
            Arc::new(Int64Array::from(vec![1, 2, 3])),
            Arc::new(StringArray::from(vec![Some("ana"), Some("bo"), None])),
            Arc::new(Int32Array::from(vec![Some(10), None, Some(30)])),
        ],
    )
    .unwrap()
}

/// `s`, a MERGE source with `t`'s columns: key 2 is in `t`, keys 4 and 5
/// are not.
fn s_rows() -> RecordBatch {
    RecordBatch::try_new(
        t_schema(),
        vec![
            Arc::new(Int64Array::from(vec![2, 4, 5])),
            Arc::new(StringArray::from(vec!["b2", "d", "e2"])),
            Arc::new(Int32Array::from(vec![20, 40, 55])),
        ],
    )
    .unwrap()
}

/// What the writer hands the row functions: the table's columns plus
/// `_pos`, in another order.
fn as_written(rows: &RecordBatch) -> RecordBatch {
    let pos = Arc::new(Int64Array::from_iter_values(0..rows.num_rows() as i64));
    let schema = Schema::new(vec![
        Field::new("_pos", DataType::Int64, false),
        Field::new("qty", DataType::Int32, true),
        Field::new("name", DataType::Utf8, true),
        Field::new("id", DataType::Int64, false),
    ]);
    RecordBatch::try_new(
        Arc::new(schema),
        vec![
            pos,
            rows.column(2).clone(),
            rows.column(1).clone(),
            rows.column(0).clone(),
        ],
    )
    .unwrap()
}

fn from_written(written: &RecordBatch) -> RecordBatch {
    let columns = ["id", "name", "qty"]
        .iter()
        .map(|n| written.column_by_name(n).unwrap().clone())
        .collect();
    RecordBatch::try_new(t_schema(), columns).unwrap()
}

#[async_trait]
impl TableWrite for Store {
    async fn merge_target(&self, table: &TableReference) -> Result<Option<MergeTarget>> {
        let base = self.current.lock().unwrap().clone();
        Ok(self
            .insert_target(table)
            .await?
            .map(|columns| MergeTarget { columns, base }))
    }

    fn transactional_append(&self) -> Option<&dyn TransactionalAppend> {
        Some(self)
    }

    async fn change_rows(&self, table: &TableReference, change: BoundRowChange) -> Result<u64> {
        assert_eq!(table.table(), "t");
        self.changes.lock().unwrap().push(change.base.clone());
        let mut stored = self.rows.lock().unwrap();
        let written = as_written(&stored);
        let mask = change.matches.as_ref()(&written)?;
        assert_eq!(mask.null_count(), 0, "the writer refuses NULL in a mask");
        let matched = mask.true_count() as u64;
        let kept = filter_record_batch(&written, &arrow::compute::not(&mask).unwrap()).unwrap();
        let mut parts = vec![from_written(&kept)];
        if let Some(assign) = &change.assign {
            let chosen = filter_record_batch(&written, &mask).unwrap();
            let changed = assign.as_ref()(&chosen)?;
            assert_eq!(changed.schema(), chosen.schema(), "same columns back");
            parts.push(from_written(&changed));
        }
        *stored = arrow::compute::concat_batches(&t_schema(), &parts).unwrap();
        Ok(matched)
    }

    async fn insert_target(&self, table: &TableReference) -> Result<Option<Vec<InsertColumn>>> {
        Ok((table.table() == "t").then(|| {
            t_schema()
                .fields()
                .iter()
                .map(|f| InsertColumn {
                    name: f.name().clone(),
                    data_type: f.data_type().clone(),
                    nullable: f.is_nullable(),
                    has_default: false,
                    write_default: None,
                    extension: Default::default(),
                })
                .collect()
        }))
    }

    async fn insert(
        &self,
        _: &TableReference,
        _: bool,
        _: SendableRecordBatchStream,
        _: &[lakespace_sql::plan::streams::ConsumedStream],
    ) -> Result<u64> {
        unreachable!("no INSERT here")
    }
}

/// A transaction COMMIT applies the session's commit functions to the rows
/// as the writer hands them over, then adds the inserted rows.
#[async_trait]
impl TransactionalAppend for Store {
    async fn append_target(&self, table: &TableReference) -> Result<MergeTarget> {
        self.merge_target(table).await.map(|t| t.unwrap())
    }

    fn pin_read(
        &self,
        table: Arc<dyn datafusion::catalog::TableProvider>,
        _: &MergeBase,
        _: usize,
    ) -> Result<Arc<dyn datafusion::catalog::TableProvider>> {
        Ok(table)
    }

    async fn commit_append(
        &self,
        table: &TableReference,
        base: MergeBase,
        batches: Vec<RecordBatch>,
        consumed: Option<lakespace_sql::plan::streams::ConsumedStream>,
        changes: Vec<BaseChange>,
        _: &str,
    ) -> Result<()> {
        assert_eq!(table.table(), "t");
        assert!(consumed.is_none());
        if base != *self.current.lock().unwrap() {
            return Err(LakeSpaceError::new(
                ErrorCode::SerializationConflict,
                "moved",
            ));
        }
        self.commits
            .lock()
            .unwrap()
            .push((batches.iter().map(|b| b.num_rows()).sum(), changes.len()));
        let mut stored = self.rows.lock().unwrap();
        let written = as_written(&stored);
        let (touched, rewrite) = commit_functions(changes);
        let mask = touched(&written)?;
        let untouched = arrow::compute::not(&mask).unwrap();
        let mut parts = vec![from_written(
            &filter_record_batch(&written, &untouched).unwrap(),
        )];
        let (kept, versions) = rewrite(&filter_record_batch(&written, &mask).unwrap())?;
        assert_eq!(kept.true_count(), versions.num_rows());
        parts.push(from_written(&versions));
        parts.extend(batches);
        *stored = arrow::compute::concat_batches(&t_schema(), &parts).unwrap();
        Ok(())
    }
}

impl Store {
    fn new() -> Arc<Self> {
        Arc::new(Store {
            rows: Mutex::new(t_rows()),
            changes: Mutex::default(),
            current: Mutex::new(base()),
            commits: Mutex::default(),
        })
    }

    fn rows(&self) -> Vec<String> {
        let mut rows = format(&[self.rows.lock().unwrap().clone()]);
        rows.sort();
        rows
    }

    fn changed(&self) -> usize {
        self.changes.lock().unwrap().len()
    }
}

fn format(batches: &[RecordBatch]) -> Vec<String> {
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

type Outcome = Result<(Vec<String>, Option<String>)>;

/// Runs each of `sqls` in one session as `role`: its rows and the name of
/// its affected-row column, or its error.
fn run_each(store: &Arc<Store>, role: &str, sqls: &[&str]) -> Vec<Outcome> {
    run_each_with(store, role, sqls, |_, _| {})
}

/// [`run_each`], calling `before` with each statement's index and the store
/// before that statement runs.
fn run_each_with(
    store: &Arc<Store>,
    role: &str,
    sqls: &[&str],
    before: fn(usize, &Store),
) -> Vec<Outcome> {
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
            let current = store.rows.lock().unwrap().clone();
            let table = MemTable::try_new(t_schema(), vec![vec![current]]).unwrap();
            s.context().register_table("t", Arc::new(table)).unwrap();
            let source = MemTable::try_new(t_schema(), vec![vec![s_rows()]]).unwrap();
            s.context().register_table("s", Arc::new(source)).unwrap();
            s.set_policy_provider(Arc::new(Grants));
            s.set_user("alice");
            s.set_role(&role);
            s.set_table_write(store.clone());
            sqls.iter()
                .enumerate()
                .map(|(i, sql)| {
                    before(i, &store);
                    let batches = rt.block_on(s.execute(sql))?;
                    let counted = batches
                        .first()
                        .and_then(|b| b.schema().metadata().get(ROWS_AFFECTED).cloned());
                    Ok((format(&batches), counted))
                })
                .collect()
        })
        .unwrap()
        .join()
        .unwrap()
}

/// Runs `sqls` in one session; the first error, or the last one's result.
fn run(store: &Arc<Store>, role: &str, sqls: &[&str]) -> Outcome {
    let mut last = Ok((vec![], None));
    for outcome in run_each(store, role, sqls) {
        last = Ok(outcome?);
    }
    last
}

fn code(r: Outcome) -> ErrorCode {
    match r {
        Ok(rows) => panic!("expected an error, got {rows:?}"),
        Err(e) => e.code,
    }
}

#[test]
fn update_assigns_cast_values_to_matching_rows() {
    let store = Store::new();
    let (rows, counted) = run(
        &store,
        "updater",
        &["UPDATE t SET qty = qty * 2 + 1, name = upper(name) WHERE id >= 2"],
    )
    .unwrap();
    assert_eq!(rows, ["2"]);
    assert_eq!(counted.as_deref(), Some("rows_updated"));
    // NULL arithmetic stays NULL; the INT column keeps its type.
    assert_eq!(store.rows(), ["1|ana|10", "2|BO|NULL", "3|NULL|61"]);
    assert_eq!(store.changes.lock().unwrap()[0], base());
}

#[test]
fn a_null_condition_matches_nothing_and_no_where_matches_everything() {
    let store = Store::new();
    let (rows, counted) = run(&store, "deleter", &["DELETE FROM t WHERE qty > 5"]).unwrap();
    assert_eq!(rows, ["2"]);
    assert_eq!(counted.as_deref(), Some("rows_deleted"));
    assert_eq!(store.rows(), ["2|bo|NULL"]);
    assert_eq!(
        run(&store, "deleter", &["DELETE FROM t WHERE id = 9"])
            .unwrap()
            .0,
        ["0"]
    );
    assert_eq!(run(&store, "deleter", &["DELETE FROM t"]).unwrap().0, ["1"]);
    assert!(store.rows().is_empty());
}

#[test]
fn an_alias_qualifies_the_target_and_default_writes_null() {
    let store = Store::new();
    run(
        &store,
        "owner",
        &["UPDATE t AS x SET name = DEFAULT WHERE x.id = 1"],
    )
    .unwrap();
    assert_eq!(store.rows(), ["1|NULL|10", "2|bo|NULL", "3|NULL|30"]);
}

#[test]
fn each_statement_needs_its_privilege_and_an_unfiltered_unmasked_read() {
    let store = Store::new();
    for (role, sql) in [
        ("deleter", "UPDATE t SET qty = 1"),
        ("updater", "DELETE FROM t"),
        ("filtered", "DELETE FROM t WHERE id = 3"),
        ("masked", "UPDATE t SET qty = 1"),
        ("masked", "DELETE FROM t"),
        ("nobody", "DELETE FROM t"),
    ] {
        assert_eq!(
            code(run(&store, role, &[sql])),
            ErrorCode::PermissionDenied,
            "{role}: {sql}"
        );
    }
    assert_eq!(store.changed(), 0);
    assert_eq!(store.rows(), ["1|ana|10", "2|bo|NULL", "3|NULL|30"]);
}

#[test]
fn forms_outside_one_table_and_its_row_are_refused_before_writing() {
    let store = Store::new();
    for (sql, expected) in [
        (
            "UPDATE t SET qty = 1 WHERE id IN (SELECT id FROM t)",
            ErrorCode::FeatureUnsupported,
        ),
        (
            "UPDATE t SET qty = (SELECT 1)",
            ErrorCode::FeatureUnsupported,
        ),
        ("UPDATE t SET qty = 1, qty = 2", ErrorCode::AmbiguousName),
        ("UPDATE t SET nope = 1", ErrorCode::ColumnNotFound),
        ("UPDATE t SET id = DEFAULT", ErrorCode::ConstraintViolation),
        ("DELETE FROM t WHERE qty", ErrorCode::TypeMismatch),
        // A table the role cannot read answers like a missing one.
        ("DELETE FROM nope", ErrorCode::PermissionDenied),
    ] {
        assert_eq!(code(run(&store, "owner", &[sql])), expected, "{sql}");
    }
    assert_eq!(store.changed(), 0);
}

#[test]
fn a_null_in_a_not_null_column_fails_the_update() {
    let store = Store::new();
    assert_eq!(
        code(run(
            &store,
            "owner",
            &["UPDATE t SET id = NULL WHERE id = 2"]
        )),
        ErrorCode::ConstraintViolation
    );
    assert_eq!(store.rows(), ["1|ana|10", "2|bo|NULL", "3|NULL|30"]);
}

/// Inside `BEGIN`, `UPDATE` and `DELETE` change the transaction's view at
/// once (its own inserted rows and the pinned rows alike), later statements
/// read and change that view, and `COMMIT` writes everything as one
/// change. Nothing reaches the table before `COMMIT`.
#[test]
fn update_and_delete_inside_a_transaction_commit_with_its_inserts() {
    let store = Store::new();
    let read = "SELECT id, name, qty FROM t ORDER BY id";
    let outcomes = run_each(
        &store,
        "owner",
        &[
            "BEGIN",
            "INSERT INTO t VALUES (4, 'dee', 40)",
            "UPDATE t SET qty = qty + 1 WHERE id >= 2",
            read,
            "DELETE FROM t WHERE qty > 30",
            read,
            "INSERT INTO t SELECT id + 10, upper(name), qty FROM t",
            read,
            "COMMIT",
        ],
    );
    let rows: Vec<Vec<String>> = outcomes.into_iter().map(|o| o.unwrap().0).collect();
    assert_eq!(rows[2], ["3"]);
    assert_eq!(rows[3], ["1|ana|10", "2|bo|NULL", "3|NULL|31", "4|dee|41"]);
    assert_eq!(rows[4], ["2"]);
    assert_eq!(rows[5], ["1|ana|10", "2|bo|NULL"]);
    assert_eq!(rows[6], ["2"]);
    assert_eq!(
        rows[7],
        ["1|ana|10", "2|bo|NULL", "11|ANA|10", "12|BO|NULL"]
    );
    assert_eq!(*store.commits.lock().unwrap(), [(2, 2)]);
    assert_eq!(
        store.rows(),
        ["11|ANA|10", "12|BO|NULL", "1|ana|10", "2|bo|NULL"]
    );
    // The standalone hook was never used.
    assert_eq!(store.changed(), 0);
}

/// `ROLLBACK` discards staged changes; a transaction that only updates
/// needs `UPDATE`, not `INSERT`, at COMMIT.
#[test]
fn a_rolled_back_change_leaves_the_table_and_commit_checks_each_privilege() {
    let store = Store::new();
    let outcomes = run_each(
        &store,
        "owner",
        &[
            "BEGIN",
            "DELETE FROM t",
            "SELECT count(*) FROM t",
            "ROLLBACK",
        ],
    );
    let rows: Vec<Vec<String>> = outcomes.into_iter().map(|o| o.unwrap().0).collect();
    assert_eq!(rows[1], ["3"]);
    assert_eq!(rows[2], ["0"]);
    assert!(store.commits.lock().unwrap().is_empty());
    assert_eq!(store.rows(), ["1|ana|10", "2|bo|NULL", "3|NULL|30"]);

    run(
        &store,
        "updater",
        &["BEGIN", "UPDATE t SET qty = 0 WHERE id = 1", "COMMIT"],
    )
    .unwrap();
    assert_eq!(store.rows(), ["1|ana|0", "2|bo|NULL", "3|NULL|30"]);
    // The same role may not insert, and the refusal aborts the transaction.
    let mut outcomes = run_each(
        &store,
        "updater",
        &[
            "BEGIN",
            "UPDATE t SET qty = 5 WHERE id = 1",
            "INSERT INTO t VALUES (9, 'x', 9)",
            "COMMIT",
        ],
    )
    .into_iter()
    .skip(2);
    assert_eq!(code(outcomes.next().unwrap()), ErrorCode::PermissionDenied);
    assert_eq!(
        code(outcomes.next().unwrap()),
        ErrorCode::TransactionAborted
    );
    assert_eq!(store.rows(), ["1|ana|0", "2|bo|NULL", "3|NULL|30"]);
}

/// The same rules as outside a transaction, at the statement: masked or
/// filtered readers are refused, new values are checked, and a volatile
/// function is refused because every read would evaluate it again. A
/// target that moved is a conflict. Each refusal aborts the transaction.
#[test]
fn transactional_changes_are_refused_like_standalone_ones() {
    let store = Store::new();
    for (role, sql, expected) in [
        (
            "masked",
            "UPDATE t SET qty = 1",
            ErrorCode::PermissionDenied,
        ),
        ("filtered", "DELETE FROM t", ErrorCode::PermissionDenied),
        (
            "owner",
            "UPDATE t SET id = NULL WHERE id = 2",
            ErrorCode::ConstraintViolation,
        ),
        (
            "owner",
            "UPDATE t SET qty = CAST(RANDOM() * 10 AS INT)",
            ErrorCode::FeatureUnsupported,
        ),
        (
            "owner",
            "DELETE FROM t WHERE RANDOM() < 0.5",
            ErrorCode::FeatureUnsupported,
        ),
    ] {
        let mut outcomes = run_each(&store, role, &["BEGIN", sql, "COMMIT"]).into_iter();
        assert!(outcomes.next().unwrap().is_ok());
        assert_eq!(code(outcomes.next().unwrap()), expected, "{role}: {sql}");
        assert_eq!(
            code(outcomes.next().unwrap()),
            ErrorCode::TransactionAborted
        );
    }
    // An inserted row's new value is checked as well.
    let mut outcomes = run_each(
        &store,
        "owner",
        &[
            "BEGIN",
            "INSERT INTO t VALUES (5, 'e', 5)",
            "UPDATE t SET id = NULL WHERE id = 5",
        ],
    )
    .into_iter()
    .skip(2);
    assert_eq!(
        code(outcomes.next().unwrap()),
        ErrorCode::ConstraintViolation
    );

    // Another writer commits between two statements of the transaction.
    let outcomes = run_each_with(
        &store,
        "owner",
        &[
            "BEGIN",
            "DELETE FROM t WHERE id = 1",
            "DELETE FROM t WHERE id = 2",
        ],
        |i, store| {
            if i == 2 {
                store.current.lock().unwrap().snapshot_id = Some(BASE.2 + 1);
            }
        },
    );
    let mut outcomes = outcomes.into_iter().skip(1);
    assert!(outcomes.next().unwrap().is_ok());
    assert_eq!(
        code(outcomes.next().unwrap()),
        ErrorCode::SerializationConflict
    );
    assert!(store.commits.lock().unwrap().is_empty());
    assert_eq!(store.rows(), ["1|ana|10", "2|bo|NULL", "3|NULL|30"]);
}

const UPSERT: &str = "MERGE INTO t USING s ON t.id = s.id \
    WHEN MATCHED THEN UPDATE SET name = s.name, qty = s.qty \
    WHEN NOT MATCHED THEN INSERT VALUES (s.id, s.name, s.qty)";

/// Inside `BEGIN`, `MERGE` matches the transaction's view of the target,
/// pinned rows and rows it inserted alike: later statements see its updates,
/// deletes and inserts, and `COMMIT` writes them with the rest as one change.
#[test]
fn merge_inside_a_transaction_changes_its_view_and_commits_with_it() {
    let store = Store::new();
    let read = "SELECT id, name, qty FROM t ORDER BY id";
    let outcomes = run_each(
        &store,
        "owner",
        &[
            "BEGIN",
            "INSERT INTO t VALUES (5, 'e', 50)",
            UPSERT,
            read,
            "MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN DELETE",
            read,
            "MERGE INTO t USING s ON t.id = s.id \
             WHEN NOT MATCHED THEN INSERT VALUES (s.id, s.name, s.qty)",
            read,
            "COMMIT",
        ],
    );
    let outcomes: Vec<_> = outcomes.into_iter().map(|o| o.unwrap()).collect();
    // Base row 2 and inserted row 5 are updated; 4 is inserted.
    assert_eq!(outcomes[2], (vec!["3".into()], Some("rows_merged".into())));
    assert_eq!(
        outcomes[3].0,
        ["1|ana|10", "2|b2|20", "3|NULL|30", "4|d|40", "5|e2|55"]
    );
    assert_eq!(outcomes[4].0, ["3"]);
    assert_eq!(outcomes[5].0, ["1|ana|10", "3|NULL|30"]);
    // Every source row is new again.
    assert_eq!(outcomes[6].0, ["3"]);
    assert_eq!(
        outcomes[7].0,
        ["1|ana|10", "2|b2|20", "3|NULL|30", "4|d|40", "5|e2|55"]
    );
    // Two changes of pinned rows (update, then delete of row 2) and the
    // three rows inserted last.
    assert_eq!(*store.commits.lock().unwrap(), [(3, 2)]);
    assert_eq!(
        store.rows(),
        ["1|ana|10", "2|b2|20", "3|NULL|30", "4|d|40", "5|e2|55"]
    );
    assert_eq!(store.changed(), 0);
}

/// Inside `BEGIN`, `UPDATE SET` values read the matched row of the
/// transaction's view and its source row; `COMMIT` applies the same values
/// to the rows the writer hands it. A volatile value is refused there.
#[test]
fn transactional_merge_values_read_the_view_row_and_the_source_row() {
    let store = Store::new();
    let read = "SELECT id, name, qty FROM t ORDER BY id";
    let outcomes = run_each(
        &store,
        "owner",
        &[
            "BEGIN",
            "INSERT INTO t VALUES (5, 'e', 50)",
            "MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN \
             UPDATE SET qty = coalesce(t.qty, 0) + s.qty + 1, name = upper(s.name) || t.name",
            read,
            "COMMIT",
        ],
    );
    let outcomes: Vec<_> = outcomes.into_iter().map(|o| o.unwrap()).collect();
    assert_eq!(outcomes[2], (vec!["2".into()], Some("rows_merged".into())));
    let merged = ["1|ana|10", "2|B2bo|21", "3|NULL|30", "5|E2e|106"];
    assert_eq!(outcomes[3].0, merged);
    assert_eq!(store.rows(), merged);

    let volatile = "MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN \
                    UPDATE SET qty = CAST(random() * 10 AS INT)";
    let mut outcomes = run_each(&store, "owner", &["BEGIN", volatile, "COMMIT"]).into_iter();
    assert!(outcomes.next().unwrap().is_ok());
    assert_eq!(
        code(outcomes.next().unwrap()),
        ErrorCode::FeatureUnsupported
    );
    assert_eq!(
        code(outcomes.next().unwrap()),
        ErrorCode::TransactionAborted
    );
    assert_eq!(store.rows(), merged);
}

/// A transactional `MERGE` keeps the standalone rules: a target row that
/// matches two source rows, a `NULL` for a `NOT NULL` column and a masked
/// target fail the statement and abort the transaction, and a target that
/// moved before `COMMIT` is a conflict. Nothing is written.
#[test]
fn a_transactional_merge_is_refused_like_a_standalone_one() {
    let store = Store::new();
    for (role, sql, expected) in [
        (
            "owner",
            "MERGE INTO t USING (SELECT id, name, qty FROM s UNION ALL SELECT id, name, qty FROM s) d \
             ON t.id = d.id WHEN MATCHED THEN DELETE",
            ErrorCode::DmlNondeterministic,
        ),
        (
            "owner",
            "MERGE INTO t USING (SELECT CAST(NULL AS BIGINT) AS id, 'x' AS name, CAST(1 AS INT) AS qty) d \
             ON t.id = d.id WHEN NOT MATCHED THEN INSERT VALUES (d.id, d.name, d.qty)",
            ErrorCode::ConstraintViolation,
        ),
        ("masked", UPSERT, ErrorCode::PermissionDenied),
    ] {
        let mut outcomes = run_each(&store, role, &["BEGIN", sql, "COMMIT"]).into_iter();
        assert!(outcomes.next().unwrap().is_ok());
        assert_eq!(code(outcomes.next().unwrap()), expected, "{role}: {sql}");
        assert_eq!(
            code(outcomes.next().unwrap()),
            ErrorCode::TransactionAborted
        );
    }
    let outcomes = run_each_with(&store, "owner", &["BEGIN", UPSERT, "COMMIT"], |i, store| {
        if i == 2 {
            store.current.lock().unwrap().snapshot_id = Some(BASE.2 + 1);
        }
    });
    let mut outcomes = outcomes.into_iter().skip(1);
    assert!(outcomes.next().unwrap().is_ok());
    assert_eq!(
        code(outcomes.next().unwrap()),
        ErrorCode::SerializationConflict
    );
    assert!(store.commits.lock().unwrap().is_empty());
    assert_eq!(store.rows(), ["1|ana|10", "2|bo|NULL", "3|NULL|30"]);
}

/// `UPDATE ... FROM` and `DELETE ... USING` change the target rows their
/// join matches, a row with `NULL`s included, through the same writer hook.
#[test]
fn update_from_and_delete_using_change_the_rows_the_join_matches() {
    let store = Store::new();
    // Each statement in its own session, which reads the table as it is.
    let outcomes: Vec<_> = [
        "UPDATE t SET name = s.name, qty = s.qty + t.id FROM s WHERE t.id = s.id",
        "UPDATE t AS x SET qty = 0 FROM s AS y WHERE y.id = x.id + 10",
        "DELETE FROM t USING s WHERE s.id = t.id + 2",
    ]
    .iter()
    .map(|sql| run(&store, "owner", &[sql]).unwrap())
    .collect();
    assert_eq!(outcomes[0], (vec!["1".into()], Some("rows_updated".into())));
    assert_eq!(outcomes[1].0, ["0"]);
    // Rows 2 and 3 (whose name is NULL) match.
    assert_eq!(outcomes[2], (vec!["2".into()], Some("rows_deleted".into())));
    assert_eq!(store.rows(), ["1|ana|10"]);
    assert_eq!(store.changed(), 3);
}

/// An `UPDATE` target row that matches two source rows has no single new
/// value; a `DELETE` removes such a row once.
#[test]
fn an_update_row_matching_two_source_rows_is_nondeterministic() {
    let store = Store::new();
    for sql in [
        "UPDATE t SET qty = s.qty FROM s WHERE t.id < s.id",
        "UPDATE t SET qty = 1 FROM t AS o",
    ] {
        assert_eq!(
            code(run(&store, "owner", &[sql])),
            ErrorCode::DmlNondeterministic,
            "{sql}"
        );
    }
    assert_eq!(store.rows(), ["1|ana|10", "2|bo|NULL", "3|NULL|30"]);
    let (rows, _) = run(
        &store,
        "owner",
        &["DELETE FROM t USING s WHERE t.id < s.id"],
    )
    .unwrap();
    assert_eq!(rows, ["3"]);
    assert!(store.rows().is_empty());
}

/// Inside `BEGIN` the join reads the transaction's view: rows it inserted
/// match like pinned ones, and an inserted copy of a pinned row changes with
/// it. `COMMIT` writes the result as one change.
#[test]
fn joined_changes_inside_a_transaction_commit_with_it() {
    let store = Store::new();
    let read = "SELECT id, name, qty FROM t ORDER BY id, name";
    let outcomes = run_each(
        &store,
        "owner",
        &[
            "BEGIN",
            "INSERT INTO t VALUES (4, 'x', 0), (2, 'bo', NULL)",
            "UPDATE t SET qty = s.qty FROM s WHERE t.id = s.id",
            read,
            "DELETE FROM t USING s WHERE t.id = s.id AND s.qty > 30",
            read,
            "COMMIT",
        ],
    );
    let rows: Vec<Vec<String>> = outcomes.into_iter().map(|o| o.unwrap().0).collect();
    assert_eq!(rows[2], ["3"]);
    assert_eq!(
        rows[3],
        ["1|ana|10", "2|bo|20", "2|bo|20", "3|NULL|30", "4|x|40"]
    );
    assert_eq!(rows[4], ["1"]);
    assert_eq!(rows[5], ["1|ana|10", "2|bo|20", "2|bo|20", "3|NULL|30"]);
    assert_eq!(*store.commits.lock().unwrap(), [(1, 2)]);
    assert_eq!(
        store.rows(),
        ["1|ana|10", "2|bo|20", "2|bo|20", "3|NULL|30"]
    );
    assert_eq!(store.changed(), 0);
}

/// The target rules hold with FROM: a masked or filtered target is refused,
/// a source the role cannot read is refused, and a NULL for a NOT NULL
/// column fails. Nothing is written.
#[test]
fn joined_changes_keep_the_target_and_source_rules() {
    let store = Store::new();
    for (role, sql, expected) in [
        (
            "masked",
            "UPDATE t SET qty = 1 FROM s WHERE t.id = s.id",
            ErrorCode::PermissionDenied,
        ),
        (
            "filtered",
            "DELETE FROM t USING s WHERE t.id = s.id",
            ErrorCode::PermissionDenied,
        ),
        (
            "updater",
            "UPDATE t SET qty = s.qty FROM s WHERE t.id = s.id",
            ErrorCode::PermissionDenied,
        ),
        (
            "owner",
            "UPDATE t SET id = CAST(NULL AS BIGINT) FROM s WHERE t.id = s.id",
            ErrorCode::ConstraintViolation,
        ),
    ] {
        assert_eq!(code(run(&store, role, &[sql])), expected, "{role}: {sql}");
    }
    assert_eq!(store.rows(), ["1|ana|10", "2|bo|NULL", "3|NULL|30"]);
    assert_eq!(store.changed(), 0);
}
