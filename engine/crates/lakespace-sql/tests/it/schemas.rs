//! Schemas in the session (grammar/ddl.md §2): `CREATE SCHEMA` needs
//! `CREATE` on its database, `DROP SCHEMA` needs `DROP` or `OWNERSHIP` on
//! the schema, both reach the hook in their checked form, `public` is
//! dropped only with its database, and `CREATE DATABASE` makes an internal
//! database only where the deployment serves them. The
//! catalog half is in the gateway's catalog-stack test. `SHOW SCHEMAS`
//! reads the owner, creation time and comment the hook records.

use std::sync::{Arc, Mutex};
use std::time::{Duration, UNIX_EPOCH};

use arrow::array::{Array, ArrayRef, Int32Array, RecordBatch, StringArray};
use arrow::datatypes::{DataType, Field, Schema};
use async_trait::async_trait;
use datafusion::catalog::{CatalogProvider, MemoryCatalogProvider};
use datafusion::common::TableReference;
use datafusion::datasource::MemTable;
use lakespace_sql::ErrorCode;
use lakespace_sql::error::{LakeSpaceError, Result};
use lakespace_sql::plan::LakeSpaceSession;
use lakespace_sql::plan::ddl::{
    Created, NewSchema, NewTable, ObjectInfo, RecordKind, TableChange, TableDdl,
};
use lakespace_sql::plan::internal::InternalDatabases;
use lakespace_sql::plan::policy::{PolicyProvider, Privilege, Securable, TablePolicy};

/// `builder` may create databases and schemas in `lakespace`, drop
/// `lakespace.staging` and use the empty database `lake` and the internal
/// database `sales` when it is made; `reader` holds no DDL
/// privilege. Every role reads
/// every table.
#[derive(Debug)]
struct Grants;

impl PolicyProvider for Grants {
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
        let staging = Securable::Schema {
            database: "lakespace".into(),
            schema: "staging".into(),
        };
        let public = Securable::Schema {
            database: "lakespace".into(),
            schema: "public".into(),
        };
        Ok(match (role, privilege) {
            ("builder", Privilege::Create) => object == &Securable::Database("lakespace".into()),
            ("builder", Privilege::Drop) => object == &staging || object == &public,
            ("builder", Privilege::Usage) => {
                object == &Securable::Database("lake".into())
                    || object == &Securable::Database("sales".into())
            }
            ("builder", Privilege::CreateDatabase) => object == &Securable::Account,
            _ => false,
        })
    }
}

/// Records what reaches it. `lakespace.staging` exists; `lakespace.public` has a
/// record owned by `builder`.
#[derive(Debug, Default)]
struct Recorder {
    calls: Mutex<Vec<String>>,
    /// Where drops are logged too, in order with the internal catalog's.
    log: Option<Arc<Mutex<Vec<String>>>>,
}

impl Recorder {
    fn call(&self, call: String) {
        if let Some(log) = &self.log {
            log.lock().unwrap().push(format!("hook {call}"));
        }
        self.calls.lock().unwrap().push(call);
    }
}

#[async_trait]
impl TableDdl for Recorder {
    async fn create_table(&self, _: &TableReference, _: &NewTable) -> Result<Created> {
        unreachable!()
    }

    async fn alter_table(&self, _: &TableReference, _: &TableChange) -> Result<()> {
        unreachable!()
    }

    async fn drop_table(&self, _: &TableReference, _: bool) -> Result<()> {
        unreachable!()
    }

    async fn create_schema(
        &self,
        database: &str,
        schema: &str,
        new: &NewSchema,
    ) -> Result<Created> {
        self.calls
            .lock()
            .unwrap()
            .push(format!("create {database}.{schema} {new:?}"));
        if schema == "staging" {
            return Err(LakeSpaceError::new(ErrorCode::ObjectExists, "exists"));
        }
        Ok(Created {
            warning: (schema == "late")
                .then(|| "ownership pending; reconciler will apply it".to_owned()),
        })
    }

    async fn drop_schema(&self, database: &str, schema: &str, cascade: bool) -> Result<()> {
        let cascade = if cascade { " cascade" } else { "" };
        self.call(format!("drop {database}.{schema}{cascade}"));
        match (database, schema) {
            (_, "staging") => Ok(()),
            ("broken", _) => Err(LakeSpaceError::new(
                ErrorCode::StorageUnavailable,
                "the catalog could not drop the schema",
            )),
            ("lakespace", _) => Err(LakeSpaceError::new(ErrorCode::ObjectNotFound, "missing")),
            _ => Ok(()),
        }
    }

    /// `full` and `broken` hold a table; every other database is empty.
    async fn database_contents(&self, database: &str) -> Result<Vec<String>> {
        self.call(format!("contents {database}"));
        Ok(match database {
            "full" | "broken" => vec![format!("{database}.public.orders")],
            _ => vec![],
        })
    }

    async fn objects(&self, database: &str) -> Result<Vec<ObjectInfo>> {
        if database != "lakespace" {
            return Ok(vec![]); // `lake` is empty
        }
        Ok(vec![
            ObjectInfo {
                schema: "public".into(),
                name: "public".into(),
                owner_role: Some("builder".into()),
                created_at: Some(UNIX_EPOCH + Duration::from_secs(1_700_000_000)),
                comment: Some("the default".into()),
                kind: RecordKind::Schema,
            },
            ObjectInfo {
                schema: "empty".into(),
                name: "empty".into(),
                owner_role: Some("builder".into()),
                created_at: None,
                comment: None,
                kind: RecordKind::Schema,
            },
        ])
    }
}

fn session(role: &str, hook: Arc<Recorder>) -> LakeSpaceSession {
    let mut s = LakeSpaceSession::new();
    let schema = Arc::new(Schema::new(vec![Field::new("n", DataType::Int32, true)]));
    let cols: Vec<ArrayRef> = vec![Arc::new(Int32Array::from(vec![1]))];
    let batch = RecordBatch::try_new(schema.clone(), cols).unwrap();
    s.context()
        .register_table(
            "t",
            Arc::new(MemTable::try_new(schema, vec![vec![batch]]).unwrap()),
        )
        .unwrap();
    // A served database without tables, as `lake` is on a fresh install.
    s.context()
        .register_catalog("lake", Arc::new(MemoryCatalogProvider::new()));
    s.set_policy_provider(Arc::new(Grants));
    s.set_role(role);
    s.set_table_ddl(hook);
    s
}

/// Runs `sql` as `role`; returns the batches, the notice and the hook calls.
fn run(role: &str, sql: &str) -> (Result<Vec<RecordBatch>>, Option<String>, Vec<String>) {
    let (role, sql) = (role.to_owned(), sql.to_owned());
    std::thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            let hook = Arc::new(Recorder::default());
            let mut s = session(&role, hook.clone());
            let out = rt.block_on(s.execute(&sql));
            let calls = hook.calls.lock().unwrap().clone();
            (out, s.notice(), calls)
        })
        .unwrap()
        .join()
        .unwrap()
}

fn code<T>(r: &Result<T>) -> Option<ErrorCode> {
    r.as_ref().err().map(|e| e.code)
}

#[test]
fn create_schema_needs_create_on_its_database() {
    let (out, notice, calls) = run(
        "builder",
        "create schema sales comment = 'sales data' retention = 7 days",
    );
    out.unwrap();
    assert_eq!(notice, None);
    let expected = NewSchema {
        owner_role: Some("builder".into()),
        comment: Some("sales data".into()),
        retention_days: Some(7),
    };
    assert_eq!(calls, [format!("create lakespace.sales {expected:?}")]);
    // Two parts name the database.
    let (out, _, calls) = run("builder", "create schema lakespace.raw");
    out.unwrap();
    assert!(calls[0].starts_with("create lakespace.raw "), "{calls:?}");
    // A role without CREATE on the database changes nothing.
    let (out, _, calls) = run("reader", "create schema sales");
    assert_eq!(code(&out), Some(ErrorCode::PermissionDenied));
    assert!(calls.is_empty());
    let (out, _, calls) = run("builder", "create schema other.sales");
    assert_eq!(code(&out), Some(ErrorCode::PermissionDenied));
    assert!(calls.is_empty());
}

#[test]
fn if_not_exists_on_an_existing_schema_is_a_notice() {
    let (out, notice, _) = run("builder", "create schema if not exists staging");
    out.unwrap();
    assert!(notice.unwrap().contains("already exists"));
    let (out, _, _) = run("builder", "create schema staging");
    assert_eq!(code(&out), Some(ErrorCode::ObjectExists));
}

#[test]
fn drop_schema_needs_drop_on_the_schema_and_keeps_public() {
    let (out, _, calls) = run("builder", "drop schema staging");
    out.unwrap();
    assert_eq!(calls, ["drop lakespace.staging"]);
    let (out, _, calls) = run("builder", "drop schema staging restrict");
    out.unwrap();
    assert_eq!(calls, ["drop lakespace.staging"]);
    let (out, _, calls) = run("builder", "drop schema lakespace.staging cascade");
    out.unwrap();
    assert_eq!(calls, ["drop lakespace.staging cascade"]);
    let (out, _, calls) = run("reader", "drop schema staging");
    assert_eq!(code(&out), Some(ErrorCode::PermissionDenied));
    assert!(calls.is_empty());
    // public goes only with its database, whoever asks.
    let (out, _, calls) = run("builder", "drop schema public cascade");
    let e = out.unwrap_err();
    assert_eq!(e.code, ErrorCode::FeatureUnsupported);
    assert!(e.message.contains("only with its database"), "{e}");
    assert!(calls.is_empty());
    // IF EXISTS on a schema that does not exist drops nothing for a role
    // that uses the database, and the hook is not asked.
    let (out, notice, calls) = run("builder", "drop schema if exists lakespace.staging_old");
    out.unwrap();
    assert!(notice.unwrap().contains("does not exist"));
    assert!(calls.is_empty());
}

#[test]
fn drop_schema_if_exists_on_a_missing_schema_is_a_notice() {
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
        fn may(&self, _: &str, _: Privilege, _: &Securable) -> Result<bool> {
            Ok(true)
        }
    }
    let hook = Arc::new(Recorder::default());
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let mut s = session("builder", hook.clone());
    s.set_policy_provider(Arc::new(Owner));
    rt.block_on(s.execute("drop schema if exists gone"))
        .unwrap();
    assert!(s.notice().unwrap().contains("does not exist"));
    let e = rt.block_on(s.execute("drop schema gone")).unwrap_err();
    assert_eq!(e.code, ErrorCode::ObjectNotFound);
}

#[test]
fn what_a_schema_cannot_do_yet_is_refused() {
    for (sql, expected) in [
        (
            "create or replace schema sales",
            ErrorCode::FeatureUnsupported,
        ),
        (
            "create schema sales clone staging",
            ErrorCode::FeatureUnsupported,
        ),
        ("create schema sales tag = 'x'", ErrorCode::InvalidProperty),
        (
            "create schema sales retention = 3 hours",
            ErrorCode::InvalidProperty,
        ),
        ("create schema a.b.c", ErrorCode::SyntaxError),
    ] {
        let (out, _, calls) = run("builder", sql);
        assert_eq!(code(&out), Some(expected), "{sql}: {out:?}");
        assert!(calls.is_empty(), "{sql}");
    }
    // Without an internal catalog, a database is one the deployment configures.
    let (out, _, calls) = run("builder", "create database lake2");
    let e = out.unwrap_err();
    assert_eq!(e.code, ErrorCode::FeatureUnsupported);
    assert!(e.message.contains("configure"), "{e}");
    assert!(calls.is_empty());
    // A configured database is not dropped in SQL; one that is not served
    // does not exist.
    let (out, _, calls) = run("builder", "drop database lake");
    let e = out.unwrap_err();
    assert_eq!(e.code, ErrorCode::FeatureUnsupported);
    assert!(e.message.contains("configured by the deployment"), "{e}");
    assert!(calls.is_empty());
    let (out, _, calls) = run("builder", "drop database lake2");
    assert_eq!(code(&out), Some(ErrorCode::ObjectNotFound));
    assert!(calls.is_empty());
    let (out, notice, calls) = run("builder", "drop database if exists lake2");
    out.unwrap();
    assert!(notice.unwrap().contains("does not exist"));
    assert!(calls.is_empty());
}

/// Makes internal databases as an empty memory catalog each; `taken`
/// exists in the store but not yet in this process.
#[derive(Default)]
struct Internal {
    made: Mutex<Vec<(String, String)>>,
}

#[async_trait]
impl InternalDatabases for Internal {
    async fn create(&self, database: &str, owner_role: &str) -> Result<()> {
        if database == "taken" {
            return Err(LakeSpaceError::new(ErrorCode::ObjectExists, "exists"));
        }
        self.made
            .lock()
            .unwrap()
            .push((database.to_owned(), owner_role.to_owned()));
        Ok(())
    }

    fn served(&self) -> Vec<(String, Arc<dyn CatalogProvider>)> {
        self.made
            .lock()
            .unwrap()
            .iter()
            .map(|(name, _)| {
                let catalog: Arc<dyn CatalogProvider> = Arc::new(MemoryCatalogProvider::new());
                (name.clone(), catalog)
            })
            .collect()
    }

    fn owner(&self, database: &str) -> Option<String> {
        self.made
            .lock()
            .unwrap()
            .iter()
            .find(|(name, _)| name == database)
            .map(|(_, owner)| owner.clone())
    }
}

/// The result, the notice, the databases made (with their owner role) and
/// the session's databases afterwards.
type InternalRun = (
    Result<Vec<RecordBatch>>,
    Option<String>,
    Vec<(String, String)>,
    Vec<String>,
);

/// Runs `sql` as `role` with internal databases; returns the result, the
/// notice, the databases made and the session's databases afterwards.
fn run_internal(role: &str, sql: &str) -> InternalRun {
    run_with_internal(role, sql, &[])
}

/// As [`run_internal`], with the internal databases `served` made before.
fn run_with_internal(role: &str, sql: &str, served: &[&str]) -> InternalRun {
    let (role, sql) = (role.to_owned(), sql.to_owned());
    let served: Vec<(String, String)> = served
        .iter()
        .map(|d| ((*d).to_owned(), "builder".to_owned()))
        .collect();
    std::thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            let internal = Arc::new(Internal {
                made: Mutex::new(served.clone()),
            });
            let mut s = session(&role, Arc::new(Recorder::default()));
            s.set_internal_databases(internal.clone());
            let out = rt.block_on(s.execute(&sql));
            let made = internal.made.lock().unwrap()[served.len()..].to_vec();
            let mut names = s.context().catalog_names();
            names.sort();
            (out, s.notice(), made, names)
        })
        .unwrap()
        .join()
        .unwrap()
}

/// `CREATE DATABASE` needs `CREATE DATABASE` on the account, makes the
/// database owned by the active role and attaches it to the session.
#[test]
fn create_database_makes_an_internal_database_for_the_active_role() {
    let (out, notice, made, names) = run_internal("builder", "create database sales");
    out.unwrap();
    assert_eq!(notice, None);
    assert_eq!(made, [("sales".to_owned(), "builder".to_owned())]);
    assert!(names.contains(&"sales".to_owned()), "{names:?}");

    let (out, _, made, _) = run_internal("reader", "create database sales");
    assert_eq!(code(&out), Some(ErrorCode::PermissionDenied));
    assert!(made.is_empty());
}

/// NSQL-NAME-003: a new database holds schema `public`, owned by the role
/// that created it.
#[test]
fn a_new_database_holds_schema_public_owned_by_its_creator() {
    let calls = std::thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(|| {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            let hook = Arc::new(Recorder::default());
            let mut s = session("builder", hook.clone());
            s.set_internal_databases(Arc::new(Internal {
                made: Mutex::new(Vec::new()),
            }));
            rt.block_on(s.execute("create database sales")).unwrap();
            assert_eq!(s.notice(), None);
            hook.calls.lock().unwrap().clone()
        })
        .unwrap()
        .join()
        .unwrap();
    assert_eq!(
        calls,
        [format!(
            "create sales.public {:?}",
            NewSchema {
                owner_role: Some("builder".to_owned()),
                ..Default::default()
            }
        )]
    );
}

/// A served or stored name is `LAKESPACE_OBJECT_EXISTS`, or a notice with
/// `IF NOT EXISTS`; names, `OR REPLACE` and properties are checked first.
#[test]
fn create_database_refuses_taken_names_and_unserved_forms() {
    for (sql, expected) in [
        ("create database lakespace", ErrorCode::ObjectExists),
        ("create database lake", ErrorCode::ObjectExists),
        ("create database taken", ErrorCode::ObjectExists),
        ("create database a.b", ErrorCode::SyntaxError),
        ("create database \"Sales\"", ErrorCode::SyntaxError),
        (
            "create or replace database sales",
            ErrorCode::FeatureUnsupported,
        ),
    ] {
        let (out, _, made, _) = run_internal("builder", sql);
        assert_eq!(code(&out), Some(expected), "{sql}: {out:?}");
        assert!(made.is_empty(), "{sql}");
    }
    for sql in [
        "create database if not exists lakespace",
        "create database if not exists taken",
    ] {
        let (out, notice, made, _) = run_internal("builder", sql);
        out.unwrap();
        assert!(notice.unwrap().contains("already exists"), "{sql}");
        assert!(made.is_empty(), "{sql}");
    }
}

/// A database made since the session opened is attached on the next
/// statement.
#[test]
fn internal_databases_attach_to_open_sessions() {
    let (out, _, _, names) = run_with_internal("builder", "select 1", &["sales"]);
    out.unwrap();
    assert!(names.contains(&"sales".to_owned()), "{names:?}");
}

/// `SHOW DATABASES` reports the role that created an internal database as
/// its `owner_role`; a database the deployment configures has none recorded.
#[test]
fn show_databases_reports_the_creator_of_an_internal_database() {
    let (out, _, _, _) = run_with_internal("builder", "show databases", &["sales"]);
    let batches = out.unwrap();
    let batch = arrow::compute::concat_batches(&batches[0].schema(), &batches).unwrap();
    let text = |n: &str| {
        let c = batch.column_by_name(n).unwrap();
        c.as_any().downcast_ref::<StringArray>().unwrap().clone()
    };
    let (names, owners) = (text("name"), text("owner_role"));
    let owner = |database: &str| {
        let i = (0..names.len())
            .find(|&i| names.value(i) == database)
            .unwrap_or_else(|| panic!("{database} is not listed"));
        (!owners.is_null(i)).then(|| owners.value(i).to_owned())
    };
    assert_eq!(owner("sales").as_deref(), Some("builder"));
    assert_eq!(owner("lake"), None);
}

#[test]
fn show_schemas_reads_what_the_object_catalog_recorded() {
    let (out, _, _) = run("reader", "show schemas");
    let batch = out.unwrap().remove(0);
    let text = |n: &str| {
        let c = batch.column_by_name(n).unwrap();
        let c = c.as_any().downcast_ref::<StringArray>().unwrap();
        (!c.is_null(0)).then(|| c.value(0).to_owned())
    };
    assert_eq!(
        (text("name"), text("owner_role"), text("comment")),
        (
            Some("public".into()),
            Some("builder".into()),
            Some("the default".into())
        )
    );
}

/// A `CREATE SCHEMA` whose hook returns a warning (its ownership grant is
/// pending) succeeds and leaves the warning as the notice.
#[test]
fn create_schema_leaves_the_warning_its_hook_returns() {
    let (out, notice, _) = run("builder", "create schema late");
    out.unwrap();
    assert_eq!(
        notice.as_deref(),
        Some("ownership pending; reconciler will apply it")
    );
    let (out, notice, _) = run("builder", "create schema early");
    out.unwrap();
    assert_eq!(notice, None);
}

/// `SHOW DATABASES` lists a database the role holds `USAGE` on even when it
/// reads no table there (a new, empty database), and not one it cannot use.
#[test]
fn show_databases_lists_the_empty_databases_a_role_may_use() {
    let names = |role: &str| -> Vec<String> {
        let (out, _, _) = run(role, "show databases");
        let batches = out.unwrap();
        batches
            .iter()
            .flat_map(|b| {
                let names = b.column(0).as_any().downcast_ref::<StringArray>().unwrap();
                (0..names.len())
                    .map(|i| names.value(i).to_owned())
                    .collect::<Vec<_>>()
            })
            .collect()
    };
    assert_eq!(names("builder"), ["lake", "lakespace"]);
    assert_eq!(names("reader"), ["lakespace"]);
}

/// `SHOW SCHEMAS` lists a recorded schema without tables (a new one) to the
/// role that owns it, and not to a role that may not use it.
#[test]
fn show_schemas_lists_an_empty_schema_to_its_owner() {
    let names = |role: &str, sql: &str| -> Vec<String> {
        let (out, _, _) = run(role, sql);
        let batch = arrow::compute::concat_batches(
            &out.as_ref().unwrap()[0].schema(),
            out.as_ref().unwrap(),
        )
        .unwrap();
        let c = batch.column_by_name("name").unwrap();
        let c = c.as_any().downcast_ref::<StringArray>().unwrap();
        (0..c.len()).map(|i| c.value(i).to_owned()).collect()
    };
    // `information_schema.schemata` lists what `SHOW SCHEMAS` lists
    // (NSQL-SHOW-001).
    let viewed = "select name from information_schema.schemata order by name";
    assert_eq!(names("builder", "show schemas"), ["empty", "public"]);
    assert_eq!(names("builder", viewed), ["empty", "public"]);
    assert_eq!(names("reader", "show schemas"), ["public"]);
    assert_eq!(names("reader", viewed), ["public"]);
}

/// Internal databases that are dropped: `sales`, `full` and `broken` made
/// by `builder`, each with schemas `public` and `staging`. What reaches the
/// store, the hook and the catalog goes to one log, in order. `stuck` is
/// recorded but cannot be marked.
#[derive(Default)]
struct Dropping {
    databases: Mutex<Vec<String>>,
    /// Dropped and served no more.
    gone: Mutex<Vec<String>>,
    log: Arc<Mutex<Vec<String>>>,
}

#[async_trait]
impl InternalDatabases for Dropping {
    async fn create(&self, _: &str, _: &str) -> Result<()> {
        unreachable!()
    }

    fn served(&self) -> Vec<(String, Arc<dyn CatalogProvider>)> {
        self.databases
            .lock()
            .unwrap()
            .iter()
            .map(|name| {
                let catalog = MemoryCatalogProvider::new();
                for schema in ["staging", "public"] {
                    catalog
                        .register_schema(
                            schema,
                            Arc::new(datafusion::catalog::MemorySchemaProvider::new()),
                        )
                        .unwrap();
                }
                let catalog: Arc<dyn CatalogProvider> = Arc::new(Lake(catalog));
                (name.clone(), catalog)
            })
            .collect()
    }

    fn owner(&self, database: &str) -> Option<String> {
        self.is_internal(database).then(|| "builder".to_owned())
    }

    async fn begin_drop(&self, database: &str) -> Result<()> {
        if database == "stuck" {
            return Err(LakeSpaceError::new(
                ErrorCode::StorageUnavailable,
                "the internal catalog could not record the drop of the database",
            ));
        }
        self.log.lock().unwrap().push(format!("begin {database}"));
        Ok(())
    }

    async fn finish_drop(&self, database: &str) -> Result<()> {
        self.log.lock().unwrap().push(format!("finish {database}"));
        self.databases.lock().unwrap().retain(|d| d != database);
        self.gone.lock().unwrap().push(database.to_owned());
        Ok(())
    }

    fn dropped(&self, database: &str) -> bool {
        self.gone.lock().unwrap().iter().any(|d| d == database)
    }
}

/// A database as the gateway serves one: like an Iceberg database, it does
/// not give up its schemas to a catalog deregistration.
#[derive(Debug)]
struct Lake(MemoryCatalogProvider);

impl CatalogProvider for Lake {
    fn schema_names(&self) -> Vec<String> {
        self.0.schema_names()
    }

    fn schema(&self, name: &str) -> Option<Arc<dyn datafusion::catalog::SchemaProvider>> {
        self.0.schema(name)
    }
}

/// The policy store's grants as `DROP DATABASE` meets them: `full` and
/// `sales` have grants by name; a database with `policy` in its name has a
/// policy attached, which the store refuses.
#[derive(Debug)]
struct DatabaseGrants(Arc<Mutex<Vec<String>>>);

#[async_trait]
impl lakespace_sql::plan::policy::GrantLookup for DatabaseGrants {
    async fn may(&self, _: &str, _: Privilege, _: &Securable) -> Result<bool> {
        Ok(false)
    }

    async fn drop_database_grants(
        &self,
        database: &str,
        actor: &lakespace_sql::plan::policy::Actor,
    ) -> Result<()> {
        if database.contains("policy") {
            return Err(LakeSpaceError::new(
                ErrorCode::DependentObjects,
                "row access or masking policies are defined in the database",
            ));
        }
        self.0.lock().unwrap().push(format!(
            "grants {database} as {}/{}",
            actor.user, actor.role
        ));
        Ok(())
    }
}

/// [`Grants`], with the policy store's grants of `DROP DATABASE`.
#[derive(Debug)]
struct GrantsWithStore(Arc<DatabaseGrants>);

impl PolicyProvider for GrantsWithStore {
    fn table_policy(&self, t: &TableReference, r: &str) -> Result<TablePolicy> {
        Grants.table_policy(t, r)
    }

    fn may_activate(&self, u: &str, r: &str) -> Result<bool> {
        Grants.may_activate(u, r)
    }

    fn revision(&self) -> Result<String> {
        Grants.revision()
    }

    fn may(&self, role: &str, privilege: Privilege, object: &Securable) -> Result<bool> {
        // `dropper` holds DROP on `sales` without having made it.
        if role == "dropper" {
            return Ok(
                privilege == Privilege::Drop && object == &Securable::Database("sales".into())
            );
        }
        Grants.may(role, privilege, object)
    }

    fn grants(&self) -> Option<Arc<dyn lakespace_sql::plan::policy::GrantLookup>> {
        Some(self.0.clone())
    }
}

/// Runs `sql` as `ana` under `role` with the internal databases `served`;
/// returns the result, the notice, the log and
/// the internal databases left.
fn drop_as(
    role: &str,
    sql: &str,
    served: &[&str],
) -> (
    Result<Vec<RecordBatch>>,
    Option<String>,
    Vec<String>,
    Vec<String>,
) {
    let (role, sql) = (role.to_owned(), sql.to_owned());
    let served: Vec<String> = served.iter().map(|d| (*d).to_owned()).collect();
    std::thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            let log = Arc::new(Mutex::new(Vec::new()));
            let internal = Arc::new(Dropping {
                databases: Mutex::new(served),
                log: log.clone(),
                ..Default::default()
            });
            let hook = Arc::new(Recorder {
                log: Some(log.clone()),
                ..Default::default()
            });
            let mut s = session(&role, hook);
            s.set_user("ana");
            s.set_policy_provider(Arc::new(GrantsWithStore(Arc::new(DatabaseGrants(
                log.clone(),
            )))));
            s.set_internal_databases(internal.clone());
            let out = rt.block_on(s.execute(&sql));
            let all = log.lock().unwrap().clone();
            let left = internal.databases.lock().unwrap().clone();
            (out, s.notice(), all, left)
        })
        .unwrap()
        .join()
        .unwrap()
}

/// `DROP DATABASE` of an internal database: its creator (or a role granted
/// `DROP` on it) drops it; the grants by name go from the policy store
/// first, then the drop is recorded, then its schemas go, then the
/// database. `RESTRICT` (the default) refuses while it holds anything but
/// empty schemas and changes nothing; `CASCADE` drops its schemas with what
/// they hold.
#[test]
fn drop_database_drops_an_internal_database_its_creator_made() {
    let (out, notice, log, left) = drop_as("builder", "drop database sales", &["sales", "full"]);
    out.unwrap();
    assert_eq!(notice, None);
    assert_eq!(left, ["full"]);
    let order: Vec<&str> = log.iter().map(String::as_str).collect();
    assert_eq!(
        order,
        [
            "hook contents sales",
            "grants sales as ana/builder",
            "begin sales",
            "hook drop sales.public",
            "hook drop sales.staging",
            "finish sales",
        ]
    );

    // A role granted DROP on it may too; a role without either may not.
    let (out, _, _, left) = drop_as("dropper", "drop database sales", &["sales"]);
    out.unwrap();
    assert!(left.is_empty());
    let (out, _, log, left) = drop_as("reader", "drop database sales", &["sales"]);
    let e = out.unwrap_err();
    assert_eq!(e.code, ErrorCode::PermissionDenied);
    assert!(e.message.contains("only the role that created"), "{e}");
    assert!(log.is_empty(), "{log:?}");
    assert_eq!(left, ["sales"]);
    let (out, _, log, _) = drop_as("reader", "drop database if exists sales", &["sales"]);
    assert_eq!(code(&out), Some(ErrorCode::PermissionDenied));
    assert!(log.is_empty(), "{log:?}");
}

#[test]
fn drop_database_restrict_refuses_a_database_that_holds_objects() {
    for sql in ["drop database full", "drop database full restrict"] {
        let (out, _, log, left) = drop_as("builder", sql, &["full"]);
        let e = out.unwrap_err();
        assert_eq!(e.code, ErrorCode::DependentObjects, "{sql}");
        assert!(e.message.contains("full.public.orders"), "{e}");
        assert!(e.hint.as_deref().unwrap().contains("CASCADE"), "{e:?}");
        // Nothing changed: no grant, no mark, no schema.
        assert_eq!(log, ["hook contents full"], "{sql}");
        assert_eq!(left, ["full"]);
    }
    let (out, _, log, left) = drop_as("builder", "drop database full cascade", &["full"]);
    out.unwrap();
    assert!(left.is_empty());
    assert!(
        log.contains(&"hook drop full.public cascade".to_owned()),
        "{log:?}"
    );
    assert!(
        log.contains(&"hook drop full.staging cascade".to_owned()),
        "{log:?}"
    );
    assert!(log.contains(&"finish full".to_owned()), "{log:?}");
}

/// The store's refusal (a policy in the database) comes before anything is
/// dropped; a failure after the mark leaves it marked and says how to
/// finish; a database not marked is not dropped.
#[test]
fn drop_database_stops_safely_and_says_how_to_finish() {
    let (out, _, log, left) = drop_as("builder", "drop database policy_db", &["policy_db"]);
    assert_eq!(code(&out), Some(ErrorCode::DependentObjects));
    assert_eq!(log, ["hook contents policy_db"]);
    assert_eq!(left, ["policy_db"]);

    let (out, _, log, left) = drop_as("builder", "drop database broken cascade", &["broken"]);
    let e = out.unwrap_err();
    assert_eq!(e.code, ErrorCode::StorageUnavailable);
    let hint = e.hint.unwrap();
    assert!(
        hint.contains("run DROP DATABASE broken CASCADE again to finish"),
        "{hint}"
    );
    assert!(log.contains(&"begin broken".to_owned()), "{log:?}");
    assert!(!log.iter().any(|l| l.starts_with("finish")), "{log:?}");
    assert_eq!(left, ["broken"]);

    let (out, _, log, left) = drop_as("builder", "drop database stuck", &["stuck"]);
    assert_eq!(code(&out), Some(ErrorCode::StorageUnavailable));
    assert!(!log.iter().any(|l| l.starts_with("hook drop")), "{log:?}");
    assert_eq!(left, ["stuck"]);
}

/// Names: `IF EXISTS` on a database that does not exist is a notice; the
/// configured `lake` is refused; a name has one part.
#[test]
fn drop_database_names() {
    let (out, notice, log, _) = drop_as("builder", "drop database if exists gone", &["sales"]);
    out.unwrap();
    assert!(notice.unwrap().contains("does not exist"));
    assert!(log.is_empty());
    let (out, _, _, _) = drop_as("builder", "drop database gone", &["sales"]);
    assert_eq!(code(&out), Some(ErrorCode::ObjectNotFound));
    for sql in [
        "drop database lake",
        "drop database lake cascade",
        "drop database lakespace",
    ] {
        let (out, _, log, _) = drop_as("builder", sql, &["sales"]);
        assert_eq!(code(&out), Some(ErrorCode::FeatureUnsupported), "{sql}");
        assert!(log.is_empty(), "{sql}: {log:?}");
    }
    let (out, _, _, _) = drop_as("builder", "drop database a.b", &["sales"]);
    assert_eq!(code(&out), Some(ErrorCode::SyntaxError));
}

/// The session that dropped an internal database lets go of it: the name
/// is not mistaken for a database the deployment configures, so a second
/// `DROP DATABASE IF EXISTS` is a notice and a query names it unknown.
#[test]
fn a_dropped_database_leaves_the_session_that_dropped_it() {
    std::thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(|| {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            let log = Arc::new(Mutex::new(Vec::new()));
            let internal = Arc::new(Dropping {
                databases: Mutex::new(vec!["full".to_owned()]),
                log: log.clone(),
                ..Default::default()
            });
            let hook = Arc::new(Recorder {
                log: Some(log.clone()),
                ..Default::default()
            });
            let mut s = session("builder", hook);
            s.set_user("ana");
            s.set_policy_provider(Arc::new(GrantsWithStore(Arc::new(DatabaseGrants(
                log.clone(),
            )))));
            s.set_internal_databases(internal);
            rt.block_on(s.execute("show schemas in database full"))
                .unwrap();
            rt.block_on(s.execute("drop database full cascade"))
                .unwrap();
            rt.block_on(s.execute("drop database if exists full"))
                .unwrap();
            let notice = s.notice().unwrap_or_default();
            assert!(notice.contains("does not exist"), "{notice}");
            let e = rt.block_on(s.execute("drop database full")).unwrap_err();
            assert_eq!(e.code, ErrorCode::ObjectNotFound, "{e:?}");
        })
        .unwrap()
        .join()
        .unwrap();
}
