//! The write correctness gate.
//!
//! LakeSpace's write actions (append, merge-on-read DELETE/UPDATE with v3 deletion
//! vectors, copy-on-write DELETE/UPDATE, MERGE, compaction, INSERT OVERWRITE)
//! run on a v3 and a v2 table in Polaris. After every snapshot:
//! - LakeSpace's reader returns the rows a simple model predicts;
//! - v3 row lineage follows the spec (kept, carried, or reassigned): an
//!   updated row, also one a MERGE updates, keeps its `_row_id` and takes
//!   the commit's sequence number; a row a MERGE inserts gets a new
//!   `_row_id`; a row no statement touches keeps both (NSQL-DML-014);
//! - Iceberg Java 1.12 re-parses the metadata, plans every snapshot, checks
//!   summaries and DVs, returns identical rows and lineage, and commits its own
//!   append on top of LakeSpace's last snapshot.
//!
//! Concurrent writers that would lose a delete are refused, not merged blindly.
//!
//! Run with `cargo test -p lakespace-iceberg-write --test it -- --ignored write_gate::`.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use iceberg::spec::FormatVersion;
use iceberg::{Catalog, TableIdent};
use iceberg_catalog_rest::RestCatalog;
use lakespace_iceberg::catalog;
use lakespace_iceberg_write::actions::{self, RowPredicate};
use lakespace_iceberg_write::intent::TxnState;
use lakespace_iceberg_write::merge::{self, MatchedClause, Merge, MergeUpdate, WhenMatched};
use lakespace_iceberg_write::producer::{CONFLICT, Change};
use lakespace_iceberg_write::rest::{Fault, FaultyPort};
use lakespace_iceberg_write::txn::{CommitReport, Coordinator};
use lakespace_testkit::cluster;
use lakespace_testkit::test_stack::{LAKE_PROFILE, TestStack};
use lakespace_testkit::write_support::*;
use serde_json::Value;

type Row = (String, i32); // region, qty
type Lineage = (i64, i64); // _row_id, _last_updated_sequence_number

/// The table as LakeSpace reads it: id -> (row, lineage).
async fn state(
    stack: &TestStack,
    polaris: &RestCatalog,
    table: &str,
    v3: bool,
) -> BTreeMap<i64, (Row, Option<Lineage>)> {
    lakespace_rows(stack, polaris, table, None, v3)
        .await
        .iter()
        .map(|r| {
            let v: Value = serde_json::from_str(r).unwrap();
            let lin = v3.then(|| {
                (
                    v["_row_id"].as_i64().expect("row id"),
                    v["_last_updated_sequence_number"].as_i64().expect("seq"),
                )
            });
            (
                v["id"].as_i64().unwrap(),
                (
                    (
                        v["region"].as_str().unwrap().to_string(),
                        v["qty"].as_i64().unwrap() as i32,
                    ),
                    lin,
                ),
            )
        })
        .collect()
}

async fn seq_of(polaris: &RestCatalog, ident: &TableIdent, snapshot: i64) -> i64 {
    let t = polaris.load_table(ident).await.unwrap();
    t.metadata()
        .snapshot_by_id(snapshot)
        .unwrap()
        .sequence_number()
}

struct Model {
    rows: BTreeMap<i64, Row>,
}

impl Model {
    fn append(&mut self, ids: std::ops::Range<i64>) {
        let regions = ["north", "south", "east", "west"];
        for i in ids {
            self.rows
                .insert(i, (regions[(i % 4) as usize].into(), (i % 100) as i32));
        }
    }
}

#[derive(Debug, PartialEq)]
enum Kind {
    Kept,
    Updated,
    New,
}

/// Checks values against the model and lineage transitions against the spec.
fn check_step(
    step: &str,
    model: &Model,
    before: &BTreeMap<i64, (Row, Option<Lineage>)>,
    after: &BTreeMap<i64, (Row, Option<Lineage>)>,
    kinds: impl Fn(i64) -> Kind,
    seq: i64,
) -> Value {
    let got: BTreeMap<i64, Row> = after.iter().map(|(k, (r, _))| (*k, r.clone())).collect();
    assert_eq!(got, model.rows, "{step}: rows differ from the model");
    let (mut kept, mut updated, mut new) = (0, 0, 0);
    let used: BTreeSet<i64> = before
        .values()
        .filter_map(|(_, l)| l.map(|l| l.0))
        .collect();
    let mut seen = BTreeSet::new();
    for (id, (_, lin)) in after {
        let Some((row_id, lus)) = lin else { continue };
        assert!(seen.insert(*row_id), "{step}: duplicate _row_id {row_id}");
        match kinds(*id) {
            Kind::Kept => {
                let (_, b) = &before[id];
                assert_eq!(Some((*row_id, *lus)), *b, "{step}: id {id} lineage changed");
                kept += 1;
            }
            Kind::Updated => {
                let (_, b) = &before[id];
                assert_eq!(
                    Some(*row_id),
                    b.map(|b| b.0),
                    "{step}: id {id} lost its _row_id"
                );
                assert_eq!(
                    *lus, seq,
                    "{step}: id {id} not stamped with the update's sequence"
                );
                updated += 1;
            }
            Kind::New => {
                assert!(
                    !used.contains(row_id),
                    "{step}: new id {id} reused _row_id {row_id}"
                );
                assert_eq!(*lus, seq, "{step}: new id {id}");
                new += 1;
            }
        }
    }
    serde_json::json!({"step": step, "rows": after.len(), "kept": kept, "updated": updated, "new": new, "sequence_number": seq})
}

fn report_json(r: &CommitReport) -> Value {
    serde_json::json!({"snapshot_id": r.snapshot_id, "state": r.state, "attempts": r.attempts.len(), "orphans_removed": r.orphans_removed})
}

/// `orders` rows for `ids`.
fn orders_of(ids: &[i64]) -> datafusion::arrow::record_batch::RecordBatch {
    let parts: Vec<_> = ids.iter().map(|&i| orders(i..i + 1)).collect();
    datafusion::arrow::compute::concat_batches(&orders(0..0).schema(), &parts).unwrap()
}

/// A MERGE on `id` with source rows `ids`, inserting the ones that match
/// nothing.
fn merge_on_id(ids: &[i64], when_matched: WhenMatched, merge_on_read: bool) -> Merge {
    Merge {
        on: vec!["id".into()],
        source: vec![orders_of(ids)],
        when_matched: Some(when_matched),
        insert_not_matched: true,
        insert_where: None,
        merge_on_read,
    }
}

/// `UPDATE` of matched rows: `qty + add`.
fn add_qty(add: i32) -> MergeUpdate {
    let update = set(None, add);
    Arc::new(move |target, _source| update(target))
}

async fn append(c: &Coordinator, table: &str, ids: std::ops::Range<i64>) -> CommitReport {
    let mut txn = c.begin(table, "append").await.unwrap();
    let files = c
        .write_local(&txn, "append", false, vec![orders(ids)])
        .await
        .unwrap();
    c.commit(
        &mut txn,
        Change {
            added_data: files,
            ..Default::default()
        },
    )
    .await
    .unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the Polaris + MinIO test stack (LAKESPACE_ENGINE_TEST_STACK_ENV) and a JDK 17"]
async fn lakespace_writes_read_back_identically_in_iceberg_java() {
    let stack = TestStack::load();
    let polaris = catalog::connect(&stack.catalog_config()).await.unwrap();
    let port = Arc::new(FaultyPort::new(rest_port(&stack).await));
    let c = coordinator(&stack, port.clone(), intent_dir("gate"));
    let mut steps = Vec::new();

    // ---- v3: every action, lineage checked after each snapshot ----
    // Each run writes tables of its own: a catalog that refuses purges
    // keeps earlier runs' tables.
    let run = uuid::Uuid::now_v7().simple();
    let name = |table: &str| format!("{table}_{run}");
    let ident = fresh_table(&polaris, &name("actions_v3"), FormatVersion::V3).await;
    let t3 = format!("{WRITE_NS}.{}", name("actions_v3"));
    let mut m = Model {
        rows: BTreeMap::new(),
    };
    let mut before = BTreeMap::new();
    macro_rules! step {
        ($name:expr, $report:expr, $kinds:expr) => {{
            let r: CommitReport = $report;
            assert_eq!(r.state, TxnState::Done, "{}", $name);
            let seq = seq_of(&polaris, &ident, r.snapshot_id.unwrap()).await;
            let after = state(&stack, &polaris, &t3, true).await;
            let mut s = check_step($name, &m, &before, &after, $kinds, seq);
            s["commit"] = report_json(&r);
            steps.push(s);
            #[allow(unused_assignments)]
            {
                before = after;
            }
        }};
    }

    m.append(0..1000);
    step!("append-1", append(&c, &t3, 0..1000).await, |_| Kind::New);
    m.append(1000..2000);
    step!(
        "append-2",
        append(&c, &t3, 1000..2000).await,
        |i| if i >= 1000 { Kind::New } else { Kind::Kept }
    );

    m.rows.retain(|i, _| i % 10 != 0);
    step!(
        "delete-mor (new DVs)",
        actions::delete_mor(&c, &t3, pred(|i, _| i % 10 == 0))
            .await
            .unwrap(),
        |_| Kind::Kept
    );

    m.rows.retain(|i, _| i % 7 != 0);
    step!(
        "delete-mor (DVs merged)",
        actions::delete_mor(&c, &t3, pred(|i, _| i % 7 == 0))
            .await
            .unwrap(),
        |_| Kind::Kept
    );

    for (i, r) in m.rows.iter_mut() {
        if i % 13 == 0 {
            r.1 += 1000;
        }
    }
    step!(
        "update-mor",
        actions::update_mor(&c, &t3, pred(|i, _| i % 13 == 0), set(None, 1000))
            .await
            .unwrap(),
        |i| if i % 13 == 0 {
            Kind::Updated
        } else {
            Kind::Kept
        }
    );

    m.rows.retain(|i, (r, _)| !(r == "west" && *i < 500));
    step!(
        "delete-cow",
        actions::delete_cow(&c, &t3, pred(|i, r| r == "west" && i < 500))
            .await
            .unwrap(),
        |_| Kind::Kept
    );

    for (i, r) in m.rows.iter_mut() {
        if (1500..1600).contains(i) {
            r.0 = "upd".into();
        }
    }
    step!(
        "update-cow",
        actions::update_cow(
            &c,
            &t3,
            pred(|i, _| (1500..1600).contains(&i)),
            set(Some("upd"), 0)
        )
        .await
        .unwrap(),
        |i| if (1500..1600).contains(&i) {
            Kind::Updated
        } else {
            Kind::Kept
        }
    );

    // MERGE (NSQL-DML-014): matched rows updated or deleted, the rest of the
    // source inserted, one commit each, merge-on-read and copy-on-write.
    let present = |m: &Model, ids: std::ops::Range<i64>| -> Vec<i64> {
        ids.filter(|i| m.rows.contains_key(i)).collect()
    };
    let matched = present(&m, 1900..2000);
    let inserted: Vec<i64> = (5000..5020).collect();
    for i in &matched {
        m.rows.get_mut(i).unwrap().1 += 500;
    }
    m.append(5000..5020);
    let (updated_ids, new_ids) = (matched.clone(), inserted.clone());
    step!(
        "merge-mor (update + insert)",
        merge::merge(
            &c,
            &t3,
            merge_on_id(
                &[matched, inserted].concat(),
                WhenMatched::Update(add_qty(500)),
                true
            )
        )
        .await
        .unwrap(),
        |i| if updated_ids.contains(&i) {
            Kind::Updated
        } else if new_ids.contains(&i) {
            Kind::New
        } else {
            Kind::Kept
        }
    );

    let matched = present(&m, 1800..1850);
    let inserted: Vec<i64> = (5100..5110).collect();
    m.rows.retain(|i, _| !matched.contains(i));
    m.append(5100..5110);
    let new_ids = inserted.clone();
    step!(
        "merge-cow (delete + insert)",
        merge::merge(
            &c,
            &t3,
            merge_on_id(&[matched, inserted].concat(), WhenMatched::Delete, false)
        )
        .await
        .unwrap(),
        |i| if new_ids.contains(&i) {
            Kind::New
        } else {
            Kind::Kept
        }
    );

    // Ordered clauses: even ids are deleted, odd ids updated.
    let matched = present(&m, 1700..1720);
    let inserted: Vec<i64> = (5200..5205).collect();
    m.rows.retain(|i, _| !(matched.contains(i) && i % 2 == 0));
    for i in matched.iter().filter(|i| *i % 2 == 1) {
        m.rows.get_mut(i).unwrap().1 += 1;
    }
    m.append(5200..5205);
    let updated_ids: Vec<i64> = matched.iter().copied().filter(|i| i % 2 == 1).collect();
    let new_ids = inserted.clone();
    let choose: merge::MergeChoose = Arc::new(|_target, source| {
        let id = source
            .column_by_name("id")
            .unwrap()
            .as_any()
            .downcast_ref::<datafusion::arrow::array::Int64Array>()
            .unwrap();
        Ok((0..source.num_rows())
            .map(|r| Some(if id.value(r) % 2 == 0 { 0 } else { 1 }))
            .collect())
    });
    step!(
        "merge-mor (ordered clauses)",
        merge::merge(
            &c,
            &t3,
            merge_on_id(
                &[matched, inserted].concat(),
                WhenMatched::Clauses {
                    choose,
                    clauses: vec![MatchedClause::Delete, MatchedClause::Update(add_qty(1))],
                },
                true
            )
        )
        .await
        .unwrap(),
        |i| if updated_ids.contains(&i) {
            Kind::Updated
        } else if new_ids.contains(&i) {
            Kind::New
        } else {
            Kind::Kept
        }
    );

    step!("compact", actions::compact(&c, &t3).await.unwrap(), |_| {
        Kind::Kept
    });
    m.append(2000..2100);
    step!(
        "append-after-compact",
        append(&c, &t3, 2000..2100).await,
        |i| if (2000..2100).contains(&i) {
            Kind::New
        } else {
            Kind::Kept
        }
    );

    // ---- v2: copy-on-write, compaction, INSERT OVERWRITE ----
    fresh_table(&polaris, &name("actions_v2"), FormatVersion::V2).await;
    let t2 = format!("{WRITE_NS}.{}", name("actions_v2"));
    let mut v2 = Model {
        rows: BTreeMap::new(),
    };
    let mut v2_steps = Vec::new();
    let check_v2 = |name: &str, m: &Model, got: BTreeMap<i64, (Row, Option<Lineage>)>| {
        let got: BTreeMap<i64, Row> = got.into_iter().map(|(k, (r, _))| (k, r)).collect();
        assert_eq!(got, m.rows, "{name}");
        serde_json::json!({"step": name, "rows": got.len()})
    };
    v2.append(0..800);
    append(&c, &t2, 0..800).await;
    v2_steps.push(check_v2(
        "append",
        &v2,
        state(&stack, &polaris, &t2, false).await,
    ));
    // v2 merge-on-read: position-delete files, two rounds on the same files,
    // then an update; the CoW steps below must drop the files' deletes.
    v2.rows.retain(|i, _| i % 2 != 0);
    actions::delete_mor(&c, &t2, pred(|i, _| i % 2 == 0))
        .await
        .unwrap();
    v2_steps.push(check_v2(
        "delete-mor-pos",
        &v2,
        state(&stack, &polaris, &t2, false).await,
    ));
    v2.rows.retain(|i, _| i % 9 != 1);
    actions::delete_mor(&c, &t2, pred(|i, _| i % 9 == 1))
        .await
        .unwrap();
    v2_steps.push(check_v2(
        "delete-mor-pos-again",
        &v2,
        state(&stack, &polaris, &t2, false).await,
    ));
    for (i, r) in v2.rows.iter_mut() {
        if i % 11 == 3 {
            r.0 = "v2-mor".into();
        }
    }
    actions::update_mor(&c, &t2, pred(|i, _| i % 11 == 3), set(Some("v2-mor"), 0))
        .await
        .unwrap();
    v2_steps.push(check_v2(
        "update-mor-pos",
        &v2,
        state(&stack, &polaris, &t2, false).await,
    ));
    v2.rows.retain(|i, _| i % 3 != 0);
    actions::delete_cow(&c, &t2, pred(|i, _| i % 3 == 0))
        .await
        .unwrap();
    v2_steps.push(check_v2(
        "delete-cow",
        &v2,
        state(&stack, &polaris, &t2, false).await,
    ));
    for (i, r) in v2.rows.iter_mut() {
        if i % 5 == 0 {
            r.1 += 7;
        }
    }
    actions::update_cow(&c, &t2, pred(|i, _| i % 5 == 0), set(None, 7))
        .await
        .unwrap();
    v2_steps.push(check_v2(
        "update-cow",
        &v2,
        state(&stack, &polaris, &t2, false).await,
    ));
    actions::compact(&c, &t2).await.unwrap();
    v2_steps.push(check_v2(
        "compact",
        &v2,
        state(&stack, &polaris, &t2, false).await,
    ));
    v2.rows.clear();
    v2.append(5000..5300);
    actions::insert_overwrite(&c, &t2, vec![orders(5000..5300)])
        .await
        .unwrap();
    v2_steps.push(check_v2(
        "insert-overwrite",
        &v2,
        state(&stack, &polaris, &t2, false).await,
    ));

    // ---- Concurrent writers ----
    fresh_table(&polaris, &name("conflicts_v3"), FormatVersion::V3).await;
    let tc = format!("{WRITE_NS}.{}", name("conflicts_v3"));
    append(&c, &tc, 0..1000).await;
    let other = Arc::new(coordinator(
        &stack,
        Arc::new(rest_port(&stack).await),
        intent_dir("gate-other"),
    ));
    let mut conflicts = Vec::new();
    // Each case: our action computes its change on the base; while it commits,
    // the other writer's action lands first.
    type Race = Box<
        dyn Fn(Arc<Coordinator>, String) -> futures::future::BoxFuture<'static, ()> + Send + Sync,
    >;
    type Case = (&'static str, bool, Race, Box<dyn Fn() -> RowPredicate>);
    let cases: Vec<Case> = vec![
        (
            "delete-mor vs concurrent delete-mor on the same file",
            true,
            Box::new(|o, t| {
                Box::pin(async move {
                    actions::delete_mor(&o, &t, pred(|i, _| i % 11 == 1))
                        .await
                        .unwrap();
                })
            }),
            Box::new(|| pred(|i, _| i % 17 == 1)),
        ),
        (
            "delete-cow vs concurrent delete-mor on the same file",
            true,
            Box::new(|o, t| {
                Box::pin(async move {
                    actions::delete_mor(&o, &t, pred(|i, _| i % 19 == 2))
                        .await
                        .unwrap();
                })
            }),
            Box::new(|| pred(|i, _| i % 23 == 2)),
        ),
        (
            "delete-cow vs concurrent append",
            false,
            Box::new(|o, t| {
                Box::pin(async move {
                    append(&o, &t, 3000..3050).await;
                })
            }),
            Box::new(|| pred(|i, _| i % 29 == 3)),
        ),
    ];
    for (i, (name, expect_conflict, race, ours)) in cases.into_iter().enumerate() {
        let before_rows = lakespace_rows(&stack, &polaris, &tc, None, false).await;
        let o = other.clone();
        let t = tc.clone();
        let race = Arc::new(race);
        port.set_hook(Arc::new(move || race(o.clone(), t.clone())));
        port.script([Some(Fault::RaceBefore)]);
        let result = if i == 1 {
            actions::delete_cow(&c, &tc, ours()).await
        } else if i == 0 {
            actions::delete_mor(&c, &tc, ours()).await
        } else {
            actions::delete_cow(&c, &tc, ours()).await
        };
        let after_rows = lakespace_rows(&stack, &polaris, &tc, None, false).await;
        if expect_conflict {
            let e = result.expect_err(name).to_string();
            assert!(e.contains(CONFLICT) && e.contains("aborted"), "{name}: {e}");
            // Our transaction left nothing behind; only the other writer's change landed.
            let intents = c.store.all().await.unwrap();
            let ours = intents
                .values()
                .rfind(|x| x.state == TxnState::Aborted)
                .unwrap();
            let left = c
                .profiles
                .list_prefix(LAKE_PROFILE, &ours.write_prefix)
                .await
                .unwrap();
            assert!(left.is_empty(), "{name}: aborted files left: {left:?}");
            assert!(
                after_rows.len() < before_rows.len(),
                "{name}: the other delete landed"
            );
            conflicts.push(
                serde_json::json!({"case": name, "outcome": "aborted with conflict", "error": e}),
            );
        } else {
            let r = result.unwrap();
            assert_eq!(r.state, TxnState::Done);
            assert!(r.attempts.len() >= 2, "{name}: expected a 409 and a retry");
            let appended = after_rows
                .iter()
                .filter(|r| {
                    serde_json::from_str::<Value>(r).unwrap()["id"]
                        .as_i64()
                        .unwrap()
                        >= 3000
                })
                .count();
            assert!(appended > 0, "{name}: the concurrent append survived");
            conflicts.push(serde_json::json!({"case": name, "outcome": "both committed", "attempts": r.attempts.len()}));
        }
    }

    // ---- Iceberg Java read-back, metadata checks and an interop append ----
    let java = java_gate(
        &stack,
        &polaris,
        "java-readback",
        &[&t3, &t2, &tc],
        Some(&t3),
    )
    .await;
    let final_rows = state(&stack, &polaris, &t3, true).await;
    assert!(
        final_rows.contains_key(&900_000),
        "LakeSpace reads Java's append on top of LakeSpace's snapshot"
    );

    std::fs::write(
        cluster::evidence_dir().join("write-gate.json"),
        serde_json::to_string_pretty(&serde_json::json!({
            "gate": "LakeSpace writes read back identically in Iceberg Java 1.12 and LakeSpace",
            "v3_steps": steps, "v2_steps": v2_steps, "conflicts": conflicts, "java": java,
        }))
        .unwrap(),
    )
    .unwrap();
}
