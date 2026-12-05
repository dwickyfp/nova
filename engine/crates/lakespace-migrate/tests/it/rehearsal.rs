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

    // 3. Plan: orders maps exactly; customers needs the owner's decision on
    // its key, which the targets file records.
    let (plan, code) = lakespace_migrate(&["plan", "--export", path(&export)]);
    assert_eq!(code, 2, "{plan:#}");
    assert_eq!(plan["result"], "NOT_VERIFIED");
    let orders = table(&plan, "sales.orders");
    assert_eq!(orders["status"], "exact");
    let customers_plan = table(&plan, "sales.customers");
    assert_eq!(customers_plan["status"], "decision_needed");
    let decided: Vec<&str> = customers_plan["decisions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|d| d["code"].as_str().unwrap())
        .collect();
    assert_eq!(decided, ["primary_key"]);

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
            "accept": if name == "customers" { json!(["primary_key"]) } else { json!([]) },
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
    assert_eq!(
        table(&verified, "sales.customers")["accepted"],
        json!(["primary_key"])
    );
}

/// Runs the binary; its exit code and standard error.
fn lakespace_migrate_refused(args: &[&str]) -> (i32, String) {
    let out = Command::new(env!("CARGO_BIN_EXE_lakespace-migrate"))
        .args(args)
        .output()
        .unwrap();
    (
        out.status.code().unwrap(),
        String::from_utf8(out.stderr).unwrap(),
    )
}

#[test]
fn a_json_table_waits_for_variant_writes_at_every_step() {
    let dir = tempfile::tempdir().unwrap();
    let export = dir.path().join("export");
    std::fs::create_dir_all(&export).unwrap();
    let ddl = "CREATE TABLE `events` (`id` bigint(20) NOT NULL, `doc` json NULL) \
               ENGINE=OLAP DUPLICATE KEY(`id`)";
    write_export(
        &export,
        &[ExportSpec {
            table: "events",
            ddl,
            rows: 0,
            files: vec![],
        }],
    );

    // Plan: held, named, and no column list to create a table from.
    let (plan, code) = lakespace_migrate(&["plan", "--export", path(&export)]);
    assert_eq!(code, 2, "{plan:#}");
    let t = table(&plan, "sales.events");
    assert_eq!(t["status"], "decision_needed");
    assert_eq!(t["decisions"][0]["code"], "variant_write_pending");
    assert_eq!(t["decisions"][0]["column"], "doc");
    assert!(t.get("columns_sql").is_none(), "{t:#}");

    // Load and verify hold the table before they look for a target.
    let root = dir.path().canonicalize().unwrap();
    let targets = root.join("targets.json");
    let write = |accept: Value| {
        let file = json!({"local_root": root, "tables": [{
            "source": "sales.events", "table": "sales.events",
            "metadata_location": root.join("none.json"), "accept": accept,
        }]});
        std::fs::write(&targets, file.to_string()).unwrap();
    };
    write(json!([]));
    for command in ["load", "verify"] {
        let (report, code) = lakespace_migrate(&[
            command,
            "--export",
            path(&export),
            "--targets",
            path(&targets),
        ]);
        assert_eq!(code, 2, "{report:#}");
        let t = table(&report, "sales.events");
        assert_eq!(t["status"], "decision_needed", "{command}: {t:#}");
        assert_eq!(t["decisions"][0]["code"], "variant_write_pending");
    }

    // The hold cannot be accepted away.
    write(json!(["variant_write_pending"]));
    let (code, err) = lakespace_migrate_refused(&[
        "load",
        "--export",
        path(&export),
        "--targets",
        path(&targets),
    ]);
    assert_eq!(code, 1);
    assert!(err.contains("cannot be accepted"), "{err}");
}
