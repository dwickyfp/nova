//! The policy store's ownership client against PostgreSQL 17 with the
//! LakeSpace metadata schema through migration 0080, activated for one epoch.
//!
//! Needs a prepared metadata database:
//! - `LAKESPACE_POLICY_STORE_TEST_DSN`: libpq settings for the
//!   `lakespace_meta_engine` login;
//! - `LAKESPACE_POLICY_STORE_TEST_ADMIN_DSN`: an administrator on the same
//!   database, to switch maintenance and read what was written;
//!   both with `sslmode=verify-full` and `sslrootcert`, as every metadata
//!   connection;
//! - `LAKESPACE_POLICY_STORE_TEST_EPOCH`: the active metadata epoch.

use std::sync::Arc;

use async_trait::async_trait;
use datafusion::common::TableReference;
use lakespace_gateway::ownership::{LiveObjects, StoreOwners};
use lakespace_gateway::pg_tls::VerifiedSettings;
use lakespace_gateway::policy_store::PgOwnership;
use lakespace_policy::ownership::{
    CatalogObject, CatalogObjects, Granted, OwnershipStore, Reconciler, RepairSink, Report, Source,
};
use lakespace_sql::error::{ErrorCode, LakeSpaceError, Result};
use lakespace_sql::plan::policy::{Actor, OwnerLookup, Securable};

/// One test at a time: the reconciler retires every owner the test catalog
/// does not list, which would race another test's grants.
static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

struct Prepared {
    dsn: String,
    admin: String,
    epoch: String,
}

fn prepared() -> Prepared {
    let var = |name: &str| {
        std::env::var(name).unwrap_or_else(|_| panic!("{name} is not set; see the module docs"))
    };
    Prepared {
        dsn: var("LAKESPACE_POLICY_STORE_TEST_DSN"),
        admin: var("LAKESPACE_POLICY_STORE_TEST_ADMIN_DSN"),
        epoch: var("LAKESPACE_POLICY_STORE_TEST_EPOCH"),
    }
}

async fn admin(p: &Prepared) -> tokio_postgres::Client {
    let settings = VerifiedSettings::parse(&p.admin).expect("admin settings");
    let (client, connection) = settings
        .config
        .connect(settings.tls)
        .await
        .expect("admin connection");
    tokio::spawn(connection);
    client
}

fn id() -> String {
    uuid::Uuid::now_v7().to_string()
}

async fn owner(admin: &tokio_postgres::Client, object: &str) -> Option<(String, String)> {
    admin
        .query_opt(
            "SELECT owner_role, source FROM lakespace_meta.nova_object_ownership \
             WHERE object_id = $1::text::uuid",
            &[&object],
        )
        .await
        .expect("owner")
        .map(|r| (r.get(0), r.get(1)))
}

#[tokio::test]
#[ignore = "needs a prepared PostgreSQL 17 metadata database (module docs)"]
async fn grants_once_pages_owners_and_retires() {
    let _serial = SERIAL.lock().await;
    let p = prepared();
    let store = PgOwnership::new(&p.dsn, &p.epoch).unwrap();
    let db = admin(&p).await;
    let start = store.revision().await.unwrap();
    let (a, b, c) = (id(), id(), id());

    assert_eq!(
        store
            .grant_if_unowned(&a, "BUILDER", Source::Create)
            .await
            .unwrap(),
        Granted::Granted
    );
    assert_eq!(store.revision().await.unwrap(), start + 1);
    assert_eq!(
        store
            .grant_if_unowned(&a, "OTHER", Source::Reconcile)
            .await
            .unwrap(),
        Granted::AlreadyOwned
    );
    assert_eq!(store.revision().await.unwrap(), start + 1);
    assert_eq!(
        owner(&db, &a).await,
        Some(("BUILDER".into(), "create".into()))
    );
    store
        .grant_if_unowned(&b, "ANALYST", Source::Reconcile)
        .await
        .unwrap();
    assert_eq!(
        owner(&db, &b).await,
        Some(("ANALYST".into(), "reconcile".into()))
    );

    let owners = store
        .owners(&[a.clone(), b.clone(), c.clone(), "not-a-uuid".into()])
        .await
        .unwrap();
    assert_eq!(
        owners,
        vec![(a.clone(), "BUILDER".into()), (b.clone(), "ANALYST".into())]
    );

    // Pages in object ID order, as the catalog's scan.
    let first = store.owned(Some(&a), 1).await.unwrap();
    assert_eq!(first, vec![b.clone()]);
    assert!(
        store
            .owned(Some(&b), 10)
            .await
            .unwrap()
            .iter()
            .all(|x| x > &b)
    );

    let retired = store.retire(&[a.clone(), c.clone()]).await.unwrap();
    assert_eq!(retired, vec![a.clone()]);
    assert_eq!(owner(&db, &a).await, None);
    assert!(
        store
            .retire(std::slice::from_ref(&a))
            .await
            .unwrap()
            .is_empty()
    );

    // Every change was audited with the service actor.
    let events: Vec<String> = db
        .query(
            "SELECT action FROM lakespace_meta.audit_log \
             WHERE metadata_table = 'nova_object_ownership' AND object_name = $1 \
             ORDER BY log_id",
            &[&a],
        )
        .await
        .unwrap()
        .iter()
        .map(|r| r.get(0))
        .collect();
    assert_eq!(events, vec!["OWNERSHIP_GRANTED", "OWNERSHIP_RETIRED"]);
}

#[tokio::test]
#[ignore = "needs a prepared PostgreSQL 17 metadata database (module docs)"]
async fn maintenance_holds_changes_and_a_foreign_epoch_is_refused() {
    let _serial = SERIAL.lock().await;
    let p = prepared();
    let store = PgOwnership::new(&p.dsn, &p.epoch).unwrap();
    let db = admin(&p).await;
    let object = id();
    db.execute(
        "UPDATE lakespace_meta.deployment_state SET maintenance = true",
        &[],
    )
    .await
    .unwrap();
    let held = store
        .grant_if_unowned(&object, "BUILDER", Source::Create)
        .await;
    let read = store.revision().await;
    db.execute(
        "UPDATE lakespace_meta.deployment_state SET maintenance = false",
        &[],
    )
    .await
    .unwrap();
    assert_eq!(held.unwrap_err().code, ErrorCode::StorageUnavailable);
    assert!(read.is_ok(), "reads continue during maintenance");
    assert_eq!(owner(&db, &object).await, None);

    let foreign = PgOwnership::new(&p.dsn, &uuid::Uuid::new_v4().to_string()).unwrap();
    assert_eq!(
        foreign.revision().await.unwrap_err().code,
        ErrorCode::StorageUnavailable
    );
    assert_eq!(
        foreign
            .grant_if_unowned(&object, "BUILDER", Source::Create)
            .await
            .unwrap_err()
            .code,
        ErrorCode::StorageUnavailable
    );
    assert_eq!(owner(&db, &object).await, None);
}

struct Catalog(Vec<CatalogObject>);

#[async_trait]
impl CatalogObjects for Catalog {
    async fn scan(&self, after: Option<&str>, limit: i64) -> Result<Vec<CatalogObject>> {
        let mut objects = self.0.clone();
        objects.sort_by(|a, b| a.id.cmp(&b.id));
        Ok(objects
            .into_iter()
            .filter(|o| after.is_none_or(|a| o.id.as_str() > a))
            .take(usize::try_from(limit).unwrap_or(1))
            .collect())
    }

    async fn missing(&self, ids: &[String]) -> Result<Vec<String>> {
        Ok(ids
            .iter()
            .filter(|id| !self.0.iter().any(|o| &o.id == *id))
            .cloned()
            .collect())
    }
}

struct Quiet;

impl RepairSink for Quiet {
    fn granted(&self, _: &str, _: &str) {}
    fn retired(&self, _: &str) {}
    fn failed(&self, _: &LakeSpaceError) {}
}

#[tokio::test]
#[ignore = "needs a prepared PostgreSQL 17 metadata database (module docs)"]
async fn the_reconciler_repairs_the_store_from_the_catalog() {
    let _serial = SERIAL.lock().await;
    let p = prepared();
    let store = Arc::new(PgOwnership::new(&p.dsn, &p.epoch).unwrap());
    let db = admin(&p).await;
    let (pending, transferred, unknown) = (id(), id(), id());
    // A transfer already gave `transferred` another owner.
    store
        .grant_if_unowned(&transferred, "NEW_OWNER", Source::Create)
        .await
        .unwrap();
    // The store has owners for everything; start from what this test owns.
    let others: Vec<CatalogObject> =
        {
            let mut all = Vec::new();
            let mut after: Option<String> = None;
            loop {
                let page = store.owned(after.as_deref(), 500).await.unwrap();
                let Some(last) = page.last().cloned() else {
                    break;
                };
                all.extend(page.into_iter().filter(|o| o != &transferred).map(|id| {
                    CatalogObject {
                        id,
                        owner_role: None,
                    }
                }));
                after = Some(last);
            }
            all
        };
    let gone = id();
    store
        .grant_if_unowned(&gone, "BUILDER", Source::Create)
        .await
        .unwrap();
    let mut objects = others
        .into_iter()
        .filter(|o| o.id != gone)
        .collect::<Vec<_>>();
    objects.extend([
        CatalogObject {
            id: pending.clone(),
            owner_role: Some("BUILDER".into()),
        },
        CatalogObject {
            id: transferred.clone(),
            owner_role: Some("BUILDER".into()),
        },
        CatalogObject {
            id: unknown.clone(),
            owner_role: None,
        },
    ]);
    let reconciler =
        Reconciler::new(store.clone(), Arc::new(Catalog(objects)), Arc::new(Quiet)).with_page(2);
    let report = reconciler.run_once().await.unwrap();
    assert_eq!(
        report,
        Report {
            granted: 1,
            retired: 1
        }
    );
    assert_eq!(
        owner(&db, &pending).await,
        Some(("BUILDER".into(), "reconcile".into()))
    );
    assert_eq!(
        owner(&db, &transferred).await,
        Some(("NEW_OWNER".into(), "create".into()))
    );
    assert_eq!(owner(&db, &unknown).await, None);
    assert_eq!(owner(&db, &gone).await, None);
    assert_eq!(reconciler.run_once().await.unwrap(), Report::default());
}

#[tokio::test]
#[ignore = "needs a prepared PostgreSQL 17 metadata database (module docs)"]
async fn a_server_that_does_not_prove_the_host_name_is_refused() {
    let _serial = SERIAL.lock().await;
    let p = prepared();
    // The same server, dialled by address, under a name its certificate
    // does not carry.
    let address = p
        .dsn
        .split_whitespace()
        .find_map(|kv| kv.strip_prefix("host="))
        .expect("host in the test settings")
        .to_owned();
    let address = if address == "localhost" {
        "127.0.0.1".into()
    } else {
        address
    };
    let renamed = p
        .dsn
        .split_whitespace()
        .map(|kv| {
            if kv.starts_with("host=") {
                format!("host=not-the-store.invalid hostaddr={address}")
            } else {
                kv.to_owned()
            }
        })
        .collect::<Vec<_>>()
        .join(" ");
    let store = PgOwnership::new(&renamed, &p.epoch).unwrap();
    let err = store.revision().await.unwrap_err();
    assert_eq!(err.code, ErrorCode::StorageUnavailable);
    // The right name on the same address works.
    let named = renamed.replace("host=not-the-store.invalid", "host=localhost");
    assert!(
        PgOwnership::new(&named, &p.epoch)
            .unwrap()
            .revision()
            .await
            .is_ok()
    );
}

/// The object catalog's live objects, by name; dropping a name forgets its
/// object ID, as `ObjectCatalog::get` only returns live objects.
#[derive(Default)]
struct Live(std::sync::Mutex<std::collections::HashMap<String, String>>);

impl Live {
    fn create(&self, object: &Securable) -> String {
        let id = id();
        self.0
            .lock()
            .unwrap()
            .insert(object.to_string(), id.clone());
        id
    }

    fn forget(&self, object: &Securable) {
        self.0.lock().unwrap().remove(&object.to_string());
    }
}

#[async_trait]
impl LiveObjects for Live {
    async fn live(&self, object: &Securable) -> Result<Option<String>> {
        Ok(self.0.lock().unwrap().get(&object.to_string()).cloned())
    }
}

/// `GRANT OWNERSHIP` as an administrator: 0066's `transfer_ownership`.
async fn transfer(db: &tokio_postgres::Client, object: &str, role: &str) {
    db.batch_execute(
        "BEGIN; SELECT set_config('nova.principal', 'nova_admin', true), \
         set_config('nova.active_role', 'ACCOUNTADMIN', true), \
         set_config('nova.security_context_version', '1', true), \
         set_config('nova.principal_type', 'USER', true)",
    )
    .await
    .unwrap();
    let revision: i64 = db
        .query_one(
            "SELECT revision FROM lakespace_meta.nova_object_ownership WHERE object_id = $1::text::uuid",
            &[&object],
        )
        .await
        .unwrap()
        .get(0);
    db.execute(
        "SELECT lakespace_meta.transfer_ownership($1::text::uuid, $2, $3)",
        &[&object, &role, &revision],
    )
    .await
    .unwrap();
    db.batch_execute("COMMIT").await.unwrap();
}

#[tokio::test]
#[ignore = "needs a prepared PostgreSQL 17 metadata database (module docs)"]
async fn the_owner_follows_transfers_and_never_passes_to_a_new_object() {
    let _serial = SERIAL.lock().await;
    let p = prepared();
    let db = admin(&p).await;
    let store = Arc::new(PgOwnership::new(&p.dsn, &p.epoch).unwrap());
    let catalog = Arc::new(Live::default());
    let owners = StoreOwners::new(catalog.clone(), store.clone());
    let t = Securable::Table(TableReference::full("lake", "sales", "orders"));
    let schema = Securable::Schema {
        database: "lake".into(),
        schema: "sales".into(),
    };

    // CREATE grants the creating role.
    let first = catalog.create(&t);
    store
        .grant_if_unowned(&first, "BUILDER", Source::Create)
        .await
        .unwrap();
    let schema_id = catalog.create(&schema);
    store
        .grant_if_unowned(&schema_id, "STEWARD", Source::Create)
        .await
        .unwrap();
    assert_eq!(owners.owner(&t).await.unwrap().as_deref(), Some("BUILDER"));
    assert_eq!(
        owners.owner(&schema).await.unwrap().as_deref(),
        Some("STEWARD")
    );
    assert_eq!(
        owners
            .owner(&Securable::Database("lake".into()))
            .await
            .unwrap(),
        None
    );

    // GRANT OWNERSHIP moves it; the next statement sees the new owner.
    transfer(&db, &first, "ANALYST").await;
    assert_eq!(owners.owner(&t).await.unwrap().as_deref(), Some("ANALYST"));

    // DROP: the name has no live object, so no owner, although the store
    // keeps the dropped object's owner for UNDROP until the purge.
    catalog.forget(&t);
    assert_eq!(owners.owner(&t).await.unwrap(), None);
    assert_eq!(
        owner(&db, &first).await.map(|o| o.0).as_deref(),
        Some("ANALYST")
    );
    // A new object of the same name is owned by its own creator only.
    let second = catalog.create(&t);
    store
        .grant_if_unowned(&second, "OTHER", Source::Create)
        .await
        .unwrap();
    assert_eq!(owners.owner(&t).await.unwrap().as_deref(), Some("OTHER"));
    // ... and before its grant lands it has no owner at all.
    catalog.forget(&t);
    catalog.create(&t);
    assert_eq!(owners.owner(&t).await.unwrap(), None);
}

#[tokio::test]
#[ignore = "needs a prepared PostgreSQL 17 metadata database (module docs)"]
async fn an_unreachable_policy_store_answers_no_owner_question() {
    let _serial = SERIAL.lock().await;
    let p = prepared();
    // The same settings on a port nothing listens on.
    let closed = p
        .dsn
        .split_whitespace()
        .map(|kv| {
            if kv.starts_with("port=") {
                "port=1".to_owned()
            } else {
                kv.to_owned()
            }
        })
        .collect::<Vec<_>>()
        .join(" ");
    let catalog = Arc::new(Live::default());
    let t = Securable::Table(TableReference::full("lake", "sales", "orders"));
    catalog.create(&t);
    let owners = StoreOwners::new(
        catalog,
        Arc::new(PgOwnership::new(&closed, &p.epoch).unwrap()),
    );
    let err = owners.owner(&t).await.unwrap_err();
    assert_eq!(err.code, ErrorCode::StorageUnavailable);
}

/// `GRANT OWNERSHIP ON PIPE` through the engine login (0071, 0080): as the
/// signed-in user and active role, which 0066's `transfer_ownership`
/// checks again, audited and bumping the store revision.
#[tokio::test]
#[ignore = "needs a prepared PostgreSQL 17 metadata database (module docs)"]
async fn a_pipe_is_transferred_as_the_signed_in_user() {
    let _serial = SERIAL.lock().await;
    let p = prepared();
    let db = admin(&p).await;
    let store = Arc::new(PgOwnership::new(&p.dsn, &p.epoch).unwrap());
    let catalog = Arc::new(Live::default());
    let owners = StoreOwners::new(catalog.clone(), store.clone());
    let pipe = Securable::Pipe(TableReference::full("lake", "sales", "inbox"));
    let actor = |user: &str, role: &str| Actor {
        user: user.into(),
        role: role.into(),
    };

    // Created by the cutover operator: no owner until its grant lands.
    let id = catalog.create(&pipe);
    let e = owners
        .transfer(&pipe, "analyst", &actor("operator", "accountadmin"))
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::PermissionDenied, "{e:?}");
    store
        .grant_if_unowned(&id, "accountadmin", Source::Create)
        .await
        .unwrap();

    // Neither another role nor the old owner after the transfer may move it.
    let e = owners
        .transfer(&pipe, "eve_role", &actor("eve", "eve_role"))
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::PermissionDenied, "{e:?}");
    let start = store.revision().await.unwrap();
    owners
        .transfer(&pipe, "analyst", &actor("operator", "accountadmin"))
        .await
        .unwrap();
    assert_eq!(store.revision().await.unwrap(), start + 1);
    assert_eq!(
        owner(&db, &id).await,
        Some(("analyst".into(), "transfer".into()))
    );
    assert_eq!(
        owners.owner(&pipe).await.unwrap().as_deref(),
        Some("analyst")
    );
    let audited: i64 = db
        .query_one(
            "SELECT count(*) FROM lakespace_meta.audit_log WHERE metadata_table = \
             'nova_object_ownership' AND object_name = $1 AND action = \
             'OWNERSHIP_TRANSFERRED' AND user_name = 'operator'",
            &[&id],
        )
        .await
        .unwrap()
        .get(0);
    assert_eq!(audited, 1);
    // The new owner may pass it on.
    owners
        .transfer(&pipe, "loader", &actor("bob", "analyst"))
        .await
        .unwrap();
    assert_eq!(
        owners.owner(&pipe).await.unwrap().as_deref(),
        Some("loader")
    );
    // A pipe the catalog no longer has is not found.
    catalog.forget(&pipe);
    let e = owners
        .transfer(&pipe, "analyst", &actor("operator", "accountadmin"))
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::ObjectNotFound, "{e:?}");
}

/// The policy store's tables, by their physical names.
const ROLES: &str = "nova_roles"; // rebrand-r2: keep (a PG table name until W5)
const ROLE_GRANTS: &str = "nova_role_grants"; // rebrand-r2: keep (a PG table name until W5)
const SCOPE_GRANTS: &str = "nova_scope_privileges"; // rebrand-r2: keep (a PG table name until W5)

/// Adds `roles` to the store as an administrator's setup would, with
/// `holds` as `(grantee, granted)` role grants. Test setup only: the store's
/// triggers are off for these rows.
async fn seed_roles(db: &tokio_postgres::Client, roles: &[&str], holds: &[(&str, &str)]) {
    db.batch_execute("BEGIN; SET LOCAL session_replication_role = replica")
        .await
        .unwrap();
    for role in roles {
        db.execute(
            &format!(
                "INSERT INTO lakespace_meta.{ROLES} (role_name,created_by,updated_by) \
                 VALUES ($1,'test','test') ON CONFLICT DO NOTHING"
            ),
            &[role],
        )
        .await
        .unwrap();
    }
    for (grantee, granted) in holds {
        db.execute(
            &format!(
                "INSERT INTO lakespace_meta.{ROLE_GRANTS} \
                 (grantee_role,granted_role,granted_by) \
                 VALUES ($1,$2,'test') ON CONFLICT DO NOTHING"
            ),
            &[grantee, granted],
        )
        .await
        .unwrap();
    }
    db.batch_execute("COMMIT").await.unwrap();
}

async fn database_grants(db: &tokio_postgres::Client, database: &str) -> Vec<(String, String)> {
    db.query(
        &format!(
            "SELECT privilege, grantee_role FROM lakespace_meta.{SCOPE_GRANTS} \
             WHERE scope = 'database' AND database_name = $1 ORDER BY privilege"
        ),
        &[&database],
    )
    .await
    .unwrap()
    .iter()
    .map(|r| (r.get(0), r.get(1)))
    .collect()
}

async fn store_revision(db: &tokio_postgres::Client) -> i64 {
    db.query_one(
        "SELECT revision FROM lakespace_meta.nova_policy_revision",
        &[],
    )
    .await
    .unwrap()
    .get(0)
}

/// The creator of an internal database may use it (0127): a role that is
/// not an administrator and holds `CREATE DATABASE` on the account, here
/// through the role hierarchy, receives `USAGE` and `CREATE SCHEMA` on the
/// database it created, audited and bumping the store revision, where a
/// `GRANT` on a database by that role is refused. Only for itself, only
/// with `CREATE DATABASE`, and only on a database nothing is granted on
/// yet. `accountadmin` holds `CREATE DATABASE` on the account.
#[tokio::test]
#[ignore = "needs a prepared PostgreSQL 17 metadata database (module docs)"]
async fn the_creator_of_a_database_is_granted_its_use() {
    use lakespace_gateway::policy_store::{PgPrivileges, StoreTarget};

    let _serial = SERIAL.lock().await;
    let p = prepared();
    let db = admin(&p).await;
    let store = PgPrivileges::new(&p.dsn, &p.epoch).unwrap();
    let suffix = uuid::Uuid::now_v7().simple().to_string();
    let (maker, creators, bystander) = (
        format!("maker_{suffix}"),
        format!("creators_{suffix}"),
        format!("bystander_{suffix}"),
    );
    let database = format!("internal_{suffix}");
    let actor = |user: &str, role: &str| Actor {
        user: user.into(),
        role: role.into(),
    };
    seed_roles(
        &db,
        &[&maker, &creators, &bystander],
        &[(&maker, &creators)],
    )
    .await;

    // The migration's seed: accountadmin may create databases.
    let seeded: i64 = db
        .query_one(
            &format!(
                "SELECT count(*) FROM lakespace_meta.{SCOPE_GRANTS} WHERE scope = \
                 'account' AND privilege = 'CREATE DATABASE' AND grantee_role = 'accountadmin'"
            ),
            &[],
        )
        .await
        .unwrap()
        .get(0);
    assert_eq!(seeded, 1);

    // An administrator grants CREATE DATABASE to the parent role.
    store
        .change(
            true,
            false,
            &["CREATE DATABASE".to_owned()],
            &StoreTarget::Scope {
                scope: "account",
                database: None,
                schema: None,
                kind: None,
            },
            &creators,
            &actor("operator", "accountadmin"),
        )
        .await
        .unwrap();

    // Before 0127 the creator granted itself by name, which only an
    // administrator role may do.
    let by_name = StoreTarget::Scope {
        scope: "database",
        database: Some(database.clone()),
        schema: None,
        kind: None,
    };
    let e = store
        .change(
            true,
            false,
            &["USAGE".to_owned()],
            &by_name,
            &maker,
            &actor("cy", &maker),
        )
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::PermissionDenied, "{e:?}");

    // A role without CREATE DATABASE, and a creator naming another role.
    for (role, grantee) in [(&bystander, &bystander), (&maker, &bystander)] {
        let e = store
            .grant_database_creator(&database, grantee, &actor("cy", role))
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::PermissionDenied, "{e:?}");
    }
    assert!(database_grants(&db, &database).await.is_empty());

    let start = store_revision(&db).await;
    store
        .grant_database_creator(&database, &maker.to_uppercase(), &actor("cy", &maker))
        .await
        .unwrap();
    assert_eq!(
        database_grants(&db, &database).await,
        [
            ("CREATE SCHEMA".to_owned(), maker.clone()),
            ("USAGE".to_owned(), maker.clone()),
        ]
    );
    assert_eq!(store_revision(&db).await, start + 1);
    let audited: i64 = db
        .query_one(
            "SELECT count(*) FROM lakespace_meta.audit_log WHERE metadata_table = $2 \
             AND object_name = $1 AND action = 'GRANT_PRIVILEGE' AND user_name = 'cy'",
            &[&database, &SCOPE_GRANTS],
        )
        .await
        .unwrap()
        .get(0);
    assert_eq!(audited, 2);
    let read = store.read().await.unwrap();
    assert!(
        read.grants.iter().any(|g| g.scope == "database"
            && g.database.as_deref() == Some(database.as_str())
            && g.privilege == "USAGE"
            && g.role == maker),
        "the gateway reads the creator's grants"
    );

    // A database that already has grants gets no creator grants again.
    let e = store
        .grant_database_creator(&database, &maker, &actor("cy", &maker))
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::PermissionDenied, "{e:?}");
    assert_eq!(store_revision(&db).await, start + 1);
}
