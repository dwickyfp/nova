//! Views in the session (grammar/ddl.md §4): invoker rights, binding by
//! object ID (NSQL-NAME-004), fixed columns that invalidate rather than
//! retype (NSQL-DDL-019), and dependent views on DROP (the session half of
//! NSQL-DDL-007 and NSQL-DDL-008; the gateway's catalog-stack test checks
//! the catalog half), and `CREATE OR REPLACE VIEW` in place (the session
//! half of NSQL-DDL-002). The hook here keeps views in memory.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use arrow::array::{ArrayRef, Int32Array, RecordBatch, StringArray};
use arrow::datatypes::{DataType, Field, Schema};
use arrow::util::display::{ArrayFormatter, FormatOptions};
use async_trait::async_trait;
use datafusion::common::{ScalarValue, TableReference};
use datafusion::datasource::MemTable;
use datafusion::prelude::{col, lit};
use lakespace_sql::ErrorCode;
use lakespace_sql::error::{LakeSpaceError, Result};
use lakespace_sql::plan::LakeSpaceSession;
use lakespace_sql::plan::ddl::{Created, NewTable, ObjectInfo, RecordKind, TableChange, TableDdl};
use lakespace_sql::plan::policy::{PolicyProvider, Privilege, Securable, TablePolicy};
use lakespace_sql::plan::views::{NewView, ViewDefinition};

const EMP: &str = "lakespace.public.emp";

/// `owner` reads everything and may create and drop; `analyst` reads `emp`
/// through a row filter and a mask, and the views; `noview` reads `emp`
/// but no view; `nosource` reads the views but not `emp`; `masked` has a
/// mask on a view; `builder` reads everything and may create, but owns
/// nothing.
#[derive(Debug)]
struct Grants;

impl PolicyProvider for Grants {
    fn table_policy(&self, table: &TableReference, role: &str) -> Result<TablePolicy> {
        let denied = || {
            Err(LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                format!("role {role} cannot read {table}"),
            ))
        };
        let source = matches!(table.table(), "emp" | "staff");
        match (role, source) {
            ("owner" | "builder", _) => Ok(TablePolicy::default()),
            ("analyst", true) => Ok(TablePolicy {
                row_filter: Some(col("dept").eq(lit("eng"))),
                column_masks: vec![("salary".into(), lit(ScalarValue::Null))],
                bound: vec![],
            }),
            ("analyst", false) | ("nosource", false) => Ok(TablePolicy::default()),
            ("noview", true) => Ok(TablePolicy::default()),
            ("masked", true) => Ok(TablePolicy::default()),
            ("masked", false) => Ok(TablePolicy {
                row_filter: None,
                column_masks: vec![("name".into(), lit("***"))],
                bound: vec![],
            }),
            _ => denied(),
        }
    }

    fn may_activate(&self, _: &str, _: &str) -> Result<bool> {
        Ok(false)
    }

    fn revision(&self) -> Result<String> {
        Ok("r".into())
    }

    fn may(&self, role: &str, privilege: Privilege, _: &Securable) -> Result<bool> {
        Ok(match role {
            "owner" => matches!(
                privilege,
                Privilege::Create | Privilege::Drop | Privilege::Ownership
            ),
            "builder" => privilege == Privilege::Create,
            _ => false,
        })
    }
}

#[derive(Debug, Clone)]
struct StoredView {
    id: String,
    new: NewView,
    invalid: Option<String>,
}

/// The object catalog, in memory: tables by full name, and views.
#[derive(Debug, Default)]
struct Catalog {
    tables: HashMap<String, String>,
    views: HashMap<String, StoredView>,
}

#[derive(Debug, Default)]
struct Store(Mutex<Catalog>);

impl Store {
    fn new() -> Arc<Self> {
        let s = Self::default();
        s.0.lock().unwrap().tables.insert(EMP.into(), "t1".into());
        Arc::new(s)
    }

    fn rename_table(&self, from: &str, to: &str) {
        let mut c = self.0.lock().unwrap();
        let id = c.tables.remove(from).unwrap();
        c.tables.insert(to.into(), id);
    }

    fn invalid(&self, view: &str) -> Option<String> {
        self.0.lock().unwrap().views[view].invalid.clone()
    }

    fn view_names(&self) -> Vec<String> {
        let mut v: Vec<String> = self.0.lock().unwrap().views.keys().cloned().collect();
        v.sort();
        v
    }
}

impl Catalog {
    fn name_of(&self, id: &str) -> Option<String> {
        self.tables
            .iter()
            .find(|(_, i)| *i == id)
            .map(|(n, _)| n.clone())
            .or_else(|| {
                self.views
                    .iter()
                    .find(|(_, v)| v.id == id)
                    .map(|(n, _)| n.clone())
            })
    }

    /// The views that read `id`, directly or through other views.
    fn dependents(&self, id: &str) -> Vec<String> {
        let mut out: Vec<String> = vec![];
        let mut ids = vec![id.to_owned()];
        while let Some(id) = ids.pop() {
            for (name, v) in &self.views {
                if v.new.sources.contains(&id) && !out.contains(name) {
                    out.push(name.clone());
                    ids.push(v.id.clone());
                }
            }
        }
        out
    }

    fn drop_dependents(&mut self, id: &str, what: &str, cascade: bool) -> Result<()> {
        let dependents = self.dependents(id);
        if !dependents.is_empty() && !cascade {
            return Err(LakeSpaceError::new(
                ErrorCode::DependentObjects,
                format!("{what} is read by {}", dependents.join(", ")),
            ));
        }
        for d in dependents {
            self.views.remove(&d);
        }
        Ok(())
    }
}

#[async_trait]
impl TableDdl for Store {
    async fn create_table(&self, _: &TableReference, _: &NewTable) -> Result<Created> {
        unreachable!()
    }

    async fn alter_table(&self, _: &TableReference, _: &TableChange) -> Result<()> {
        unreachable!()
    }

    async fn drop_table(&self, table: &TableReference, cascade: bool) -> Result<()> {
        let mut c = self.0.lock().unwrap();
        let Some(id) = c.tables.get(&table.to_string()).cloned() else {
            return Err(LakeSpaceError::new(ErrorCode::ObjectNotFound, "no table"));
        };
        c.drop_dependents(&id, &table.to_string(), cascade)?;
        c.tables.remove(&table.to_string());
        Ok(())
    }

    async fn object_ids(&self, objects: &[TableReference]) -> Result<Vec<String>> {
        let c = self.0.lock().unwrap();
        objects
            .iter()
            .map(|o| {
                let o = o.to_string();
                c.tables
                    .get(&o)
                    .cloned()
                    .or_else(|| c.views.get(&o).map(|v| v.id.clone()))
                    .ok_or_else(|| LakeSpaceError::new(ErrorCode::ObjectNotFound, o))
            })
            .collect()
    }

    async fn create_view(&self, view: &TableReference, new: &NewView) -> Result<()> {
        let mut c = self.0.lock().unwrap();
        let name = view.to_string();
        if c.tables.contains_key(&name) || c.views.contains_key(&name) {
            return Err(LakeSpaceError::new(ErrorCode::ObjectExists, "exists"));
        }
        let id = format!("v{}", c.views.len() + 1);
        c.views.insert(
            name,
            StoredView {
                id,
                new: new.clone(),
                invalid: None,
            },
        );
        Ok(())
    }

    async fn replace_view(&self, view: &TableReference, new: &NewView) -> Result<()> {
        let mut c = self.0.lock().unwrap();
        let Some(v) = c.views.get_mut(&view.to_string()) else {
            return Err(LakeSpaceError::new(ErrorCode::ObjectNotFound, "no view"));
        };
        // In place: the same ID, so readers and grants stay bound.
        v.new = new.clone();
        v.invalid = None;
        Ok(())
    }

    async fn view(&self, name: &TableReference) -> Result<Option<ViewDefinition>> {
        let c = self.0.lock().unwrap();
        let Some(v) = c.views.get(&name.to_string()) else {
            return Ok(None);
        };
        let sources = v
            .new
            .sources
            .iter()
            .filter_map(|id| {
                let n = c.name_of(id)?;
                let parts: Vec<&str> = n.split('.').collect();
                Some((
                    id.clone(),
                    TableReference::full(parts[0], parts[1], parts[2]),
                ))
            })
            .collect();
        Ok(Some(ViewDefinition {
            id: v.id.clone(),
            definition: v.new.definition.clone(),
            columns: v.new.columns.clone(),
            sources,
            invalid_reason: v.invalid.clone(),
        }))
    }

    async fn drop_view(&self, view: &TableReference, cascade: bool) -> Result<()> {
        let mut c = self.0.lock().unwrap();
        let Some(v) = c.views.get(&view.to_string()).cloned() else {
            return Err(LakeSpaceError::new(ErrorCode::ObjectNotFound, "no view"));
        };
        c.drop_dependents(&v.id, &view.to_string(), cascade)?;
        c.views.remove(&view.to_string());
        Ok(())
    }

    async fn invalidate_view(&self, id: &str, reason: &str) -> Result<()> {
        let mut c = self.0.lock().unwrap();
        for v in c.views.values_mut() {
            if v.id == id {
                v.invalid = Some(reason.into());
            }
        }
        Ok(())
    }

    async fn objects(&self, _: &str) -> Result<Vec<ObjectInfo>> {
        let c = self.0.lock().unwrap();
        Ok(c.views
            .iter()
            .map(|(n, v)| ObjectInfo {
                schema: "public".into(),
                name: n.rsplit('.').next().unwrap().into(),
                owner_role: v.new.owner_role.clone(),
                created_at: None,
                comment: v.new.comment.clone(),
                kind: RecordKind::View,
            })
            .collect())
    }
}

/// How the session's tables look when a statement runs.
#[derive(Clone, Copy)]
enum Tables {
    /// `emp (dept, name, salary INT)`.
    Created,
    /// `emp` renamed to `staff`, and a new, different `emp`.
    Renamed,
    /// `emp.salary` now `VARCHAR`.
    Retyped,
    /// `emp` without `salary`.
    Narrowed,
}

fn table(salary: Option<DataType>, depts: [&str; 3]) -> Arc<MemTable> {
    let mut fields = vec![
        Field::new("dept", DataType::Utf8, false),
        Field::new("name", DataType::Utf8, false),
    ];
    let mut cols: Vec<ArrayRef> = vec![
        Arc::new(StringArray::from(depts.to_vec())),
        Arc::new(StringArray::from(vec!["ana", "bo", "cy"])),
    ];
    match salary {
        Some(DataType::Int32) => {
            fields.push(Field::new("salary", DataType::Int32, false));
            cols.push(Arc::new(Int32Array::from(vec![300, 200, 100])));
        }
        Some(_) => {
            fields.push(Field::new("salary", DataType::Utf8, false));
            cols.push(Arc::new(StringArray::from(vec!["300", "200", "100"])));
        }
        None => {}
    }
    let schema = Arc::new(Schema::new(fields));
    let batch = RecordBatch::try_new(schema.clone(), cols).unwrap();
    Arc::new(MemTable::try_new(schema, vec![vec![batch]]).unwrap())
}

fn session(role: &str, store: Arc<Store>, tables: Tables) -> LakeSpaceSession {
    let mut s = LakeSpaceSession::new();
    let eng = ["eng", "eng", "ops"];
    let ctx = s.context().clone();
    match tables {
        Tables::Created => {
            ctx.register_table("emp", table(Some(DataType::Int32), eng))
                .unwrap();
        }
        Tables::Renamed => {
            ctx.register_table("staff", table(Some(DataType::Int32), eng))
                .unwrap();
            ctx.register_table("emp", table(Some(DataType::Int32), ["new"; 3]))
                .unwrap();
        }
        Tables::Retyped => {
            ctx.register_table("emp", table(Some(DataType::Utf8), eng))
                .unwrap();
        }
        Tables::Narrowed => {
            ctx.register_table("emp", table(None, eng)).unwrap();
        }
    }
    s.set_policy_provider(Arc::new(Grants));
    s.set_role(role);
    s.set_table_ddl(store);
    s
}

/// Runs `sql` as `role` and returns its rows, `|`-joined, or its error.
fn run(store: &Arc<Store>, tables: Tables, role: &str, sql: &str) -> Result<Vec<String>> {
    let (store, role, sql) = (store.clone(), role.to_owned(), sql.to_owned());
    std::thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            let mut s = session(&role, store, tables);
            let batches = rt.block_on(s.execute(&sql))?;
            let options = FormatOptions::default().with_null("NULL");
            let mut rows = vec![];
            for b in &batches {
                let fmts: Vec<_> = b
                    .columns()
                    .iter()
                    .map(|c| ArrayFormatter::try_new(c.as_ref(), &options).unwrap())
                    .collect();
                for r in 0..b.num_rows() {
                    rows.push(
                        fmts.iter()
                            .map(|f| f.value(r).to_string())
                            .collect::<Vec<_>>()
                            .join("|"),
                    );
                }
            }
            Ok(rows)
        })
        .unwrap()
        .join()
        .unwrap()
}

fn ok(store: &Arc<Store>, role: &str, sql: &str) -> Vec<String> {
    run(store, Tables::Created, role, sql).unwrap_or_else(|e| panic!("{role}: {sql}: {e}"))
}

fn code(r: Result<Vec<String>>) -> ErrorCode {
    match r {
        Ok(rows) => panic!("expected an error, got {rows:?}"),
        Err(e) => e.code,
    }
}

/// `v` returns the engineering names and salaries.
fn with_view() -> Arc<Store> {
    let store = Store::new();
    ok(
        &store,
        "owner",
        "create view v (who, pay) comment = 'pay by name' as \
         select name, salary from emp where dept <> 'hr'",
    );
    store
}

/// NSQL-LEX-001 and NSQL-LEX-002: stored objects and CTEs use the same
/// identifier rules at creation and lookup.
#[test]
fn quoted_and_unquoted_view_names_coexist() {
    let store = Store::new();
    ok(&store, "owner", "create view Orders as select 1 as n");
    ok(&store, "owner", r#"create view "Orders" as select 2 as n"#);
    for name in ["Orders", "ORDERS", "orders", r#""orders""#] {
        assert_eq!(ok(&store, "owner", &format!("select n from {name}")), ["1"]);
    }
    assert_eq!(ok(&store, "owner", r#"select n from "Orders""#), ["2"]);
    assert_eq!(
        ok(
            &store,
            "owner",
            r#"with "Orders" as (select n + 10 as n from ORDERS) select n from "Orders""#
        ),
        ["11"]
    );
    assert_eq!(
        ok(
            &store,
            "owner",
            r#"with Orders as (select n + 10 as n from "Orders") select n from orders"#
        ),
        ["12"]
    );
}

#[test]
fn a_view_stores_its_query_bound_to_object_ids() {
    let store = with_view();
    let c = store.0.lock().unwrap();
    let v = &c.views["lakespace.public.v"];
    assert_eq!(v.new.sources, ["t1"]);
    assert!(
        v.new.definition.contains(r#""lakespace$object"."t1"."s""#),
        "{}",
        v.new.definition
    );
    assert!(!v.new.definition.contains("emp"), "{}", v.new.definition);
    let columns: Vec<(&str, &str)> = v
        .new
        .columns
        .iter()
        .map(|c| (c.name.as_str(), c.data_type.as_str()))
        .collect();
    assert_eq!(columns, [("who", "VARCHAR"), ("pay", "INT")]);
    assert_eq!(v.new.owner_role.as_deref(), Some("owner"));
    assert_eq!(v.new.comment.as_deref(), Some("pay by name"));
}

#[test]
fn reading_a_view_applies_the_sources_policies_to_the_reader() {
    let store = with_view();
    let q = "select who, pay from v order by who";
    assert_eq!(ok(&store, "owner", q), ["ana|300", "bo|200", "cy|100"]);
    // The analyst's row filter and mask on emp apply through the view.
    assert_eq!(ok(&store, "analyst", q), ["ana|NULL", "bo|NULL"]);
    // Aliases, joins and views in subqueries expand the same way.
    assert_eq!(
        ok(
            &store,
            "analyst",
            "select count(*) from v as x join v y on x.who = y.who \
             where x.who in (select who from public.v)"
        ),
        ["2"]
    );
}

#[test]
fn a_view_needs_a_grant_on_itself_and_on_every_source() {
    let store = with_view();
    let q = "select * from v";
    assert_eq!(
        code(run(&store, Tables::Created, "noview", q)),
        ErrorCode::PermissionDenied
    );
    assert_eq!(
        code(run(&store, Tables::Created, "nosource", q)),
        ErrorCode::PermissionDenied
    );
    // A policy on the view itself is refused, not ignored.
    assert_eq!(
        code(run(&store, Tables::Created, "masked", q)),
        ErrorCode::FeatureUnsupported
    );
    // A role that cannot read a source cannot create a view of it.
    assert_eq!(
        code(run(
            &store,
            Tables::Created,
            "nosource",
            "create view w as select * from emp"
        )),
        ErrorCode::PermissionDenied
    );
}

#[test]
fn views_read_views() {
    let store = with_view();
    ok(
        &store,
        "owner",
        "create view top as select who from v where pay > 150",
    );
    assert_eq!(
        store.0.lock().unwrap().views["lakespace.public.top"]
            .new
            .sources,
        ["v1"]
    );
    assert_eq!(
        ok(&store, "analyst", "select * from top order by who"),
        Vec::<String>::new()
    );
    assert_eq!(
        ok(&store, "owner", "select * from top order by who"),
        ["ana", "bo"]
    );
}

#[test]
fn a_renamed_source_keeps_the_view_and_a_new_namesake_is_not_read() {
    let store = with_view();
    store.rename_table(EMP, "lakespace.public.staff");
    store
        .0
        .lock()
        .unwrap()
        .tables
        .insert(EMP.into(), "t2".into());
    assert_eq!(
        run(
            &store,
            Tables::Renamed,
            "owner",
            "select who from v order by who"
        )
        .unwrap(),
        ["ana", "bo", "cy"]
    );
}

#[test]
fn a_changed_column_type_invalidates_the_view() {
    let store = with_view();
    assert_eq!(
        code(run(&store, Tables::Retyped, "owner", "select * from v")),
        ErrorCode::TypeMismatch
    );
    assert!(store.invalid("lakespace.public.v").is_some());
    // Once invalid it stays invalid, also where the types match again.
    assert_eq!(
        code(run(&store, Tables::Created, "owner", "select * from v")),
        ErrorCode::TypeMismatch
    );
    assert_eq!(
        code(run(&store, Tables::Created, "owner", "describe view v")),
        ErrorCode::TypeMismatch
    );
}

#[test]
fn a_missing_column_invalidates_the_view() {
    let store = with_view();
    assert_eq!(
        code(run(&store, Tables::Narrowed, "owner", "select * from v")),
        ErrorCode::TypeMismatch
    );
    assert!(store.invalid("lakespace.public.v").is_some());
}

#[test]
fn drop_restrict_refuses_a_read_source_and_cascade_drops_its_views() {
    let store = with_view();
    ok(&store, "owner", "create view top as select who from v");
    assert_eq!(
        code(run(&store, Tables::Created, "owner", "drop table emp")),
        ErrorCode::DependentObjects
    );
    assert_eq!(
        code(run(
            &store,
            Tables::Created,
            "owner",
            "drop view v restrict"
        )),
        ErrorCode::DependentObjects
    );
    assert_eq!(
        store.view_names(),
        ["lakespace.public.top", "lakespace.public.v"]
    );
    ok(&store, "owner", "drop table emp cascade");
    assert!(store.view_names().is_empty());
}

#[test]
fn drop_view_and_if_exists() {
    let store = with_view();
    assert_eq!(
        code(run(&store, Tables::Created, "analyst", "drop view v")),
        ErrorCode::PermissionDenied
    );
    ok(&store, "owner", "drop view v");
    assert!(store.view_names().is_empty());
    assert_eq!(
        code(run(&store, Tables::Created, "owner", "drop view v")),
        ErrorCode::ObjectNotFound
    );
    ok(&store, "owner", "drop view if exists v");
}

#[test]
fn create_view_refusals() {
    let store = with_view();
    let refused = [
        ("create view v as select 1 as a", ErrorCode::ObjectExists),
        ("create view emp as select 1 as a", ErrorCode::ObjectExists),
        (
            "create secure view s as select name from emp",
            ErrorCode::FeatureUnsupported,
        ),
        (
            "create view s as select * from emp at (snapshot => 1)",
            ErrorCode::FeatureUnsupported,
        ),
        (
            "create view s as select table_name from information_schema.tables",
            ErrorCode::FeatureUnsupported,
        ),
        (
            "create view s (a) as select name, salary from emp",
            ErrorCode::SyntaxError,
        ),
        (
            "create view s as select name, name from emp",
            ErrorCode::AmbiguousName,
        ),
    ];
    for (sql, expected) in refused {
        assert_eq!(
            code(run(&store, Tables::Created, "owner", sql)),
            expected,
            "{sql}"
        );
    }
    assert_eq!(
        code(run(
            &store,
            Tables::Created,
            "analyst",
            "create view s as select name from emp"
        )),
        ErrorCode::PermissionDenied
    );
    ok(
        &store,
        "owner",
        "create view if not exists v as select 1 as a",
    );
    assert_eq!(store.view_names(), ["lakespace.public.v"]);
}

/// NSQL-DDL-002 (session half): `CREATE OR REPLACE VIEW` replaces the view
/// in place, keeping its object ID, so views that read it stay bound; it
/// needs `OWNERSHIP` of the view, creates one that does not exist, and
/// clears an invalid mark. The catalog-stack test checks that a concurrent
/// reader sees the old or the new view.
#[test]
fn create_or_replace_view_replaces_in_place() {
    let store = with_view();
    ok(&store, "owner", "create view top as select who from v");
    let replace = "create or replace view v (who, pay) as \
                   select name, salary * 2 from emp where dept = 'eng'";
    // A role without OWNERSHIP of v changes nothing, even with CREATE.
    assert_eq!(
        code(run(&store, Tables::Created, "builder", replace)),
        ErrorCode::PermissionDenied
    );
    assert_eq!(
        ok(&store, "owner", "select pay from v order by pay"),
        ["100", "200", "300"]
    );
    ok(&store, "owner", replace);
    {
        let c = store.0.lock().unwrap();
        let v = &c.views["lakespace.public.v"];
        assert_eq!(v.id, "v1");
        assert_eq!(v.new.comment, None);
        // top still reads v by its ID.
        assert_eq!(c.views["lakespace.public.top"].new.sources, ["v1"]);
    }
    assert_eq!(
        ok(&store, "owner", "select pay from v order by pay"),
        ["400", "600"]
    );
    assert_eq!(
        ok(&store, "owner", "select who from top order by who"),
        ["ana", "bo"]
    );
    // An invalid view is valid again once replaced with a query that fits.
    assert_eq!(
        code(run(&store, Tables::Narrowed, "owner", "select * from v")),
        ErrorCode::TypeMismatch
    );
    assert!(store.invalid("lakespace.public.v").is_some());
    ok(
        &store,
        "owner",
        "create or replace view v (who, pay) as select name, salary from emp",
    );
    assert_eq!(store.invalid("lakespace.public.v"), None);
    // Without a view of the name it creates one, with CREATE alone.
    run(
        &store,
        Tables::Created,
        "builder",
        "create or replace view fresh as select name from emp",
    )
    .unwrap();
    assert_eq!(
        store.0.lock().unwrap().views["lakespace.public.fresh"]
            .new
            .owner_role
            .as_deref(),
        Some("builder")
    );
    for (sql, expected) in [
        // A table holds the name.
        (
            "create or replace view emp as select 1 as a",
            ErrorCode::ObjectExists,
        ),
        (
            "create or replace view if not exists v as select 1 as a",
            ErrorCode::PropertyConflict,
        ),
    ] {
        assert_eq!(
            code(run(&store, Tables::Created, "owner", sql)),
            expected,
            "{sql}"
        );
    }
}

#[test]
fn describe_and_listing_show_the_view_columns_under_the_readers_policy() {
    let store = with_view();
    let described = ok(&store, "owner", "describe view v");
    assert_eq!(described.len(), 2, "{described:?}");
    assert!(described[0].starts_with("who|"), "{described:?}");
    assert!(described[1].starts_with("pay|"), "{described:?}");
    assert_eq!(
        code(run(&store, Tables::Created, "owner", "describe table v")),
        ErrorCode::ObjectNotFound
    );
    let shown = ok(&store, "analyst", "show views");
    assert_eq!(shown.len(), 1, "{shown:?}");
    assert!(
        shown[0].starts_with("v|lakespace|public|owner|"),
        "{shown:?}"
    );
}
