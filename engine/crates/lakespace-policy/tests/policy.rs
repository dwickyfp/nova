//! The policy engine end to end: a governance script as the Ranger
//! migration tool writes it, loaded, compiled, and applied by the planner to
//! queries under each role.

use std::future::Future;
use std::sync::Arc;

use arrow::array::{ArrayRef, Int64Array, StringArray};
use arrow::datatypes::{Field, Schema};
use arrow::record_batch::RecordBatch;
use arrow::util::display::{ArrayFormatter, FormatOptions};
use datafusion::catalog::{
    CatalogProvider, MemoryCatalogProvider, MemorySchemaProvider, SchemaProvider,
};
use datafusion::datasource::MemTable;
use lakespace_policy::{Governance, LakeSpacePolicy, Object};
use lakespace_sql::error::{ErrorCode, Result};
use lakespace_sql::plan::LakeSpaceSession;
use lakespace_sql::plan::policy::PolicyProvider;

/// What `python -m app.integrations.ranger.migrate` writes for two Ranger
/// roles, a table grant, a schema-wide grant, a row filter and a mask.
const SCRIPT: &str = "
-- Roles
CREATE ROLE IF NOT EXISTS analyst;
CREATE ROLE IF NOT EXISTS reader;

-- Role membership
GRANT ROLE analyst TO USER alice;
GRANT ROLE analyst TO ROLE reader;
GRANT ROLE reader TO USER bob;

-- Database and schema usage
GRANT USAGE ON DATABASE sales TO ROLE analyst;
GRANT USAGE ON SCHEMA sales.PUBLIC TO ROLE analyst;
GRANT USAGE ON DATABASE sales TO ROLE reader;
GRANT USAGE ON SCHEMA sales.PUBLIC TO ROLE reader;

-- Object grants
GRANT SELECT ON TABLE sales.PUBLIC.orders TO ROLE analyst;
GRANT SELECT ON TABLE sales.PUBLIC.customers TO ROLE analyst;
GRANT SELECT ON ALL TABLES IN SCHEMA sales.PUBLIC TO ROLE reader;

-- Row access and masking policies
CREATE ROW ACCESS POLICY sales.PUBLIC.rap_orders
  ON (region VARCHAR)
  COMMENT = 'Migrated from Ranger policy 5'
  AS CASE
       WHEN CURRENT_ROLE() IN (analyst) THEN region = 'north'
       ELSE TRUE
     END;
ALTER TABLE sales.PUBLIC.orders ADD ROW ACCESS POLICY sales.PUBLIC.rap_orders ON (region);
CREATE MASKING POLICY sales.PUBLIC.mask_customers_email
  ON (val VARCHAR)
  COMMENT = 'Migrated from Ranger policy 6'
  AS CASE
       WHEN CURRENT_ROLE() IN (analyst) THEN MASK_HASH(val)
       WHEN CURRENT_ROLE() IN (reader) THEN NULL
       ELSE val
     END;
ALTER TABLE sales.PUBLIC.customers ALTER COLUMN email SET MASKING POLICY sales.PUBLIC.mask_customers_email;
";

/// Unoptimized DataFusion builds need more stack than a test thread has.
fn block_on<T: Send + 'static>(f: impl Future<Output = T> + Send + 'static) -> T {
    std::thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(move || {
            tokio::runtime::Builder::new_current_thread()
                .build()
                .unwrap()
                .block_on(f)
        })
        .unwrap()
        .join()
        .unwrap()
}

fn table(columns: Vec<(&str, ArrayRef)>) -> Arc<MemTable> {
    let schema = Arc::new(Schema::new(
        columns
            .iter()
            .map(|(n, a)| Field::new(*n, a.data_type().clone(), true))
            .collect::<Vec<_>>(),
    ));
    let batch = RecordBatch::try_new(
        schema.clone(),
        columns.into_iter().map(|(_, a)| a).collect(),
    )
    .unwrap();
    Arc::new(MemTable::try_new(schema, vec![vec![batch]]).unwrap())
}

/// A session over `sales.public.orders` and `sales.public.customers`.
fn tables() -> LakeSpaceSession {
    let session = LakeSpaceSession::new();
    let catalog: Arc<dyn CatalogProvider> = Arc::new(MemoryCatalogProvider::new());
    session.context().register_catalog("sales", catalog.clone());
    let schema: Arc<dyn SchemaProvider> = Arc::new(MemorySchemaProvider::new());
    catalog.register_schema("public", schema.clone()).unwrap();
    let orders = table(vec![
        ("id", Arc::new(Int64Array::from(vec![1, 2, 3]))),
        (
            "region",
            Arc::new(StringArray::from(vec!["north", "south", "north"])),
        ),
    ]);
    let customers = table(vec![
        ("name", Arc::new(StringArray::from(vec!["ana"]))),
        (
            "email",
            Arc::new(StringArray::from(vec!["ana@example.com"])),
        ),
    ]);
    schema.register_table("orders".into(), orders).unwrap();
    schema
        .register_table("customers".into(), customers)
        .unwrap();
    // A table the script grants nothing on.
    schema
        .register_table(
            "secrets".into(),
            table(vec![("x", Arc::new(Int64Array::from(vec![1])))]),
        )
        .unwrap();
    session
}

async fn compiled(script: &str) -> Result<Arc<LakeSpacePolicy>> {
    let governance = Governance::load(script)?;
    Ok(Arc::new(
        LakeSpacePolicy::compile(governance, &tables()).await?,
    ))
}

/// Rows of `sql` as `user` with `role` active, each row `a|b` with NULL.
async fn query(
    policy: Arc<LakeSpacePolicy>,
    user: &str,
    role: &str,
    sql: &str,
) -> Result<Vec<String>> {
    let mut session = tables();
    session.set_policy_provider(policy);
    session.set_user(user);
    session.set_role(role);
    let batches = session.collect(sql).await?;
    let options = FormatOptions::default().with_null("NULL");
    let mut rows = vec![];
    for batch in &batches {
        let formatters: Vec<_> = batch
            .columns()
            .iter()
            .map(|c| ArrayFormatter::try_new(c.as_ref(), &options).unwrap())
            .collect();
        for row in 0..batch.num_rows() {
            rows.push(
                formatters
                    .iter()
                    .map(|f| f.value(row).to_string())
                    .collect::<Vec<_>>()
                    .join("|"),
            );
        }
    }
    Ok(rows)
}

fn run(user: &str, role: &str, sql: &str) -> Result<Vec<String>> {
    let (user, role, sql) = (user.to_owned(), role.to_owned(), sql.to_owned());
    block_on(async move { query(compiled(SCRIPT).await?, &user, &role, &sql).await })
}

#[test]
fn the_row_filter_applies_to_the_role_it_names_and_the_roles_inheriting_it() {
    let sql = "SELECT id, region FROM sales.public.orders ORDER BY id";
    assert_eq!(
        run("alice", "analyst", sql).unwrap(),
        ["1|north", "3|north"]
    );
    // reader inherits analyst's grants, so it reads analyst's filter too:
    // inheriting a role never reads more than the role itself.
    assert_eq!(run("bob", "reader", sql).unwrap(), ["1|north", "3|north"]);
}

#[test]
fn a_mask_replaces_the_column_with_the_branch_for_the_role() {
    let sql = "SELECT name, email FROM sales.public.customers";
    let analyst = run("alice", "analyst", sql).unwrap();
    assert_eq!(analyst.len(), 1);
    let (name, email) = analyst[0].split_once('|').unwrap();
    assert_eq!(name, "ana");
    assert_eq!(
        email.len(),
        64,
        "a SHA-256 hex digest, not the address: {email}"
    );
    assert!(!email.contains("ana@"));
    assert_eq!(run("bob", "reader", sql).unwrap(), ["ana|NULL"]);
}

#[test]
fn the_masked_value_reaches_every_reference_to_the_column() {
    let sql = "SELECT count(*) FROM sales.public.customers WHERE email = 'ana@example.com'";
    // The filter reads the masked value, so it cannot probe the address.
    assert_eq!(run("bob", "reader", sql).unwrap(), ["0"]);
}

#[test]
fn a_table_without_a_grant_is_refused() {
    let refused = run("alice", "analyst", "SELECT x FROM sales.public.secrets").unwrap_err();
    assert_eq!(refused.code, ErrorCode::PermissionDenied);
    // reader's schema-wide grant covers it.
    assert_eq!(
        run("bob", "reader", "SELECT x FROM sales.public.secrets").unwrap(),
        ["1"]
    );
}

#[test]
fn an_unknown_role_reads_nothing() {
    for role in ["nobody", "ANALYST", "accountadmin"] {
        let refused = run("alice", role, "SELECT id FROM sales.public.orders").unwrap_err();
        assert_eq!(refused.code, ErrorCode::PermissionDenied, "{role}");
    }
}

#[test]
fn select_needs_usage_on_the_database_and_schema() {
    let script = "
        CREATE ROLE r;
        GRANT ROLE r TO USER u;
        GRANT USAGE ON DATABASE sales TO ROLE r;
        GRANT SELECT ON TABLE sales.public.orders TO ROLE r;";
    let g = Governance::load(script).unwrap();
    let orders = ("sales".to_owned(), "public".to_owned(), "orders".to_owned());
    assert!(!g.may_read("r", &orders));
    let g = Governance::load(&format!(
        "{script} GRANT USAGE ON SCHEMA sales.public TO ROLE r;"
    ))
    .unwrap();
    assert!(g.may_read("r", &orders));
    assert!(g.has_privilege("r", "USAGE", &Object::Database("sales".into())));
}

/// An object's owner holds every privilege on it (grammar/governance.md
/// section 2): the role that owns a table reads it and changes its rows
/// without a grant, and so does a role that inherits the owner. Ownership
/// covers the object only: it still needs `USAGE` on the database and
/// schema, and owning the schema gives nothing on its tables.
#[test]
fn the_owner_of_a_table_holds_every_privilege_on_it() {
    let script = "
        CREATE ROLE builder;
        CREATE ROLE heir;
        CREATE ROLE keeper;
        GRANT ROLE builder TO ROLE heir;
        GRANT USAGE ON DATABASE sales TO ROLE builder;
        GRANT USAGE ON SCHEMA sales.public TO ROLE builder;
        GRANT USAGE ON DATABASE sales TO ROLE keeper;
        GRANT OWNERSHIP ON TABLE sales.public.orders TO ROLE builder;
        GRANT OWNERSHIP ON SCHEMA sales.public TO ROLE keeper;";
    let g = Governance::load(script).unwrap();
    let orders = ("sales".to_owned(), "public".to_owned(), "orders".to_owned());
    let customers = (
        "sales".to_owned(),
        "public".to_owned(),
        "customers".to_owned(),
    );
    for role in ["builder", "heir"] {
        assert!(g.may_read(role, &orders), "{role}");
        assert!(!g.may_read(role, &customers), "{role}");
        // SELECT asked as a privilege answers as reading does.
        assert!(g.may_ddl(role, "SELECT", &Object::Table(orders.clone())));
        assert!(!g.may_ddl(role, "SELECT", &Object::Table(customers.clone())));
        for change in ["INSERT", "UPDATE", "DELETE"] {
            assert!(
                g.may_ddl(role, change, &Object::Table(orders.clone())),
                "{role} {change}"
            );
        }
    }
    // The schema's owner has USAGE on it through ownership, but no table.
    assert!(g.has_privilege(
        "keeper",
        "USAGE",
        &Object::Schema("sales".into(), "public".into())
    ));
    assert!(!g.may_read("keeper", &orders));
    // Without USAGE on the schema the owner reads nothing.
    let g = Governance::load(
        "CREATE ROLE builder;
         GRANT USAGE ON DATABASE sales TO ROLE builder;
         GRANT OWNERSHIP ON TABLE sales.public.orders TO ROLE builder;",
    )
    .unwrap();
    assert!(!g.may_read("builder", &orders));
}

#[test]
fn a_user_activates_granted_roles_and_the_roles_they_inherit() {
    let policy = block_on(async { compiled(SCRIPT).await.unwrap() });
    let may = |u: &str, r: &str| policy.may_activate(u, r).unwrap();
    assert!(may("alice", "analyst"));
    assert!(!may("alice", "reader"));
    assert!(may("bob", "reader"));
    assert!(may("bob", "analyst"), "reader inherits analyst");
    assert!(
        !may("alice", "ANALYST"),
        "names are exact; no case substitution"
    );
    assert!(!may("carol", "analyst"));
    assert!(!may("alice", "nobody"));
}

/// Roles for the inheritance tests: `d` inherits `c`, which inherits `a`;
/// `b` inherits `a`; `e` holds its own grants and inherits nothing.
const INHERITANCE: &str = "
    CREATE ROLE a;
    CREATE ROLE b;
    CREATE ROLE c;
    CREATE ROLE d;
    CREATE ROLE e;
    GRANT ROLE a TO USER u;
    GRANT ROLE b TO USER u;
    GRANT ROLE d TO USER u;
    GRANT ROLE e TO USER u;
    GRANT USAGE ON DATABASE sales TO ROLE a;
    GRANT USAGE ON SCHEMA sales.public TO ROLE a;
    GRANT SELECT ON TABLE sales.public.orders TO ROLE a;
    GRANT SELECT ON TABLE sales.public.customers TO ROLE a;
    GRANT USAGE ON DATABASE sales TO ROLE e;
    GRANT USAGE ON SCHEMA sales.public TO ROLE e;
    GRANT SELECT ON TABLE sales.public.orders TO ROLE e;
    GRANT SELECT ON TABLE sales.public.customers TO ROLE e;
    GRANT ROLE a TO ROLE b;
    GRANT ROLE a TO ROLE c;
    GRANT ROLE c TO ROLE d;";

fn rows_as(script: String, role: &'static str, sql: &'static str) -> Vec<String> {
    block_on(async move {
        query(compiled(&script).await.unwrap(), "u", role, sql)
            .await
            .unwrap()
    })
}

#[test]
fn a_role_reads_the_branches_of_every_role_it_inherits() {
    let script = format!(
        "{INHERITANCE}
        CREATE ROW ACCESS POLICY sales.public.p ON (r VARCHAR) AS CASE
            WHEN CURRENT_ROLE() IN (a) THEN r = 'south'
            WHEN CURRENT_ROLE() = b THEN TRUE
            ELSE FALSE END;
        ALTER TABLE sales.public.orders ADD ROW ACCESS POLICY sales.public.p ON (region);"
    );
    let sql = "SELECT id FROM sales.public.orders ORDER BY id";
    let rows = |role| rows_as(script.clone(), role, sql);
    assert_eq!(rows("a"), ["2"], "direct");
    assert_eq!(rows("b"), ["2"], "b's TRUE does not lift a's filter");
    assert_eq!(rows("c"), ["2"], "inherited, no branch of its own");
    assert_eq!(rows("d"), ["2"], "inherited over two levels");
    assert!(
        rows("e").is_empty(),
        "no branch names e or a role it inherits"
    );
}

#[test]
fn conflicting_row_filters_keep_only_rows_every_branch_keeps() {
    let script = format!(
        "{INHERITANCE}
        CREATE ROW ACCESS POLICY sales.public.p ON (r VARCHAR) AS CASE
            WHEN CURRENT_ROLE() = a THEN r = 'north'
            WHEN CURRENT_ROLE() = c THEN r = 'south'
            ELSE TRUE END;
        ALTER TABLE sales.public.orders ADD ROW ACCESS POLICY sales.public.p ON (region);"
    );
    let sql = "SELECT id FROM sales.public.orders ORDER BY id";
    assert_eq!(rows_as(script.clone(), "a", sql), ["1", "3"]);
    assert!(
        rows_as(script.clone(), "c", sql).is_empty(),
        "north AND south"
    );
    assert!(rows_as(script.clone(), "d", sql).is_empty());
    assert_eq!(rows_as(script, "e", sql), ["1", "2", "3"], "ELSE");
}

#[test]
fn the_most_restrictive_mask_of_the_inherited_roles_applies() {
    let mask = |branches: &str| {
        format!(
            "{INHERITANCE}
            CREATE MASKING POLICY sales.public.m ON (v VARCHAR) AS CASE
                {branches}
                ELSE v END;
            ALTER TABLE sales.public.customers ALTER COLUMN email SET MASKING POLICY sales.public.m;"
        )
    };
    let email = |script: String, role| {
        rows_as(script, role, "SELECT email FROM sales.public.customers")
            .pop()
            .unwrap()
    };
    // a: hash; c: shape. d inherits c and a: the shape reveals less.
    let script = mask(
        "WHEN CURRENT_ROLE() = a THEN MASK_HASH(v)
         WHEN CURRENT_ROLE() = c THEN MASK_SHAPE(v)",
    );
    assert_eq!(email(script.clone(), "a").len(), 64);
    assert_eq!(email(script.clone(), "c"), "xxx@xxxxxxx.xxx");
    assert_eq!(email(script.clone(), "d"), "xxx@xxxxxxx.xxx");
    assert_eq!(email(script, "e"), "ana@example.com", "ELSE");
    // The order of the branches does not change the outcome.
    let script = mask(
        "WHEN CURRENT_ROLE() = c THEN MASK_SHAPE(v)
         WHEN CURRENT_ROLE() = a THEN MASK_HASH(v)",
    );
    assert_eq!(email(script, "d"), "xxx@xxxxxxx.xxx");
    // NULL wins over everything; a constant over any function of the value;
    // the value itself loses to every mask.
    let script = mask(
        "WHEN CURRENT_ROLE() = a THEN NULL
         WHEN CURRENT_ROLE() = c THEN 'hidden'",
    );
    assert_eq!(email(script, "d"), "NULL");
    let script = mask(
        "WHEN CURRENT_ROLE() = a THEN MASK_SHAPE(v)
         WHEN CURRENT_ROLE() = c THEN 'hidden'",
    );
    assert_eq!(email(script, "d"), "hidden");
    let script = mask(
        "WHEN CURRENT_ROLE() = a THEN MASK_HASH(v)
         WHEN CURRENT_ROLE() = c THEN v",
    );
    assert_eq!(email(script, "d").len(), 64);
    // Two branches of the same rank: the earlier one.
    let script = mask(
        "WHEN CURRENT_ROLE() = c THEN UPPER(v)
         WHEN CURRENT_ROLE() = a THEN LOWER(v)",
    );
    assert_eq!(email(script, "d"), "ANA@EXAMPLE.COM");
}

#[test]
fn the_policy_follows_the_role_use_role_activates() {
    let script = format!(
        "{INHERITANCE}
        CREATE ROW ACCESS POLICY sales.public.p ON (r VARCHAR) AS CASE
            WHEN CURRENT_ROLE() = a THEN r = 'south'
            ELSE TRUE END;
        ALTER TABLE sales.public.orders ADD ROW ACCESS POLICY sales.public.p ON (region);"
    );
    let rows = block_on(async move {
        let policy = compiled(&script).await.unwrap();
        let mut session = tables();
        session.set_policy_provider(policy);
        session.set_user("u");
        session.set_role("e");
        let sql = "SELECT id FROM sales.public.orders ORDER BY id";
        let mut seen = vec![];
        for role in ["e", "d", "e", "b"] {
            session.execute(&format!("USE ROLE {role}")).await.unwrap();
            let batches = session.collect(sql).await.unwrap();
            seen.push(batches.iter().map(|b| b.num_rows()).sum::<usize>());
        }
        seen
    });
    // e reads every row; d (a through c) and b (a) read a's filter.
    assert_eq!(rows, [3, 1, 3, 1]);
}

#[test]
fn the_revision_follows_the_script() {
    let a = Governance::load(SCRIPT).unwrap();
    let b = Governance::load(SCRIPT).unwrap();
    let c = Governance::load(&format!("{SCRIPT}\nCREATE ROLE extra;")).unwrap();
    assert_eq!(a.revision(), b.revision());
    assert_ne!(a.revision(), c.revision());
}

#[test]
fn loading_fails_closed() {
    let cases = [
        ("SELECT 1;", ErrorCode::FeatureUnsupported),
        ("GRANT ROLE missing TO USER u;", ErrorCode::ObjectNotFound),
        ("CREATE ROLE a; GRANT SELECT ON TABLE sales.public.orders TO ROLE b;", ErrorCode::ObjectNotFound),
        ("CREATE ROLE a; CREATE ROLE a;", ErrorCode::ObjectExists),
        ("CREATE OR REPLACE ROLE a;", ErrorCode::FeatureUnsupported),
        ("CREATE ROLE a; CREATE ROLE b; GRANT ROLE a TO ROLE b; GRANT ROLE b TO ROLE a;", ErrorCode::FeatureUnsupported),
        ("CREATE ROLE a; GRANT SELECT ON TABLE orders TO ROLE a;", ErrorCode::FeatureUnsupported),
        ("CREATE ROLE a; GRANT SELECT ON TABLE public.orders TO ROLE a;", ErrorCode::FeatureUnsupported),
        ("ALTER TABLE sales.public.orders ADD ROW ACCESS POLICY sales.public.p ON (region);", ErrorCode::ObjectNotFound),
        (
            "CREATE MASKING POLICY sales.public.m ON (v VARCHAR, w VARCHAR) AS CASE WHEN CURRENT_ROLE() = a THEN v ELSE v END;",
            ErrorCode::SyntaxError,
        ),
        (
            "CREATE ROW ACCESS POLICY sales.public.p ON (r VARCHAR) AS CASE WHEN CURRENT_ROLE() = a THEN TRUE ELSE FALSE END;
             ALTER TABLE sales.public.orders ADD ROW ACCESS POLICY sales.public.p ON (region);
             ALTER TABLE sales.public.orders ADD ROW ACCESS POLICY sales.public.p ON (region);",
            ErrorCode::ObjectExists,
        ),
        (
            "CREATE ROW ACCESS POLICY sales.public.p ON (r VARCHAR) AS CASE WHEN CURRENT_ROLE() = a THEN TRUE ELSE FALSE END;
             ALTER TABLE sales.public.orders ADD ROW ACCESS POLICY sales.public.p ON (region, id);",
            ErrorCode::FeatureUnsupported,
        ),
    ];
    for (script, code) in cases {
        let refused = Governance::load(script).unwrap_err();
        assert_eq!(refused.code, code, "{script}: {}", refused.message);
    }
}

#[test]
fn a_policy_that_does_not_compile_refuses_the_load() {
    let grants = "CREATE ROLE a;";
    for policy in [
        // Not a BOOLEAN.
        "CREATE ROW ACCESS POLICY sales.public.p ON (r VARCHAR) AS CASE WHEN CURRENT_ROLE() = a THEN r ELSE TRUE END;
         ALTER TABLE sales.public.orders ADD ROW ACCESS POLICY sales.public.p ON (region);",
        // A column the policy does not bind.
        "CREATE ROW ACCESS POLICY sales.public.p ON (r VARCHAR) AS CASE WHEN CURRENT_ROLE() = a THEN id = 1 ELSE TRUE END;
         ALTER TABLE sales.public.orders ADD ROW ACCESS POLICY sales.public.p ON (region);",
        // A column the table does not have.
        "CREATE MASKING POLICY sales.public.m ON (v VARCHAR) AS CASE WHEN CURRENT_ROLE() = a THEN NULL ELSE v END;
         ALTER TABLE sales.public.orders ALTER COLUMN missing SET MASKING POLICY sales.public.m;",
    ] {
        let script = format!("{grants}{policy}");
        let refused = block_on(async move { compiled(&script).await.map(|_| ()) }).unwrap_err();
        assert!(refused.message.contains("does not compile"), "{}", refused.message);
    }
}

#[test]
fn quoted_names_keep_their_case() {
    let script = r#"
        CREATE ROLE "Analyst";
        GRANT ROLE "Analyst" TO USER u;
        GRANT USAGE ON DATABASE sales TO ROLE "Analyst";
        GRANT USAGE ON SCHEMA sales.public TO ROLE "Analyst";
        GRANT SELECT ON TABLE sales.public.orders TO ROLE "Analyst";"#;
    let g = Governance::load(script).unwrap();
    assert!(g.may_activate("u", "Analyst"));
    assert!(!g.may_activate("u", "analyst"));
}

#[test]
fn ddl_needs_usage_and_create_on_the_schema_or_ownership_of_the_table() {
    use datafusion::common::TableReference;
    use lakespace_sql::plan::policy::{Privilege, Securable};
    let script = "
        CREATE ROLE builder;
        CREATE ROLE owner;
        CREATE ROLE heir;
        CREATE ROLE stranger;
        GRANT USAGE ON DATABASE sales TO ROLE builder;
        GRANT USAGE ON SCHEMA sales.public TO ROLE builder;
        GRANT CREATE TABLE ON SCHEMA sales.public TO ROLE builder;
        GRANT CREATE TABLE ON SCHEMA sales.public TO ROLE stranger;
        GRANT USAGE ON DATABASE sales TO ROLE owner;
        GRANT USAGE ON SCHEMA sales.public TO ROLE owner;
        GRANT OWNERSHIP ON TABLE sales.public.orders TO ROLE owner;
        GRANT ROLE owner TO ROLE heir;";
    let policy = block_on(async move { compiled(script).await.unwrap() });
    let schema = Securable::Schema {
        database: "sales".into(),
        schema: "public".into(),
    };
    let orders = Securable::Table(TableReference::full("sales", "public", "orders"));
    let customers = Securable::Table(TableReference::full("sales", "public", "customers"));
    let may = |role: &str, p: Privilege, o: &Securable| policy.may(role, p, o).unwrap();
    assert!(may("builder", Privilege::Create, &schema));
    assert!(
        !may("stranger", Privilege::Create, &schema),
        "CREATE TABLE without USAGE on the database and schema"
    );
    assert!(!may("owner", Privilege::Create, &schema));
    for p in [Privilege::Alter, Privilege::Drop, Privilege::Ownership] {
        assert!(may("owner", p, &orders), "{p:?}");
        assert!(may("heir", p, &orders), "{p:?} through inheritance");
        assert!(
            !may("owner", p, &customers),
            "{p:?} on a table it does not own"
        );
        assert!(!may("builder", p, &orders), "{p:?} by CREATE on the schema");
    }
    assert!(
        !may("owner", Privilege::Create, &orders),
        "CREATE on a table"
    );
    assert!(!may("nobody", Privilege::Create, &schema));
}

/// `USAGE` on a schema is held with `USAGE` on the schema and on its
/// database; either alone is not enough.
#[test]
fn usage_on_a_schema_needs_usage_on_its_database_too() {
    let script = "
        CREATE ROLE visitor;
        CREATE ROLE stranger;
        CREATE ROLE passer;
        GRANT USAGE ON DATABASE sales TO ROLE visitor;
        GRANT USAGE ON SCHEMA sales.public TO ROLE visitor;
        GRANT USAGE ON SCHEMA sales.public TO ROLE stranger;
        GRANT USAGE ON DATABASE sales TO ROLE passer;";
    let g = Governance::load(script).unwrap();
    let schema = Object::Schema("sales".into(), "public".into());
    assert!(g.may_ddl("visitor", "USAGE", &schema));
    assert!(
        !g.may_ddl("stranger", "USAGE", &schema),
        "no USAGE on the database"
    );
    assert!(
        !g.may_ddl("passer", "USAGE", &schema),
        "no USAGE on the schema"
    );
    assert!(!g.may_ddl(
        "visitor",
        "USAGE",
        &Object::Schema("sales".into(), "other".into())
    ));
}

#[test]
fn table_maintenance_needs_ownership_of_the_table() {
    // OPERATE is what a maintenance statement asks for on a table
    // (grammar/maintenance.md). It is not a grantable table privilege, so
    // only the owner, directly or through an inherited role, holds it.
    let script = "
        CREATE ROLE owner;
        CREATE ROLE heir;
        CREATE ROLE reader;
        CREATE ROLE homeless;
        GRANT USAGE ON DATABASE sales TO ROLE owner;
        GRANT USAGE ON SCHEMA sales.public TO ROLE owner;
        GRANT OWNERSHIP ON TABLE sales.public.orders TO ROLE owner;
        GRANT ROLE owner TO ROLE heir;
        GRANT USAGE ON DATABASE sales TO ROLE reader;
        GRANT USAGE ON SCHEMA sales.public TO ROLE reader;
        GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE sales.public.orders TO ROLE reader;
        GRANT SELECT ON ALL TABLES IN SCHEMA sales.public TO ROLE reader;
        GRANT OWNERSHIP ON TABLE sales.public.orders_archive TO ROLE homeless;";
    let g = Governance::load(script).unwrap();
    let table = |t: &str| Object::Table(("sales".into(), "public".into(), t.into()));
    let schema = Object::Schema("sales".into(), "public".into());
    assert!(g.may_ddl("reader", "UPDATE", &table("orders")));
    assert!(!g.may_ddl("reader", "UPDATE", &table("customers")));
    assert!(g.may_ddl("owner", "OPERATE", &table("orders")));
    assert!(g.may_ddl("heir", "OPERATE", &table("orders")), "inherited");
    assert!(
        !g.may_ddl("owner", "OPERATE", &table("customers")),
        "a table it does not own"
    );
    assert!(
        !g.may_ddl("reader", "OPERATE", &table("orders")),
        "reads and writes are not maintenance"
    );
    assert!(
        !g.may_ddl("homeless", "OPERATE", &table("orders_archive")),
        "ownership without USAGE on the database and schema"
    );
    assert!(
        !g.may_ddl("owner", "OPERATE", &schema),
        "OPERATE is asked on a table"
    );
    assert!(!g.may_ddl("nobody", "OPERATE", &table("orders")));
    let refused =
        Governance::load("CREATE ROLE r; GRANT OPERATE ON TABLE sales.public.orders TO ROLE r;")
            .map(|_| ());
    assert!(refused.is_err(), "OPERATE on a table is not grantable");
}

#[test]
fn ownership_has_one_holder() {
    let script = "
        CREATE ROLE a;
        CREATE ROLE b;
        GRANT OWNERSHIP ON TABLE sales.public.orders TO ROLE a;
        GRANT OWNERSHIP ON TABLE sales.public.orders TO ROLE b KEEP CURRENT GRANTS;";
    let g = Governance::load(script).unwrap();
    let orders = Object::Table(("sales".into(), "public".into(), "orders".into()));
    assert!(
        !g.has_privilege("a", "OWNERSHIP", &orders),
        "transferred away"
    );
    assert!(g.has_privilege("b", "OWNERSHIP", &orders));
    for refused in [
        "CREATE ROLE a; GRANT OWNERSHIP ON TABLE sales.public.orders TO ROLE a DROP CURRENT GRANTS;",
        "CREATE ROLE a; GRANT OWNERSHIP ON ALL TABLES IN SCHEMA sales.public TO ROLE a;",
    ] {
        let e = Governance::load(refused).unwrap_err();
        assert_eq!(
            e.code,
            ErrorCode::FeatureUnsupported,
            "{refused}: {}",
            e.message
        );
    }
}

/// A table whose columns carry Iceberg field IDs, as the Iceberg source's
/// do: `(name, field id, values)`.
fn iceberg_table(columns: Vec<(&str, i32, ArrayRef)>) -> Arc<MemTable> {
    use std::collections::HashMap;
    let schema = Arc::new(Schema::new(
        columns
            .iter()
            .map(|(n, id, a)| {
                Field::new(*n, a.data_type().clone(), true).with_metadata(HashMap::from([(
                    "PARQUET:field_id".to_owned(),
                    id.to_string(),
                )]))
            })
            .collect::<Vec<_>>(),
    ));
    let batch = RecordBatch::try_new(
        schema.clone(),
        columns.into_iter().map(|(_, _, a)| a).collect(),
    )
    .unwrap();
    Arc::new(MemTable::try_new(schema, vec![vec![batch]]).unwrap())
}

fn strings(values: &[&str]) -> ArrayRef {
    Arc::new(StringArray::from(values.to_vec()))
}

/// The two governed tables as Iceberg tables: `orders(id #1, region #2)`
/// and `customers(name #1, email #2)`.
fn iceberg_orders() -> Arc<MemTable> {
    iceberg_table(vec![
        ("id", 1, Arc::new(Int64Array::from(vec![1, 2, 3]))),
        ("region", 2, strings(&["north", "south", "north"])),
    ])
}

fn iceberg_customers() -> Arc<MemTable> {
    iceberg_table(vec![
        ("name", 1, strings(&["ana"])),
        ("email", 2, strings(&["ana@example.com"])),
    ])
}

/// A session over `sales.public.orders` and `sales.public.customers`.
fn session_with(orders: Arc<MemTable>, customers: Arc<MemTable>) -> LakeSpaceSession {
    let session = LakeSpaceSession::new();
    let catalog: Arc<dyn CatalogProvider> = Arc::new(MemoryCatalogProvider::new());
    session.context().register_catalog("sales", catalog.clone());
    let schema: Arc<dyn SchemaProvider> = Arc::new(MemorySchemaProvider::new());
    catalog.register_schema("public", schema.clone()).unwrap();
    schema.register_table("orders".into(), orders).unwrap();
    schema
        .register_table("customers".into(), customers)
        .unwrap();
    session
}

/// `sql` as `user` with `role`, on tables changed after the policy was
/// compiled against [`iceberg_orders`] and [`iceberg_customers`].
fn run_after_change(
    script: &'static str,
    orders: fn() -> Arc<MemTable>,
    customers: fn() -> Arc<MemTable>,
    user: &'static str,
    role: &'static str,
    sql: &'static str,
) -> Result<Vec<String>> {
    block_on(async move {
        let governance = Governance::load(script)?;
        let compiled_on = session_with(iceberg_orders(), iceberg_customers());
        let policy = Arc::new(LakeSpacePolicy::compile(governance, &compiled_on).await?);
        let mut session = session_with(orders(), customers());
        session.set_policy_provider(policy);
        session.set_user(user);
        session.set_role(role);
        rows(session.collect(sql).await?)
    })
}

fn rows(batches: Vec<RecordBatch>) -> Result<Vec<String>> {
    let options = FormatOptions::default().with_null("NULL");
    let mut rows = vec![];
    for batch in &batches {
        let formatters: Vec<_> = batch
            .columns()
            .iter()
            .map(|c| ArrayFormatter::try_new(c.as_ref(), &options).unwrap())
            .collect();
        for row in 0..batch.num_rows() {
            rows.push(
                formatters
                    .iter()
                    .map(|f| f.value(row).to_string())
                    .collect::<Vec<_>>()
                    .join("|"),
            );
        }
    }
    Ok(rows)
}

#[test]
fn a_mask_never_moves_onto_a_column_that_took_its_name() {
    // RENAME COLUMN email TO email_x, then ADD COLUMN email: the masked
    // data is now email_x (field 2); the new email (field 3) is empty.
    fn renamed() -> Arc<MemTable> {
        iceberg_table(vec![
            ("name", 1, strings(&["ana"])),
            ("email_x", 2, strings(&["ana@example.com"])),
            ("email", 3, Arc::new(StringArray::from(vec![None::<&str>]))),
        ])
    }
    let sql = "SELECT email_x FROM sales.public.customers";
    let e = run_after_change(SCRIPT, iceberg_orders, renamed, "bob", "reader", sql).unwrap_err();
    assert_eq!(e.code, ErrorCode::PermissionDenied, "{}", e.message);
    // Unchanged, the mask applies.
    let sql = "SELECT email FROM sales.public.customers";
    assert_eq!(
        run_after_change(
            SCRIPT,
            iceberg_orders,
            iceberg_customers,
            "bob",
            "reader",
            sql
        )
        .unwrap(),
        ["NULL"]
    );
}

#[test]
fn a_row_filter_never_moves_onto_a_column_that_took_its_name() {
    // RENAME COLUMN region TO region_old, then ADD COLUMN region holding
    // the value analyst's filter keeps.
    fn renamed() -> Arc<MemTable> {
        iceberg_table(vec![
            ("id", 1, Arc::new(Int64Array::from(vec![1, 2, 3]))),
            ("region_old", 2, strings(&["north", "south", "north"])),
            ("region", 3, strings(&["north", "north", "north"])),
        ])
    }
    let sql = "SELECT id FROM sales.public.orders ORDER BY id";
    let e =
        run_after_change(SCRIPT, renamed, iceberg_customers, "alice", "analyst", sql).unwrap_err();
    assert_eq!(e.code, ErrorCode::PermissionDenied, "{}", e.message);
}

#[test]
fn a_column_changed_outside_lakespace_refuses_the_table() {
    // Another writer dropped email and added a new email (field 9): the
    // name is the same, the column is not.
    fn replaced() -> Arc<MemTable> {
        iceberg_table(vec![
            ("name", 1, strings(&["ana"])),
            ("email", 9, strings(&["ana@example.com"])),
        ])
    }
    // Renamed with nothing in its place.
    fn renamed_only() -> Arc<MemTable> {
        iceberg_table(vec![
            ("name", 1, strings(&["ana"])),
            ("contact", 2, strings(&["ana@example.com"])),
        ])
    }
    for customers in [replaced as fn() -> Arc<MemTable>, renamed_only] {
        let sql = "SELECT name FROM sales.public.customers";
        let e =
            run_after_change(SCRIPT, iceberg_orders, customers, "bob", "reader", sql).unwrap_err();
        assert_eq!(e.code, ErrorCode::PermissionDenied, "{}", e.message);
    }
}

#[test]
fn a_governed_table_follows_columns_its_policies_do_not_read() {
    // ADD COLUMN phone and RENAME COLUMN name TO full_name: the policy still
    // applies, and the table serves its current columns.
    fn changed() -> Arc<MemTable> {
        iceberg_table(vec![
            ("full_name", 1, strings(&["ana"])),
            ("email", 2, strings(&["ana@example.com"])),
            ("phone", 3, strings(&["555"])),
        ])
    }
    let sql = "SELECT full_name, email, phone FROM sales.public.customers";
    assert_eq!(
        run_after_change(SCRIPT, iceberg_orders, changed, "bob", "reader", sql).unwrap(),
        ["ana|NULL|555"]
    );
}

#[test]
fn alter_table_refuses_moving_a_column_a_policy_reads() {
    const OWNED: &str = "
        CREATE ROLE IF NOT EXISTS analyst;
        GRANT ROLE analyst TO USER alice;
        GRANT USAGE ON DATABASE sales TO ROLE analyst;
        GRANT USAGE ON SCHEMA sales.public TO ROLE analyst;
        GRANT OWNERSHIP ON TABLE sales.public.orders TO ROLE analyst;
        GRANT OWNERSHIP ON TABLE sales.public.customers TO ROLE analyst;
        CREATE ROW ACCESS POLICY sales.public.rap ON (region VARCHAR)
          AS CASE WHEN CURRENT_ROLE() IN (analyst) THEN region = 'north' ELSE TRUE END;
        ALTER TABLE sales.public.orders ADD ROW ACCESS POLICY sales.public.rap ON (region);
        CREATE MASKING POLICY sales.public.m ON (val VARCHAR)
          AS CASE WHEN CURRENT_ROLE() IN (analyst) THEN NULL ELSE val END;
        ALTER TABLE sales.public.customers ALTER COLUMN email SET MASKING POLICY sales.public.m;";
    let outcome = |sql: &'static str| {
        block_on(async move {
            let policy = Arc::new(
                LakeSpacePolicy::compile(
                    Governance::load(OWNED).unwrap(),
                    &session_with(iceberg_orders(), iceberg_customers()),
                )
                .await
                .unwrap(),
            );
            let mut session = session_with(iceberg_orders(), iceberg_customers());
            session.set_policy_provider(policy);
            session.set_user("alice");
            session.set_role("analyst");
            session.execute(sql).await.map(|_| ())
        })
    };
    for sql in [
        "ALTER TABLE sales.public.customers RENAME COLUMN email TO contact",
        "ALTER TABLE sales.public.customers DROP COLUMN email",
        "ALTER TABLE sales.public.customers ALTER COLUMN email SET DATA TYPE VARCHAR",
        "ALTER TABLE sales.public.orders RENAME COLUMN region TO area",
        "ALTER TABLE sales.public.orders DROP COLUMN REGION",
    ] {
        let e = outcome(sql).unwrap_err();
        assert_eq!(e.code, ErrorCode::DependentObjects, "{sql}: {}", e.message);
        assert!(
            e.hint.as_deref().unwrap_or("").contains("unset the policy"),
            "{sql}"
        );
    }
    // Columns no policy reads, and changes that leave a bound column where
    // it is (including unsetting its masking policy), go on to the table's
    // DDL, which this session does not have.
    for sql in [
        "ALTER TABLE sales.public.customers RENAME COLUMN name TO full_name",
        "ALTER TABLE sales.public.orders DROP COLUMN id",
        "ALTER TABLE sales.public.orders ADD COLUMN email VARCHAR",
        "ALTER TABLE sales.public.customers ALTER COLUMN email DROP NOT NULL",
        "ALTER TABLE sales.public.customers ALTER COLUMN email SET COMMENT = 'contact'",
        "ALTER TABLE sales.public.customers ALTER COLUMN email UNSET MASKING POLICY",
        "ALTER TABLE sales.public.orders ALTER COLUMN region DROP DEFAULT",
    ] {
        let e = outcome(sql).unwrap_err();
        assert_ne!(e.code, ErrorCode::DependentObjects, "{sql}: {}", e.message);
        assert_ne!(e.code, ErrorCode::SyntaxError, "{sql}: {}", e.message);
    }
}

mod ownership {
    //! The ownership reconciler and the CREATE path over the in-memory
    //! store (the PostgreSQL store is migration 0066).

    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use async_trait::async_trait;
    use lakespace_policy::ownership::{
        CatalogObject, CatalogObjects, CreateOwnership, Granted, MemoryOwnership, OwnershipStore,
        Reconciler, RepairSink, Report, Source, grant_on_create,
    };
    use lakespace_sql::error::{ErrorCode, LakeSpaceError, Result};

    /// A catalog with fixed objects; `fail` makes the next scan fail.
    #[derive(Default)]
    struct Catalog {
        objects: Mutex<Vec<CatalogObject>>,
        fail: Mutex<bool>,
    }

    impl Catalog {
        fn with(objects: &[(&str, Option<&str>)]) -> Arc<Catalog> {
            let mut objects: Vec<CatalogObject> = objects
                .iter()
                .map(|(id, owner)| CatalogObject {
                    id: (*id).to_owned(),
                    owner_role: owner.map(str::to_owned),
                })
                .collect();
            objects.sort_by(|a, b| a.id.cmp(&b.id));
            Arc::new(Catalog {
                objects: Mutex::new(objects),
                fail: Mutex::new(false),
            })
        }

        fn purge(&self, id: &str) {
            self.objects.lock().unwrap().retain(|o| o.id != id);
        }
    }

    #[async_trait]
    impl CatalogObjects for Catalog {
        async fn scan(&self, after: Option<&str>, limit: i64) -> Result<Vec<CatalogObject>> {
            if std::mem::take(&mut *self.fail.lock().unwrap()) {
                return Err(LakeSpaceError::new(
                    ErrorCode::StorageUnavailable,
                    "the catalog is down",
                ));
            }
            Ok(self
                .objects
                .lock()
                .unwrap()
                .iter()
                .filter(|o| after.is_none_or(|a| o.id.as_str() > a))
                .take(limit as usize)
                .cloned()
                .collect())
        }

        async fn missing(&self, ids: &[String]) -> Result<Vec<String>> {
            let objects = self.objects.lock().unwrap();
            Ok(ids
                .iter()
                .filter(|id| !objects.iter().any(|o| &o.id == *id))
                .cloned()
                .collect())
        }
    }

    #[derive(Default)]
    struct Sink {
        events: Mutex<Vec<String>>,
    }

    impl RepairSink for Sink {
        fn granted(&self, object: &str, role: &str) {
            self.events
                .lock()
                .unwrap()
                .push(format!("granted {object} {role}"));
        }
        fn retired(&self, object: &str) {
            self.events
                .lock()
                .unwrap()
                .push(format!("retired {object}"));
        }
        fn failed(&self, error: &LakeSpaceError) {
            self.events
                .lock()
                .unwrap()
                .push(format!("failed {}", error.code.as_str()));
        }
    }

    impl Sink {
        fn take(&self) -> Vec<String> {
            std::mem::take(&mut *self.events.lock().unwrap())
        }
    }

    /// A store whose grants fail while `down` is set.
    #[derive(Default)]
    struct Flaky {
        inner: MemoryOwnership,
        down: Mutex<bool>,
    }

    #[async_trait]
    impl OwnershipStore for Flaky {
        async fn grant_if_unowned(
            &self,
            object: &str,
            role: &str,
            source: Source,
        ) -> Result<Granted> {
            if *self.down.lock().unwrap() {
                return Err(LakeSpaceError::new(
                    ErrorCode::StorageUnavailable,
                    "the policy store is down",
                ));
            }
            self.inner.grant_if_unowned(object, role, source).await
        }
        async fn owners(&self, objects: &[String]) -> Result<Vec<(String, String)>> {
            self.inner.owners(objects).await
        }
        async fn owned(&self, after: Option<&str>, limit: usize) -> Result<Vec<String>> {
            self.inner.owned(after, limit).await
        }
        async fn retire(&self, objects: &[String]) -> Result<Vec<String>> {
            self.inner.retire(objects).await
        }
        async fn revision(&self) -> Result<i64> {
            self.inner.revision().await
        }
    }

    fn rt() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
    }

    #[test]
    fn the_reconciler_grants_recorded_owners_the_store_lacks() {
        rt().block_on(async {
            let store = Arc::new(MemoryOwnership::default());
            store
                .grant_if_unowned("a", "builder", Source::Create)
                .await
                .unwrap();
            // b: CREATE's grant failed; c: made outside LakeSpace (no owner); d: a
            // transfer moved it away from its creator.
            store
                .grant_if_unowned("d", "ops", Source::Create)
                .await
                .unwrap();
            let catalog = Catalog::with(&[
                ("a", Some("builder")),
                ("b", Some("Analyst")),
                ("c", None),
                ("d", Some("builder")),
            ]);
            let sink = Arc::new(Sink::default());
            let reconciler = Reconciler::new(store.clone(), catalog, sink.clone()).with_page(2);
            let revision = store.revision().await.unwrap();
            assert_eq!(
                reconciler.run_once().await.unwrap(),
                Report {
                    granted: 1,
                    retired: 0
                }
            );
            assert_eq!(sink.take(), ["granted b Analyst"]);
            assert_eq!(
                store.owner("b"),
                Some(("Analyst".into(), Source::Reconcile))
            );
            assert_eq!(store.owner("c"), None, "no recorded owner, none granted");
            assert_eq!(
                store.owner("d"),
                Some(("ops".into(), Source::Create)),
                "a later owner is never overridden"
            );
            assert_eq!(store.revision().await.unwrap(), revision + 1);
            // Nothing left to repair.
            assert_eq!(reconciler.run_once().await.unwrap(), Report::default());
            assert!(sink.take().is_empty());
        });
    }

    #[test]
    fn the_reconciler_retires_owners_of_objects_the_catalog_no_longer_has() {
        rt().block_on(async {
            let store = Arc::new(MemoryOwnership::default());
            let catalog = Catalog::with(&[
                ("a", Some("builder")),
                ("b", Some("builder")),
                ("c", Some("builder")),
            ]);
            let sink = Arc::new(Sink::default());
            let reconciler =
                Reconciler::new(store.clone(), catalog.clone(), sink.clone()).with_page(2);
            assert_eq!(reconciler.run_once().await.unwrap().granted, 3);
            sink.take();
            // A dropped object stays in the catalog and keeps its owner (for
            // UNDROP); a purged one does not.
            catalog.purge("b");
            assert_eq!(
                reconciler.run_once().await.unwrap(),
                Report {
                    granted: 0,
                    retired: 1
                }
            );
            assert_eq!(sink.take(), ["retired b"]);
            assert_eq!(store.owner("b"), None);
            assert!(store.owner("a").is_some() && store.owner("c").is_some());
        });
    }

    #[test]
    fn a_failed_create_grant_leaves_the_object_unowned_until_the_reconciler_runs() {
        rt().block_on(async {
            let store = Arc::new(Flaky::default());
            *store.down.lock().unwrap() = true;
            let outcome = grant_on_create(store.as_ref(), "t1", "builder").await;
            let CreateOwnership::Pending(e) = outcome else {
                panic!("expected a pending grant, got {outcome:?}");
            };
            assert_eq!(e.code, ErrorCode::StorageUnavailable);
            assert_eq!(store.inner.owner("t1"), None, "fails closed: no owner");

            *store.down.lock().unwrap() = false;
            let sink = Arc::new(Sink::default());
            let catalog = Catalog::with(&[("t1", Some("builder"))]);
            Reconciler::new(store.clone(), catalog, sink.clone())
                .run_once()
                .await
                .unwrap();
            assert_eq!(sink.take(), ["granted t1 builder"]);
            assert_eq!(
                store.inner.owner("t1"),
                Some(("builder".into(), Source::Reconcile))
            );
            // A retried CREATE changes nothing.
            assert_eq!(
                grant_on_create(store.as_ref(), "t1", "someone").await,
                CreateOwnership::AlreadyOwned
            );
            assert_eq!(
                grant_on_create(store.as_ref(), "t2", "builder").await,
                CreateOwnership::Granted
            );
        });
    }

    #[test]
    fn the_running_reconciler_reports_a_failed_pass_and_tries_again() {
        rt().block_on(async {
            let store = Arc::new(MemoryOwnership::default());
            let catalog = Catalog::with(&[("a", Some("builder"))]);
            *catalog.fail.lock().unwrap() = true;
            let sink = Arc::new(Sink::default());
            let task = Arc::new(Reconciler::new(store.clone(), catalog, sink.clone()))
                .spawn(Duration::from_millis(20));
            for _ in 0..100 {
                if store.owner("a").is_some() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            task.abort();
            assert_eq!(
                sink.take(),
                ["failed LAKESPACE_STORAGE_UNAVAILABLE", "granted a builder"]
            );
        });
    }
}

#[test]
fn task_grants_are_scoped_to_the_task_and_schema() {
    let policy=Governance::load("CREATE ROLE runner; GRANT USAGE ON DATABASE sales TO ROLE runner;
        GRANT USAGE ON SCHEMA sales.public TO ROLE runner; GRANT CREATE TASK ON SCHEMA sales.public TO ROLE runner;
        GRANT OPERATE ON TASK sales.public.daily TO ROLE runner;").unwrap();
    let schema = Object::Schema("sales".into(), "public".into());
    let name = ("sales".into(), "public".into(), "daily".into());
    let task = Object::Task(name.clone());
    assert!(policy.may_ddl("runner", "CREATE TASK", &schema));
    assert!(!policy.may_ddl("runner", "CREATE", &schema));
    assert!(policy.may_ddl("runner", "OPERATE", &task));
    assert!(!policy.may_ddl("runner", "OWNERSHIP", &task));
    assert!(!policy.may_ddl("runner", "OPERATE", &Object::Table(name)));
}

/// `CREATE SCHEMA` asks `CREATE` on the database: `CREATE SCHEMA` granted
/// there or the database's ownership, always with `USAGE` on it (W5: the
/// migrating administrator creates each schema before the grants apply).
#[test]
fn create_schema_needs_create_schema_or_ownership_on_the_database() {
    let policy = Governance::load(
        "CREATE ROLE builder; CREATE ROLE owner; CREATE ROLE heir; CREATE ROLE reader;
        CREATE ROLE nousage;
        GRANT USAGE ON DATABASE sales TO ROLE builder;
        GRANT CREATE SCHEMA ON DATABASE sales TO ROLE builder;
        GRANT USAGE ON DATABASE sales TO ROLE owner;
        GRANT OWNERSHIP ON DATABASE sales TO ROLE owner;
        GRANT ROLE owner TO ROLE heir;
        GRANT USAGE ON DATABASE sales TO ROLE reader;
        GRANT CREATE SCHEMA ON DATABASE sales TO ROLE nousage;",
    )
    .unwrap();
    let sales = Object::Database("sales".into());
    assert!(policy.may_ddl("builder", "CREATE", &sales));
    assert!(policy.may_ddl("owner", "CREATE", &sales));
    assert!(policy.may_ddl("heir", "CREATE", &sales), "inherited");
    assert!(!policy.may_ddl("reader", "CREATE", &sales), "USAGE alone");
    assert!(!policy.may_ddl("nousage", "CREATE", &sales), "no USAGE");
    assert!(!policy.may_ddl("stranger", "CREATE", &sales));
    let other = Object::Database("hr".into());
    assert!(!policy.may_ddl("builder", "CREATE", &other));
    assert!(!policy.may_ddl("builder", "DROP", &sales));
}

/// `CREATE MODEL` is asked on a schema: granted there, or held as the
/// schema's owner, and always with `USAGE` on the database and the schema.
/// `CREATE TABLE` or reading the training data is not enough.
#[test]
fn model_creation_needs_create_model_on_the_schema() {
    let policy = Governance::load(
        "CREATE ROLE modeler; CREATE ROLE owner; CREATE ROLE builder; CREATE ROLE reader;
        CREATE ROLE stranger;
        GRANT USAGE ON DATABASE sales TO ROLE modeler; GRANT USAGE ON DATABASE sales TO ROLE owner;
        GRANT USAGE ON DATABASE sales TO ROLE builder; GRANT USAGE ON DATABASE sales TO ROLE reader;
        GRANT USAGE ON SCHEMA sales.public TO ROLE modeler;
        GRANT USAGE ON SCHEMA sales.public TO ROLE owner;
        GRANT USAGE ON SCHEMA sales.public TO ROLE builder;
        GRANT USAGE ON SCHEMA sales.public TO ROLE reader;
        GRANT CREATE MODEL ON SCHEMA sales.public TO ROLE modeler;
        GRANT CREATE MODEL ON SCHEMA sales.public TO ROLE stranger;
        GRANT OWNERSHIP ON SCHEMA sales.public TO ROLE owner;
        GRANT CREATE TABLE ON SCHEMA sales.public TO ROLE builder;
        GRANT SELECT ON TABLE sales.public.orders TO ROLE reader;",
    )
    .unwrap();
    let schema = Object::Schema("sales".into(), "public".into());
    assert!(policy.may_ddl("modeler", "CREATE MODEL", &schema));
    assert!(policy.may_ddl("owner", "CREATE MODEL", &schema));
    assert!(!policy.may_ddl("builder", "CREATE MODEL", &schema));
    assert!(!policy.may_ddl("reader", "CREATE MODEL", &schema));
    // Granted, but without USAGE on the database and the schema.
    assert!(!policy.may_ddl("stranger", "CREATE MODEL", &schema));
    // Only on the schema it was granted on.
    let other = Object::Schema("sales".into(), "staging".into());
    assert!(!policy.may_ddl("modeler", "CREATE MODEL", &other));
}

/// `CREATE SEMANTIC VIEW` is asked on a schema like `CREATE MODEL`: granted
/// there or held as the schema's owner, with `USAGE` on the database and the
/// schema. `CREATE MODEL`, `CREATE TABLE` or reading a table is not enough.
#[test]
fn semantic_view_creation_needs_create_semantic_view_on_the_schema() {
    let policy = Governance::load(
        "CREATE ROLE modeler; CREATE ROLE owner; CREATE ROLE builder; CREATE ROLE stranger;
        GRANT USAGE ON DATABASE sales TO ROLE modeler; GRANT USAGE ON DATABASE sales TO ROLE owner;
        GRANT USAGE ON DATABASE sales TO ROLE builder;
        GRANT USAGE ON SCHEMA sales.public TO ROLE modeler;
        GRANT USAGE ON SCHEMA sales.public TO ROLE owner;
        GRANT USAGE ON SCHEMA sales.public TO ROLE builder;
        GRANT CREATE SEMANTIC VIEW ON SCHEMA sales.public TO ROLE modeler;
        GRANT CREATE SEMANTIC VIEW ON SCHEMA sales.public TO ROLE stranger;
        GRANT OWNERSHIP ON SCHEMA sales.public TO ROLE owner;
        GRANT CREATE TABLE, CREATE MODEL ON SCHEMA sales.public TO ROLE builder;",
    )
    .unwrap();
    let schema = Object::Schema("sales".into(), "public".into());
    assert!(policy.may_ddl("modeler", "CREATE SEMANTIC VIEW", &schema));
    assert!(policy.may_ddl("owner", "CREATE SEMANTIC VIEW", &schema));
    assert!(!policy.may_ddl("builder", "CREATE SEMANTIC VIEW", &schema));
    assert!(!policy.may_ddl("stranger", "CREATE SEMANTIC VIEW", &schema));
    let other = Object::Schema("sales".into(), "staging".into());
    assert!(!policy.may_ddl("modeler", "CREATE SEMANTIC VIEW", &other));
}

/// The Ranger migration's plan for an engineer who may create tables in
/// `sales` and an analyst who only reads `sales.orders`
/// (`test_model_creation_follows_create_table` writes the same file): the
/// engineer may create ML models there, the analyst may not.
#[test]
fn migrated_create_table_carries_create_model_and_reading_does_not() {
    let policy = Governance::load(include_str!("fixtures/migrated_model_grants.sql")).unwrap();
    let schema = Object::Schema("sales".into(), "public".into());
    assert!(policy.may_ddl("engineer", "CREATE MODEL", &schema));
    assert!(policy.may_ddl("engineer", "CREATE", &schema));
    assert!(!policy.may_ddl("analyst", "CREATE MODEL", &schema));
    assert!(!policy.may_ddl("analyst", "CREATE", &schema));
}

/// Connections are account-level (grammar/governance.md §2, NSQL-DDL-021):
/// `CREATE CONNECTION` is granted on the account, `USAGE` on a connection,
/// and its ownership covers using, altering and dropping it. None of them
/// needs a database or schema.
#[test]
fn connections_are_governed_on_the_account() {
    let script = "
        CREATE ROLE admin;
        CREATE ROLE user_role;
        CREATE ROLE heir;
        CREATE ROLE owner;
        GRANT CREATE CONNECTION ON ACCOUNT TO ROLE admin;
        GRANT USAGE ON CONNECTION shared TO ROLE user_role;
        GRANT ROLE user_role TO ROLE heir;
        GRANT OWNERSHIP ON CONNECTION shared TO ROLE owner;";
    let g = Governance::load(script).unwrap();
    let shared = Object::Connection("shared".into());
    let other = Object::Connection("other".into());
    assert!(g.may_ddl("admin", "CREATE CONNECTION", &Object::Account));
    assert!(!g.may_ddl("user_role", "CREATE CONNECTION", &Object::Account));
    assert!(g.may_ddl("user_role", "USAGE", &shared));
    assert!(g.may_ddl("heir", "USAGE", &shared), "inherited");
    assert!(!g.may_ddl("user_role", "USAGE", &other));
    assert!(
        !g.may_ddl("user_role", "DROP", &shared),
        "usage is not ownership"
    );
    assert!(
        !g.may_ddl("admin", "USAGE", &shared),
        "creating is not using"
    );
    for privilege in ["USAGE", "ALTER", "DROP", "OWNERSHIP"] {
        assert!(g.may_ddl("owner", privilege, &shared), "{privilege}");
    }
    assert!(!g.may_ddl("owner", "SELECT", &shared));
    // The provider asks the same question.
    let policy = block_on(async { compiled(script).await.unwrap() });
    use lakespace_sql::plan::policy::{Privilege, Securable};
    assert!(
        policy
            .may("admin", Privilege::CreateConnection, &Securable::Account)
            .unwrap()
    );
    assert!(
        policy
            .may(
                "heir",
                Privilege::Usage,
                &Securable::Connection("shared".into())
            )
            .unwrap()
    );
    assert!(
        !policy
            .may(
                "admin",
                Privilege::Usage,
                &Securable::Connection("shared".into())
            )
            .unwrap()
    );
    // A connection name has one part.
    assert!(Governance::load("CREATE ROLE r; GRANT USAGE ON CONNECTION a.b TO ROLE r;").is_err());
}

/// Stages are schema objects (grammar/pipelines.md §1, governance.md §2):
/// `CREATE STAGE` is granted on a schema; `READ`, `WRITE` and `USAGE` on a
/// stage, each on its own; its ownership covers all of them and altering
/// and dropping it. Every one needs `USAGE` on the database and schema.
#[test]
fn stages_are_governed_in_their_schema() {
    let script = "
        CREATE ROLE maker;
        CREATE ROLE reader;
        CREATE ROLE writer;
        CREATE ROLE owner;
        CREATE ROLE outsider;
        GRANT USAGE ON DATABASE sales TO ROLE maker;
        GRANT USAGE ON SCHEMA sales.public TO ROLE maker;
        GRANT CREATE STAGE ON SCHEMA sales.public TO ROLE maker;
        GRANT USAGE ON DATABASE sales TO ROLE reader;
        GRANT USAGE ON SCHEMA sales.public TO ROLE reader;
        GRANT READ ON STAGE sales.public.landing TO ROLE reader;
        GRANT USAGE ON DATABASE sales TO ROLE writer;
        GRANT USAGE ON SCHEMA sales.public TO ROLE writer;
        GRANT WRITE ON STAGE sales.public.landing TO ROLE writer;
        GRANT USAGE ON DATABASE sales TO ROLE owner;
        GRANT USAGE ON SCHEMA sales.public TO ROLE owner;
        GRANT OWNERSHIP ON STAGE sales.public.landing TO ROLE owner;
        GRANT READ ON STAGE sales.public.landing TO ROLE outsider;";
    let g = Governance::load(script).unwrap();
    let schema = Object::Schema("sales".into(), "public".into());
    let landing = Object::Stage(("sales".into(), "public".into(), "landing".into()));
    assert!(g.may_ddl("maker", "CREATE STAGE", &schema));
    assert!(!g.may_ddl("maker", "CREATE", &schema));
    assert!(!g.may_ddl("reader", "CREATE STAGE", &schema));
    assert!(
        !g.may_ddl("maker", "READ", &landing),
        "creating is not reading"
    );
    assert!(g.may_ddl("reader", "READ", &landing));
    assert!(!g.may_ddl("reader", "WRITE", &landing), "read is not write");
    assert!(g.may_ddl("writer", "WRITE", &landing));
    assert!(!g.may_ddl("writer", "READ", &landing), "write is not read");
    assert!(!g.may_ddl("reader", "DROP", &landing));
    for privilege in ["USAGE", "READ", "WRITE", "ALTER", "DROP", "OWNERSHIP"] {
        assert!(g.may_ddl("owner", privilege, &landing), "{privilege}");
    }
    assert!(
        !g.may_ddl("outsider", "READ", &landing),
        "a stage needs USAGE on its database and schema"
    );
    // A stage and a table of the same name are different objects.
    assert!(!g.may_ddl(
        "reader",
        "SELECT",
        &Object::Table(("sales".into(), "public".into(), "landing".into()))
    ));
    let policy = block_on(async { compiled(script).await.unwrap() });
    use datafusion::common::TableReference;
    use lakespace_sql::plan::policy::{Privilege, Securable};
    let stage = Securable::Stage(TableReference::full("sales", "public", "landing"));
    assert!(policy.may("reader", Privilege::Read, &stage).unwrap());
    assert!(!policy.may("reader", Privilege::Write, &stage).unwrap());
    assert!(
        policy
            .may(
                "maker",
                Privilege::CreateStage,
                &Securable::Schema {
                    database: "sales".into(),
                    schema: "public".into()
                }
            )
            .unwrap()
    );
}

/// SQL functions are schema objects (grammar/ddl.md §10): `CREATE
/// FUNCTION` is granted on a schema and `USAGE` on a function, which calls
/// it; its ownership covers calling, replacing and dropping it. Every one
/// needs `USAGE` on the database and schema.
#[test]
fn functions_are_governed_in_their_schema() {
    let script = "
        CREATE ROLE maker;
        CREATE ROLE caller;
        CREATE ROLE owner;
        CREATE ROLE outsider;
        GRANT USAGE ON DATABASE sales TO ROLE maker;
        GRANT USAGE ON SCHEMA sales.public TO ROLE maker;
        GRANT CREATE FUNCTION ON SCHEMA sales.public TO ROLE maker;
        GRANT USAGE ON DATABASE sales TO ROLE caller;
        GRANT USAGE ON SCHEMA sales.public TO ROLE caller;
        GRANT USAGE ON FUNCTION sales.public.net TO ROLE caller;
        GRANT USAGE ON DATABASE sales TO ROLE owner;
        GRANT USAGE ON SCHEMA sales.public TO ROLE owner;
        GRANT OWNERSHIP ON FUNCTION sales.public.net TO ROLE owner;
        GRANT USAGE ON FUNCTION sales.public.net TO ROLE outsider;";
    let g = Governance::load(script).unwrap();
    let schema = Object::Schema("sales".into(), "public".into());
    let net = Object::Function(("sales".into(), "public".into(), "net".into()));
    assert!(g.may_ddl("maker", "CREATE FUNCTION", &schema));
    assert!(!g.may_ddl("maker", "CREATE", &schema));
    assert!(!g.may_ddl("caller", "CREATE FUNCTION", &schema));
    assert!(
        !g.may_ddl("maker", "USAGE", &net),
        "creating is not calling"
    );
    assert!(g.may_ddl("caller", "USAGE", &net));
    assert!(!g.may_ddl("caller", "DROP", &net), "calling is not owning");
    for privilege in ["USAGE", "DROP", "OWNERSHIP"] {
        assert!(g.may_ddl("owner", privilege, &net), "{privilege}");
    }
    assert!(
        !g.may_ddl("outsider", "USAGE", &net),
        "a function needs USAGE on its database and schema"
    );
    // A function and a stage of the same name are different objects.
    assert!(!g.may_ddl(
        "caller",
        "USAGE",
        &Object::Stage(("sales".into(), "public".into(), "net".into()))
    ));
    let policy = block_on(async { compiled(script).await.unwrap() });
    use datafusion::common::TableReference;
    use lakespace_sql::plan::policy::{Privilege, Securable};
    let function = Securable::Function(TableReference::full("sales", "public", "net"));
    assert!(policy.may("caller", Privilege::Usage, &function).unwrap());
    assert!(!policy.may("caller", Privilege::Drop, &function).unwrap());
    assert!(
        policy
            .may(
                "maker",
                Privilege::CreateFunction,
                &Securable::Schema {
                    database: "sales".into(),
                    schema: "public".into()
                }
            )
            .unwrap()
    );
}

/// Who may act as a user is kept in the policy store (metadata 0070), where
/// the gateway reads it (IDENTITY_ASSERTION.md): a governance script that
/// grants anything on a user is refused, so no second source can answer.
#[test]
fn a_governance_script_grants_nothing_on_a_user() {
    for refused in [
        "CREATE ROLE r; GRANT IMPERSONATE ON USER alice TO ROLE r;",
        "CREATE ROLE r; GRANT ALL ON USER alice TO ROLE r;",
        "CREATE ROLE r; GRANT OWNERSHIP ON USER alice TO ROLE r;",
    ] {
        let e = Governance::load(refused).unwrap_err();
        assert!(
            e.message.contains("policy store"),
            "{refused}: {}",
            e.message
        );
    }
}

/// Pipes have their own privileges: `CREATE PIPE` on the schema, `OPERATE`
/// and `MONITOR` on the pipe, and its ownership for the rest; a task of the
/// same name is another object (grammar/governance.md §2).
#[test]
fn pipes_are_governed_in_their_schema() {
    let script = "
        CREATE ROLE loader;
        CREATE ROLE ops;
        CREATE ROLE watcher;
        GRANT USAGE ON DATABASE sales TO ROLE loader;
        GRANT USAGE ON SCHEMA sales.public TO ROLE loader;
        GRANT CREATE PIPE ON SCHEMA sales.public TO ROLE loader;
        GRANT OWNERSHIP ON PIPE sales.public.feed TO ROLE loader;
        GRANT USAGE ON DATABASE sales TO ROLE ops;
        GRANT USAGE ON SCHEMA sales.public TO ROLE ops;
        GRANT OPERATE ON PIPE sales.public.feed TO ROLE ops;
        GRANT USAGE ON DATABASE sales TO ROLE watcher;
        GRANT USAGE ON SCHEMA sales.public TO ROLE watcher;
        GRANT MONITOR ON PIPE sales.public.feed TO ROLE watcher;";
    let g = Governance::load(script).unwrap();
    let schema = Object::Schema("sales".into(), "public".into());
    let feed = Object::Pipe(("sales".into(), "public".into(), "feed".into()));
    assert!(g.may_ddl("loader", "CREATE PIPE", &schema));
    assert!(!g.may_ddl("loader", "CREATE TASK", &schema));
    assert!(!g.may_ddl("ops", "CREATE PIPE", &schema));
    for privilege in ["OPERATE", "MONITOR", "ALTER", "DROP", "OWNERSHIP"] {
        assert!(g.may_ddl("loader", privilege, &feed), "{privilege}");
    }
    assert!(g.may_ddl("ops", "OPERATE", &feed));
    assert!(!g.may_ddl("ops", "DROP", &feed));
    assert!(g.may_ddl("watcher", "MONITOR", &feed));
    assert!(!g.may_ddl("watcher", "OPERATE", &feed));
    assert!(!g.may_ddl(
        "ops",
        "OPERATE",
        &Object::Task(("sales".into(), "public".into(), "feed".into()))
    ));
    let policy = block_on(async { compiled(script).await.unwrap() });
    use datafusion::common::TableReference;
    use lakespace_sql::plan::policy::{Privilege, Securable};
    let pipe = Securable::Pipe(TableReference::full("sales", "public", "feed"));
    assert!(policy.may("ops", Privilege::Operate, &pipe).unwrap());
    assert!(!policy.may("watcher", Privilege::Operate, &pipe).unwrap());
    assert!(
        policy
            .may(
                "loader",
                Privilege::CreatePipe,
                &Securable::Schema {
                    database: "sales".into(),
                    schema: "public".into(),
                },
            )
            .unwrap()
    );
}

#[test]
fn sandbox_admission_checks_inherited_grants_and_the_statement_namespace() {
    block_on(async {
        let mut session = tables();
        session.set_policy_provider(compiled(SCRIPT).await.unwrap());
        assert!(
            session
                .sandbox_roles("bob", "reader", "sales")
                .await
                .is_ok()
        );
        assert!(
            session
                .sandbox_roles("alice", "reader", "sales")
                .await
                .is_err()
        );
        let widened = Governance::load(&format!(
            "{SCRIPT}\nGRANT USAGE ON DATABASE prod TO ROLE analyst;"
        ))
        .unwrap();
        assert!(widened.sandbox_roles("reader", "sales").is_none());
        session.set_role("reader");
        session.confine_sandbox("sales".into()).unwrap();
        assert!(session.execute("SELECT 1").await.is_ok());
        for sql in [
            "SELECT * FROM prod.public.orders",
            "USE DATABASE prod",
            "SELECT 1 FROM prod.public.customers WHERE FALSE",
            "SELECT * FROM sales.information_schema.tables",
        ] {
            assert_eq!(
                session.execute(sql).await.unwrap_err().code,
                ErrorCode::PermissionDenied,
                "{sql}"
            );
        }
    });
}

/// The script's policies as the policy store holds them (metadata 0079):
/// each `CREATE` with its full quoted name, then each attachment as an
/// `ALTER TABLE` with quoted names, loaded over the script's roles and grants.
const STORED_POLICIES: &str = r#"
CREATE ROW ACCESS POLICY "sales"."public"."rap_orders"
  ON (region VARCHAR)
  AS CASE
       WHEN CURRENT_ROLE() IN (analyst) THEN region = 'north'
       ELSE TRUE
     END;
CREATE MASKING POLICY "sales"."public"."mask_customers_email"
  ON (val VARCHAR)
  AS CASE
       WHEN CURRENT_ROLE() IN (analyst) THEN MASK_HASH(val)
       WHEN CURRENT_ROLE() IN (reader) THEN NULL
       ELSE val
     END;
ALTER TABLE "sales"."public"."orders" ADD ROW ACCESS POLICY "sales"."public"."rap_orders" ON ("region");
ALTER TABLE "sales"."public"."customers" ALTER COLUMN "email" SET MASKING POLICY "sales"."public"."mask_customers_email";
"#;

/// The script without its policy statements.
fn grants_only() -> String {
    SCRIPT
        .split("-- Row access and masking policies")
        .next()
        .unwrap()
        .to_owned()
}

async fn compiled_from_store() -> Result<Arc<LakeSpacePolicy>> {
    let mut governance = Governance::load(&grants_only())?;
    governance.add_policies(STORED_POLICIES)?;
    Ok(Arc::new(
        LakeSpacePolicy::compile(governance, &tables()).await?,
    ))
}

#[test]
fn policies_from_the_store_decide_as_the_same_policies_in_a_script() {
    let cases = [
        (
            "alice",
            "analyst",
            "SELECT id, region FROM sales.public.orders ORDER BY id",
        ),
        (
            "bob",
            "reader",
            "SELECT id, region FROM sales.public.orders ORDER BY id",
        ),
        (
            "alice",
            "analyst",
            "SELECT name, email FROM sales.public.customers",
        ),
        (
            "bob",
            "reader",
            "SELECT name, email FROM sales.public.customers",
        ),
    ];
    for (user, role, sql) in cases {
        let (u, r, s) = (user.to_owned(), role.to_owned(), sql.to_owned());
        let stored =
            block_on(async move { query(compiled_from_store().await?, &u, &r, &s).await }).unwrap();
        assert_eq!(
            stored,
            run(user, role, sql).unwrap(),
            "{user} as {role}: {sql}"
        );
    }
}

#[test]
fn only_policy_statements_load_from_the_store() {
    let mut governance = Governance::load(&grants_only()).unwrap();
    let refused = governance
        .add_policies("GRANT SELECT ON TABLE sales.public.secrets TO ROLE analyst")
        .unwrap_err();
    assert_eq!(refused.code, ErrorCode::FeatureUnsupported);
    governance.add_policies(STORED_POLICIES).unwrap();
    assert_eq!(
        governance.policy_tables().into_iter().collect::<Vec<_>>(),
        [
            ("sales".into(), "public".into(), "customers".into()),
            ("sales".into(), "public".into(), "orders".into()),
        ]
    );
    // A second row access policy on the same table refuses the load.
    let again = governance
        .add_policies(
            r#"ALTER TABLE "sales"."public"."orders" ADD ROW ACCESS POLICY "sales"."public"."rap_orders" ON ("region")"#,
        )
        .unwrap_err();
    assert_eq!(again.code, ErrorCode::ObjectExists);
}

#[test]
fn a_table_whose_policy_does_not_compile_is_left_out_alone() {
    // The mask reads a column customers does not have.
    let broken = STORED_POLICIES.replace(r#"ALTER COLUMN "email""#, r#"ALTER COLUMN "phone""#);
    let (policy, failed) = block_on(async move {
        let mut governance = Governance::load(&grants_only()).unwrap();
        governance.add_policies(&broken).unwrap();
        let session = tables();
        let mut schemas = std::collections::BTreeMap::new();
        for name in ["orders", "customers"] {
            let provider = session
                .context()
                .table_provider(datafusion::common::TableReference::full(
                    "sales", "public", name,
                ))
                .await
                .unwrap();
            schemas.insert(
                ("sales".into(), "public".into(), name.into()),
                provider.schema(),
            );
        }
        LakeSpacePolicy::compile_each(governance, &schemas).await
    });
    let customers = (
        "sales".to_owned(),
        "public".to_owned(),
        "customers".to_owned(),
    );
    let orders = ("sales".to_owned(), "public".to_owned(), "orders".to_owned());
    assert_eq!(failed.keys().collect::<Vec<_>>(), [&customers]);
    assert!(!policy.has_policies(&customers));
    assert!(policy.has_policies(&orders));
    assert!(policy.policies_on(&orders, "analyst").row_filter.is_some());
    // A role no branch names reads the ELSE branch: no filter.
    assert!(policy.policies_on(&orders, "outsider").row_filter.is_none());
}
