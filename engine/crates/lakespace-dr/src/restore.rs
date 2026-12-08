//! A verified restore into scratch databases (NOVA_RECOVERY_PROTOCOL §4;
//! DR-003, DR-004, INTEG-003).

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::time::Instant;

use iceberg::{Catalog, TableIdent};
use serde_json::{Value, json};

use crate::checkpoint::{
    self, CATALOG_DUMP, ENGINE_DUMP, FORMAT, INVENTORY, MANIFEST, MANIFEST_DIGEST, Reader, Scope,
};
use crate::inventory;
use crate::stack::Stack;
use crate::{Result, fail, sha256, sha256_file};

/// A drill's name: it names its scratch databases.
fn drill_name(name: &str) -> Result<&str> {
    if !name.is_empty()
        && name.len() <= 32
        && name
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
    {
        Ok(name)
    } else {
        Err(fail(
            "a drill name is 1 to 32 lowercase letters, digits or underscores",
        ))
    }
}

/// The scratch databases of drill `name`: (engine, catalog).
pub fn targets(name: &str) -> Result<(String, String)> {
    let name = drill_name(name)?;
    Ok((
        format!("lakespace_dr_{name}_engine"),
        format!("lakespace_dr_{name}_polaris"),
    ))
}

/// Refuses a target that is, or could be, a live database.
fn safe_target(stack: &Stack, manifest: &Value, target: &str) -> Result<()> {
    let mut live = stack.live_dbs();
    for k in ["engine_db", "catalog_db"] {
        if let Some(n) = manifest[k]["name"].as_str() {
            live.push(n.to_owned());
        }
    }
    if !target.starts_with("lakespace_dr_") || live.iter().any(|l| l == target) {
        return Err(fail(format!(
            "{target} is a live database name; a restore never targets one"
        )));
    }
    Ok(())
}

pub(crate) async fn read_manifest(dir: &Path) -> Result<Value> {
    let text = tokio::fs::read(dir.join(MANIFEST))
        .await
        .map_err(|_| fail(format!("{MANIFEST} is missing in {}", dir.display())))?;
    let want = tokio::fs::read_to_string(dir.join(MANIFEST_DIGEST))
        .await
        .map_err(|_| fail(format!("{MANIFEST_DIGEST} is missing")))?;
    if sha256(&text) != want.trim() {
        return Err(fail("the manifest does not match its digest"));
    }
    let manifest: Value = serde_json::from_slice(&text).map_err(|e| fail(e.to_string()))?;
    if manifest["format"] != FORMAT && manifest["format"] != "lakespace-dr-checkpoint/1" {
        return Err(fail("the manifest's format is not one this tool reads"));
    }
    Ok(manifest)
}

/// One verification and its outcome.
fn check(checks: &mut Vec<Value>, name: &str, ok: bool, detail: impl Into<Value>) {
    checks.push(json!({"check": name, "ok": ok, "detail": detail.into()}));
}

fn counts_of(v: &Value) -> BTreeMap<String, i64> {
    v.as_object()
        .map(|o| {
            o.iter()
                .filter_map(|(k, v)| v.as_i64().map(|n| (k.clone(), n)))
                .collect()
        })
        .unwrap_or_default()
}

/// Differences between two count maps, for the report.
fn count_diff(want: &BTreeMap<String, i64>, got: &BTreeMap<String, i64>) -> Vec<String> {
    let keys: BTreeSet<&String> = want.keys().chain(got.keys()).collect();
    keys.into_iter()
        .filter(|k| want.get(*k) != got.get(*k))
        .map(|k| format!("{k}: {:?} then {:?}", want.get(k), got.get(k)))
        .collect()
}

/// Restores the checkpoint in `dir` into drill `name`'s new scratch
/// databases and verifies them against the manifest and storage. Returns
/// the report (also written to `restore-<name>.json` in `dir`): status
/// `VERIFIED`, or `SAFE_HOLD` with what failed. The scratch databases are
/// kept for inspection; [`discard`] drops them.
pub async fn restore(stack: &Stack, dir: &Path, name: &str) -> Result<Value> {
    restore_at(stack, dir, name, checkpoint::now_ms()).await
}

/// Uses the incident time (Unix milliseconds) as the end of the RPO window.
/// For an ordinary drill, `restore` uses the start of restore as the incident.
pub async fn restore_at(stack: &Stack, dir: &Path, name: &str, incident_ms: u64) -> Result<Value> {
    let started = Instant::now();
    let manifest = read_manifest(dir).await?;
    let (engine_db, catalog_db) = targets(name)?;
    let recovery_point = manifest["recovery_point_ms"].as_u64();
    if recovery_point.is_some_and(|t| t > incident_ms) {
        return Err(fail(
            "the incident precedes this checkpoint's recovery point",
        ));
    }
    for t in [&engine_db, &catalog_db] {
        safe_target(stack, &manifest, t)?;
        if stack.db_exists(t).await? {
            return Err(fail(format!(
                "{t} already exists; discard drill {name} first"
            )));
        }
    }
    for (file, key) in [
        (ENGINE_DUMP, &manifest["engine_db"]["sha256"]),
        (CATALOG_DUMP, &manifest["catalog_db"]["sha256"]),
    ] {
        if sha256_file(&dir.join(file)).await? != key.as_str().unwrap_or_default() {
            return Err(fail(format!("{file} does not match the manifest")));
        }
    }
    let inventory_text = tokio::fs::read_to_string(dir.join(INVENTORY))
        .await
        .map_err(|_| fail(format!("{INVENTORY} is missing")))?;
    if sha256(inventory_text.as_bytes()) != manifest["catalog"]["inventory_sha256"] {
        return Err(fail(format!("{INVENTORY} does not match the manifest")));
    }

    let load = async {
        stack.create_db(&engine_db).await?;
        stack.restore(&engine_db, &dir.join(ENGINE_DUMP)).await?;
        stack.create_db(&catalog_db).await?;
        stack.restore(&catalog_db, &dir.join(CATALOG_DUMP)).await
    };
    if let Err(e) = load.await {
        return Err(fail(format!(
            "{e}; the partial scratch databases are kept: discard drill {name}"
        )));
    }
    let loaded_ms = started.elapsed().as_millis() as u64;

    let mut checks = Vec::new();
    let ledger = checkpoint::migrations(&Reader::Container(stack, &engine_db)).await;
    let compatible = match &ledger {
        Ok(applied) => {
            let unknown = lakespace_gateway::schema_version::unknown(applied);
            check(
                &mut checks,
                "gateway schema compatibility",
                unknown.is_empty(),
                json!(unknown),
            );
            check(
                &mut checks,
                "engine migrations",
                json!(applied) == manifest["engine_db"]["schema_migrations"],
                applied.len(),
            );
            unknown.is_empty()
        }
        Err(_) => {
            check(
                &mut checks,
                "gateway schema compatibility",
                false,
                "migration ledger unreadable",
            );
            false
        }
    };
    // A newer migration can change any domain table. Only the migration
    // ledger is safe to interpret until compatibility is established.
    let blocked = if compatible {
        verify(
            stack,
            &manifest,
            &engine_db,
            &catalog_db,
            &inventory_text,
            &mut checks,
        )
        .await?
    } else {
        BTreeSet::new()
    };
    let mut reasons: Vec<String> = checks
        .iter()
        .filter(|c| c["ok"] == false)
        .filter_map(|c| c["check"].as_str().map(str::to_owned))
        .collect();
    if manifest["status"] != "VERIFIED" {
        reasons.push(format!(
            "the checkpoint is {}",
            manifest["status"].as_str().unwrap_or("not verified")
        ));
    }
    reasons.extend(
        blocked
            .iter()
            .map(|t| format!("{t} is blocked by an unfinished write")),
    );
    let confirmed: BTreeMap<_, _> = manifest["catalog"]["tables"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|_| reasons.is_empty())
        .filter_map(|t| Some((t["name"].as_str()?, &t["current_snapshot"])))
        .collect();
    let report = json!({
        "format": "lakespace-dr-restore/2",
        "recovery_point_ms": recovery_point,
        "incident_at_ms": incident_ms,
        "confirmed_snapshots": confirmed,
        "rpo_ms": recovery_point.filter(|_| reasons.is_empty()).map(|at| incident_ms - at),
        "drill": name,
        "checkpoint_id": manifest["checkpoint_id"],
        "databases": {"engine": engine_db, "catalog": catalog_db},
        "status": if reasons.is_empty() { "VERIFIED" } else { "SAFE_HOLD" },
        "reasons": reasons,
        "blocked_tables": blocked,
        "checks": checks,
        "loaded_ms": loaded_ms,
        "rto_ms": started.elapsed().as_millis() as u64,
    });
    let text = serde_json::to_string_pretty(&report).map_err(|e| fail(e.to_string()))?;
    tokio::fs::write(dir.join(format!("restore-{name}.json")), text)
        .await
        .map_err(|e| fail(format!("the report cannot be written: {e}")))?;
    Ok(report)
}

async fn verify(
    stack: &Stack,
    manifest: &Value,
    engine_db: &str,
    catalog_db: &str,
    inventory_text: &str,
    checks: &mut Vec<Value>,
) -> Result<BTreeSet<String>> {
    let scope = Scope::from_json(&manifest["scope"]);
    let engine = checkpoint::engine_state(&Reader::Container(stack, engine_db), &scope).await?;
    let warehouse = manifest["catalog"]["warehouse"]
        .as_str()
        .unwrap_or_default();
    let catalog_state =
        checkpoint::catalog_state(&Reader::Container(stack, catalog_db), warehouse).await?;

    let diff = count_diff(
        &counts_of(&manifest["engine_db"]["row_counts"]),
        &engine.counts,
    );
    check(checks, "engine row counts", diff.is_empty(), diff);
    let diff = count_diff(
        &counts_of(&manifest["catalog_db"]["row_counts"]),
        &catalog_state.counts,
    );
    check(checks, "catalog row counts", diff.is_empty(), diff);

    // The restored catalog names the checkpoint's metadata for each table.
    let recorded: BTreeMap<String, String> = manifest["catalog"]["tables"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|t| {
            Some((
                t["name"].as_str()?.to_owned(),
                t["metadata_location"].as_str()?.to_owned(),
            ))
        })
        .collect();
    let restored: BTreeMap<String, String> = catalog_state
        .tables
        .into_iter()
        .filter(|(n, _)| scope.contains(n))
        .collect();
    let differ: Vec<&String> = recorded
        .keys()
        .chain(restored.keys())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .filter(|n| recorded.get(*n) != restored.get(*n))
        .collect();
    check(
        checks,
        "catalog table metadata",
        differ.is_empty(),
        json!({"tables": recorded.len(), "differ": differ}),
    );

    // DR-003: tables with an unfinished write stay blocked.
    let blocked: BTreeSet<String> = engine
        .unresolved
        .iter()
        .map(|(_, t, _)| t.clone())
        .collect();
    let recorded_unresolved: BTreeSet<String> = manifest["unresolved_operations"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|o| o["txn_id"].as_str().map(str::to_owned))
        .collect();
    let restored_unresolved: BTreeSet<String> = engine
        .unresolved
        .iter()
        .map(|(t, _, _)| t.clone())
        .collect();
    check(
        checks,
        "unfinished writes as recorded",
        recorded_unresolved == restored_unresolved,
        restored_unresolved.len(),
    );

    // INTEG-003: every file the checkpoint's tables need is still in
    // storage with its recorded size.
    let legacy = manifest["format"] != FORMAT;
    check(
        checks,
        "checkpoint content digests",
        !legacy,
        if legacy {
            "take a version 2 checkpoint to verify file contents"
        } else {
            "sha256"
        },
    );
    let mut by_table = BTreeMap::<&str, BTreeMap<String, Option<u64>>>::new();
    let mut expected = BTreeMap::new();
    for line in inventory_text.lines() {
        let mut fields = line.split('\t');
        let malformed = || fail(format!("{INVENTORY} has a malformed line"));
        let table = fields.next().ok_or_else(malformed)?;
        let path = fields.next().ok_or_else(malformed)?;
        let size = match fields.next().ok_or_else(malformed)? {
            "-" => None,
            n => Some(n.parse().map_err(|_| malformed())?),
        };
        if !legacy {
            let digest = fields.next().ok_or_else(malformed)?;
            if digest != "-"
                && !(digest.len() == 64 && digest.bytes().all(|b| b.is_ascii_hexdigit()))
            {
                return Err(malformed());
            }
            expected.insert((table, path), digest);
        }
        if fields.next().is_some()
            || by_table
                .entry(table)
                .or_default()
                .insert(path.to_owned(), size)
                .is_some()
        {
            return Err(malformed());
        }
    }
    let catalog = match stack.catalog() {
        Ok(config) => lakespace_iceberg::catalog::connect_vending(&config)
            .await
            .ok(),
        Err(_) => None,
    };
    check(
        checks,
        "catalog reader access",
        catalog.is_some(),
        "lakespace_planner",
    );
    let mut unreachable = Vec::new();
    let mut files = 0usize;
    let mut histories = BTreeMap::new();
    for (table, paths) in &by_table {
        files += paths.len();
        let io = match (catalog.as_deref(), TableIdent::from_strs(table.split('.'))) {
            (Some(catalog), Ok(ident)) => catalog
                .load_table(&ident)
                .await
                .map(|t| t.file_io().clone())
                .ok(),
            _ => None,
        };
        let Some(io) = io else {
            unreachable.push(format!("{table}: cannot obtain table storage access"));
            continue;
        };
        // Read the pinned metadata file from the restored catalog, even if the
        // live table advanced after the checkpoint.
        let metadata = match restored.get(*table) {
            Some(path) => iceberg::spec::TableMetadata::read_from(&io, path)
                .await
                .ok(),
            None => None,
        };
        match metadata.and_then(|m| {
            crate::streams::History::from_metadata(&m)
                .ok()
                .map(|h| (m.uuid().to_string(), h))
        }) {
            Some((uuid, history)) => {
                histories.insert(uuid, history);
            }
            None => unreachable.push(format!("{table}: cannot verify snapshot history")),
        }
        let got = inventory::check(&io, paths, &[]).await;
        for (path, digest) in &got.digests {
            if !legacy && expected.get(&(*table, path.as_str())).copied() != Some(digest.as_str()) {
                unreachable.push(format!("{table}: content digest mismatch {path}"));
            }
        }
        for p in got.missing {
            unreachable.push(format!("{table}: missing or unreadable {p}"));
        }
        for p in got.wrong_size {
            unreachable.push(format!("{table}: wrong size {p}"));
        }
    }
    check(
        checks,
        "storage reachability",
        unreachable.is_empty(),
        json!({"files": files, "unreachable": unreachable}),
    );

    let streams = engine.streams.verify(&scope, &histories);
    let recorded = manifest.get("stream_batches");
    let inventory_matches = if let Some(batches) = recorded {
        json!(streams.cursors) == manifest["streams"] && json!(streams.batches) == *batches
    } else {
        // Earlier v2 manifests had no receipts or cursor revisions.
        streams.cursors.is_empty()
            && streams.batches.is_empty()
            && manifest["streams"].as_array().is_some_and(Vec::is_empty)
    };
    check(
        checks,
        "stream offsets",
        inventory_matches && streams.issues.is_empty(),
        json!({"streams": streams.cursors.len(), "batches": streams.batches.len(),
               "inventory_matches": inventory_matches, "issues": streams.issues}),
    );

    Ok(blocked)
}

/// Drops drill `name`'s scratch databases, and nothing else.
pub async fn discard(stack: &Stack, name: &str) -> Result<()> {
    let (engine_db, catalog_db) = targets(name)?;
    for t in [&engine_db, &catalog_db] {
        if stack.live_dbs().iter().any(|l| l == t) {
            return Err(fail(format!("{t} is a live database name")));
        }
        stack.drop_db(t).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drill_names_make_scratch_database_names() {
        assert_eq!(
            targets("d1").unwrap(),
            (
                "lakespace_dr_d1_engine".into(),
                "lakespace_dr_d1_polaris".into()
            )
        );
        for bad in ["", "D1", "a-b", "a;b", &"x".repeat(33)] {
            assert!(targets(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn count_differences_are_named() {
        let a = BTreeMap::from([("s.a".to_owned(), 1), ("s.b".to_owned(), 2)]);
        let b = BTreeMap::from([("s.a".to_owned(), 1), ("s.c".to_owned(), 2)]);
        assert_eq!(count_diff(&a, &a), Vec::<String>::new());
        assert_eq!(count_diff(&a, &b).len(), 2);
    }
}
