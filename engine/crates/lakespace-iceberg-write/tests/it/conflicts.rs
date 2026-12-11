//! Optimistic conflicts (M3-004; NOVA-TXN-002 TX2-002/003) against the
//! catalog stack.
//!
//! Statement A computes its change on the base snapshot; just before A's
//! commit is sent, statement B runs and commits (the fault port's race hook).
//! A then retries against the newer table. For v2 and v3, copy-on-write and
//! merge-on-read, on a table partitioned by `identity(region)`:
//! - two increments of the same rows: B's effect stands and A fails with
//!   `LAKESPACE_WRITE_CONFLICT` and is aborted (never both silently, never a lost
//!   update or duplicated row);
//! - increments of rows in different partitions: both commit;
//! - INSERT OVERWRITE against a concurrent append: both commit and the
//!   appended rows are preserved;
//! - an UPDATE against a concurrent schema change: A is aborted;
//! - a MERGE against a concurrent UPDATE of the same rows: A is aborted.
//!
//! The intent store is the file store, so the commit gate does not
//! serialize the race away; the gate is tested in `commit_gate.rs`.
//!
//! Run with `cargo test -p lakespace-iceberg-write --test it -- --ignored conflicts::`
//! after setting up `engine/catalog-stack/`.

use std::sync::Arc;

use datafusion::arrow::array::{AsArray, Int32Array};
use datafusion::arrow::compute::kernels::numeric::add;
use datafusion::arrow::datatypes::{Int32Type, Int64Type};
use datafusion::arrow::record_batch::RecordBatch;
use futures::FutureExt;
use iceberg::spec::{FormatVersion, NestedField, PrimitiveType, Schema, Transform, Type};
use iceberg::{Catalog, NamespaceIdent, TableIdent, TableRequirement, TableUpdate};
use lakespace_iceberg::{StorageProfiles, catalog};
use lakespace_iceberg_write::actions::{self, RowPredicate, RowUpdate};
use lakespace_iceberg_write::intent::{IntentStore, TxnState};
use lakespace_iceberg_write::merge::{Merge, WhenMatched, merge, set_from_source};
use lakespace_iceberg_write::producer::{CONFLICT, Change};
use lakespace_iceberg_write::rest::{CommitPort, Fault, FaultyPort, RestCommitPort};
use lakespace_iceberg_write::txn::{CommitReport, Coordinator};
use lakespace_testkit::catalog_stack::{CatalogStack, WRITER};
use lakespace_testkit::write_support::*;

const LAKE_WRITE: &str = "lake_write";

type Row = (i64, String, i32);

fn pred(f: impl Fn(i64, &str) -> bool + Send + Sync + 'static) -> RowPredicate {
    Arc::new(move |b: &RecordBatch| {
        let id = b.column_by_name("id").unwrap().as_primitive::<Int64Type>();
        let r = b.column_by_name("region").unwrap().as_string::<i32>();
        Ok((0..b.num_rows())
            .map(|i| Some(f(id.value(i), r.value(i))))
            .collect())
    })
}

/// `qty = qty + 1`.
fn increment() -> RowUpdate {
    Arc::new(|b: &RecordBatch| {
        let i = b.schema().index_of("qty").unwrap();
        let mut cols = b.columns().to_vec();
        cols[i] = add(&cols[i], &Int32Array::new_scalar(1)).unwrap();
        Ok(RecordBatch::try_new(b.schema(), cols).unwrap())
    })
}

async fn rows(c: &Coordinator, ident: &TableIdent) -> Vec<Row> {
    let t = c.load(ident).await.unwrap();
    let scan = t.scan().select(["id", "region", "qty"]).build().unwrap();
    let batches: Vec<RecordBatch> = futures::TryStreamExt::try_collect(
        scan.to_arrow(iceberg::arrow::ArrowReaderOptions::builder().build())
            .await
            .unwrap(),
    )
    .await
    .unwrap();
    let mut out = Vec::new();
    for b in &batches {
        let id = b.column(0).as_primitive::<Int64Type>();
        let r = b.column(1).as_string::<i32>();
        let q = b.column(2).as_primitive::<Int32Type>();
        for i in 0..b.num_rows() {
            out.push((id.value(i), r.value(i).to_string(), q.value(i)));
        }
    }
    out.sort();
    out
}

fn base(ids: std::ops::Range<i64>) -> Vec<Row> {
    ids.map(|i| {
        (
            i,
            ["north", "south", "east", "west"][(i % 4) as usize].to_string(),
            (i % 100) as i32,
        )
    })
    .collect()
}

struct Env {
    stack: CatalogStack,
    writer: Arc<iceberg_catalog_rest::RestCatalog>,
    profiles: StorageProfiles,
}

impl Env {
    async fn new() -> Self {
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
        let profiles =
            StorageProfiles::new().with_profile(LAKE_WRITE, stack.vended_profile(WRITER, None));
        Self {
            stack,
            writer,
            profiles,
        }
    }

    async fn coordinator<P: CommitPort + 'static>(&self, port: Arc<P>, store: &str) -> Coordinator {
        Coordinator {
            port,
            store: IntentStore::open(intent_dir(store)).unwrap(),
            profiles: self.profiles.clone(),
            profile: LAKE_WRITE.into(),
        }
    }

    async fn rest(&self) -> RestCommitPort {
        RestCommitPort::connect(&self.stack.catalog_config(WRITER))
            .await
            .unwrap()
    }

    async fn table(&self, fv: FormatVersion, prefix: &str) -> (TableIdent, String) {
        let name = format!("{prefix}_v{}_{}", fv as u8, uuid::Uuid::now_v7().simple());
        let ident = fresh_partitioned_table(
            &self.writer,
            &name,
            fv,
            &[("region", "region", Transform::Identity)],
        )
        .await;
        (ident, format!("{WRITE_NS}.{name}"))
    }
}

async fn append_change(
    c: &Coordinator,
    txn: &lakespace_iceberg_write::txn::Txn,
    ids: std::ops::Range<i64>,
) -> Change {
    Change {
        added_data: c
            .write_local(txn, "a", false, vec![orders(ids)])
            .await
            .unwrap(),
        ..Default::default()
    }
}

async fn append(c: &Coordinator, table: &str, ids: std::ops::Range<i64>) {
    let mut txn = c.begin(table, "append").await.unwrap();
    let change = append_change(c, &txn, ids).await;
    let report = c.commit(&mut txn, change).await.unwrap();
    assert_eq!(report.state, TxnState::Done);
}

struct OfflineCatalog;

#[async_trait::async_trait]
impl CommitPort for OfflineCatalog {
    async fn load(
        &self,
        _: &TableIdent,
        _: &iceberg::io::FileIO,
    ) -> iceberg::Result<iceberg::table::Table> {
        Err(iceberg::Error::new(
            iceberg::ErrorKind::Unexpected,
            "catalog connection refused",
        ))
    }

    async fn commit(
        &self,
        _: &TableIdent,
        _: Vec<TableRequirement>,
        _: Vec<TableUpdate>,
    ) -> iceberg::Result<lakespace_iceberg_write::rest::CommitOutcome> {
        panic!("reconciliation dispatched a write to an unavailable catalog")
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn append_fences_replacement_and_reconciles_only_on_the_original_table() {
    use lakespace_iceberg_write::producer::find_txn_snapshot;
    use lakespace_iceberg_write::txn::OUTCOME_UNKNOWN;
    use std::time::Duration;

    let env = Env::new().await;
    let (original, name) = env.table(FormatVersion::V3, "append_identity").await;
    let (replacement, other_name) = env.table(FormatVersion::V3, "replacement").await;
    let parked = TableIdent::new(
        original.namespace().clone(),
        format!("{}_parked", original.name()),
    );
    let port = Arc::new(FaultyPort::new(env.rest().await));
    let c = Arc::new(env.coordinator(port.clone(), "append-identity").await);

    // A later commit on the same table can rebase an append.
    let mut rebase = c.begin(&name, "append").await.unwrap();
    let original_uuid = rebase.base.metadata().uuid().to_string();
    let change = append_change(&c, &rebase, 1..2).await;
    append(&c, &name, 0..1).await;
    let report = c.commit(&mut rebase, change).await.unwrap();
    assert_eq!(report.table_uuid.as_deref(), Some(original_uuid.as_str()));
    assert_eq!(rows(&c, &original).await, base(0..2));

    let mut stale = c.begin(&name, "append").await.unwrap();
    let stale_change = append_change(&c, &stale, 3..4).await;
    append(&c, &other_name, 20..22).await;
    let before = c.load(&replacement).await.unwrap();
    let replacement_uuid = before.metadata().uuid();
    let replacement_snapshot = before.metadata().current_snapshot_id();

    // The catalog accepts this append, but the caller crashes before the
    // response. Recovery must keep its outcome unresolved on the replacement.
    let mut interrupted = c.begin(&name, "append").await.unwrap();
    let query_txn = interrupted.intent.txn_id.clone();
    let change = append_change(&c, &interrupted, 2..3).await;
    port.script([Some(Fault::LandThenHang)]);
    let pending = {
        let c = c.clone();
        tokio::spawn(async move { c.commit(&mut interrupted, change).await })
    };
    tokio::time::timeout(Duration::from_secs(30), async {
        while !port
            .calls
            .lock()
            .unwrap()
            .iter()
            .any(|call| call == "landed Ok(Committed), then hung")
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the injected lost response landed");
    pending.abort();
    assert!(pending.await.unwrap_err().is_cancelled());
    let landed = find_txn_snapshot(&c.load(&original).await.unwrap(), &query_txn).unwrap();

    let offline = Coordinator {
        port: Arc::new(OfflineCatalog),
        store: c.store.clone(),
        profiles: env.profiles.clone(),
        profile: LAKE_WRITE.into(),
    };
    let (unresolved, before_send) = tokio::join!(
        offline.recover(&query_txn),
        offline.recover(&stale.intent.txn_id)
    );
    assert!(
        unresolved
            .unwrap_err()
            .to_string()
            .contains(OUTCOME_UNKNOWN)
    );
    assert!(
        before_send
            .unwrap_err()
            .to_string()
            .contains("catalog connection refused")
    );
    env.writer.rename_table(&original, &parked).await.unwrap();
    let missing = c.recover(&query_txn).await.unwrap_err();
    assert!(missing.to_string().contains(OUTCOME_UNKNOWN), "{missing}");
    let pre_dispatch = c.recover(&stale.intent.txn_id).await.unwrap_err();
    assert!(
        !pre_dispatch.to_string().contains(OUTCOME_UNKNOWN),
        "{pre_dispatch}"
    );
    env.writer
        .rename_table(&replacement, &original)
        .await
        .unwrap();
    let e = c.commit(&mut stale, stale_change).await.unwrap_err();
    assert!(e.to_string().contains(CONFLICT), "{e}");
    let refused = c.recover(&stale.intent.txn_id).await.unwrap();
    assert_eq!(refused.state, TxnState::Aborted);
    assert_eq!(refused.snapshot_id, None);
    let e = c.recover(&query_txn).await.unwrap_err();
    assert!(e.to_string().contains(OUTCOME_UNKNOWN), "{e}");
    let t = c.load(&original).await.unwrap();
    assert_eq!(t.metadata().uuid(), replacement_uuid);
    assert_eq!(t.metadata().current_snapshot_id(), replacement_snapshot);
    assert_eq!(t.metadata().snapshots().count(), 1);
    assert!(find_txn_snapshot(&t, &query_txn).is_none());

    env.writer
        .rename_table(&original, &replacement)
        .await
        .unwrap();
    env.writer.rename_table(&parked, &original).await.unwrap();
    assert_eq!(rows(&c, &replacement).await, base(20..22));
    let recovered = c.recover(&query_txn).await.unwrap();
    assert_eq!(recovered.state, TxnState::Done);
    assert_eq!(
        recovered.table_uuid.as_deref(),
        Some(original_uuid.as_str())
    );
    assert_eq!(recovered.snapshot_id, Some(landed));
    assert_eq!(
        c.load(&original)
            .await
            .unwrap()
            .metadata()
            .snapshots()
            .count(),
        3
    );
    assert_eq!(rows(&c, &original).await, base(0..3));

    let mut legacy = c.begin(&name, "append").await.unwrap();
    let change = append_change(&c, &legacy, 4..5).await;
    legacy.intent.table_uuid = None;
    let e = c.commit(&mut legacy, change).await.unwrap_err();
    assert!(e.to_string().contains(CONFLICT), "{e}");
    assert_eq!(rows(&c, &original).await, base(0..3));
}

#[tokio::test]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn restart_verifies_legacy_committed_records_without_dispatch() {
    use lakespace_iceberg_write::producer::WriteBase;
    use lakespace_iceberg_write::txn::OUTCOME_UNKNOWN;

    let env = Env::new().await;
    let (ident, name) = env.table(FormatVersion::V3, "legacy_committed").await;
    let dir = intent_dir("legacy-committed");
    let c = Coordinator {
        port: Arc::new(env.rest().await),
        store: IntentStore::open(&dir).unwrap(),
        profiles: env.profiles.clone(),
        profile: LAKE_WRITE.into(),
    };
    let mut txn = c.begin(&name, "append").await.unwrap();
    let mut change = append_change(&c, &txn, 0..2).await;
    change.write_base = Some(WriteBase::from_table(&txn.base));
    let report = c.commit(&mut txn, change).await.unwrap();
    let snapshot = report.snapshot_id.unwrap();
    let id = txn.intent.txn_id.clone();
    let mut legacy = c.store.get(&id).await.unwrap();
    legacy.table_uuid = None;
    legacy.state = TxnState::Committed;
    c.store.put(&mut legacy).await.unwrap();
    let json: serde_json::Value =
        serde_json::from_slice(&std::fs::read(dir.join(format!("{id}.json"))).unwrap()).unwrap();
    assert!(json.get("table_uuid").is_none());

    let (replacement, other_name) = env.table(FormatVersion::V3, "legacy_replacement").await;
    append(&c, &other_name, 9..10).await;
    let before = c.load(&replacement).await.unwrap();
    let replacement_uuid = before.metadata().uuid();
    let replacement_snapshot = before.metadata().current_snapshot_id();
    let parked = TableIdent::new(
        ident.namespace().clone(),
        format!("{}_parked", ident.name()),
    );
    env.writer.rename_table(&ident, &parked).await.unwrap();
    env.writer.rename_table(&replacement, &ident).await.unwrap();
    drop(c);
    let port = Arc::new(FaultyPort::new(env.rest().await));
    let reopened = Coordinator {
        port: port.clone(),
        store: IntentStore::open(dir).unwrap(),
        profiles: env.profiles.clone(),
        profile: LAKE_WRITE.into(),
    };
    let e = reopened.recover(&id).await.unwrap_err();
    assert!(e.to_string().contains(OUTCOME_UNKNOWN), "{e}");
    assert_eq!(reopened.store.get(&id).await.unwrap(), legacy);
    let replacement_table = reopened.load(&ident).await.unwrap();
    assert_eq!(replacement_table.metadata().uuid(), replacement_uuid);
    assert_eq!(
        replacement_table.metadata().current_snapshot_id(),
        replacement_snapshot
    );
    assert_eq!(replacement_table.metadata().snapshots().count(), 1);
    env.writer.rename_table(&ident, &replacement).await.unwrap();
    env.writer.rename_table(&parked, &ident).await.unwrap();
    assert_eq!(rows(&reopened, &replacement).await, base(9..10));
    let recovered = reopened.recover(&id).await.unwrap();
    assert_eq!(recovered.table_uuid, report.table_uuid);
    assert_eq!(recovered.snapshot_id, Some(snapshot));
    assert_eq!(recovered.state, TxnState::Done);

    // Plain pre-upgrade appends have only the transaction marker for identity.
    let mut legacy = reopened.store.get(&id).await.unwrap();
    legacy.table_uuid = None;
    legacy.change_json = None;
    legacy.state = TxnState::Committed;
    legacy.committed_snapshot_id = None;
    reopened.store.put(&mut legacy).await.unwrap();
    let recovered = reopened.recover(&id).await.unwrap();
    assert_eq!(recovered.table_uuid, report.table_uuid);
    assert_eq!(recovered.snapshot_id, Some(snapshot));

    let mut contradictory = reopened.store.get(&id).await.unwrap();
    contradictory.table_uuid = None;
    contradictory.committed_snapshot_id = Some(-1);
    contradictory.state = TxnState::Committed;
    reopened.store.put(&mut contradictory).await.unwrap();
    let e = reopened.recover(&id).await.unwrap_err();
    assert!(e.to_string().contains(OUTCOME_UNKNOWN), "{e}");
    assert_eq!(reopened.store.get(&id).await.unwrap(), contradictory);
    assert_eq!(
        reopened
            .load(&ident)
            .await
            .unwrap()
            .metadata()
            .snapshots()
            .count(),
        1
    );
    assert_eq!(rows(&reopened, &ident).await, base(0..2));
    assert!(port.calls.lock().unwrap().is_empty());
}

type Stmt = Arc<
    dyn Fn(
            Arc<Coordinator>,
            String,
        ) -> futures::future::BoxFuture<'static, iceberg::Result<CommitReport>>
        + Send
        + Sync,
>;

fn update(mor: bool, f: impl Fn(i64, &str) -> bool + Send + Sync + Clone + 'static) -> Stmt {
    Arc::new(move |c, t| {
        let p = pred(f.clone());
        async move {
            if mor {
                actions::update_mor(&c, &t, p, increment()).await
            } else {
                actions::update_cow(&c, &t, p, increment()).await
            }
        }
        .boxed()
    })
}

/// Runs A with B committed just before A's commit is sent; returns A's result.
async fn race(env: &Env, table: &str, a: Stmt, b: Stmt) -> iceberg::Result<CommitReport> {
    let faulty = Arc::new(FaultyPort::new(env.rest().await));
    let ca = Arc::new(env.coordinator(faulty.clone(), "conflicts-a").await);
    let cb = Arc::new(
        env.coordinator(Arc::new(env.rest().await), "conflicts-b")
            .await,
    );
    let t = table.to_string();
    faulty.set_hook(Arc::new(move || {
        let (cb, t, b) = (cb.clone(), t.clone(), b.clone());
        async move {
            let r = b(cb, t).await.expect("B commits");
            assert_eq!(r.state, TxnState::Done);
        }
        .boxed()
    }));
    faulty.script([Some(Fault::RaceBefore)]);
    a(ca, table.to_string()).await
}

fn is_conflict(r: &iceberg::Result<CommitReport>) -> bool {
    matches!(r, Err(e) if e.to_string().contains(CONFLICT))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn concurrent_statements_conflict_or_both_apply() {
    let env = Env::new().await;
    let plain = env
        .coordinator(Arc::new(env.rest().await), "conflicts-setup")
        .await;
    let mut evidence = Vec::new();

    for fv in [FormatVersion::V2, FormatVersion::V3] {
        for mor in [false, true] {
            let label = format!("v{} {}", fv as u8, if mor { "MoR" } else { "CoW" });

            // TX2-002: two increments of the same rows.
            let (ident, t) = env.table(fv, "inc").await;
            append(&plain, &t, 0..40).await;
            let same = |i: i64, _: &str| i < 8;
            let r = race(&env, &t, update(mor, same), update(mor, same)).await;
            assert!(is_conflict(&r), "{label}: same rows: {r:?}");
            let mut want = base(0..40);
            for row in want.iter_mut().filter(|r| r.0 < 8) {
                row.2 += 1;
            }
            assert_eq!(rows(&plain, &ident).await, want, "{label}: same rows");

            // Different partitions: both apply.
            let (ident, t) = env.table(fv, "disjoint").await;
            append(&plain, &t, 0..40).await;
            let r = race(
                &env,
                &t,
                update(mor, |_, r| r == "east"),
                update(mor, |_, r| r == "west"),
            )
            .await;
            assert!(r.is_ok(), "{label}: disjoint: {r:?}");
            let mut want = base(0..40);
            for row in want.iter_mut().filter(|r| r.1 == "east" || r.1 == "west") {
                row.2 += 1;
            }
            assert_eq!(rows(&plain, &ident).await, want, "{label}: disjoint");

            // TX2-003: MERGE against a concurrent UPDATE of the same rows.
            let (ident, t) = env.table(fv, "merge").await;
            append(&plain, &t, 0..40).await;
            let src = orders(0..4);
            let do_merge: Stmt = Arc::new(move |c, t| {
                let src = src.clone();
                async move {
                    merge(
                        &c,
                        &t,
                        Merge {
                            on: vec!["id".into()],
                            source: vec![src],
                            when_matched: Some(WhenMatched::Update(set_from_source(&["qty"]))),
                            insert_not_matched: false,
                            insert_where: None,
                            merge_on_read: mor,
                        },
                    )
                    .await
                }
                .boxed()
            });
            let r = race(&env, &t, do_merge, update(mor, |i, _| i < 4)).await;
            assert!(is_conflict(&r), "{label}: merge: {r:?}");
            let mut want = base(0..40);
            for row in want.iter_mut().filter(|r| r.0 < 4) {
                row.2 += 1;
            }
            assert_eq!(rows(&plain, &ident).await, want, "{label}: merge");
            evidence.push(serde_json::json!({"case": label, "same_rows": "conflict", "disjoint": "both", "merge_vs_update": "conflict"}));
        }

        // TX2-003: INSERT OVERWRITE against a concurrent append.
        let (ident, t) = env.table(fv, "overwrite").await;
        append(&plain, &t, 0..40).await;
        let overwrite: Stmt = Arc::new(|c, t| {
            async move { actions::insert_overwrite(&c, &t, vec![orders(1000..1010)]).await }.boxed()
        });
        let appender: Stmt = Arc::new(|c, t| {
            async move {
                let mut txn = c.begin(&t, "append").await?;
                let files = c
                    .write_local(&txn, "a", false, vec![orders(2000..2010)])
                    .await?;
                c.commit(
                    &mut txn,
                    Change {
                        added_data: files,
                        ..Default::default()
                    },
                )
                .await
            }
            .boxed()
        });
        let r = race(&env, &t, overwrite, appender).await;
        assert!(r.is_ok(), "v{} overwrite: {r:?}", fv as u8);
        let mut want = base(1000..1010);
        want.extend(base(2000..2010));
        want.sort();
        assert_eq!(
            rows(&plain, &ident).await,
            want,
            "overwrite keeps the concurrent append"
        );

        // TX2-003: UPDATE against a concurrent schema change.
        let (ident, t) = env.table(fv, "schema").await;
        append(&plain, &t, 0..40).await;
        let alter: Stmt = Arc::new(|c, t| {
            async move {
                let ident = lakespace_iceberg_write::txn::parse_ident(&t)?;
                let table = c.load(&ident).await?;
                let md = table.metadata();
                let current = md.current_schema();
                let mut fields: Vec<_> = current.as_struct().fields().to_vec();
                fields.push(
                    NestedField::optional(
                        md.last_column_id() + 1,
                        "note",
                        Type::Primitive(PrimitiveType::String),
                    )
                    .into(),
                );
                let schema = Schema::builder()
                    .with_schema_id(current.schema_id() + 1)
                    .with_fields(fields)
                    .build()?;
                let outcome = c
                    .port
                    .commit(
                        &ident,
                        vec![TableRequirement::CurrentSchemaIdMatch {
                            current_schema_id: current.schema_id(),
                        }],
                        vec![
                            TableUpdate::AddSchema { schema },
                            TableUpdate::SetCurrentSchema { schema_id: -1 },
                        ],
                    )
                    .await?;
                assert!(matches!(
                    outcome,
                    lakespace_iceberg_write::rest::CommitOutcome::Committed
                ));
                Ok(CommitReport {
                    table_uuid: None,
                    txn_id: String::new(),
                    state: TxnState::Done,
                    snapshot_id: None,
                    attempts: vec![],
                    orphans_removed: 0,
                })
            }
            .boxed()
        });
        let r = race(&env, &t, update(false, |i, _| i < 8), alter).await;
        assert!(is_conflict(&r), "v{} schema: {r:?}", fv as u8);
        assert_eq!(
            rows(&plain, &ident).await,
            base(0..40),
            "schema change: no update applied"
        );
    }

    std::fs::write(
        lakespace_testkit::cluster::evidence_dir().join("conflicts.json"),
        serde_json::to_string_pretty(&serde_json::json!({
            "gate": "M3-004 / TX2-002/003: optimistic conflicts",
            "cases": evidence,
        }))
        .unwrap(),
    )
    .unwrap();
}
