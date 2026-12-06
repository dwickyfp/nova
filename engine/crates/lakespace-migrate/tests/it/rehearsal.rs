//! The M6-007 runbook end to end, offline (TABLE_MIGRATION.md, "Offline
//! rehearsal"): a sample export, `plan`, `CREATE TABLE` with the plan's
//! column list through a LakeSpace session, `load` twice and `verify`, each
//! `lakespace-migrate` step through the binary as an operator runs it. The
//! warehouse is local; the session's DDL hook creates each table there with
//! the gateway's schema builder, as the gateway's own hook does in the
//! catalog.

use std::collections::BTreeMap;
use std::path::Path;
use std::process::Command;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use datafusion::arrow::array::{ArrayRef, Int64Array, StringArray};
use datafusion::arrow::datatypes::{DataType, Field, Schema};
use datafusion::arrow::record_batch::RecordBatch;
use datafusion::common::TableReference;
use iceberg::spec::FormatVersion;
use lakespace_sql::ErrorCode;
use lakespace_sql::error::{LakeSpaceError, Result};
use lakespace_sql::plan::LakeSpaceSession;
use lakespace_sql::plan::ddl::{Created, NewTable, TableChange, TableDdl};
use lakespace_sql::plan::policy::{PolicyProvider, Privilege, Securable, TablePolicy};
use serde_json::{Value, json};

use crate::support::{ExportSpec, Warehouse, write_export};
use crate::verify::{ORDERS, Side, batch, ids, table};

const CUSTOMERS: &str = "CREATE TABLE `customers` (
  `id` bigint(20) NOT NULL,
  `name` varchar(20) NULL
) ENGINE=OLAP
PRIMARY KEY(`id`)
DISTRIBUTED BY HASH(`id`) BUCKETS 2
PROPERTIES (\"replication_num\" = \"1\");";

const OWNER: &str = "sales_owner";

fn customers(ids: &[i64]) -> RecordBatch {
    let columns: Vec<ArrayRef> = vec![
        Arc::new(Int64Array::from(ids.to_vec())),
        Arc::new(StringArray::from_iter(
            ids.iter().map(|id| (id % 7 != 0).then(|| format!("c{id}"))),
        )),
    ];
    let schema = Schema::new(vec![
        Field::new("id", DataType::Int64, false),
        Field::new("name", DataType::Utf8, true),
    ]);
    RecordBatch::try_new(Arc::new(schema), columns).unwrap()
}

/// `sales_owner` may create tables in `nova.sales`; nothing else.
#[derive(Debug)]
struct Owner;

impl PolicyProvider for Owner {
    fn table_policy(&self, _: &TableReference, _: &str) -> Result<TablePolicy> {
        Ok(TablePolicy::default())
    }

    fn may_activate(&self, _: &str, _: &str) -> Result<bool> {
        Ok(false)
    }

    fn revision(&self) -> Result<String> {
        Ok("r".into())
    }

    fn may(&self, role: &str, privilege: Privilege, object: &Securable) -> Result<bool> {
        Ok(role == OWNER
            && privilege == Privilege::Create
            && *object
                == Securable::Schema {
                    database: "nova".into(),
                    schema: "sales".into(),
                })
    }
}

/// Creates each table in the local warehouse with the gateway's schema
/// builder and format 3, and keeps its metadata location and definition.
#[derive(Debug)]
struct LocalDdl {
    warehouse: Warehouse,
    created: Mutex<BTreeMap<String, (String, NewTable)>>,
}

impl std::fmt::Debug for Warehouse {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Warehouse({})", self.root.display())
    }
}

fn refused(what: &str) -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::FeatureUnsupported,
        format!("{what} in a rehearsal"),
    )
}

#[async_trait]
impl TableDdl for LocalDdl {
    async fn create_table(&self, table: &TableReference, d: &NewTable) -> Result<Created> {
        assert_eq!(table.schema(), Some("sales"), "{table}");
        if !d.partition_by.is_empty() {
            return Err(refused("PARTITION BY"));
        }
        let location = self
            .warehouse
            .empty(table.table(), &d.columns, FormatVersion::V3)
            .await;
        self.created
            .lock()
            .unwrap()
            .insert(table.table().to_owned(), (location, d.clone()));
        Ok(Created { warning: None })
    }

    async fn alter_table(&self, _: &TableReference, _: &TableChange) -> Result<()> {
        Err(refused("ALTER TABLE"))
    }

    async fn drop_table(&self, _: &TableReference, _: bool) -> Result<()> {
        Err(refused("DROP TABLE"))
    }
}

/// Runs the binary; the report it prints and its exit code.
fn lakespace_migrate(args: &[&str]) -> (Value, i32) {
    let out = Command::new(env!("CARGO_BIN_EXE_lakespace-migrate"))
        .args(args)
        .output()
        .unwrap();
    let stdout = String::from_utf8(out.stdout).unwrap();
    let report = serde_json::from_str(&stdout)
        .unwrap_or_else(|e| panic!("{e}: {stdout}{}", String::from_utf8_lossy(&out.stderr)));
    (report, out.status.code().unwrap())
}

fn path(p: &Path) -> &str {
    p.to_str().unwrap()
}

#[tokio::test]
async fn the_runbook_moves_two_tables_offline_and_verifies_them() {
    let dir = tempfile::tempdir().unwrap();
    let export = dir.path().join("export");
    let lake = dir.path().join("lake");
    std::fs::create_dir_all(&export).unwrap();
    std::fs::create_dir_all(&lake).unwrap();

    // 2. The export, as an operator writes it from StarRocks: a duplicate
    // key table in two files and a primary key table.
    write_export(
        &export,
        &[
            ExportSpec {
                table: "orders",
                ddl: ORDERS,
                rows: 25,
                files: vec![
                    vec![batch(Side::Export, &ids(0..10))],
                    vec![batch(Side::Export, &ids(10..25))],
                ],
            },
            ExportSpec {
                table: "customers",
                ddl: CUSTOMERS,
                rows: 8,
                files: vec![vec![customers(&ids(1..9))]],
            },
        ],
    );

    // 3. Plan: both map exactly; the customers key is dropped by rule and
    // noted.
    let (plan, code) = lakespace_migrate(&["plan", "--export", path(&export)]);
    assert_eq!(code, 0, "{plan:#}");
    assert_eq!(plan["result"], "EXACT");
    let orders = table(&plan, "sales.orders");
    assert_eq!(orders["status"], "exact");
    let customers_plan = table(&plan, "sales.customers");
    assert_eq!(customers_plan["status"], "exact");
    let noted: Vec<&str> = customers_plan["info"]
        .as_array()
        .unwrap()
        .iter()
        .map(|d| d["code"].as_str().unwrap())
        .collect();
    assert!(noted.contains(&"primary_key_dropped"), "{noted:?}");

    // 4. The targets, created with the plan's column lists by a LakeSpace
    // session as the role that will own them.
    let hook = Arc::new(LocalDdl {
        warehouse: Warehouse::new(&lake).await,
        created: Mutex::default(),
    });
    let mut session = LakeSpaceSession::new();
    session.set_policy_provider(Arc::new(Owner));
    session.set_role(OWNER);
    session.set_table_ddl(hook.clone());
    // Declared lengths reach CREATE TABLE as the plan wrote them.
    assert_eq!(
        orders["columns_sql"],
        "id BIGINT NOT NULL, region VARCHAR(10), amount DECIMAL(18,2), placed TIMESTAMP, tags ARRAY(VARCHAR(8))"
    );
    for (name, planned) in [("orders", orders), ("customers", customers_plan)] {
        let columns = planned["columns_sql"].as_str().unwrap();
        session
            .execute(&format!("CREATE TABLE nova.sales.{name} ({columns})"))
            .await
            .unwrap_or_else(|e| panic!("CREATE TABLE {name} ({columns}): {e}"));
    }
    let created = hook.created.lock().unwrap().clone();
    for (_, definition) in created.values() {
        assert_eq!(definition.owner_role.as_deref(), Some(OWNER));
    }

    // 5. The targets file of a local warehouse.
    let targets = dir.path().join("targets.json");
    let write_targets = |entries: Vec<Value>| {
        let file = json!({"local_root": hook.warehouse.root, "tables": entries});
        std::fs::write(&targets, file.to_string()).unwrap();
    };
    let entry = |name: &str, location: &str, extra: Value| {
        let mut e = json!({
            "source": format!("sales.{name}"),
            "table": format!("sales.{name}"),
            "metadata_location": location,
            "accept": json!([]),
        });
        if let (Some(e), Some(extra)) = (e.as_object_mut(), extra.as_object()) {
            e.extend(extra.clone());
        }
        e
    };
    write_targets(
        created
            .iter()
            .map(|(name, (location, _))| entry(name, location, json!({})))
            .collect(),
    );

    // 6. Load: both tables in one snapshot each.
    let args = ["--export", path(&export), "--targets", path(&targets)];
    let (loaded, code) = lakespace_migrate(&[&["load"][..], &args].concat());
    assert_eq!(code, 0, "{loaded:#}");
    assert_eq!(loaded["result"], "LOADED");
    let mut pinned = vec![];
    for (name, rows) in [("orders", 25), ("customers", 8)] {
        let t = table(&loaded, &format!("sales.{name}"));
        assert_eq!(t["status"], "loaded", "{t:#}");
        assert_eq!(t["export_rows"], rows);
        pinned.push((
            name,
            t["metadata_location"].as_str().unwrap().to_owned(),
            t["snapshot_id"].as_i64().unwrap(),
        ));
    }

    // A rerun of the load, with the new metadata, writes nothing.
    write_targets(
        pinned
            .iter()
            .map(|(name, location, _)| entry(name, location, json!({})))
            .collect(),
    );
    let (again, code) = lakespace_migrate(&[&["load"][..], &args].concat());
    assert_eq!(code, 0, "{again:#}");
    for (name, location, snapshot) in &pinned {
        let t = table(&again, &format!("sales.{name}"));
        assert_eq!(t["snapshot_id"], *snapshot);
        assert_eq!(t["metadata_location"], location.as_str());
        let info: Vec<&str> = t["info"]
            .as_array()
            .unwrap()
            .iter()
            .map(|i| i["code"].as_str().unwrap())
            .collect();
        assert!(info.contains(&"already_loaded"), "{t:#}");
    }

    // 7. Verify each table at the snapshot the load reported: the evidence
    // kept for cutover.
    write_targets(
        pinned
            .iter()
            .map(|(name, location, snapshot)| {
                entry(name, location, json!({"snapshot_id": snapshot}))
            })
            .collect(),
    );
    let (verified, code) = lakespace_migrate(&[&["verify"][..], &args].concat());
    assert_eq!(code, 0, "{verified:#}");
    assert_eq!(verified["result"], "VERIFIED");
    for (name, _, snapshot) in &pinned {
        let t = table(&verified, &format!("sales.{name}"));
        assert_eq!(t["status"], "verified", "{t:#}");
        assert_eq!(t["snapshot_id"], *snapshot);
        assert_eq!(t["source_rows"], t["target_rows"]);
    }
    assert!(
        table(&verified, "sales.customers")
            .get("accepted")
            .is_none(),
        "nothing was accepted"
    );
}

const EVENTS: &str = "CREATE TABLE `events` (
  `id` bigint(20) NOT NULL,
  `doc` json NULL,
  `docs` array<json> NULL
) ENGINE=OLAP
DUPLICATE KEY(`id`)
DISTRIBUTED BY HASH(`id`) BUCKETS 2
PROPERTIES (\"replication_num\" = \"1\");";

/// One `events` row: `id`, `doc` and `docs`, JSON as text.
type EventRow<'a> = (i64, Option<&'a str>, Option<Vec<&'a str>>);

/// `events` rows as StarRocks exports them: JSON as text.
fn events(rows: &[EventRow]) -> RecordBatch {
    use datafusion::arrow::array::{ListBuilder, StringBuilder};
    let mut docs = ListBuilder::new(StringBuilder::new());
    for (_, _, list) in rows {
        match list {
            Some(items) => {
                for item in items {
                    docs.values().append_value(item);
                }
                docs.append(true);
            }
            None => docs.append(false),
        }
    }
    let columns: Vec<ArrayRef> = vec![
        Arc::new(Int64Array::from_iter_values(rows.iter().map(|r| r.0))),
        Arc::new(StringArray::from_iter(rows.iter().map(|r| r.1))),
        Arc::new(docs.finish()),
    ];
    let schema = Schema::new(vec![
        Field::new("id", DataType::Int64, false),
        Field::new("doc", DataType::Utf8, true),
        Field::new(
            "docs",
            DataType::List(Arc::new(Field::new("item", DataType::Utf8, true))),
            true,
        ),
    ]);
    RecordBatch::try_new(Arc::new(schema), columns).unwrap()
}

/// W5 R16: a `JSON` table moves as `VARIANT` through the whole runbook:
/// `plan` maps it exactly, `load` writes each document as a variant and
/// `verify` finds the same row count and value checksum in the target. An
/// export whose document would not convert exactly is refused, column
/// named, value never quoted.
#[tokio::test]
async fn a_json_table_moves_as_variant_and_is_verified() {
    let dir = tempfile::tempdir().unwrap();
    let export = dir.path().join("export");
    let lake = dir.path().join("lake");
    std::fs::create_dir_all(&export).unwrap();
    std::fs::create_dir_all(&lake).unwrap();
    let rows = [
        (
            1,
            Some(r#"{"user":"a","tags":["x","y"],"n":1.5,"ok":true}"#),
            Some(vec!["1", r#"{"k":null}"#]),
        ),
        (2, Some("null"), None),
        (3, None, Some(vec![])),
        (
            4,
            Some(r#"[1,-2,3.25,"s",{"deep":{"er":[false]}}]"#),
            Some(vec![r#""text""#]),
        ),
        (5, Some("9223372036854775807"), Some(vec!["0.1", "1e300"])),
    ];
    write_export(
        &export,
        &[ExportSpec {
            table: "events",
            ddl: EVENTS,
            rows: 5,
            files: vec![vec![events(&rows[..2])], vec![events(&rows[2..])]],
        }],
    );

    // Plan: exact, with a note per JSON column.
    let (plan, code) = lakespace_migrate(&["plan", "--export", path(&export)]);
    assert_eq!(code, 0, "{plan:#}");
    let t = table(&plan, "sales.events");
    assert_eq!(t["status"], "exact", "{t:#}");
    assert_eq!(
        t["columns_sql"],
        "id BIGINT NOT NULL, doc VARIANT, docs ARRAY(VARIANT)"
    );
    let noted: Vec<&str> = t["info"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|i| i["code"] == "json_as_variant")
        .map(|i| i["column"].as_str().unwrap())
        .collect();
    assert_eq!(noted, ["doc", "docs"]);

    // CREATE TABLE with the plan's column list.
    let hook = Arc::new(LocalDdl {
        warehouse: Warehouse::new(&lake).await,
        created: Mutex::default(),
    });
    let mut session = LakeSpaceSession::new();
    session.set_policy_provider(Arc::new(Owner));
    session.set_role(OWNER);
    session.set_table_ddl(hook.clone());
    let columns = t["columns_sql"].as_str().unwrap();
    session
        .execute(&format!("CREATE TABLE nova.sales.events ({columns})"))
        .await
        .unwrap_or_else(|e| panic!("CREATE TABLE events ({columns}): {e}"));
    let location = hook.created.lock().unwrap()["events"].0.clone();

    let targets = dir.path().join("targets.json");
    let write_targets = |location: &str, extra: Value| {
        let mut entry = json!({
            "source": "sales.events", "table": "sales.events",
            "metadata_location": location, "accept": json!([]),
        });
        if let (Some(e), Some(extra)) = (entry.as_object_mut(), extra.as_object()) {
            e.extend(extra.clone());
        }
        let file = json!({"local_root": hook.warehouse.root, "tables": [entry]});
        std::fs::write(&targets, file.to_string()).unwrap();
    };
    write_targets(&location, json!({}));
    let args = ["--export", path(&export), "--targets", path(&targets)];

    // Load: one snapshot of five rows.
    let (loaded, code) = lakespace_migrate(&[&["load"][..], &args].concat());
    assert_eq!(code, 0, "{loaded:#}");
    let t = table(&loaded, "sales.events");
    assert_eq!(t["status"], "loaded", "{t:#}");
    assert_eq!(t["export_rows"], 5);
    let snapshot = t["snapshot_id"].as_i64().unwrap();
    let loaded_at = t["metadata_location"].as_str().unwrap().to_owned();
    let digest = t["content_digest"].as_str().unwrap().to_owned();

    // Verify at that snapshot: equal row count and value checksum.
    write_targets(&loaded_at, json!({"snapshot_id": snapshot}));
    let (verified, code) = lakespace_migrate(&[&["verify"][..], &args].concat());
    assert_eq!(code, 0, "{verified:#}");
    assert_eq!(verified["result"], "VERIFIED");
    let t = table(&verified, "sales.events");
    assert_eq!(t["status"], "verified", "{t:#}");
    assert_eq!(
        (t["source_rows"].clone(), t["target_rows"].clone()),
        (json!(5), json!(5))
    );
    assert_eq!(t["content_digest"], digest.as_str());

    // A document with a number a double does not keep, or a repeated key,
    // is refused at load and at verify; the report names the column only.
    for bad in [r#"{"n":3.141592653589793238}"#, r#"{"a":1,"a":2}"#] {
        let other = dir.path().join(format!("export-{}", bad.len()));
        std::fs::create_dir_all(&other).unwrap();
        write_export(
            &other,
            &[ExportSpec {
                table: "events",
                ddl: EVENTS,
                rows: 1,
                files: vec![vec![events(&[(9, Some(bad), None)])]],
            }],
        );
        write_targets(&location, json!({}));
        for command in ["load", "verify"] {
            let (report, code) = lakespace_migrate(&[
                command,
                "--export",
                path(&other),
                "--targets",
                path(&targets),
            ]);
            assert_eq!(code, 2, "{command}: {report:#}");
            let t = table(&report, "sales.events");
            assert_eq!(t["status"], "mismatch", "{command}: {t:#}");
            assert_eq!(t["mismatches"][0]["code"], "inexact_value", "{t:#}");
            assert_eq!(t["mismatches"][0]["column"], "doc");
            assert!(!report.to_string().contains("3.14159"), "{report:#}");
        }
    }
}
