//! Change publication (M5-001/002; NOVA-CDC-002 §2, CDC-002) against the
//! catalog stack.
//!
//! For v2 and v3, copy-on-write and merge-on-read, a change-tracked table
//! goes through append, DELETE, UPDATE, compaction and INSERT OVERWRITE; the
//! events read back equal a model of each statement, exactly:
//!
//! - an update is a DELETE/INSERT pair with `lakespace$is_update`;
//! - compaction re-emits nothing (the range across it is empty);
//! - `APPEND_ONLY` returns only plain inserts;
//! - v3 events carry the row lineage id, equal across an update's pair and
//!   to the id the row was appended with;
//! - a retried attempt (dropped request) carries the same change record.
//!
//! Then the fail-closed cases: a commit without a change record is refused
//! and aborted; an untracked table gets no record; an unmarked external
//! append is `BROKEN_SOURCE` for `ALL` and read for `APPEND_ONLY`, an
//! unmarked delete is `BROKEN_SOURCE` for both; a tampered manifest is
//! refused; expired history is `STREAM_STALE`; the orphan sweep keeps the
//! records of retained snapshots.
//!
//! Run with `cargo test -p lakespace-iceberg-write --test it -- --ignored changes::`
//! after setting up `engine/catalog-stack/`.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::time::Duration;

use datafusion::arrow::array::{Array, AsArray, RecordBatch};
use datafusion::arrow::datatypes::{Int32Type, Int64Type};
use iceberg::spec::{FormatVersion, MAIN_BRANCH};
use iceberg::table::Table;
use iceberg::{Catalog, NamespaceIdent, TableIdent};
use lakespace_iceberg::{StorageProfiles, catalog};
use lakespace_iceberg_write::actions;
use lakespace_iceberg_write::alter::set_properties;
use lakespace_iceberg_write::changes::{
    self, BROKEN_SOURCE, CHANGE_TRACKING, CHANGES_REQUIRED, ChangeMode, STREAM_STALE,
};
use lakespace_iceberg_write::expire::{ExpireOptions, expire_snapshots};
use lakespace_iceberg_write::files;
use lakespace_iceberg_write::intent::{IntentStore, TxnState};
use lakespace_iceberg_write::orphan::{OrphanOptions, remove_orphans};
use lakespace_iceberg_write::producer::{self, Change, SpecFile};
use lakespace_iceberg_write::rest::{Fault, FaultyPort, RestCommitPort};
use lakespace_iceberg_write::txn::Coordinator;
use lakespace_testkit::catalog_stack::{CatalogStack, MAINTENANCE, WRITER};
use lakespace_testkit::write_support::*;

const LAKE_WRITE: &str = "lake_write";

/// (action, is_update, id, qty).
type Event = (String, bool, i64, Option<i32>);

struct Read {
    events: Vec<Event>,
    /// id -> row ids seen per action, for lineage checks.
    row_ids: Vec<(String, bool, i64, Option<i64>)>,
    sequences: Vec<i64>,
}

fn decode(b: &RecordBatch) -> Read {
    let id = b.column_by_name("id").unwrap().as_primitive::<Int64Type>();
    let qty = b.column_by_name("qty").unwrap().as_primitive::<Int32Type>();
    let action = b
        .column_by_name(changes::ACTION)
        .unwrap()
        .as_string::<i32>();
    let upd = b.column_by_name(changes::IS_UPDATE).unwrap().as_boolean();
    let rid = b
        .column_by_name(changes::ROW_ID)
        .unwrap()
        .as_primitive::<Int64Type>();
    let seq = b
        .column_by_name(changes::COMMIT_SEQUENCE)
        .unwrap()
        .as_primitive::<Int64Type>();
    let mut r = Read {
        events: vec![],
        row_ids: vec![],
        sequences: vec![],
    };
    for i in 0..b.num_rows() {
        let q = (!qty.is_null(i)).then(|| qty.value(i));
        r.events
            .push((action.value(i).to_string(), upd.value(i), id.value(i), q));
        r.row_ids.push((
            action.value(i).to_string(),
            upd.value(i),
            id.value(i),
            (!rid.is_null(i)).then(|| rid.value(i)),
        ));
        r.sequences.push(seq.value(i));
    }
    r
}

async fn read(
    c: &Coordinator,
    ident: &TableIdent,
    from: Option<i64>,
    to: Option<i64>,
    mode: ChangeMode,
) -> iceberg::Result<Read> {
    let t = c.load(ident).await?;
    Ok(decode(&changes::read_changes(&t, from, to, mode).await?))
}

fn sorted(mut v: Vec<Event>) -> Vec<Event> {
    v.sort();
    v
}

fn ev(action: &str, upd: bool, id: i64, qty: i32) -> Event {
    (action.to_string(), upd, id, Some(qty))
}

fn current(t: &Table) -> i64 {
    t.metadata()
        .snapshot_for_ref(MAIN_BRANCH)
        .unwrap()
        .snapshot_id()
}

fn marker_of(t: &Table, snapshot: i64) -> Option<changes::Marker> {
    changes::marker(t.metadata().snapshot_by_id(snapshot).unwrap()).unwrap()
}

async fn append(c: &Coordinator, table: &str, ids: std::ops::Range<i64>) {
    let txn = c.begin(table, "append").await.unwrap();
    let mut txn = txn;
    let files = c
        .write_local(&txn, "a", false, vec![orders(ids)])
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
    .unwrap();
}

async fn tracked_table(
    writer: &iceberg_catalog_rest::RestCatalog,
    c: &Coordinator,
    label: &str,
    fv: FormatVersion,
    mor: bool,
) -> (TableIdent, String) {
    let name = format!("changes_{label}_{}", uuid::Uuid::now_v7().simple());
    let ident = fresh_table(writer, &name, fv).await;
    let table = format!("{WRITE_NS}.{name}");
    let mut props = BTreeMap::from([(CHANGE_TRACKING.to_string(), "true".to_string())]);
    if mor {
        for k in ["write.delete.mode", "write.update.mode", "write.merge.mode"] {
            props.insert(k.to_string(), "merge-on-read".to_string());
        }
    }
    set_properties(c, &table, &props).await.unwrap();
    (ident, table)
}

/// The model: live id -> qty.
fn live_events(model: &BTreeMap<i64, i32>, action: &str) -> Vec<Event> {
    model
        .iter()
        .map(|(id, q)| ev(action, false, *id, *q))
        .collect()
}

async fn case(
    writer: &iceberg_catalog_rest::RestCatalog,
    c: &Coordinator,
    port: &FaultyPort<RestCommitPort>,
    fv: FormatVersion,
    mor: bool,
) -> serde_json::Value {
    let label = format!("v{}_{}", fv as u8, if mor { "mor" } else { "cow" });
    let (ident, table) = tracked_table(writer, c, &label, fv, mor).await;
    let mut snaps = Vec::new();
    let mut model: BTreeMap<i64, i32> = BTreeMap::new();
    let mut all: Vec<Event> = Vec::new();
    let mut appended: Vec<Event> = Vec::new();

    // 1. Append 0..100.
    append(c, &table, 0..100).await;
    let t = c.load(&ident).await.unwrap();
    snaps.push(current(&t));
    let m = marker_of(&t, snaps[0]).expect("append marker");
    assert_eq!(m.events, 100, "{label}");
    for i in 0..100 {
        model.insert(i, (i % 100) as i32);
    }
    let step1 = live_events(&model, "INSERT");
    appended.extend(step1.clone());
    all.extend(step1);

    // 2. DELETE id % 10 == 0, its first request dropped: the retry carries
    //    the same change record.
    port.script([Some(Fault::DropRequest)]);
    let r = actions::delete(c, &table, pred(|i, _| i % 10 == 0))
        .await
        .unwrap();
    assert_eq!(r.attempts.len(), 2, "{label}: retried");
    let t = c.load(&ident).await.unwrap();
    snaps.push(current(&t));
    assert_eq!(marker_of(&t, snaps[1]).unwrap().events, 10, "{label}");
    let deleted: Vec<i64> = model.keys().copied().filter(|i| i % 10 == 0).collect();
    let mut step2 = Vec::new();
    for i in deleted {
        step2.push(ev("DELETE", false, i, model.remove(&i).unwrap()));
    }
    all.extend(step2.clone());

    // 3. UPDATE qty += 1000 where id % 7 == 1.
    actions::update(c, &table, pred(|i, _| i % 7 == 1), set(None, 1000))
        .await
        .unwrap();
    let t = c.load(&ident).await.unwrap();
    snaps.push(current(&t));
    let mut step3 = Vec::new();
    for (id, q) in model.iter_mut().filter(|(i, _)| *i % 7 == 1) {
        step3.push(ev("DELETE", true, *id, *q));
        *q += 1000;
        step3.push(ev("INSERT", true, *id, *q));
    }
    all.extend(step3.clone());

    // 4. Compaction: zero events.
    actions::compact(c, &table).await.unwrap();
    let t = c.load(&ident).await.unwrap();
    snaps.push(current(&t));
    assert_eq!(marker_of(&t, snaps[3]).unwrap().events, 0, "{label}");

    // 5. INSERT OVERWRITE with 500..510.
    actions::insert_overwrite(c, &table, vec![orders(500..510)])
        .await
        .unwrap();
    let t = c.load(&ident).await.unwrap();
    snaps.push(current(&t));
    let mut step5 = live_events(&model, "DELETE");
    model.clear();
    for i in 500..510 {
        model.insert(i, (i % 100) as i32);
    }
    let ins = live_events(&model, "INSERT");
    step5.extend(ins.clone());
    appended.extend(ins);
    all.extend(step5.clone());

    // Whole history, ALL: exactly the model's events, in commit order.
    let whole = read(c, &ident, None, None, ChangeMode::All).await.unwrap();
    assert_eq!(sorted(whole.events.clone()), sorted(all.clone()), "{label}");
    assert!(
        whole.sequences.windows(2).all(|w| w[0] <= w[1]),
        "{label}: commit order"
    );
    // Per-step ranges.
    let r12 = read(c, &ident, Some(snaps[0]), Some(snaps[1]), ChangeMode::All)
        .await
        .unwrap();
    assert_eq!(sorted(r12.events), sorted(step2), "{label}: delete range");
    let r23 = read(c, &ident, Some(snaps[1]), Some(snaps[2]), ChangeMode::All)
        .await
        .unwrap();
    assert_eq!(sorted(r23.events), sorted(step3), "{label}: update range");
    let r34 = read(c, &ident, Some(snaps[2]), Some(snaps[3]), ChangeMode::All)
        .await
        .unwrap();
    assert!(r34.events.is_empty(), "{label}: compaction re-emitted rows");
    let r45 = read(c, &ident, Some(snaps[3]), Some(snaps[4]), ChangeMode::All)
        .await
        .unwrap();
    assert_eq!(
        sorted(r45.events),
        sorted(step5),
        "{label}: overwrite range"
    );
    // APPEND_ONLY: plain inserts only.
    let ao = read(c, &ident, None, None, ChangeMode::AppendOnly)
        .await
        .unwrap();
    assert_eq!(sorted(ao.events), sorted(appended), "{label}: append-only");
    // An empty range.
    let none = read(c, &ident, Some(snaps[4]), None, ChangeMode::All)
        .await
        .unwrap();
    assert!(none.events.is_empty(), "{label}");

    // v3 lineage: every event has a row id; deletes and update pairs carry
    // the id the row was appended with.
    let mut lineage_checked = 0;
    if fv == FormatVersion::V3 {
        let first: BTreeMap<i64, i64> = whole
            .row_ids
            .iter()
            .filter(|(a, u, id, _)| a == "INSERT" && !u && *id < 100)
            .map(|(_, _, id, r)| (*id, r.expect("appended row id")))
            .collect();
        assert_eq!(first.len(), 100, "{label}");
        for (a, u, id, r) in &whole.row_ids {
            if *id < 100 && (a != "INSERT" || *u) {
                assert_eq!(r.as_ref(), first.get(id), "{label}: {a} {u} {id}");
                lineage_checked += 1;
            }
        }
    }
    serde_json::json!({
        "case": label,
        "snapshots": snaps,
        "events_all": whole.events.len(),
        "events_append_only": ao.sequences.len(),
        "lineage_checked": lineage_checked,
        "delete_attempts": r.attempts.len(),
    })
}

/// An unmarked commit, as an external writer makes one.
async fn external_commit(c: &Coordinator, ident: &TableIdent, change: Change) {
    let t = c.load(ident).await.unwrap();
    let p = producer::produce(&t, &change, &BTreeMap::new(), uuid::Uuid::new_v4(), 1)
        .await
        .unwrap();
    let out = c
        .port
        .commit(ident, p.requirements, p.updates)
        .await
        .unwrap();
    assert!(
        matches!(out, lakespace_iceberg_write::rest::CommitOutcome::Committed),
        "{out:?}"
    );
}

async fn external_files(c: &Coordinator, table: &str, ident: &TableIdent) -> Vec<SpecFile> {
    let t = c.load(ident).await.unwrap();
    let md = t.metadata();
    let dir = format!("{}/data/external", md.location().trim_end_matches('/'));
    let io = c.file_io(table, &dir).await.unwrap();
    files::write_data_files(
        &io,
        files::write_schema(md.current_schema(), false).unwrap(),
        md.default_partition_spec().clone(),
        &dir,
        &format!("ext-{}", uuid::Uuid::now_v7().simple()),
        &files::WriteOptions::from_table(md).unwrap(),
        vec![orders(900..905)],
    )
    .await
    .unwrap()
    .into_iter()
    .map(|file| SpecFile { file, spec_id: 0 })
    .collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn tracked_tables_publish_exact_changes() {
    let stack = CatalogStack::load();
    let writer = catalog::connect(&stack.catalog_config(WRITER))
        .await
        .unwrap();
    let ns = NamespaceIdent::new(WRITE_NS.into());
    if !writer.namespace_exists(&ns).await.unwrap() {
        writer
            .create_namespace(&ns, Default::default())
            .await
            .unwrap();
    }
    let store = IntentStore::postgres(&stack.engine_db_config())
        .await
        .unwrap();
    let port = Arc::new(FaultyPort::new(
        RestCommitPort::connect(&stack.catalog_config(WRITER))
            .await
            .unwrap(),
    ));
    let c = Coordinator {
        port: port.clone(),
        store: store.clone(),
        profiles: StorageProfiles::new()
            .with_profile(LAKE_WRITE, stack.vended_profile(WRITER, None)),
        profile: LAKE_WRITE.into(),
    };
    let m = Coordinator {
        port: Arc::new(
            RestCommitPort::connect(&stack.catalog_config(MAINTENANCE))
                .await
                .unwrap(),
        ),
        store: store.clone(),
        profiles: StorageProfiles::new()
            .with_profile(LAKE_WRITE, stack.vended_profile(MAINTENANCE, None)),
        profile: LAKE_WRITE.into(),
    };
    let mut evidence = Vec::new();
    for fv in [FormatVersion::V2, FormatVersion::V3] {
        for mor in [false, true] {
            evidence.push(case(&writer, &c, &port, fv, mor).await);
        }
    }

    // A commit without a change record is refused and aborted.
    let (ident, table) = tracked_table(&writer, &c, "refused", FormatVersion::V3, false).await;
    append(&c, &table, 0..20).await;
    let t = c.load(&ident).await.unwrap();
    let live = producer::live_files(&t).await.unwrap();
    let mut txn = c.begin(&table, "raw-delete").await.unwrap();
    let e = c
        .commit(
            &mut txn,
            Change {
                removed_data: BTreeSet::from([live.data[0].file.file_path().to_string()]),
                ..Default::default()
            },
        )
        .await
        .expect_err("no change record");
    assert!(e.to_string().contains(CHANGES_REQUIRED), "{e}");
    assert_eq!(
        c.store.get(&txn.intent.txn_id).await.unwrap().state,
        TxnState::Aborted
    );
    assert_eq!(current(&c.load(&ident).await.unwrap()), current(&t));

    // An untracked table gets no record.
    let plain = format!("changes_plain_{}", uuid::Uuid::now_v7().simple());
    let plain_ident = fresh_table(&writer, &plain, FormatVersion::V3).await;
    append(&c, &format!("{WRITE_NS}.{plain}"), 0..5).await;
    let pt = c.load(&plain_ident).await.unwrap();
    assert!(marker_of(&pt, current(&pt)).is_none());

    // External writers: an unmarked append, then an unmarked delete.
    let (ident, table) = tracked_table(&writer, &c, "external", FormatVersion::V3, false).await;
    append(&c, &table, 0..20).await;
    let before = current(&c.load(&ident).await.unwrap());
    let ext = external_files(&c, &table, &ident).await;
    external_commit(
        &c,
        &ident,
        Change {
            added_data: ext,
            ..Default::default()
        },
    )
    .await;
    let e = read(&c, &ident, Some(before), None, ChangeMode::All)
        .await
        .err()
        .expect("unmarked append in ALL");
    assert!(e.to_string().contains(BROKEN_SOURCE), "{e}");
    let ao = read(&c, &ident, None, None, ChangeMode::AppendOnly)
        .await
        .unwrap();
    let ids: BTreeSet<i64> = ao.events.iter().map(|e| e.2).collect();
    assert_eq!(
        ids,
        (0..20).chain(900..905).collect(),
        "append-only reads it"
    );
    let t = c.load(&ident).await.unwrap();
    let live = producer::live_files(&t).await.unwrap();
    external_commit(
        &c,
        &ident,
        Change {
            removed_data: BTreeSet::from([live.data[0].file.file_path().to_string()]),
            ..Default::default()
        },
    )
    .await;
    let e = read(&c, &ident, None, None, ChangeMode::AppendOnly)
        .await
        .err()
        .expect("unmarked delete");
    assert!(e.to_string().contains(BROKEN_SOURCE), "{e}");

    // Expired history is stale; the orphan sweep keeps retained records;
    // a tampered manifest is refused.
    let (ident, table) = tracked_table(&writer, &c, "retention", FormatVersion::V3, false).await;
    let mut snaps = Vec::new();
    for k in 0..4 {
        append(&c, &table, k * 10..k * 10 + 10).await;
        snaps.push(current(&c.load(&ident).await.unwrap()));
    }
    actions::delete(&c, &table, pred(|i, _| i % 2 == 0))
        .await
        .unwrap();
    snaps.push(current(&c.load(&ident).await.unwrap()));
    tokio::time::sleep(Duration::from_millis(20)).await;
    let pins = store.snapshot_pins().unwrap();
    expire_snapshots(
        &m,
        &pins,
        &table,
        &ExpireOptions {
            older_than_ms: Some(i64::MAX),
            retain_last: Some(2),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let e = read(&c, &ident, Some(snaps[0]), None, ChangeMode::All)
        .await
        .err()
        .expect("expired start");
    assert!(e.to_string().contains(STREAM_STALE), "{e}");
    let orphans = remove_orphans(
        &m,
        &pins,
        &table,
        &OrphanOptions {
            grace: Duration::ZERO,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let kept = read(&c, &ident, Some(snaps[3]), Some(snaps[4]), ChangeMode::All)
        .await
        .unwrap();
    assert_eq!(kept.events.len(), 20, "half of 40 rows deleted");
    let t = c.load(&ident).await.unwrap();
    let m4 = marker_of(&t, snaps[4]).unwrap();
    let path = m4.manifest.clone().unwrap();
    let io = c.file_io(&table, &path).await.unwrap();
    let mut bytes = io.new_input(&path).unwrap().read().await.unwrap().to_vec();
    let at = bytes.iter().position(|b| *b == b'1').unwrap();
    bytes[at] = b'2';
    io.new_output(&path)
        .unwrap()
        .write(bytes.into())
        .await
        .unwrap();
    let e = read(&c, &ident, Some(snaps[3]), Some(snaps[4]), ChangeMode::All)
        .await
        .err()
        .expect("tampered manifest");
    assert!(e.to_string().contains(BROKEN_SOURCE), "{e}");

    std::fs::write(
        lakespace_testkit::cluster::evidence_dir().join("changes.json"),
        serde_json::to_string_pretty(&serde_json::json!({
            "gate": "M5-001/002, CDC-002: change publication on tracked tables",
            "cases": evidence,
            "orphan_sweep_deleted": orphans.deleted.len(),
        }))
        .unwrap(),
    )
    .unwrap();
}
