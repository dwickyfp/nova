//! A `CREATE` grants the creating role ownership of the new object in the
//! policy store, after recording it (POLICY_STORE.md): `CREATE SCHEMA`,
//! `CREATE TABLE`, `CREATE VIEW`, and the new table of `CREATE OR REPLACE
//! TABLE`, which is a new object. When the grant fails, the statement still
//! succeeds with the pending warning, and the record keeps the owner the
//! reconciler grants later.
//!
//! Against the catalog stack, with in-memory ownership stores. Run with
//! `cargo test -p lakespace-gateway --test it -- --ignored create_ownership::`.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use async_trait::async_trait;
use datafusion::common::TableReference;
use lakespace_gateway::config::DatabaseConfig;
use lakespace_gateway::iceberg_source::{
    IcebergDdl, IcebergSource, Readable, profile_name, read_profile,
};
use lakespace_gateway::objects::{ObjectCatalog, ObjectName};
use lakespace_iceberg::StorageProfiles;
use lakespace_iceberg::catalog;
use lakespace_policy::ownership::{
    Granted, MemoryOwnership, OwnershipStore, PENDING_WARNING, Source,
};
use lakespace_sql::error::{ErrorCode, LakeSpaceError, Result};
use lakespace_sql::plan::ddl::{Created, NewColumn, NewSchema, NewTable, TableDdl};
use lakespace_sql::plan::views::{NewView, ViewColumn, source_name};
use lakespace_sql::types::LakeSpaceType;
use lakespace_testkit::catalog_stack::{CatalogStack, PLANNER, WRITER};
use lakespace_testkit::write_support::WRITE_NS;

/// A policy store that cannot be reached.
struct Down;

#[async_trait]
impl OwnershipStore for Down {
    async fn grant_if_unowned(&self, _: &str, _: &str, _: Source) -> Result<Granted> {
        Err(LakeSpaceError::new(
            ErrorCode::Internal,
            "the policy store is down",
        ))
    }
    async fn owners(&self, _: &[String]) -> Result<Vec<(String, String)>> {
        unreachable!()
    }
    async fn owned(&self, _: Option<&str>, _: usize) -> Result<Vec<String>> {
        unreachable!()
    }
    async fn retire(&self, _: &[String]) -> Result<Vec<String>> {
        unreachable!()
    }
    async fn revision(&self) -> Result<i64> {
        unreachable!()
    }
}

/// The table DDL of database `lake` on the stack, with `store`.
async fn ddl(stack: &CatalogStack, store: Arc<dyn OwnershipStore>) -> IcebergDdl {
    let read = stack.catalog_config(PLANNER);
    let write = stack.catalog_config(WRITER);
    let config: DatabaseConfig = serde_json::from_value(serde_json::json!({
        "name": "lake",
        "iceberg": {
            "uri": read.uri, "warehouse": read.warehouse,
            "credential": read.credential, "scope": read.scope,
            "lake_root": stack.lake_root(),
            "storage": {"s3.region": "us-east-1", "s3.path-style-access": "true"},
            "ddl_credential": write.credential,
            "engine_db": stack.engine_db_config()
        }
    }))
    .unwrap();
    let profiles = Arc::new(
        StorageProfiles::new().with_profile(profile_name(&config.name), read_profile(&config)),
    );
    let readable = Arc::new(Readable::new(BTreeSet::new(), BTreeSet::new()));
    let source = IcebergSource::connect(&config, profiles, readable, Some(store))
        .await
        .unwrap_or_else(|e| panic!("{e}"));
    IcebergDdl::new(BTreeMap::from([("lake".to_owned(), Arc::new(source))]))
}

fn table(columns: &[&str]) -> NewTable {
    NewTable {
        columns: columns
            .iter()
            .map(|c| NewColumn {
                name: (*c).into(),
                data_type: LakeSpaceType::BigInt,
                nullable: true,
                comment: None,
                default: None,
            })
            .collect(),
        partition_by: vec![],
        owner_role: Some("builder".into()),
        comment: None,
        retention_days: None,
        primary_key: vec![],
    }
}

fn pending() -> Created {
    Created {
        warning: Some(PENDING_WARNING.into()),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the catalog stack (engine/catalog-stack)"]
async fn a_create_grants_the_creating_role_ownership_after_recording() {
    let stack = CatalogStack::load();
    let writer = catalog::connect(&stack.catalog_config(WRITER))
        .await
        .unwrap();
    let ns = ::iceberg::NamespaceIdent::new(WRITE_NS.into());
    if !iceberg::Catalog::namespace_exists(writer.as_ref(), &ns)
        .await
        .unwrap()
    {
        iceberg::Catalog::create_namespace(writer.as_ref(), &ns, Default::default())
            .await
            .unwrap();
    }
    let objects = ObjectCatalog::connect(&stack.engine_db_config())
        .await
        .unwrap();
    let store = Arc::new(MemoryOwnership::default());
    let ddl = ddl(&stack, store.clone()).await;
    let run = uuid::Uuid::now_v7().simple().to_string();
    let builder = Some(("builder".to_owned(), Source::Create));

    // CREATE SCHEMA: the schema's record is owned by its creator.
    let sch = format!("own_{run}");
    let created = ddl
        .create_schema(
            "lake",
            &sch,
            &NewSchema {
                owner_role: Some("builder".into()),
                ..NewSchema::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(created, Created::default());
    let schema = objects.schema("lake", &sch).await.unwrap().unwrap();
    assert_eq!(store.owner(&schema.id), builder);

    // CREATE TABLE.
    let name = format!("own_{run}");
    let t = TableReference::full("lake", WRITE_NS, name.as_str());
    let created = ddl.create_table(&t, &table(&["id"])).await.unwrap();
    assert_eq!(created, Created::default());
    let first = objects
        .get(&ObjectName::new("lake", WRITE_NS, &name))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(store.owner(&first.id), builder);

    // CREATE VIEW: the view is owned by its creator as soon as it is
    // recorded, so the creator can see and read it without waiting for the
    // reconciler.
    let vname = format!("own_{run}_v");
    let v = TableReference::full("lake", WRITE_NS, vname.as_str());
    ddl.create_view(
        &v,
        &NewView {
            definition: format!("SELECT id FROM {}", source_name(&first.id)),
            columns: vec![ViewColumn {
                name: "id".into(),
                data_type: "BIGINT".into(),
            }],
            sources: vec![first.id.clone()],
            owner_role: Some("viewer".into()),
            comment: None,
        },
    )
    .await
    .unwrap();
    let view = objects
        .get(&ObjectName::new("lake", WRITE_NS, &vname))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        store.owner(&view.id),
        Some(("viewer".to_owned(), Source::Create))
    );
    ddl.drop_view(&v, false).await.unwrap();

    // CREATE OR REPLACE TABLE: the new table is a new object with its own
    // owner; the old one's owner stays with its tombstone until the
    // reconciler retires it with the object.
    let mut next = table(&["id", "qty"]);
    next.owner_role = Some("replacer".into());
    let created = ddl.replace_table(&t, &next).await.unwrap();
    assert_eq!(created, Created::default());
    let second = objects
        .get(&ObjectName::new("lake", WRITE_NS, &name))
        .await
        .unwrap()
        .unwrap();
    assert_ne!(second.id, first.id);
    assert_eq!(
        store.owner(&second.id),
        Some(("replacer".to_owned(), Source::Create))
    );
    assert_eq!(store.owner(&first.id), builder);

    // A policy store that cannot be reached: the CREATE succeeds with the
    // pending warning, and the record keeps the owner to grant.
    let down = ddl_down(&stack).await;
    let late = format!("own_{run}_late");
    let lt = TableReference::full("lake", WRITE_NS, late.as_str());
    assert_eq!(
        down.create_table(&lt, &table(&["id"])).await.unwrap(),
        pending()
    );
    let recorded = objects
        .get(&ObjectName::new("lake", WRITE_NS, &late))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(recorded.owner_role.as_deref(), Some("builder"));
    assert_eq!(store.owner(&recorded.id), None);
    assert_eq!(
        down.replace_table(&lt, &table(&["id"])).await.unwrap(),
        pending()
    );
    let late_schema = format!("own_{run}_late");
    assert_eq!(
        down.create_schema(
            "lake",
            &late_schema,
            &NewSchema {
                owner_role: Some("builder".into()),
                ..NewSchema::default()
            },
        )
        .await
        .unwrap(),
        pending()
    );

    // Without an owner role there is nothing to grant.
    let anon = format!("own_{run}_anon");
    let at = TableReference::full("lake", WRITE_NS, anon.as_str());
    let mut nobody = table(&["id"]);
    nobody.owner_role = None;
    assert_eq!(
        down.create_table(&at, &nobody).await.unwrap(),
        Created::default()
    );

    for t in [&t, &lt, &at] {
        ddl.drop_table(t, false).await.unwrap();
    }
    ddl.drop_schema("lake", &sch, false).await.unwrap();
    ddl.drop_schema("lake", &late_schema, false).await.unwrap();
}

async fn ddl_down(stack: &CatalogStack) -> IcebergDdl {
    ddl(stack, Arc::new(Down)).await
}
