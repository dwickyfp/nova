//! A recovery drill against the catalog stack (M6-005 PR-E1; DR-002,
//! DR-003, DR-004, INTEG-003): a scoped quiesced checkpoint of a fresh
//! table, a verified restore into scratch databases, the refusals, and a
//! checkpoint with an unfinished write that restores into SAFE_HOLD.
//!
//! The databases are dumped whole; the drill scopes its storage walk to its
//! own table because other work shares the stack. Run with
//! `cargo test -p lakespace-dr --test it -- --ignored drill::` after setting up
//! `engine/catalog-stack/` (or pointing LAKESPACE_ENGINE_CATALOG_STACK_DIR at it).

use std::path::{Path, PathBuf};
use std::sync::Arc;

use iceberg::spec::FormatVersion;
use iceberg::{Catalog, NamespaceIdent};
use lakespace_dr::{Scope, Stack};
use lakespace_iceberg::{StorageProfiles, catalog};
use lakespace_iceberg_write::intent::{IntentStore, TxnState};
use lakespace_iceberg_write::producer::Change;
use lakespace_iceberg_write::rest::RestCommitPort;
use lakespace_iceberg_write::txn::Coordinator;
use lakespace_testkit::catalog_stack::{CatalogStack, WRITER};
use lakespace_testkit::write_support::{WRITE_NS, fresh_table, orders};
use serde_json::Value;

const LAKE_WRITE: &str = "lake_write";

fn scratch(label: &str) -> PathBuf {
    std::env::temp_dir().join(format!(
        "lakespace-dr-it-{label}-{}",
        uuid::Uuid::now_v7().simple()
    ))
}

/// No stack secret appears in what the drill wrote or returned.
fn assert_no_secrets(stack: &CatalogStack, dir: &Path, values: &[&Value]) {
    let mut texts: Vec<String> = values.iter().map(|v| v.to_string()).collect();
    for f in ["manifest.json", "inventory.tsv"] {
        texts.push(std::fs::read_to_string(dir.join(f)).unwrap());
    }
    for (key, secret) in stack.secrets() {
        if secret.len() < 6 {
            continue;
        }
        for t in &texts {
            assert!(!t.contains(&secret), "{key} leaked into the drill's output");
        }
    }
}

fn check<'a>(report: &'a Value, name: &str) -> &'a Value {
    report["checks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["check"] == name)
        .unwrap_or_else(|| panic!("no check {name}"))
}

async fn owner(stack: &CatalogStack) -> tokio_postgres::Client {
    let (c, conn) = tokio_postgres::connect(&stack.engine_db_owner_config(), tokio_postgres::NoTls)
        .await
        .unwrap();
    tokio::spawn(conn);
    c
}

pub(super) async fn seeded_orders(
    stack: &CatalogStack,
    name: &str,
    first_id: i64,
) -> (Coordinator, iceberg::TableIdent) {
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
    let ident = fresh_table(&writer, name, FormatVersion::V2).await;
    let table = format!("{WRITE_NS}.{name}");
    let c = Coordinator {
        port: Arc::new(
            RestCommitPort::connect(&stack.catalog_config(WRITER))
                .await
                .unwrap(),
        ),
        store: IntentStore::postgres(&stack.engine_db_config())
            .await
            .unwrap(),
        profiles: StorageProfiles::new()
            .with_profile(LAKE_WRITE, stack.vended_profile(WRITER, None)),
        profile: LAKE_WRITE.into(),
    };
    for start in [first_id, first_id + 40] {
        let mut txn = c.begin(&table, "append").await.unwrap();
        let files = c
            .write_local(&txn, "a", false, vec![orders(start..start + 40)])
            .await
            .unwrap();
        let r = c
            .commit(
                &mut txn,
                Change {
                    added_data: files,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(r.state, TxnState::Done);
    }
    (c, ident)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn a_checkpoint_restores_verified_and_an_unfinished_write_holds() {
    let stack = CatalogStack::load();
    let dr = Stack::load(&CatalogStack::dir(), None).await.unwrap();
    let container = dr.database_container();
    let id = uuid::Uuid::now_v7().simple().to_string();
    let name = format!("dr_{id}");
    let (c, ident) = seeded_orders(&stack, &name, 0).await;
    let table = ident.to_string();
    let writer = catalog::connect(&stack.catalog_config(WRITER))
        .await
        .unwrap();
    let scope = Scope {
        namespaces: vec![],
        tables: vec![table.clone()],
    };
    let drill = &id[id.len() - 12..];

    // DR-002: a quiesced checkpoint of the table is VERIFIED.
    let dir = scratch("ok");
    let m = lakespace_dr::checkpoint(&dr, &scope, &dir).await.unwrap();
    assert_eq!(m["status"], "VERIFIED", "{:#}", m["reasons"]);
    let tables = m["catalog"]["tables"].as_array().unwrap();
    assert_eq!(tables.len(), 1);
    let t = &tables[0];
    assert_eq!(t["name"], table.as_str());
    assert_eq!(t["snapshot_ids"].as_array().unwrap().len(), 2);
    // Metadata, two manifest lists, two manifests and two data files.
    assert!(t["files"].as_u64().unwrap() >= 7, "{t:#}");
    assert_eq!(t["missing"].as_array().unwrap().len(), 0);
    assert!(
        m["engine_db"]["schema_migrations"]
            .as_array()
            .unwrap()
            .iter()
            .any(|n| n.as_str().unwrap().ends_with("/0018_gateway_queries.sql"))
    );
    // A checkpoint never overwrites another.
    assert!(
        lakespace_dr::checkpoint(&dr, &scope, &dir)
            .await
            .unwrap_err()
            .0
            .contains("not empty")
    );

    // DR-003/DR-004/INTEG-003: the restore is VERIFIED into scratch DBs.
    let before = m["recovery_point_ms"].as_u64().unwrap() - 1;
    assert!(
        lakespace_dr::restore::restore_at(&dr, &dir, drill, before)
            .await
            .unwrap_err()
            .0
            .contains("precedes")
    );
    assert!(!dr_exists(&dr, drill).await);
    let incident = m["recovery_point_ms"].as_u64().unwrap() + 7000;
    let r = lakespace_dr::restore::restore_at(&dr, &dir, drill, incident)
        .await
        .unwrap();
    assert_eq!(r["rpo_ms"], 7000);
    assert_eq!(r["confirmed_snapshots"][&table], t["current_snapshot"]);
    assert!(t["current_snapshot"]["id"].is_i64());
    assert!(
        m["keys"]["credential_references"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v == "LAKESPACE_PLANNER_CLIENT_SECRET")
    );
    let cleanup = lakespace_dr::discard(&dr, drill);
    assert_eq!(r["status"], "VERIFIED", "{r:#}");
    assert_eq!(
        r["databases"]["engine"],
        format!("lakespace_dr_{drill}_engine").as_str()
    );
    for name in [
        "engine migrations",
        "engine row counts",
        "catalog row counts",
        "catalog table metadata",
        "unfinished writes as recorded",
        "stream offsets",
        "storage reachability",
    ] {
        assert_eq!(check(&r, name)["ok"], true, "{name}: {r:#}");
    }
    assert!(r["rto_ms"].as_u64().unwrap() > 0);
    assert_no_secrets(&stack, &dir, &[&m, &r]);
    // An existing target is refused, then discarded.
    assert!(
        lakespace_dr::restore(&dr, &dir, drill)
            .await
            .unwrap_err()
            .0
            .contains("already exists")
    );
    // Upgrade this restored copy only. Capture the incompatible schema in
    // a dump and prove the older verifier holds before reading changed tables.
    let upgraded_dir = scratch("upgrade");
    std::fs::create_dir(&upgraded_dir).unwrap();
    for file in ["polaris.dump", "inventory.tsv"] {
        std::fs::copy(dir.join(file), upgraded_dir.join(file)).unwrap();
    }
    let engine_db = r["databases"]["engine"].as_str().unwrap();
    let pg = |args: &[&str]| {
        std::process::Command::new("docker")
            .arg("exec")
            .arg(container)
            .args(args)
            .output()
            .unwrap()
    };
    let migrated = pg(&[
        "psql",
        "-U",
        "catalog_admin",
        "-v",
        "ON_ERROR_STOP=1",
        "-d",
        engine_db,
        "-c",
        "BEGIN; INSERT INTO lakespace_engine.schema_migrations(name) VALUES ('lakespace-gateway/9999_future.sql'); ALTER TABLE lakespace_engine.gateway_instances RENAME TO future_instances; COMMIT",
    ]);
    assert!(migrated.status.success());
    let dump = pg(&["pg_dump", "-U", "catalog_admin", "-Fc", "-d", engine_db]);
    assert!(dump.status.success());
    use sha2::{Digest, Sha256};
    let digest = |data: &[u8]| format!("{:x}", Sha256::digest(data));
    let mut upgraded = m.clone();
    let ledger = upgraded["engine_db"]["schema_migrations"]
        .as_array_mut()
        .unwrap();
    ledger.push("lakespace-gateway/9999_future.sql".into());
    ledger.sort_by(|a, b| a.as_str().cmp(&b.as_str()));
    let num_migrations = ledger.len();
    let counts = upgraded["engine_db"]["row_counts"].as_object_mut().unwrap();
    counts.insert(
        "lakespace_engine.schema_migrations".into(),
        num_migrations.into(),
    );
    let instances = counts.remove("lakespace_engine.gateway_instances").unwrap();
    counts.insert("lakespace_engine.future_instances".into(), instances);
    upgraded["engine_db"]["bytes"] = dump.stdout.len().into();
    upgraded["engine_db"]["sha256"] = digest(&dump.stdout).into();
    std::fs::write(upgraded_dir.join("engine.dump"), dump.stdout).unwrap();
    let text = serde_json::to_vec(&upgraded).unwrap();
    std::fs::write(upgraded_dir.join("manifest.sha256"), digest(&text)).unwrap();
    std::fs::write(upgraded_dir.join("manifest.json"), text).unwrap();
    cleanup.await.unwrap();
    let newer = lakespace_dr::restore(&dr, &upgraded_dir, drill)
        .await
        .unwrap();
    assert_eq!(newer["status"], "SAFE_HOLD");
    assert_eq!(check(&newer, "engine migrations")["ok"], true);
    assert_eq!(
        check(&newer, "gateway schema compatibility")["detail"],
        serde_json::json!(["lakespace-gateway/9999_future.sql"])
    );
    lakespace_dr::discard(&dr, drill).await.unwrap();
    let recovered = lakespace_dr::restore(&dr, &dir, drill).await.unwrap();
    assert_eq!(recovered["status"], "VERIFIED");
    lakespace_dr::discard(&dr, drill).await.unwrap();
    // A v1 checkpoint has a valid inventory but no content digests.
    let legacy = std::fs::read_to_string(dir.join("inventory.tsv"))
        .unwrap()
        .lines()
        .map(|line| line.rsplit_once('\t').unwrap().0)
        .collect::<Vec<_>>()
        .join("\n");
    let mut v1 = m.clone();
    v1["format"] = "lakespace-dr-checkpoint/1".into();
    v1.as_object_mut().unwrap().remove("recovery_point_ms");
    v1["catalog"]["inventory_sha256"] = digest(legacy.as_bytes()).into();
    let text = serde_json::to_vec(&v1).unwrap();
    std::fs::copy(dir.join("engine.dump"), upgraded_dir.join("engine.dump")).unwrap();
    std::fs::write(upgraded_dir.join("inventory.tsv"), legacy).unwrap();
    std::fs::write(upgraded_dir.join("manifest.sha256"), digest(&text)).unwrap();
    std::fs::write(upgraded_dir.join("manifest.json"), text).unwrap();
    let held = lakespace_dr::restore(&dr, &upgraded_dir, drill)
        .await
        .unwrap();
    assert_eq!(held["status"], "SAFE_HOLD");
    assert_eq!(check(&held, "checkpoint content digests")["ok"], false);
    lakespace_dr::discard(&dr, drill).await.unwrap();
    std::fs::remove_dir_all(upgraded_dir).unwrap();

    let rotation = std::process::Command::new("python3")
        .arg("-I")
        .arg(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/it/rotation.py"))
        .arg(env!("CARGO_BIN_EXE_lakespace-dr"))
        .arg(CatalogStack::dir())
        .arg(&dir)
        .status()
        .unwrap();
    assert!(rotation.success(), "Polaris rotation drill failed");
    stream_cursor_drill(&stack, &dr, &c, &name, drill).await;
    // A name that is not a scratch name is refused before anything runs.
    for bad in ["../x", "LakeSpace_Engine", ""] {
        assert!(
            lakespace_dr::restore(&dr, &dir, bad).await.is_err(),
            "{bad}"
        );
    }
    // DR-003/INTEG-003: storage that diverged from the checkpoint (a data
    // file it needs is gone) restores into SAFE_HOLD naming the file.
    let lost = std::fs::read_to_string(dir.join("inventory.tsv"))
        .unwrap()
        .lines()
        .find_map(|l| {
            let path = l.split('\t').nth(1)?;
            path.ends_with(".parquet").then(|| path.to_owned())
        })
        .unwrap();
    let table_io = catalog::connect_vending(&stack.catalog_config(WRITER))
        .await
        .unwrap()
        .load_table(&ident)
        .await
        .unwrap()
        .file_io()
        .clone();
    let mut corrupt = table_io
        .new_input(&lost)
        .unwrap()
        .read()
        .await
        .unwrap()
        .to_vec();
    corrupt[0] ^= 1;
    table_io
        .new_output(&lost)
        .unwrap()
        .write(corrupt.into())
        .await
        .unwrap();
    let damaged = lakespace_dr::restore(&dr, &dir, drill).await.unwrap();
    lakespace_dr::discard(&dr, drill).await.unwrap();
    assert_eq!(damaged["status"], "SAFE_HOLD");
    assert!(damaged["rpo_ms"].is_null());
    assert_eq!(
        check(&damaged, "storage reachability")["detail"]["unreachable"],
        serde_json::json!([format!("{table}: content digest mismatch {lost}")])
    );
    table_io.delete(&lost).await.unwrap();
    let diverged = lakespace_dr::restore(&dr, &dir, drill).await;
    lakespace_dr::discard(&dr, drill).await.unwrap();
    let diverged = diverged.unwrap();
    assert_eq!(diverged["status"], "SAFE_HOLD", "{diverged:#}");
    let storage = check(&diverged, "storage reachability");
    assert_eq!(storage["ok"], false);
    assert_eq!(
        storage["detail"]["unreachable"],
        serde_json::json!([format!("{table}: missing or unreadable {lost}")])
    );
    assert_eq!(check(&diverged, "catalog table metadata")["ok"], true);

    // A dump that no longer matches the manifest is refused.
    {
        use std::io::Write;
        let mut f = std::fs::OpenOptions::new()
            .append(true)
            .open(dir.join("engine.dump"))
            .unwrap();
        f.write_all(b"x").unwrap();
    }
    assert!(
        lakespace_dr::restore(&dr, &dir, drill)
            .await
            .unwrap_err()
            .0
            .contains("does not match")
    );
    assert!(!dr_exists(&dr, drill).await);

    // DR-002 gate: a live gateway instance refuses the checkpoint.
    let o = owner(&stack).await;
    let instance = uuid::Uuid::now_v7().to_string();
    o.execute(
        "INSERT INTO lakespace_engine.gateway_instances (instance_id, name, epoch, state)
         VALUES ($1::text::uuid, $2, 1, 'running')",
        &[&instance, &format!("lakespace-dr-it-{drill}")],
    )
    .await
    .unwrap();
    let refused = lakespace_dr::checkpoint(&dr, &scope, &scratch("gate")).await;
    o.execute(
        "DELETE FROM lakespace_engine.gateway_instances WHERE instance_id = $1::text::uuid",
        &[&instance],
    )
    .await
    .unwrap();
    assert!(refused.unwrap_err().0.contains("not quiesced"));

    // DR-003: an unfinished write makes the checkpoint UNRESOLVED and its
    // restore holds the table (a second table: the first one's storage
    // has diverged).
    let ident2 = fresh_table(&writer, &format!("{name}_held"), FormatVersion::V2).await;
    let table2 = format!("{table}_held");
    let mut open = c.begin(&table2, "append").await.unwrap();
    let held = scratch("held");
    let scope2 = Scope {
        namespaces: vec![],
        tables: vec![table2.clone()],
    };
    let m2 = lakespace_dr::checkpoint(&dr, &scope2, &held).await;
    let r2 = match &m2 {
        Ok(_) => Some(lakespace_dr::restore(&dr, &held, drill).await),
        Err(_) => None,
    };
    lakespace_dr::discard(&dr, drill).await.unwrap();
    c.abort(&mut open, "drill test").await.unwrap();
    let m2 = m2.unwrap();
    assert_eq!(m2["status"], "UNRESOLVED", "{m2:#}");
    assert_eq!(
        m2["unresolved_operations"][0]["txn_id"],
        open.intent.txn_id.as_str()
    );
    let r2 = r2.unwrap().unwrap();
    assert_eq!(r2["status"], "SAFE_HOLD", "{r2:#}");
    assert_eq!(r2["blocked_tables"], serde_json::json!([table2]));
    assert_eq!(check(&r2, "unfinished writes as recorded")["ok"], true);
    assert_eq!(check(&r2, "storage reachability")["ok"], true);

    for i in [&ident, &ident2] {
        writer.drop_table(i).await.unwrap();
    }
    for d in [dir, held] {
        let _ = std::fs::remove_dir_all(d);
    }
}

async fn dr_exists(dr: &Stack, drill: &str) -> bool {
    let (e, p) = lakespace_dr::restore::targets(drill).unwrap();
    dr.db_exists(&e).await.unwrap() || dr.db_exists(&p).await.unwrap()
}

/// Pair actual backups from either side of a consuming commit. Each dump
/// has a valid digest and the source snapshot remains readable in every case.
async fn stream_cursor_drill(
    stack: &CatalogStack,
    dr: &Stack,
    c: &Coordinator,
    name: &str,
    drill: &str,
) {
    use lakespace_gateway::consume;
    use lakespace_gateway::objects::{
        BatchClaim, NewKind, NewObject, NewStream, ObjectCatalog, ObjectName, StreamMode,
    };

    let writer = catalog::connect(&stack.catalog_config(WRITER))
        .await
        .unwrap();
    let source_ident = iceberg::TableIdent::from_strs([WRITE_NS, name]).unwrap();
    let source = writer.load_table(&source_ident).await.unwrap();
    let head = source.metadata().current_snapshot().unwrap();
    let start = head.parent_snapshot_id();
    let end = Some(head.snapshot_id());
    assert!(start.is_some());
    let sink_name = format!("{name}_sink");
    let sink_ident = fresh_table(&writer, &sink_name, FormatVersion::V2).await;
    let sink = writer.load_table(&sink_ident).await.unwrap();
    let sink_uuid = sink.metadata().uuid().to_string();
    let sink_name = sink_ident.to_string();
    let scope = Scope {
        namespaces: vec![],
        tables: vec![source_ident.to_string(), sink_name.clone()],
    };
    let objects = ObjectCatalog::connect(&stack.engine_db_config())
        .await
        .unwrap();
    let new = |name: &str, kind| NewObject {
        name: ObjectName::new("lake", WRITE_NS, name),
        kind,
        owner_role: Some("drill".into()),
        comment: None,
        created_at: None,
        retention_days: None,
    };
    let uuid = source.metadata().uuid().to_string();
    let table = objects
        .create(&new(
            name,
            NewKind::Table {
                table_uuid: uuid.clone(),
            },
        ))
        .await
        .unwrap();
    let stream = objects
        .create(&new(
            &format!("{name}_stream"),
            NewKind::Stream(NewStream {
                source_id: table.id.clone(),
                source_table_uuid: uuid,
                mode: StreamMode::AppendOnly,
                initial_rows: false,
                offset_snapshot_id: start,
            }),
        ))
        .await
        .unwrap();
    let before = scratch("cursor-before");
    let m0 = lakespace_dr::checkpoint(dr, &scope, &before).await.unwrap();
    assert_eq!(m0["status"], "VERIFIED", "{m0:#}");
    assert_eq!(
        m0["streams"][0]["offset_snapshot_id"],
        serde_json::json!(start)
    );
    let batches = consume::claim(
        &objects,
        c,
        &[BatchClaim {
            stream_id: stream.id.clone(),
            revision: 1,
            start,
            end,
        }],
        &sink_uuid,
        consume::BATCH_LEASE,
    )
    .await
    .unwrap();
    let ids = vec![batches[0].batch_id.clone()];
    let mut txn = c.begin(&sink_name, "append").await.unwrap();
    assert!(
        objects
            .record_sink_txn(&ids, &txn.intent.txn_id)
            .await
            .unwrap()
    );
    let files = c
        .write_local(&txn, "batch", false, vec![orders(40..80)])
        .await
        .unwrap();
    let commit = c
        .commit(
            &mut txn,
            Change {
                added_data: files,
                summary: [consume::marker(&batches)].into_iter().collect(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(commit.state, TxnState::Done);
    // The sink has committed, but this statement has not recorded its cursor.
    let claimed = scratch("cursor-claimed");
    let interrupted = lakespace_dr::checkpoint(dr, &scope, &claimed)
        .await
        .unwrap();
    assert_eq!(interrupted["status"], "BROKEN", "{interrupted:#}");
    assert_eq!(interrupted["stream_batches"][0]["state"], "CLAIMED");
    let r = lakespace_dr::restore(dr, &claimed, drill).await.unwrap();
    assert_eq!(r["status"], "SAFE_HOLD");
    assert_eq!(check(&r, "stream offsets")["ok"], false);
    lakespace_dr::discard(dr, drill).await.unwrap();

    let held = objects.stream_batch(&ids[0]).await.unwrap().unwrap();
    consume::resolve(&objects, c, &held).await.unwrap();
    assert_eq!(
        objects
            .stream(&stream.id)
            .await
            .unwrap()
            .unwrap()
            .offset_snapshot_id,
        end
    );
    assert_eq!(
        writer
            .load_table(&sink_ident)
            .await
            .unwrap()
            .metadata()
            .current_snapshot_id(),
        commit.snapshot_id
    );
    // The ordinary zero-row INSERT records its sink transaction, aborts it
    // before dispatch, and completes the range without a sink snapshot.
    let empty = consume::claim(
        &objects,
        c,
        &[BatchClaim {
            stream_id: stream.id.clone(),
            revision: 2,
            start: end,
            end,
        }],
        &sink_uuid,
        consume::BATCH_LEASE,
    )
    .await
    .unwrap();
    let mut empty_txn = c.begin(&sink_name, "append").await.unwrap();
    assert!(
        objects
            .record_sink_txn(
                std::slice::from_ref(&empty[0].batch_id),
                &empty_txn.intent.txn_id
            )
            .await
            .unwrap()
    );
    c.abort(&mut empty_txn, "the INSERT added no rows")
        .await
        .unwrap();
    consume::complete_empty(&objects, &empty).await.unwrap();
    let after = scratch("cursor-after");
    let m1 = lakespace_dr::checkpoint(dr, &scope, &after).await.unwrap();
    assert_eq!(m1["status"], "VERIFIED", "{m1:#}");
    assert_eq!(m1["stream_batches"][0]["state"], "DONE");
    let r = lakespace_dr::restore(dr, &after, drill).await.unwrap();
    assert_eq!(r["status"], "VERIFIED", "{r:#}");
    assert_eq!(check(&r, "stream offsets")["detail"]["batches"], 2);
    lakespace_dr::discard(dr, drill).await.unwrap();

    for (engine, me, catalog, mc, issue) in [
        (&before, &m0, &after, &m1, "no restored receipt"),
        (&after, &m1, &before, &m0, "receipt and sink commit"),
    ] {
        let mixed = scratch("cursor-mismatch");
        std::fs::create_dir(&mixed).unwrap();
        for file in ["inventory.tsv", "polaris.dump"] {
            std::fs::copy(catalog.join(file), mixed.join(file)).unwrap();
        }
        std::fs::copy(engine.join("engine.dump"), mixed.join("engine.dump")).unwrap();
        let mut manifest = mc.clone();
        for field in ["engine_db", "streams", "stream_batches"] {
            manifest[field] = me[field].clone();
        }
        let text = serde_json::to_vec(&manifest).unwrap();
        use sha2::{Digest, Sha256};
        std::fs::write(
            mixed.join("manifest.sha256"),
            format!("{:x}", Sha256::digest(&text)),
        )
        .unwrap();
        std::fs::write(mixed.join("manifest.json"), &text).unwrap();
        let r = lakespace_dr::restore(dr, &mixed, drill).await.unwrap();
        assert_eq!(r["status"], "SAFE_HOLD", "{r:#}");
        assert_eq!(check(&r, "engine row counts")["ok"], true);
        assert_eq!(check(&r, "catalog table metadata")["ok"], true);
        assert_eq!(check(&r, "storage reachability")["ok"], true);
        let detail = &check(&r, "stream offsets")["detail"];
        assert!(
            detail["issues"]
                .as_array()
                .unwrap()
                .iter()
                .any(|v| v.as_str().unwrap().contains(issue)),
            "{r:#}"
        );
        lakespace_dr::discard(dr, drill).await.unwrap();
        std::fs::remove_dir_all(mixed).unwrap();
    }
    owner(stack).await.execute("DELETE FROM lakespace_engine.engine_objects WHERE object_id IN ($1::text::uuid, $2::text::uuid)", &[&stream.id, &table.id]).await.unwrap();
    writer.drop_table(&sink_ident).await.unwrap();
    for dir in [before, claimed, after] {
        std::fs::remove_dir_all(dir).unwrap();
    }
}
