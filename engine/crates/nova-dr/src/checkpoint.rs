//! A quiesced checkpoint (NOVA_RECOVERY_PROTOCOL §3; DR-002).

use std::collections::BTreeMap;
use std::path::Path;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use iceberg::Catalog;
use serde_json::{Value, json};

use crate::inventory;
use crate::stack::{POLARIS_DB, Stack};
use crate::{Result, fail, sha256, sha256_file};

/// The manifest's format.
pub const FORMAT: &str = "nova-dr-checkpoint/2";
pub const MANIFEST: &str = "manifest.json";
pub const MANIFEST_DIGEST: &str = "manifest.sha256";
pub(crate) const ENGINE_DUMP: &str = "engine.dump";
pub(crate) const CATALOG_DUMP: &str = "polaris.dump";
pub(crate) const INVENTORY: &str = "inventory.tsv";

/// Which tables a drill covers: those under `namespaces` and the named
/// `tables` (`namespace.name`); every table when both are empty. The
/// databases are always dumped whole.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Scope {
    pub namespaces: Vec<String>,
    pub tables: Vec<String>,
}

impl Scope {
    pub fn contains(&self, table: &str) -> bool {
        (self.namespaces.is_empty() && self.tables.is_empty())
            || self.tables.iter().any(|t| t == table)
            || self.namespaces.iter().any(|n| {
                table
                    .strip_prefix(n.as_str())
                    .is_some_and(|r| r.starts_with('.'))
            })
    }

    pub(crate) fn to_json(&self) -> Value {
        json!({"namespaces": self.namespaces, "tables": self.tables})
    }

    pub(crate) fn from_json(v: &Value) -> Scope {
        let list = |k: &str| -> Vec<String> {
            v[k].as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|s| s.as_str().map(str::to_owned))
                        .collect()
                })
                .unwrap_or_default()
        };
        Scope {
            namespaces: list("namespaces"),
            tables: list("tables"),
        }
    }
}

/// Reads rows as text, NULL as the empty string: from a live database over
/// TCP, or from a scratch database inside the container.
pub(crate) enum Reader<'a> {
    Tcp(&'a tokio_postgres::Client),
    Container(&'a Stack, &'a str),
}

impl Reader<'_> {
    pub(crate) async fn rows(&self, sql: &str) -> Result<Vec<Vec<String>>> {
        match self {
            Reader::Container(stack, db) => stack.psql(db, sql).await,
            Reader::Tcp(c) => {
                let messages = c.simple_query(sql).await.map_err(|e| {
                    fail(format!(
                        "a read failed: {}",
                        e.as_db_error().map_or("connection", |d| d.message())
                    ))
                })?;
                Ok(messages
                    .into_iter()
                    .filter_map(|m| match m {
                        tokio_postgres::SimpleQueryMessage::Row(r) => Some(
                            (0..r.len())
                                .map(|i| r.get(i).unwrap_or_default().to_owned())
                                .collect(),
                        ),
                        _ => None,
                    })
                    .collect())
            }
        }
    }
}

/// Row counts of every table outside the system schemas.
pub(crate) async fn row_counts(r: &Reader<'_>) -> Result<BTreeMap<String, i64>> {
    let tables = r
        .rows(
            "SELECT table_schema, table_name FROM information_schema.tables
             WHERE table_type = 'BASE TABLE'
               AND table_schema NOT IN ('pg_catalog', 'information_schema')
             ORDER BY 1, 2",
        )
        .await?;
    if tables.is_empty() {
        return Ok(BTreeMap::new());
    }
    let sql = tables
        .iter()
        .map(|t| {
            let (s, n) = (t[0].replace('"', "\"\""), t[1].replace('"', "\"\""));
            format!(
                "SELECT '{}', count(*) FROM \"{s}\".\"{n}\"",
                format!("{}.{}", t[0], t[1]).replace('\'', "''")
            )
        })
        .collect::<Vec<_>>()
        .join(" UNION ALL ");
    r.rows(&sql)
        .await?
        .into_iter()
        .map(|row| {
            let n = row[1]
                .parse()
                .map_err(|_| fail("a row count is not a number"))?;
            Ok((row[0].clone(), n))
        })
        .collect()
}

/// The engine database's recovery-relevant state.
#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct EngineState {
    pub(crate) live_instances: i64,
    /// (job ID, table) of leased maintenance jobs.
    pub(crate) leased: Vec<(String, String)>,
    /// (transaction ID, table, state) of unfinished write intents.
    pub(crate) unresolved: Vec<(String, String, String)>,
    pub(crate) counts: BTreeMap<String, i64>,
    /// (stream ID, source table UUID, offset snapshot ID).
    pub(crate) streams: Vec<(String, String, Option<i64>)>,
}

pub(crate) async fn migrations(reader: &Reader<'_>) -> Result<Vec<String>> {
    Ok(reader
        .rows("SELECT name FROM nova_engine.schema_migrations ORDER BY name")
        .await?
        .into_iter()
        .map(|mut row| row.remove(0))
        .collect())
}

pub(crate) async fn engine_state(r: &Reader<'_>, scope: &Scope) -> Result<EngineState> {
    let one = |rows: Vec<Vec<String>>| -> Vec<String> {
        rows.into_iter().map(|mut r| r.remove(0)).collect()
    };
    let live_instances = one(r
        .rows(
            "SELECT count(*) FROM nova_engine.gateway_instances
             WHERE state IN ('running', 'draining')",
        )
        .await?)
    .first()
    .and_then(|n| n.parse().ok())
    .unwrap_or_default();
    let leased = r
        .rows(
            "SELECT job_id, table_name FROM nova_engine.maintenance_jobs
             WHERE state = 'LEASED' ORDER BY 1",
        )
        .await?
        .into_iter()
        .filter(|row| scope.contains(&row[1]))
        .map(|row| (row[0].clone(), row[1].clone()))
        .collect();
    let unresolved = r
        .rows(
            "SELECT txn_id, table_name, state FROM nova_engine.write_intents
             WHERE state NOT IN ('DONE', 'ABORTED') ORDER BY 1",
        )
        .await?
        .into_iter()
        .filter(|row| scope.contains(&row[1]))
        .map(|row| (row[0].clone(), row[1].clone(), row[2].clone()))
        .collect();
    let streams = r
        .rows(
            "SELECT stream_id::text, source_table_uuid::text, offset_snapshot_id::text
             FROM nova_engine.engine_streams ORDER BY 1",
        )
        .await?
        .into_iter()
        .map(|row| (row[0].clone(), row[1].clone(), row[2].parse().ok()))
        .collect();
    Ok(EngineState {
        live_instances,
        leased,
        unresolved,
        counts: row_counts(r).await?,
        streams,
    })
}

/// The catalog database's state: row counts and each table's current
/// metadata file, by `namespace.name`.
#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct CatalogState {
    pub(crate) counts: BTreeMap<String, i64>,
    pub(crate) tables: BTreeMap<String, String>,
}

/// Catalog names are plain: they are written into SQL.
fn plain(name: &str) -> Result<&str> {
    if !name.is_empty()
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        Ok(name)
    } else {
        Err(fail("the catalog name is not plain"))
    }
}

pub(crate) async fn catalog_state(r: &Reader<'_>, warehouse: &str) -> Result<CatalogState> {
    let warehouse = plain(warehouse)?;
    // Polaris entity types: 4 catalog, 6 namespace, 7 table.
    let rows = r
        .rows(&format!(
            "SELECT e.id::text, e.parent_id::text, e.type_code::text, e.name,
                    e.internal_properties ->> 'metadata-location'
             FROM polaris_schema.entities e
             WHERE e.type_code IN (6, 7)
               AND e.catalog_id = (SELECT id FROM polaris_schema.entities
                                   WHERE type_code = 4 AND name = '{warehouse}')"
        ))
        .await?;
    let by_id: BTreeMap<&str, &Vec<String>> = rows.iter().map(|r| (r[0].as_str(), r)).collect();
    let mut tables = BTreeMap::new();
    for row in rows.iter().filter(|r| r[2] == "7") {
        let mut path = vec![row[3].as_str()];
        let mut parent = row[1].as_str();
        while let Some(ns) = by_id.get(parent).filter(|r| r[2] == "6") {
            path.push(ns[3].as_str());
            parent = ns[1].as_str();
            if path.len() > 64 {
                return Err(fail("the catalog's namespaces form a loop"));
            }
        }
        path.reverse();
        tables.insert(path.join("."), row[4].clone());
    }
    Ok(CatalogState {
        counts: row_counts(r).await?,
        tables,
    })
}

/// Streams whose source is one of `tables` (by UUID → retained snapshot
/// IDs), with `ok` or `ahead` (the offset is not a retained snapshot of
/// its source).
pub(crate) fn stream_findings(
    streams: &[(String, String, Option<i64>)],
    tables: &BTreeMap<String, Vec<i64>>,
) -> Vec<Value> {
    streams
        .iter()
        .filter_map(|(id, source, offset)| {
            let snapshots = tables.get(source)?;
            let ok = offset.is_none_or(|o| snapshots.contains(&o));
            Some(json!({
                "stream_id": id,
                "source_table_uuid": source,
                "offset_snapshot_id": offset,
                "status": if ok { "ok" } else { "ahead" },
            }))
        })
        .collect()
}

pub(crate) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or_default()
}

/// Opens a read-only repeatable-read transaction and exports its snapshot.
async fn exported(c: &tokio_postgres::Client) -> Result<String> {
    c.batch_execute("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
        .await
        .map_err(|_| fail("a snapshot transaction could not start"))?;
    let rows = Reader::Tcp(c).rows("SELECT pg_export_snapshot()").await?;
    rows.first()
        .map(|r| r[0].clone())
        .ok_or_else(|| fail("no snapshot was exported"))
}

/// Takes a checkpoint of `scope` into `out` (a new or empty directory) and
/// returns its manifest. Refuses while a gateway instance is live or a
/// maintenance job in scope holds a lease.
pub async fn checkpoint(stack: &Stack, scope: &Scope, out: &Path) -> Result<Value> {
    let started = Instant::now();
    if out.exists()
        && std::fs::read_dir(out)
            .map_err(|e| fail(format!("{}: {e}", out.display())))?
            .next()
            .is_some()
    {
        return Err(fail(format!("{} is not empty", out.display())));
    }
    tokio::fs::create_dir_all(out)
        .await
        .map_err(|e| fail(format!("{}: {e}", out.display())))?;
    let warehouse = stack.warehouse()?;

    // One snapshot per database: the gates, counts and locations read here
    // are exactly what the dumps hold.
    let engine = stack.engine_owner().await?;
    let polaris = stack.polaris_owner().await?;
    let recovery_point_ms = now_ms();
    let engine_snapshot = exported(&engine).await?;
    let catalog_snapshot = exported(&polaris).await?;
    let reader = Reader::Tcp(&engine);
    let applied = migrations(&reader).await?;
    let unknown = nova_gateway::schema_version::unknown(&applied);
    if !unknown.is_empty() {
        return Err(fail(nova_gateway::schema_version::refusal(&unknown)));
    }
    let state = engine_state(&reader, scope).await?;
    if state.live_instances > 0 {
        return Err(fail(format!(
            "not quiesced: {} gateway instance(s) are live; stop them first",
            state.live_instances
        )));
    }
    if !state.leased.is_empty() {
        let jobs: Vec<&str> = state.leased.iter().map(|(j, _)| j.as_str()).collect();
        return Err(fail(format!(
            "not quiesced: maintenance jobs in scope hold leases: {}",
            jobs.join(", ")
        )));
    }
    let catalog_db = catalog_state(&Reader::Tcp(&polaris), &warehouse).await?;
    let engine_dump = out.join(ENGINE_DUMP);
    let catalog_dump = out.join(CATALOG_DUMP);
    stack
        .dump(&stack.engine_db(), &engine_snapshot, &engine_dump)
        .await?;
    stack
        .dump(POLARIS_DB, &catalog_snapshot, &catalog_dump)
        .await?;
    for c in [&engine, &polaris] {
        let _ = c.batch_execute("COMMIT").await;
    }
    let engine_entries = stack.dump_entries(&engine_dump).await?;
    let catalog_entries = stack.dump_entries(&catalog_dump).await?;
    if engine_entries == 0 || catalog_entries == 0 {
        return Err(fail("a dump lists no entries"));
    }

    // The scoped tables as of the snapshot, walked from that metadata.
    let catalog = nova_iceberg::catalog::connect_vending(&stack.catalog()?)
        .await
        .map_err(|_| fail("the catalog reader could not connect"))?;
    let mut tables = Vec::new();
    let mut lines = Vec::new();
    let mut by_uuid = BTreeMap::new();
    let mut reasons = Vec::new();
    for (name, location) in catalog_db.tables.iter().filter(|(n, _)| scope.contains(n)) {
        match inventory::walk(catalog.as_ref() as &dyn Catalog, name, location).await {
            Ok((files, io)) => {
                let checked = inventory::check(&io, &files.files, &files.history).await;
                if !checked.missing.is_empty() || !checked.wrong_size.is_empty() {
                    reasons.push(format!(
                        "{name}: {} file(s) missing, {} of the wrong size",
                        checked.missing.len(),
                        checked.wrong_size.len()
                    ));
                }
                lines.extend(files.lines(&checked));
                by_uuid.insert(files.uuid.clone(), files.snapshot_ids.clone());
                tables.push(files.summary(&checked));
            }
            Err(e) => {
                reasons.push(e.0.clone());
                tables.push(json!({"name": name, "metadata_location": location, "error": e.0}));
            }
        }
    }
    let inventory_text = lines.join("\n");
    tokio::fs::write(out.join(INVENTORY), &inventory_text)
        .await
        .map_err(|e| fail(format!("{INVENTORY}: {e}")))?;
    let streams = stream_findings(&state.streams, &by_uuid);
    for s in streams.iter().filter(|s| s["status"] == "ahead") {
        reasons.push(format!(
            "stream {} is ahead of its source table",
            s["stream_id"].as_str().unwrap_or_default()
        ));
    }
    let broken = !reasons.is_empty();
    for (txn, table, st) in &state.unresolved {
        reasons.push(format!("write {txn} on {table} is {st}"));
    }
    let status = if broken {
        "BROKEN"
    } else if !state.unresolved.is_empty() {
        "UNRESOLVED"
    } else {
        "VERIFIED"
    };
    let size = |p: &Path| std::fs::metadata(p).map(|m| m.len()).unwrap_or_default();
    let manifest = json!({
        "format": FORMAT,
        "checkpoint_id": uuid::Uuid::now_v7().to_string(),
        "created_at_ms": now_ms(),
        "recovery_point_ms": recovery_point_ms,
        "keys": stack.key_inventory(),
        "mode": "quiesced",
        "tool_version": env!("CARGO_PKG_VERSION"),
        "scope": scope.to_json(),
        "status": status,
        "reasons": reasons,
        "gates": {"live_gateway_instances": 0, "leased_maintenance_jobs": 0},
        "engine_db": {
            "name": stack.engine_db(),
            "dump": ENGINE_DUMP,
            "sha256": sha256_file(&engine_dump).await?,
            "bytes": size(&engine_dump),
            "entries": engine_entries,
            "schema_migrations": applied,
            "row_counts": state.counts,
        },
        "catalog_db": {
            "name": POLARIS_DB,
            "dump": CATALOG_DUMP,
            "sha256": sha256_file(&catalog_dump).await?,
            "bytes": size(&catalog_dump),
            "entries": catalog_entries,
            "row_counts": catalog_db.counts,
        },
        "catalog": {
            "warehouse": warehouse,
            "tables": tables,
            "inventory": INVENTORY,
            "inventory_sha256": sha256(inventory_text.as_bytes()),
            "files": lines.len(),
        },
        "unresolved_operations": state.unresolved.iter().map(|(t, n, s)| {
            json!({"txn_id": t, "table": n, "state": s})
        }).collect::<Vec<_>>(),
        "streams": streams,
        "elapsed_ms": started.elapsed().as_millis() as u64,
    });
    let text = serde_json::to_string_pretty(&manifest).map_err(|e| fail(e.to_string()))?;
    tokio::fs::write(out.join(MANIFEST), &text)
        .await
        .map_err(|e| fail(format!("{MANIFEST}: {e}")))?;
    tokio::fs::write(out.join(MANIFEST_DIGEST), sha256(text.as_bytes()))
        .await
        .map_err(|e| fail(format!("{MANIFEST_DIGEST}: {e}")))?;
    Ok(manifest)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_scope_names_namespaces_and_tables() {
        let all = Scope::default();
        assert!(all.contains("a.b"));
        let s = Scope {
            namespaces: vec!["sales".into()],
            tables: vec!["writes.t1".into()],
        };
        assert!(s.contains("sales.orders"));
        assert!(s.contains("sales.q1.orders"));
        assert!(s.contains("writes.t1"));
        assert!(!s.contains("salesx.orders"));
        assert!(!s.contains("writes.t2"));
        assert_eq!(Scope::from_json(&s.to_json()), s);
    }

    #[test]
    fn a_stream_ahead_of_its_source_is_found() {
        let tables = BTreeMap::from([("u1".to_owned(), vec![1, 2])]);
        let streams = vec![
            ("s1".into(), "u1".into(), Some(2)),
            ("s2".into(), "u1".into(), Some(9)),
            ("s3".into(), "u1".into(), None),
            ("s4".into(), "other".into(), Some(9)),
        ];
        let got: Vec<_> = stream_findings(&streams, &tables)
            .iter()
            .map(|s| {
                (
                    s["stream_id"].as_str().unwrap().to_owned(),
                    s["status"].as_str().unwrap().to_owned(),
                )
            })
            .collect();
        assert_eq!(
            got,
            [
                ("s1".into(), "ok".into()),
                ("s2".into(), "ahead".into()),
                ("s3".into(), "ok".into())
            ]
        );
    }

    #[test]
    fn catalog_names_written_into_sql_are_plain() {
        assert!(plain("nova_lake-1").is_ok());
        assert!(plain("x'; drop").is_err());
        assert!(plain("").is_err());
    }
}
