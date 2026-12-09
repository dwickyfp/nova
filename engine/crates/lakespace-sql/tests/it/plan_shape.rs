//! NSQL-VAL-007: each clause the lowering rewrites is in the plan as the
//! node it was rewritten to. `AT`/`BEFORE` scan the provider the session's
//! time travel returned for that point, under the table's own name, so the
//! role's policy still applies; `CHANGES` scans the change provider the
//! session's time travel returned for its range, under the table's own
//! name too; `SAMPLE` puts its operator (a key-ordered limit for `ROWS`, a
//! key filter for `PERCENT`) over the sampled table.

use std::sync::{Arc, Mutex};

use arrow::array::{Int32Array, RecordBatch};
use arrow::datatypes::{DataType, Field, Schema};
use async_trait::async_trait;
use datafusion::catalog::TableProvider;
use datafusion::common::TableReference;
use datafusion::common::tree_node::TreeNodeRecursion;
use datafusion::datasource::{MemTable, source_as_provider};
use datafusion::logical_expr::LogicalPlan;
use lakespace_sql::features::Phase;
use lakespace_sql::plan::LakeSpaceSession;
use lakespace_sql::plan::policy::{PolicyProvider, TablePolicy};
use lakespace_sql::plan::travel::{TimeTravel, TravelPoint};
use lakespace_sql::{ValidationContext, parse, validate};

fn table(x: i32) -> Arc<MemTable> {
    let schema = Arc::new(Schema::new(vec![Field::new("x", DataType::Int32, false)]));
    let batch =
        RecordBatch::try_new(schema.clone(), vec![Arc::new(Int32Array::from(vec![x]))]).unwrap();
    Arc::new(MemTable::try_new(schema, vec![vec![batch]]).unwrap())
}

/// A point asked for, `BEFORE` or not, and the provider served for it.
type Served = (TravelPoint, bool, Arc<dyn TableProvider>);

/// A change range asked for (start, end, append-only) and the provider
/// served for it.
type ServedChanges = (
    TravelPoint,
    Option<TravelPoint>,
    bool,
    Arc<dyn TableProvider>,
);

/// Returns a fresh provider per point and keeps each one, so the plan's
/// scan can be matched to the exact provider of its point.
#[derive(Debug, Default)]
struct History {
    served: Mutex<Vec<Served>>,
    changes: Mutex<Vec<ServedChanges>>,
}

#[async_trait]
impl TimeTravel for History {
    async fn at(
        &self,
        _: &TableReference,
        _: Arc<dyn TableProvider>,
        point: TravelPoint,
        before: bool,
    ) -> lakespace_sql::error::Result<Arc<dyn TableProvider>> {
        let p: Arc<dyn TableProvider> = table(7);
        self.served.lock().unwrap().push((point, before, p.clone()));
        Ok(p)
    }

    async fn changes(
        &self,
        _: &TableReference,
        _: Arc<dyn TableProvider>,
        start: TravelPoint,
        end: Option<TravelPoint>,
        append_only: bool,
    ) -> lakespace_sql::error::Result<Arc<dyn TableProvider>> {
        let p: Arc<dyn TableProvider> = table(9);
        self.changes
            .lock()
            .unwrap()
            .push((start, end, append_only, p.clone()));
        Ok(p)
    }
}

/// Every role reads every table, without a filter or mask.
#[derive(Debug)]
struct Open;

impl PolicyProvider for Open {
    fn table_policy(
        &self,
        _: &TableReference,
        _: &str,
    ) -> lakespace_sql::error::Result<TablePolicy> {
        Ok(TablePolicy::default())
    }

    fn may_activate(&self, _: &str, _: &str) -> lakespace_sql::error::Result<bool> {
        Ok(false)
    }

    fn revision(&self) -> lakespace_sql::error::Result<String> {
        Ok("r".into())
    }
}

/// Plans `sql` (validated as v1.x) in a session with `t` and the history.
fn plan(sql: &str, history: Arc<History>) -> LogicalPlan {
    let sql = sql.to_owned();
    std::thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            let mut s = LakeSpaceSession::new();
            s.context().register_table("t", table(3)).unwrap();
            s.set_policy_provider(Arc::new(Open));
            s.set_role("analyst");
            s.set_time_travel(history);
            let stmt = parse(&sql).unwrap().remove(0);
            let ctx = ValidationContext {
                release: Phase::V1x,
                in_transaction: false,
            };
            validate(&stmt, &ctx).unwrap();
            rt.block_on(s.plan(&stmt))
                .unwrap_or_else(|e| panic!("{sql}: {e}"))
        })
        .unwrap()
        .join()
        .unwrap()
}

/// The table scans of `plan`: the name each scans under and its provider.
fn scans(plan: &LogicalPlan) -> Vec<(String, Arc<dyn TableProvider>)> {
    let mut out = vec![];
    plan.apply_with_subqueries(|node| {
        if let LogicalPlan::TableScan(scan) = node {
            out.push((
                scan.table_name.to_string(),
                source_as_provider(&scan.source).unwrap(),
            ));
        }
        Ok(TreeNodeRecursion::Continue)
    })
    .unwrap();
    out
}

/// The input of each sample operator in `plan`: what sits under an internal
/// `lakespace$sample$N` alias.
fn samples(plan: &LogicalPlan) -> Vec<LogicalPlan> {
    let mut out = vec![];
    plan.apply_with_subqueries(|node| {
        if let LogicalPlan::SubqueryAlias(a) = node
            && a.alias.table().starts_with("lakespace$sample$")
        {
            out.push(a.input.as_ref().clone());
        }
        Ok(TreeNodeRecursion::Continue)
    })
    .unwrap();
    out
}

#[test]
fn nsql_val_007_time_travel_scans_the_snapshot_of_its_point() {
    for (sql, point, before) in [
        (
            "select x from t at (snapshot => 5)",
            TravelPoint::Snapshot(5),
            false,
        ),
        (
            "select x from t before (snapshot => 5)",
            TravelPoint::Snapshot(5),
            true,
        ),
        (
            "select x from t at (timestamp => timestamptz '2026-01-01 00:00:00+00')",
            TravelPoint::Instant(1_767_225_600_000),
            false,
        ),
    ] {
        let history = Arc::new(History::default());
        let plan = plan(sql, history.clone());
        let served = history.served.lock().unwrap();
        assert_eq!(served.len(), 1, "{sql}");
        assert_eq!((served[0].0, served[0].1), (point, before), "{sql}");
        let scans = scans(&plan);
        assert_eq!(scans.len(), 1, "{sql}: {plan}");
        // The scan reads that point's provider, under the table's own name.
        assert_eq!(scans[0].0, "lakespace.public.t", "{sql}");
        assert!(Arc::ptr_eq(&scans[0].1, &served[0].2), "{sql}: {plan}");
    }

    // The current table and the snapshot in one query: two scans, each of
    // its own provider.
    let history = Arc::new(History::default());
    let plan = plan(
        "select a.x from t a join t at (snapshot => 5) b on a.x = b.x",
        history.clone(),
    );
    let snapshot = history.served.lock().unwrap()[0].2.clone();
    let scans = scans(&plan);
    assert_eq!(scans.len(), 2, "{plan}");
    assert_eq!(
        scans
            .iter()
            .filter(|(_, p)| Arc::ptr_eq(p, &snapshot))
            .count(),
        1,
        "{plan}"
    );
}

#[test]
fn nsql_val_007_changes_scan_the_changes_of_its_range() {
    for (sql, start, end, append_only) in [
        (
            "select x from t changes (mode => all) at (snapshot => 5) end (snapshot => 8)",
            TravelPoint::Snapshot(5),
            Some(TravelPoint::Snapshot(8)),
            false,
        ),
        (
            "select x from t changes (mode => append_only) \
             at (timestamp => timestamptz '2026-01-01 00:00:00+00') c where c.x > 0",
            TravelPoint::Instant(1_767_225_600_000),
            None,
            true,
        ),
    ] {
        let history = Arc::new(History::default());
        let plan = plan(sql, history.clone());
        assert!(history.served.lock().unwrap().is_empty(), "{sql}");
        let served = history.changes.lock().unwrap();
        assert_eq!(served.len(), 1, "{sql}");
        assert_eq!(
            (served[0].0, served[0].1, served[0].2),
            (start, end, append_only),
            "{sql}"
        );
        let scans = scans(&plan);
        assert_eq!(scans.len(), 1, "{sql}: {plan}");
        // The scan reads the range's changes, under the table's own name.
        assert_eq!(scans[0].0, "lakespace.public.t", "{sql}");
        assert!(Arc::ptr_eq(&scans[0].1, &served[0].3), "{sql}: {plan}");
    }
}

#[test]
fn nsql_val_007_sample_puts_its_operator_over_the_table() {
    let history = Arc::new(History::default());
    // ROWS: the n rows with the smallest key.
    let plan_rows = plan("select x from t sample (2 rows) seed (7)", history.clone());
    let found = samples(&plan_rows);
    assert_eq!(found.len(), 1, "{plan_rows}");
    let LogicalPlan::Limit(limit) = &found[0] else {
        panic!("a ROWS sample is a limit: {plan_rows}");
    };
    assert!(
        matches!(limit.input.as_ref(), LogicalPlan::Sort(_)),
        "{plan_rows}"
    );
    assert!(
        format!("{plan_rows}").contains("lakespace$sample_key"),
        "a seeded sample orders by its key: {plan_rows}"
    );

    // PERCENT: a filter on the key.
    let plan_pct = plan("select x from t sample (50 percent)", history.clone());
    let found = samples(&plan_pct);
    assert_eq!(found.len(), 1, "{plan_pct}");
    assert!(
        matches!(&found[0], LogicalPlan::Filter(_)),
        "a PERCENT sample is a filter: {plan_pct}"
    );

    // Each sampled table gets its own operator, and a sample of a snapshot
    // samples that snapshot.
    let plan_both = plan(
        "select a.x from t sample (1 rows) a, t at (snapshot => 5) sample (10 percent) b",
        history.clone(),
    );
    assert_eq!(samples(&plan_both).len(), 2, "{plan_both}");
    let snapshot = history.served.lock().unwrap()[0].2.clone();
    assert!(
        scans(&plan_both)
            .iter()
            .any(|(_, p)| Arc::ptr_eq(p, &snapshot)),
        "{plan_both}"
    );
}

/// A sample of a per-statement table (a snapshot, or an
/// `information_schema` view) plans: its scan gets the table's own name
/// back after planning, and nothing above the scan names it otherwise.
#[test]
fn a_sample_of_a_snapshot_or_a_view_plans() {
    for sql in [
        "select x from t at (snapshot => 5) sample (10 percent)",
        "select b.x from t at (snapshot => 5) sample (10 percent) b",
        "select x from t at (snapshot => 5) sample (1 rows) seed (3)",
        "select count(*) from t at (snapshot => 5) sample (10 percent)",
        "select * from t before (snapshot => 5) sample (1 rows)",
        "select b.x from t a, t at (snapshot => 5) sample (10 percent) b",
        "select name from information_schema.tables sample (100 percent)",
        "select i.name from information_schema.tables sample (1 rows) i",
    ] {
        let history = Arc::new(History::default());
        let plan = plan(sql, history);
        assert_eq!(samples(&plan).len(), 1, "{sql}: {plan}");
        assert!(
            scans(&plan)
                .iter()
                .all(|(n, _)| !n.starts_with("lakespace$")),
            "{sql}: {plan}"
        );
    }
}
