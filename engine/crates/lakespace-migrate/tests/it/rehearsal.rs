//! The M6-007 runbook end to end, offline (TABLE_MIGRATION.md, "Offline
//! rehearsal"): a sample export, `plan`, `CREATE TABLE` with the plan's
//! column list through a LakeSpace session, `load` twice (a pipe-fed table
//! with the files its pipe already loaded) and `verify`, then the views
//! (`plan-views`, created through the session, read back) and the task
//! bodies (`plan-tasks`, `CREATE TASK` through the session). Each
//! `lakespace-migrate` step runs through the binary as an operator runs it.
//! The warehouse is local; the session's DDL hook creates each table there
//! with the gateway's schema builder, as the gateway's own hook does in the
//! catalog, and the session reads the loaded tables with the gateway's
//! Iceberg provider at the verified snapshots.

use std::collections::BTreeMap;
use std::path::Path;
use std::process::Command;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use datafusion::arrow::array::{ArrayRef, Int64Array, StringArray};
use datafusion::arrow::datatypes::{DataType, Field, Schema};
use datafusion::arrow::record_batch::RecordBatch;
use datafusion::arrow::util::display::{ArrayFormatter, FormatOptions};
use datafusion::catalog::MemorySchemaProvider;
use datafusion::common::TableReference;
use datafusion::execution::SessionStateBuilder;
use iceberg::spec::FormatVersion;
use lakespace_iceberg::planner::BindOptions;
use lakespace_iceberg::{LakeSpaceIcebergTableProvider, StorageProfile, StorageProfiles};
use lakespace_migrate::views::apply::{Outcome, Session};
use lakespace_sql::ErrorCode;
use lakespace_sql::error::{LakeSpaceError, Result};
use lakespace_sql::plan::LakeSpaceSession;
use lakespace_sql::plan::ddl::{Created, NewTable, TableChange, TableDdl};
use lakespace_sql::plan::policy::{PolicyProvider, Privilege, Securable, TablePolicy};
use lakespace_sql::plan::tasks::NewTask;
use lakespace_sql::plan::views::{NewView, ViewDefinition};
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
/// The signed-in user who creates the objects as `OWNER`.
const OWNER_USER: &str = "ana";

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

/// `sales_owner` may create tables, views and tasks in `lakespace.sales`;
/// nothing else.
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
            && matches!(privilege, Privilege::Create | Privilege::CreateTask)
            && *object
                == Securable::Schema {
                    database: "lakespace".into(),
                    schema: "sales".into(),
                })
    }
}

/// Creates each table in the local warehouse with the gateway's schema
/// builder and format 3, and keeps its metadata location and definition.
/// Views and tasks are recorded as the gateway's catalog records them:
/// bound to object IDs.
#[derive(Debug)]
struct LocalDdl {
    warehouse: Warehouse,
    created: Mutex<BTreeMap<String, (String, NewTable)>>,
    views: Mutex<BTreeMap<String, (String, NewView)>>,
    tasks: Mutex<BTreeMap<String, NewTask>>,
}

impl LocalDdl {
    async fn new(lake: &Path) -> Arc<LocalDdl> {
        Arc::new(LocalDdl {
            warehouse: Warehouse::new(lake).await,
            created: Mutex::default(),
            views: Mutex::default(),
            tasks: Mutex::default(),
        })
    }

    /// The object ID of a table or view, by full name.
    fn id_of(&self, name: &TableReference) -> Option<String> {
        if name.catalog() == Some("lakespace")
            && name.schema() == Some("sales")
            && self.created.lock().unwrap().contains_key(name.table())
        {
            return Some(format!("table-{}", name.table()));
        }
        self.views
            .lock()
            .unwrap()
            .get(&name.to_string())
            .map(|(id, _)| id.clone())
    }

    /// The full name of the object with ID `id`.
    fn name_of(&self, id: &str) -> Option<TableReference> {
        if let Some(t) = id.strip_prefix("table-") {
            return Some(TableReference::full("lakespace", "sales", t.to_owned()));
        }
        self.views
            .lock()
            .unwrap()
            .iter()
            .find(|(_, (v, _))| v == id)
            .map(|(n, _)| {
                let parts: Vec<&str> = n.split('.').collect();
                TableReference::full(
                    parts[0].to_owned(),
                    parts[1].to_owned(),
                    parts[2].to_owned(),
                )
            })
    }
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

    async fn object_ids(&self, objects: &[TableReference]) -> Result<Vec<String>> {
        objects
            .iter()
            .map(|o| {
                self.id_of(o)
                    .ok_or_else(|| LakeSpaceError::new(ErrorCode::ObjectNotFound, o.to_string()))
            })
            .collect()
    }

    async fn create_view(&self, view: &TableReference, new: &NewView) -> Result<()> {
        if self.id_of(view).is_some() {
            return Err(LakeSpaceError::new(
                ErrorCode::ObjectExists,
                format!("{view} exists"),
            ));
        }
        let mut views = self.views.lock().unwrap();
        let id = format!("view-{}", views.len() + 1);
        views.insert(view.to_string(), (id, new.clone()));
        Ok(())
    }

    async fn view(&self, name: &TableReference) -> Result<Option<ViewDefinition>> {
        let Some((id, new)) = self.views.lock().unwrap().get(&name.to_string()).cloned() else {
            return Ok(None);
        };
        let sources = new
            .sources
            .iter()
            .filter_map(|s| Some((s.clone(), self.name_of(s)?)))
            .collect();
        Ok(Some(ViewDefinition {
            id,
            definition: new.definition,
            columns: new.columns,
            sources,
            invalid_reason: None,
        }))
    }

    async fn create_task(
        &self,
        task: &TableReference,
        new: &NewTask,
        replace: Option<&str>,
    ) -> Result<()> {
        assert!(replace.is_none(), "{task}");
        let mut tasks = self.tasks.lock().unwrap();
        if tasks.contains_key(&task.to_string()) {
            return Err(LakeSpaceError::new(
                ErrorCode::ObjectExists,
                format!("{task} exists"),
            ));
        }
        tasks.insert(task.to_string(), new.clone());
        Ok(())
    }
}

/// `apply-views` through the session, with the gateway's outcomes: a name
/// taken is `exists`, any other refusal `failed`.
struct Owned<'a>(&'a mut LakeSpaceSession);

#[async_trait]
impl Session for Owned<'_> {
    async fn execute(&mut self, sql: &str) -> Outcome {
        match self.0.execute(sql).await {
            Ok(_) => Outcome::Done,
            Err(e) if e.code == ErrorCode::ObjectExists => Outcome::Exists,
            Err(e) => Outcome::Refused(e.to_string()),
        }
    }
}

/// A session as `OWNER`, signed in as `OWNER_USER`, creating through `hook`.
fn owner_session(hook: &Arc<LocalDdl>) -> LakeSpaceSession {
    let mut session = LakeSpaceSession::new();
    session.set_policy_provider(Arc::new(Owner));
    session.set_user(OWNER_USER);
    session.set_role(OWNER);
    session.set_table_ddl(hook.clone());
    session
}

/// Makes the loaded tables readable in `session` as `lakespace.sales.<name>`,
/// each through the gateway's Iceberg provider at its verified snapshot.
async fn read_loaded(session: &mut LakeSpaceSession, root: &Path, pinned: &[(&str, String, i64)]) {
    let profiles = Arc::new(
        StorageProfiles::new().with_profile("rehearsal", StorageProfile::local_fs(root.to_owned())),
    );
    let extension = profiles.clone();
    session
        .with_state(move |state| {
            let config = state.config().clone().with_extension(extension);
            Ok(SessionStateBuilder::new_from_existing(state)
                .with_config(config)
                .build())
        })
        .unwrap();
    let ctx = session.context().clone();
    ctx.catalog("lakespace")
        .unwrap()
        .register_schema("sales", Arc::new(MemorySchemaProvider::new()))
        .unwrap();
    for (name, location, snapshot) in pinned {
        let options = BindOptions {
            snapshot_id: Some(*snapshot),
            ..Default::default()
        };
        let provider = LakeSpaceIcebergTableProvider::bind(
            &profiles,
            "rehearsal",
            &format!("sales.{name}"),
            location,
            &options,
        )
        .await
        .unwrap();
        ctx.register_table(
            TableReference::full("lakespace", "sales", (*name).to_owned()),
            Arc::new(provider),
        )
        .unwrap();
    }
}

/// The rows of `sql`, each `|`-joined.
async fn rows(session: &mut LakeSpaceSession, sql: &str) -> Vec<String> {
    let batches = session
        .execute(sql)
        .await
        .unwrap_or_else(|e| panic!("{sql}: {e}"));
    let options = FormatOptions::default().with_null("NULL");
    let mut out = vec![];
    for b in &batches {
        let fmts: Vec<_> = b
            .columns()
            .iter()
            .map(|c| ArrayFormatter::try_new(c.as_ref(), &options).unwrap())
            .collect();
        for r in 0..b.num_rows() {
            out.push(
                fmts.iter()
                    .map(|f| f.value(r).to_string())
                    .collect::<Vec<_>>()
                    .join("|"),
            );
        }
    }
    out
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

/// Planning views and tasks in the session needs more stack than a test
/// thread has, as in the SQL frontend's own tests.
#[test]
fn the_runbook_moves_two_tables_offline_and_verifies_them() {
    std::thread::Builder::new()
        .stack_size(32 << 20)
        .spawn(|| {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(runbook());
        })
        .unwrap()
        .join()
        .unwrap();
}

async fn runbook() {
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
    let hook = LocalDdl::new(&lake).await;
    let mut session = owner_session(&hook);
    // Declared lengths reach CREATE TABLE as the plan wrote them.
    assert_eq!(
        orders["columns_sql"],
        "id BIGINT NOT NULL, region VARCHAR(10), amount DECIMAL(18,2), placed TIMESTAMP, tags ARRAY(VARCHAR(8))"
    );
    for (name, planned) in [("orders", orders), ("customers", customers_plan)] {
        let columns = planned["columns_sql"].as_str().unwrap();
        session
            .execute(&format!("CREATE TABLE lakespace.sales.{name} ({columns})"))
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
        // An app pipe fills orders: the files it already loaded are kept
        // with the import, so the gateway pipe never loads them again.
        if name == "orders" {
            e["loaded_files"] = json!([pipe_file()]);
        }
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
        assert_eq!(
            codes(t, "info").contains(&"loaded_files"),
            name == "orders",
            "{t:#}"
        );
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
        assert!(codes(t, "info").contains(&"already_loaded"), "{t:#}");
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

    // 8. Views, after their tables: `plan-views` translates them, and the
    // owner creates them through the session in dependency order. The
    // session binds each statement to the loaded tables, read with the
    // gateway's Iceberg provider at the verified snapshots.
    write_views(&export);
    let names = dir.path().join("names.json");
    std::fs::write(
        &names,
        json!({"databases": {"sales": "lakespace.sales"}}).to_string(),
    )
    .unwrap();
    let (views, code) = lakespace_migrate(&[
        "plan-views",
        "--export",
        path(&export),
        "--names",
        path(&names),
    ]);
    assert_eq!(code, 0, "{views:#}");
    assert_eq!(views["counts"], json!({"translated": 3}), "{views:#}");
    read_loaded(&mut session, &hook.warehouse.root, &pinned).await;
    let opened = lakespace_migrate::export::Export::open(&export).unwrap();
    let names = lakespace_migrate::views::read_names(&names).unwrap();
    for want in ["created", "exists"] {
        // A rerun creates nothing twice.
        let (applied, ok) =
            lakespace_migrate::views::apply::apply(&opened, &names, &mut Owned(&mut session))
                .await
                .unwrap();
        assert!(ok, "{applied:#}");
        assert_eq!(applied["counts"], json!({want: 3}), "{applied:#}");
    }
    for (_, new) in hook.views.lock().unwrap().values() {
        assert_eq!(new.owner_role.as_deref(), Some(OWNER));
    }
    // The canaries of step 8: each view returns the rows the source gave.
    assert_eq!(
        rows(
            &mut session,
            "SELECT id FROM lakespace.sales.big_orders ORDER BY id"
        )
        .await,
        ["20", "21", "22", "23", "24"]
    );
    assert_eq!(
        rows(
            &mut session,
            "SELECT n FROM lakespace.sales.big_order_count"
        )
        .await,
        ["5"]
    );
    assert_eq!(
        rows(
            &mut session,
            "SELECT name FROM lakespace.sales.customer_names WHERE name = 'n/a'"
        )
        .await,
        ["n/a"]
    );

    // 9. Task bodies: `plan-tasks` translates the app's SQL task (an
    // `INSERT ... SELECT`, the DML a task body serves), and the owner
    // creates it through the session, which binds every name in the
    // body to the loaded table's object ID.
    let tasks = dir.path().join("tasks.json");
    std::fs::write(
        &tasks,
        json!({
            "format": "lakespace-app-tasks/1",
            "tasks": [{
                "id": "41", "database": "sales", "name": "copy_refunds",
                "statements": ["INSERT INTO orders SELECT * FROM orders WHERE ifnull(amount, 0) < 0"],
            }],
        })
        .to_string(),
    )
    .unwrap();
    let names = dir.path().join("names.json");
    let (planned, code) = lakespace_migrate(&[
        "plan-tasks",
        "--tasks",
        path(&tasks),
        "--names",
        path(&names),
    ]);
    assert_eq!(code, 0, "{planned:#}");
    assert_eq!(planned["result"], "TRANSLATED");
    let task = &planned["tasks"][0];
    assert_eq!(task["target"], "lakespace.sales.copy_refunds", "{task:#}");
    let body = task["statements"][0].as_str().unwrap();
    assert!(!body.to_lowercase().contains("ifnull"), "{body}");
    session
        .execute(&format!(
            "CREATE TASK lakespace.sales.copy_refunds SCHEDULE = EVERY 1 DAY AS {body}"
        ))
        .await
        .unwrap_or_else(|e| panic!("CREATE TASK ... AS {body}: {e}"));
    let created = hook.tasks.lock().unwrap()["lakespace.sales.copy_refunds"].clone();
    assert_eq!(created.body, [body]);
    assert_eq!(created.run_role, OWNER);
    assert_eq!(created.owner_principal, OWNER_USER);
    assert_eq!(
        created.bindings.values().collect::<Vec<_>>(),
        ["table-orders"]
    );
}

/// A file the app's pipe loaded into orders before the export, as `LIST
/// @stage` gives it.
fn pipe_file() -> Value {
    json!({
        "stage": "stage-orders-landing", "path": "orders/2026-12-01.csv",
        "size": 5120, "etag": "\"9b2cf535f27731c974343645a3985328\"",
    })
}

fn codes<'a>(t: &'a Value, field: &str) -> Vec<&'a str> {
    t[field]
        .as_array()
        .map(|a| a.iter().map(|i| i["code"].as_str().unwrap()).collect())
        .unwrap_or_default()
}

/// `views.json` and the `SHOW CREATE VIEW` texts of three views: one
/// reading orders, one reading that view, one with a StarRocks function.
fn write_views(export: &Path) {
    let views = [
        (
            "big_orders",
            "CREATE VIEW `big_orders` (`id`, `amount`) AS SELECT `sales`.`orders`.`id` AS `id`, \
             `sales`.`orders`.`amount` AS `amount`\nFROM `default_catalog`.`sales`.`orders`\n\
             WHERE `sales`.`orders`.`amount` > 20;",
        ),
        (
            "big_order_count",
            "CREATE VIEW `big_order_count` (`n`) AS SELECT count(*) AS `n` FROM `sales`.`big_orders`;",
        ),
        (
            "customer_names",
            "CREATE VIEW `customer_names` AS SELECT ifnull(`name`, 'n/a') AS `name` FROM `sales`.`customers`",
        ),
    ];
    std::fs::create_dir_all(export.join("sales")).unwrap();
    let mut objects = vec![];
    for (name, ddl) in views {
        let file = format!("sales/{name}.sql");
        std::fs::write(export.join(&file), ddl).unwrap();
        objects.push(json!({"database": "sales", "name": name, "kind": "view", "ddl": file}));
    }
    let file = json!({"format": "lakespace-starrocks-views/1", "objects": objects});
    std::fs::write(export.join("views.json"), file.to_string()).unwrap();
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
    let hook = LocalDdl::new(&lake).await;
    let mut session = owner_session(&hook);
    let columns = t["columns_sql"].as_str().unwrap();
    session
        .execute(&format!("CREATE TABLE lakespace.sales.events ({columns})"))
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
