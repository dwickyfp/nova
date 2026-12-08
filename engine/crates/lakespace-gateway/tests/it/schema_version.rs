//! The engine database schema version check (DR-007) against the catalog
//! stack, in a scratch schema: a schema with a migration this build does
//! not know is refused naming it, a schema this build knows (or partly,
//! without later migrations) is accepted, and a `schema_migrations`
//! the login cannot read is refused.
//!
//! Run with `cargo test -p lakespace-gateway --test it -- --ignored schema_version::`
//! after setting up `engine/catalog-stack/`.

use lakespace_gateway::schema_version::check;
use lakespace_testkit::catalog_stack::CatalogStack;

async fn connect(settings: &str) -> tokio_postgres::Client {
    let (c, conn) = tokio_postgres::connect(settings, tokio_postgres::NoTls)
        .await
        .unwrap();
    tokio::spawn(conn);
    c
}

#[tokio::test]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn unknown_migrations_refuse_the_gateway() {
    let stack = CatalogStack::load();
    let owner = connect(&stack.engine_db_owner_config()).await;
    let app = stack.engine_db_config();
    let schema = format!("sv_{}", uuid::Uuid::now_v7().simple());
    owner
        .batch_execute(&format!(
            "CREATE SCHEMA {schema};
             GRANT USAGE ON SCHEMA {schema} TO lakespace_engine_app;"
        ))
        .await
        .unwrap();
    let outcome = async {
        // Missing ledger: fail closed.
        assert!(check(&app, &schema).await.is_err());
        owner
            .batch_execute(&format!(
                "CREATE TABLE {schema}.schema_migrations (name text PRIMARY KEY);"
            ))
            .await
            .unwrap();
        // Unreadable by the login: refused.
        let unreadable = check(&app, &schema).await.unwrap_err();
        owner
            .batch_execute(&format!(
                "GRANT SELECT ON {schema}.schema_migrations TO lakespace_engine_app;
                 INSERT INTO {schema}.schema_migrations
                 SELECT unnest($${{{}}}$$::text[]);",
                lakespace_gateway::schema_version::known()
                    .collect::<Vec<_>>()
                    .join(",")
            ))
            .await
            .unwrap();
        // Every known migration: accepted.
        check(&app, &schema).await?;
        owner
            .batch_execute(&format!(
                "INSERT INTO {schema}.schema_migrations VALUES
                 ('lakespace-gateway/9999_from_a_newer_build.sql');"
            ))
            .await
            .unwrap();
        let newer = check(&app, &schema).await.unwrap_err();
        // Rolled forward again (the newer build's migration reverted).
        owner
            .batch_execute(&format!(
                "DELETE FROM {schema}.schema_migrations WHERE name LIKE '%/9999_%';"
            ))
            .await
            .unwrap();
        check(&app, &schema).await?;
        Ok::<_, String>((unreadable, newer))
    }
    .await;
    owner
        .batch_execute(&format!("DROP SCHEMA {schema} CASCADE"))
        .await
        .unwrap();
    let (unreadable, newer) = outcome.unwrap();
    assert!(unreadable.contains("cannot be read"), "{unreadable}");
    assert_eq!(
        newer,
        "the engine database has migrations this gateway does not know: \
         lakespace-gateway/9999_from_a_newer_build.sql; use a compatible gateway build or restore a verified compatible checkpoint"
    );
    for (_, secret) in stack.secrets() {
        if secret.len() >= 6 {
            assert!(!unreadable.contains(&secret) && !newer.contains(&secret));
        }
    }
}
