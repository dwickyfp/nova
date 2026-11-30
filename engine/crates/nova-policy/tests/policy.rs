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
use nova_policy::{Governance, NovaPolicy, Object};
use nova_sql::error::{ErrorCode, Result};
use nova_sql::plan::NovaSession;
use nova_sql::plan::policy::PolicyProvider;

/// What `python -m app.integrations.ranger.migrate` writes for two Ranger
/// roles, a table grant, a schema-wide grant, a row filter and a mask.
const SCRIPT: &str = "
-- Roles
CREATE ROLE IF NOT EXISTS ANALYST;
CREATE ROLE IF NOT EXISTS READER;

-- Role membership
GRANT ROLE ANALYST TO USER alice;
GRANT ROLE ANALYST TO ROLE READER;
GRANT ROLE READER TO USER bob;

-- Database and schema usage
GRANT USAGE ON DATABASE sales TO ROLE ANALYST;
GRANT USAGE ON SCHEMA sales.PUBLIC TO ROLE ANALYST;
GRANT USAGE ON DATABASE sales TO ROLE READER;
GRANT USAGE ON SCHEMA sales.PUBLIC TO ROLE READER;

-- Object grants
GRANT SELECT ON TABLE sales.PUBLIC.orders TO ROLE ANALYST;
GRANT SELECT ON TABLE sales.PUBLIC.customers TO ROLE ANALYST;
GRANT SELECT ON ALL TABLES IN SCHEMA sales.PUBLIC TO ROLE READER;

-- Row access and masking policies
CREATE ROW ACCESS POLICY sales.PUBLIC.rap_orders
  ON (region VARCHAR)
  COMMENT = 'Migrated from Ranger policy 5'
  AS CASE
       WHEN CURRENT_ROLE() IN (ANALYST) THEN region = 'north'
       ELSE TRUE
     END;
ALTER TABLE sales.PUBLIC.orders ADD ROW ACCESS POLICY sales.PUBLIC.rap_orders ON (region);
CREATE MASKING POLICY sales.PUBLIC.mask_customers_email
  ON (val VARCHAR)
  COMMENT = 'Migrated from Ranger policy 6'
  AS CASE
       WHEN CURRENT_ROLE() IN (ANALYST) THEN MASK_HASH(val)
       WHEN CURRENT_ROLE() IN (READER) THEN NULL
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
fn tables() -> NovaSession {
    let session = NovaSession::new();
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

async fn compiled(script: &str) -> Result<Arc<NovaPolicy>> {
    let governance = Governance::load(script)?;
    Ok(Arc::new(NovaPolicy::compile(governance, &tables()).await?))
}

/// Rows of `sql` as `user` with `role` active, each row `a|b` with NULL.
async fn query(policy: Arc<NovaPolicy>, user: &str, role: &str, sql: &str) -> Result<Vec<String>> {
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
fn the_row_filter_applies_to_the_role_it_names() {
    let sql = "SELECT id, region FROM sales.public.orders ORDER BY id";
    assert_eq!(
        run("alice", "analyst", sql).unwrap(),
        ["1|north", "3|north"]
    );
    // READER inherits ANALYST's grants, but the policy names only ANALYST:
    // CURRENT_ROLE() is the active role, so READER reads the ELSE branch.
    assert_eq!(
        run("bob", "reader", sql).unwrap(),
        ["1|north", "2|south", "3|north"]
    );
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
    // READER's schema-wide grant covers it.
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

#[test]
fn a_user_activates_granted_roles_and_the_roles_they_inherit() {
    let policy = block_on(async { compiled(SCRIPT).await.unwrap() });
    let may = |u: &str, r: &str| policy.may_activate(u, r).unwrap();
    assert!(may("alice", "analyst"));
    assert!(!may("alice", "reader"));
    assert!(may("bob", "reader"));
    assert!(may("bob", "analyst"), "READER inherits ANALYST");
    assert!(
        !may("alice", "ANALYST"),
        "names are exact; no case substitution"
    );
    assert!(!may("carol", "analyst"));
    assert!(!may("alice", "nobody"));
}

#[test]
fn each_role_reads_the_branch_that_names_it() {
    let script = "
        CREATE ROLE a;
        CREATE ROLE b;
        CREATE ROLE c;
        GRANT ROLE a TO USER u;
        GRANT ROLE b TO USER u;
        GRANT ROLE c TO USER u;
        GRANT USAGE ON DATABASE sales TO ROLE a;
        GRANT USAGE ON SCHEMA sales.public TO ROLE a;
        GRANT SELECT ON TABLE sales.public.orders TO ROLE a;
        GRANT ROLE a TO ROLE b;
        GRANT ROLE a TO ROLE c;
        CREATE ROW ACCESS POLICY sales.public.p ON (r VARCHAR) AS CASE
            WHEN CURRENT_ROLE() IN (a) THEN r = 'south'
            WHEN CURRENT_ROLE() = b THEN TRUE
            ELSE FALSE END;
        ALTER TABLE sales.public.orders ADD ROW ACCESS POLICY sales.public.p ON (region);";
    let rows = |role: &'static str| {
        block_on(async move {
            let sql = "SELECT id FROM sales.public.orders ORDER BY id";
            query(compiled(script).await.unwrap(), "u", role, sql)
                .await
                .unwrap()
        })
    };
    assert_eq!(rows("a"), ["2"]);
    assert_eq!(rows("b"), ["1", "2", "3"]);
    assert!(rows("c").is_empty(), "no branch names c: the ELSE branch");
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
