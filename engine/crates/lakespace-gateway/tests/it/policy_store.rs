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
            "SELECT owner_role, source FROM lakespace_meta.lakespace_object_ownership \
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
             WHERE metadata_table = 'lakespace_object_ownership' AND object_name = $1 \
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
        "BEGIN; SELECT set_config('lakespace.principal', 'lakespace_admin', true), \
         set_config('lakespace.active_role', 'ACCOUNTADMIN', true), \
         set_config('lakespace.security_context_version', '1', true), \
         set_config('lakespace.principal_type', 'USER', true)",
    )
    .await
    .unwrap();
    let revision: i64 = db
        .query_one(
            "SELECT revision FROM lakespace_meta.lakespace_object_ownership WHERE object_id = $1::text::uuid",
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
        .transfer(&pipe, "analyst", &actor("operator", "accountadmin"), false)
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::PermissionDenied, "{e:?}");
    store
        .grant_if_unowned(&id, "accountadmin", Source::Create)
        .await
        .unwrap();

    // Neither another role nor the old owner after the transfer may move it.
    let e = owners
        .transfer(&pipe, "eve_role", &actor("eve", "eve_role"), false)
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::PermissionDenied, "{e:?}");
    let start = store.revision().await.unwrap();
    owners
        .transfer(&pipe, "analyst", &actor("operator", "accountadmin"), false)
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
             'lakespace_object_ownership' AND object_name = $1 AND action = \
             'OWNERSHIP_TRANSFERRED' AND user_name = 'operator'",
            &[&id],
        )
        .await
        .unwrap()
        .get(0);
    assert_eq!(audited, 1);
    // The new owner may pass it on.
    owners
        .transfer(&pipe, "loader", &actor("bob", "analyst"), false)
        .await
        .unwrap();
    assert_eq!(
        owners.owner(&pipe).await.unwrap().as_deref(),
        Some("loader")
    );
    // A pipe the catalog no longer has is not found.
    catalog.forget(&pipe);
    let e = owners
        .transfer(&pipe, "analyst", &actor("operator", "accountadmin"), false)
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::ObjectNotFound, "{e:?}");
}

/// The policy store's tables, by their physical names.
const ROLES: &str = "lakespace_roles";
const ROLE_GRANTS: &str = "lakespace_role_grants";
const SCOPE_GRANTS: &str = "lakespace_scope_privileges";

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
        "SELECT revision FROM lakespace_meta.lakespace_policy_revision",
        &[],
    )
    .await
    .unwrap()
    .get(0)
}

/// The creator of an internal database may use it (0128): a role that is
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

    // Before 0128 the creator granted itself by name, which only an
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

/// `CREATE ROLE`, `DROP ROLE` and `SHOW ROLES` against the store (0139):
/// an administrator role creates (`exists` the second time, IF NOT EXISTS
/// is the session's) and drops a role (`missing` the second time); a role
/// that is not an administrator is refused; `accountadmin` and the built-in
/// roles are never dropped; a role a user holds is refused with a message
/// that says so and stays; each change is audited under the signed-in user
/// and bumps the revision. `SHOW ROLES` lists every role to an
/// administrator and the reached roles to anyone else.
///
/// `DROP DATABASE`'s removal of the grants by name on an internal database:
/// its creator (CREATE SCHEMA on it) may, a bystander may not, a database
/// without grants is a no-op for anyone.
#[tokio::test]
#[ignore = "needs a prepared PostgreSQL 17 metadata database (module docs)"]
async fn roles_and_database_grants_are_defined_in_sql() {
    use lakespace_gateway::policy_store::{PgPrivileges, StoreTarget};
    use lakespace_sql::plan::policy::{RoleDefined, RoleDefinition};

    let _serial = SERIAL.lock().await;
    let p = prepared();
    let db = admin(&p).await;
    let store = PgPrivileges::new(&p.dsn, &p.epoch).unwrap();
    let suffix = uuid::Uuid::now_v7().simple().to_string();
    let (made, held, outsider, maker) = (
        format!("made_{suffix}"),
        format!("held_{suffix}"),
        format!("outsider_{suffix}"),
        format!("maker_{suffix}"),
    );
    let actor = |user: &str, role: &str| Actor {
        user: user.into(),
        role: role.into(),
    };
    let admin_actor = actor("operator", "securityadmin");
    seed_roles(&db, &[&held, &outsider, &maker], &[]).await;
    let holder = format!("holder_{suffix}");
    db.batch_execute("BEGIN; SET LOCAL session_replication_role = replica")
        .await
        .unwrap();
    db.execute(
        "INSERT INTO lakespace_meta.lakespace_users (user_name,default_role,created_by,updated_by) \
         VALUES ($1,$2,'test','test')",
        &[&holder, &held],
    )
    .await
    .unwrap();
    db.execute(
        "INSERT INTO lakespace_meta.lakespace_user_roles (user_name,role_name,granted_by) \
         VALUES ($1,$2,'test')",
        &[&holder, &held],
    )
    .await
    .unwrap();
    db.batch_execute("COMMIT").await.unwrap();

    let create = RoleDefinition::Create {
        role: made.clone(),
        comment: Some("Reads sales".into()),
    };
    let drop = |role: &str| RoleDefinition::Drop { role: role.into() };
    let start = store_revision(&db).await;
    assert_eq!(
        store.define_role(&create, &admin_actor).await.unwrap(),
        RoleDefined::Created
    );
    assert_eq!(
        store.define_role(&create, &admin_actor).await.unwrap(),
        RoleDefined::Exists
    );
    assert_eq!(store_revision(&db).await, start + 1);
    let comment: Option<String> = db
        .query_one(
            &format!("SELECT comment FROM lakespace_meta.{ROLES} WHERE role_name = $1"),
            &[&made],
        )
        .await
        .unwrap()
        .get(0);
    assert_eq!(comment.as_deref(), Some("Reads sales"));

    // Not an administrator; protected roles; a role a user holds.
    for definition in [create.clone(), drop(&made)] {
        let e = store
            .define_role(&definition, &actor("cy", &outsider))
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::PermissionDenied, "{e:?}");
    }
    // accountadmin is the store's one built-in role (0068); the
    // administrator names such as securityadmin are ordinary roles there,
    // as in the app's role administration, and this store has none.
    let e = store
        .define_role(&drop("accountadmin"), &admin_actor)
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::PermissionDenied, "{e:?}");
    assert_eq!(
        store
            .define_role(&drop("securityadmin"), &admin_actor)
            .await
            .unwrap(),
        RoleDefined::Missing
    );
    let e = store
        .define_role(&drop(&held), &admin_actor)
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::DependentObjects, "{e:?}");
    assert!(e.message.contains("still granted to a user"), "{e:?}");
    let e = store
        .define_role(&drop("not a role"), &admin_actor)
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::InvalidProperty, "{e:?}");

    // SHOW ROLES: every role to an administrator, the reached ones otherwise.
    let (all, _) = store.listed_roles("operator").await.unwrap();
    for name in [&made, &held, &outsider, &"accountadmin".to_owned()] {
        assert!(all.iter().any(|r| &r.name == name), "{name}");
    }
    assert!(all.iter().any(|r| r.name == "accountadmin" && r.built_in));
    let (_, holds) = store.listed_roles(&holder).await.unwrap();
    assert_eq!(holds, std::slice::from_ref(&held));

    let before = store_revision(&db).await;
    assert_eq!(
        store.define_role(&drop(&made), &admin_actor).await.unwrap(),
        RoleDefined::Dropped
    );
    assert_eq!(
        store.define_role(&drop(&made), &admin_actor).await.unwrap(),
        RoleDefined::Missing
    );
    assert_eq!(store_revision(&db).await, before + 1);
    let audited: Vec<String> = db
        .query(
            "SELECT action FROM lakespace_meta.audit_log WHERE object_name = $1 \
             AND action IN ('CREATE_ROLE','DROP_ROLE') ORDER BY log_id",
            &[&made],
        )
        .await
        .unwrap()
        .iter()
        .map(|r| r.get(0))
        .collect();
    assert_eq!(audited, ["CREATE_ROLE", "DROP_ROLE"]);

    // The grants by name on a dropped internal database.
    let database = format!("internal_{suffix}");
    let empty = format!("empty_{suffix}");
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
            &maker,
            &actor("operator", "accountadmin"),
        )
        .await
        .unwrap();
    store
        .grant_database_creator(&database, &maker, &actor("cy", &maker))
        .await
        .unwrap();
    assert_eq!(database_grants(&db, &database).await.len(), 2);
    store
        .drop_database_grants(&empty, &actor("cy", &outsider))
        .await
        .unwrap();
    let e = store
        .drop_database_grants(&database, &actor("cy", &outsider))
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::PermissionDenied, "{e:?}");
    assert_eq!(database_grants(&db, &database).await.len(), 2);
    let before = store_revision(&db).await;
    store
        .drop_database_grants(&database, &actor("cy", &maker))
        .await
        .unwrap();
    assert!(database_grants(&db, &database).await.is_empty());
    assert_eq!(store_revision(&db).await, before + 1);
    let revoked: i64 = db
        .query_one(
            "SELECT count(*) FROM lakespace_meta.audit_log WHERE object_name = $1 \
             AND action = 'REVOKE_PRIVILEGE' AND user_name = 'cy'",
            &[&database],
        )
        .await
        .unwrap()
        .get(0);
    assert_eq!(revoked, 2);
}

/// The gateway's static policy with the store as the only source of
/// grants: it grants no table itself, so every read is the store's.
#[derive(Debug)]
struct NoStaticGrants;

impl lakespace_sql::plan::policy::PolicyProvider for NoStaticGrants {
    fn table_policy(
        &self,
        table: &TableReference,
        role: &str,
    ) -> Result<lakespace_sql::plan::policy::TablePolicy> {
        Err(LakeSpaceError::new(
            ErrorCode::PermissionDenied,
            format!("role {role} cannot read table {table}"),
        ))
    }

    fn may_activate(&self, _: &str, _: &str) -> Result<bool> {
        Ok(false)
    }

    fn revision(&self) -> Result<String> {
        Ok("r".into())
    }
}

/// No object has an owner: every read here comes from a grant.
#[derive(Debug)]
struct NoOwners;

#[async_trait]
impl OwnerLookup for NoOwners {
    async fn owner(&self, _: &Securable) -> Result<Option<String>> {
        Ok(None)
    }
}

/// The tables of the governed session and their schemas, which the store's
/// policies compile against.
#[derive(Default)]
struct Tables(std::sync::Mutex<Vec<(String, Arc<datafusion::datasource::MemTable>)>>);

impl Tables {
    fn schema_of(&self, table: &str) -> Option<datafusion::arrow::datatypes::SchemaRef> {
        use datafusion::datasource::TableProvider;
        self.0
            .lock()
            .unwrap()
            .iter()
            .find(|(name, _)| name == table)
            .map(|(_, t)| t.schema())
    }
}

/// [`Tables`] as the store's policies see them.
struct Schemas(Arc<Tables>);

#[async_trait]
impl lakespace_gateway::store_grants::PolicySchemas for Schemas {
    async fn schema(
        &self,
        table: &lakespace_policy::TableName,
    ) -> Result<Option<datafusion::arrow::datatypes::SchemaRef>> {
        Ok(match (table.0.as_str(), table.1.as_str()) {
            ("lakespace", "public") => self.0.schema_of(&table.2),
            _ => None,
        })
    }
}

/// A table of `dept`, `salary`, `name` and `hired` (a `DATE` written
/// `YYYY-MM-DD`) with `rows`.
fn mem_table(rows: &[(&str, i32, &str, &str)]) -> Arc<datafusion::datasource::MemTable> {
    use datafusion::arrow::array::{ArrayRef, Date32Array, Int32Array, StringArray};
    use datafusion::arrow::datatypes::{DataType, Field, Schema};
    let schema = Arc::new(Schema::new(vec![
        Field::new("dept", DataType::Utf8, false),
        Field::new("salary", DataType::Int32, false),
        Field::new("name", DataType::Utf8, false),
        Field::new("hired", DataType::Date32, false),
    ]));
    let day = |d: &str| {
        let date = chrono::NaiveDate::parse_from_str(d, "%Y-%m-%d").unwrap();
        (date - chrono::NaiveDate::from_ymd_opt(1970, 1, 1).unwrap()).num_days() as i32
    };
    let columns: Vec<ArrayRef> = vec![
        Arc::new(StringArray::from(
            rows.iter().map(|r| r.0).collect::<Vec<_>>(),
        )),
        Arc::new(Int32Array::from(
            rows.iter().map(|r| r.1).collect::<Vec<_>>(),
        )),
        Arc::new(StringArray::from(
            rows.iter().map(|r| r.2).collect::<Vec<_>>(),
        )),
        Arc::new(Date32Array::from(
            rows.iter().map(|r| day(r.3)).collect::<Vec<_>>(),
        )),
    ];
    let batch = datafusion::arrow::array::RecordBatch::try_new(schema.clone(), columns).unwrap();
    Arc::new(datafusion::datasource::MemTable::try_new(schema, vec![vec![batch]]).unwrap())
}

/// Runs `sql` as `user` with `role` in a session over `tables` governed by
/// `policy`; each row as its values joined by `|`, `NULL` for a null.
async fn run_as(
    policy: &Arc<dyn lakespace_sql::plan::policy::PolicyProvider>,
    tables: &Tables,
    user: &str,
    role: &str,
    sql: &str,
) -> Result<Vec<String>> {
    use datafusion::arrow::util::display::{ArrayFormatter, FormatOptions};
    let mut session = lakespace_sql::plan::LakeSpaceSession::new();
    for (name, table) in tables.0.lock().unwrap().iter() {
        session
            .context()
            .register_table(name.as_str(), table.clone())
            .unwrap();
    }
    session.set_policy_provider(policy.clone());
    session.set_user(user);
    session.set_role(role);
    let batches = session.execute(sql).await?;
    let options = FormatOptions::default().with_null("NULL");
    let mut rows = Vec::new();
    for b in &batches {
        let columns: Vec<_> = b
            .columns()
            .iter()
            .map(|c| ArrayFormatter::try_new(c.as_ref(), &options).unwrap())
            .collect();
        for r in 0..b.num_rows() {
            rows.push(
                columns
                    .iter()
                    .map(|c| c.value(r).to_string())
                    .collect::<Vec<_>>()
                    .join("|"),
            );
        }
    }
    Ok(rows)
}

fn sha256_hex(text: &str) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(text.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// Grants, row access policies and masking policies written by SQL
/// statements into the policy store, through the gateway's store grants
/// and its provider with the store as the only source of grants, then read
/// back by sessions under each role:
///
/// - NSQL-GOV-001: `GRANT SELECT ON TABLE` records the privilege on the
///   table's object ID; that role reads the table, and a role with only
///   `USAGE` is refused.
/// - NSQL-GOV-002: `ON ALL TABLES IN SCHEMA` and `ON FUTURE TABLES IN
///   SCHEMA` are recorded by name and both read the existing table and a
///   table created after the grant.
/// - NSQL-GOV-003: `REVOKE` removes the privilege; the next statement is
///   refused.
/// - NSQL-POL-001: the row access policy is stored as its `CREATE` with
///   every branch, and attached to its table with the column it reads.
/// - NSQL-POL-002 and NSQL-POL-003: each role reads the rows of its branch;
///   a role no branch names reads the `ELSE` rows.
/// - NSQL-POL-007 and NSQL-POL-008: mask branches are LakeSpace masking
///   expressions (the argument itself, `NULL`, a constant, `MASK_SHAPE`,
///   `MASK_HASH`, `MASK_YEAR` and another expression of the argument), and
///   each role reads exactly the value its branch gives.
/// - NSQL-POL-009: a mask on a column of another type than its argument is
///   refused (`LAKESPACE_TYPE_MISMATCH`), and nothing is attached.
/// - NSQL-POL-010: a policy naming a role the store does not have is
///   `LAKESPACE_OBJECT_NOT_FOUND` at `CREATE`, and nothing is stored.
#[test]
#[ignore = "needs a prepared PostgreSQL 17 metadata database (module docs)"]
fn grants_and_policies_in_the_store_govern_reads() {
    // Policies compile by planning a query: a gateway-sized stack.
    std::thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(|| {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(grants_and_policies_scenario())
        })
        .unwrap()
        .join()
        .unwrap();
}

async fn grants_and_policies_scenario() {
    use lakespace_gateway::policy_store::PgPrivileges;
    use lakespace_gateway::store_grants::StoreGrants;
    let _serial = SERIAL.lock().await;
    let p = prepared();
    let db = admin(&p).await;
    let s = uuid::Uuid::now_v7().simple().to_string();
    let r = |name: &str| format!("{name}_{s}");
    let (reader, outsider, all, future, base) = (
        r("reader"),
        r("outsider"),
        r("every"),
        r("future"),
        r("base"),
    );
    let (eng, ops, unnamed) = (r("eng"), r("ops"), r("unnamed"));
    let (full, null, constant, shape, hash, expression) = (
        r("full"),
        r("null"),
        r("constant"),
        r("shape"),
        r("hash"),
        r("expression"),
    );
    let readers_of_base = [
        &eng,
        &ops,
        &unnamed,
        &full,
        &null,
        &constant,
        &shape,
        &hash,
        &expression,
    ];
    let mut roles: Vec<&str> = vec![&reader, &outsider, &all, &future, &base];
    roles.extend(readers_of_base.iter().map(|r| r.as_str()));
    let holds: Vec<(&str, &str)> = readers_of_base
        .iter()
        .map(|r| (r.as_str(), base.as_str()))
        .collect();
    seed_roles(&db, &roles, &holds).await;

    let (emp, late, pay) = (r("emp"), r("late"), r("pay"));
    let tables = Arc::new(Tables::default());
    tables.0.lock().unwrap().push((
        emp.clone(),
        mem_table(&[
            ("eng", 300, "ana", "2021-06-15"),
            ("eng", 200, "bo", "2019-02-01"),
            ("ops", 100, "cy", "2020-11-30"),
            ("hr", 50, "di", "2018-03-03"),
        ]),
    ));
    tables.0.lock().unwrap().push((
        pay.clone(),
        mem_table(&[
            ("eng", 300, "ana", "2021-06-15"),
            ("eng", 200, "bo", "2019-02-01"),
        ]),
    ));
    let table = |name: &str| Securable::Table(TableReference::full("lakespace", "public", name));
    let catalog = Arc::new(Live::default());
    catalog.create(&Securable::Schema {
        database: "lakespace".into(),
        schema: "public".into(),
    });
    catalog.create(&table(&emp));
    catalog.create(&table(&pay));

    let writer = Arc::new(PgPrivileges::new(&p.dsn, &p.epoch).unwrap());
    let grants = Arc::new(
        StoreGrants::new(catalog.clone(), std::time::Duration::from_secs(60))
            .with_writer(writer.clone())
            .with_schemas(Arc::new(Schemas(tables.clone())))
            .store_only(),
    );
    grants.load(writer.read().await.unwrap()).await;
    let policy = lakespace_gateway::ownership::over_store(
        Arc::new(NoStaticGrants),
        Arc::new(NoOwners),
        grants.clone(),
        Arc::new(lakespace_gateway::impersonation::Snapshot::new(
            std::time::Duration::from_secs(60),
        )),
        true,
    );
    let as_admin = |sql: String| {
        let (policy, tables) = (policy.clone(), tables.clone());
        async move {
            run_as(&policy, &tables, "operator", "accountadmin", &sql)
                .await
                .unwrap_or_else(|e| panic!("{sql}: {e:?}"));
        }
    };
    let read = |role: &str, sql: String| {
        let (policy, tables, role) = (policy.clone(), tables.clone(), role.to_owned());
        async move { run_as(&policy, &tables, "ana", &role, &sql).await }
    };
    let refused = |result: Result<Vec<String>>| {
        assert_eq!(
            result.expect_err("refused").code,
            ErrorCode::PermissionDenied
        )
    };

    for role in [&reader, &outsider, &all, &future, &base] {
        as_admin(format!("GRANT USAGE ON DATABASE lakespace TO ROLE {role}")).await;
        as_admin(format!(
            "GRANT USAGE ON SCHEMA lakespace.public TO ROLE {role}"
        ))
        .await;
    }

    // GOV-001: the grant is recorded by object ID; only its role reads.
    let names = format!("SELECT name FROM {emp} ORDER BY name");
    refused(read(&reader, names.clone()).await);
    as_admin(format!("GRANT SELECT ON TABLE {emp} TO ROLE {reader}")).await;
    let stored: i64 = db
        .query_one(
            "SELECT count(*) FROM lakespace_meta.lakespace_object_privileges \
             WHERE grantee_role = $1 AND privilege = 'SELECT' AND object_kind = 'table'",
            &[&reader],
        )
        .await
        .unwrap()
        .get(0);
    assert_eq!(stored, 1);
    assert_eq!(
        read(&reader, names.clone()).await.unwrap(),
        ["ana", "bo", "cy", "di"]
    );
    refused(read(&outsider, names.clone()).await);

    // GOV-003: revoked, the next statement is refused.
    as_admin(format!("REVOKE SELECT ON TABLE {emp} FROM ROLE {reader}")).await;
    refused(read(&reader, names.clone()).await);

    // GOV-002: ALL and FUTURE grants by name cover the table there and a
    // table created after them.
    as_admin(format!(
        "GRANT SELECT ON ALL TABLES IN SCHEMA lakespace.public TO ROLE {all}"
    ))
    .await;
    as_admin(format!(
        "GRANT SELECT ON FUTURE TABLES IN SCHEMA lakespace.public TO ROLE {future}"
    ))
    .await;
    tables
        .0
        .lock()
        .unwrap()
        .push((late.clone(), mem_table(&[("ops", 1, "ed", "2024-01-02")])));
    catalog.create(&table(&late));
    for role in [&all, &future] {
        assert_eq!(read(role, names.clone()).await.unwrap().len(), 4, "{role}");
        assert_eq!(
            read(role, format!("SELECT name FROM {late}"))
                .await
                .unwrap(),
            ["ed"],
            "{role}"
        );
    }
    refused(read(&outsider, format!("SELECT name FROM {late}")).await);
    as_admin(format!(
        "REVOKE SELECT ON ALL TABLES IN SCHEMA lakespace.public FROM ROLE {all}"
    ))
    .await;
    refused(read(&all, format!("SELECT name FROM {late}")).await);

    // The policy roles read every table of the schema through `base`.
    as_admin(format!("GRANT USAGE ON DATABASE lakespace TO ROLE {base}")).await;
    as_admin(format!(
        "GRANT SELECT ON ALL TABLES IN SCHEMA lakespace.public TO ROLE {base}"
    ))
    .await;

    // POL-010: a branch naming a role the store lacks is refused at CREATE.
    let ghost = r("ghost");
    let e = run_as(
        &policy,
        &tables,
        "operator",
        "accountadmin",
        &format!(
            "CREATE MASKING POLICY {ghost} ON (v VARCHAR) AS CASE \
             WHEN CURRENT_ROLE() = {} THEN v ELSE NULL END",
            r("nobody")
        ),
    )
    .await
    .unwrap_err();
    assert_eq!(e.code, ErrorCode::ObjectNotFound, "{e:?}");
    let ghosts: i64 = db
        .query_one(
            "SELECT count(*) FROM lakespace_meta.lakespace_data_policies \
             WHERE policy_name = $1",
            &[&format!("lakespace.public.{ghost}")],
        )
        .await
        .unwrap()
        .get(0);
    assert_eq!(ghosts, 0, "nothing is stored");

    // POL-001: the row access policy is stored with its branches and
    // attached with the column it reads.
    let rows_policy = r("rows");
    as_admin(format!(
        "CREATE ROW ACCESS POLICY {rows_policy} ON (d VARCHAR) AS CASE \
         WHEN CURRENT_ROLE() = {eng} THEN d = 'eng' \
         WHEN CURRENT_ROLE() IN ({ops}) THEN d = 'ops' \
         ELSE d = 'hr' END"
    ))
    .await;
    as_admin(format!(
        "ALTER TABLE {emp} ADD ROW ACCESS POLICY {rows_policy} ON (dept)"
    ))
    .await;
    let full_name = format!("lakespace.public.{rows_policy}");
    let definition: String = db
        .query_one(
            "SELECT definition FROM lakespace_meta.lakespace_data_policies \
             WHERE policy_name = $1 AND policy_kind = 'row_access'",
            &[&full_name],
        )
        .await
        .unwrap()
        .get(0);
    for branch in [eng.as_str(), ops.as_str(), "d = 'hr'"] {
        assert!(definition.contains(branch), "{definition}");
    }
    let bound: Vec<String> = db
        .query_one(
            "SELECT bound_columns FROM lakespace_meta.lakespace_policy_attachments \
             WHERE policy_name = $1 AND table_name = $2 AND column_name = ''",
            &[&full_name, &emp],
        )
        .await
        .unwrap()
        .get(0);
    assert_eq!(bound, ["dept"]);

    // POL-002 and POL-003: the rows of each role's branch, ELSE for the rest.
    assert_eq!(read(&eng, names.clone()).await.unwrap(), ["ana", "bo"]);
    assert_eq!(read(&ops, names.clone()).await.unwrap(), ["cy"]);
    assert_eq!(read(&unnamed, names.clone()).await.unwrap(), ["di"]);

    // POL-007 and POL-008: the value each mask branch gives.
    let name_mask = r("name_mask");
    as_admin(format!(
        "CREATE MASKING POLICY {name_mask} ON (v VARCHAR) AS CASE \
         WHEN CURRENT_ROLE() = {full} THEN v \
         WHEN CURRENT_ROLE() = {null} THEN NULL \
         WHEN CURRENT_ROLE() = {constant} THEN '***' \
         WHEN CURRENT_ROLE() = {shape} THEN MASK_SHAPE(v) \
         WHEN CURRENT_ROLE() = {hash} THEN MASK_HASH(v) \
         WHEN CURRENT_ROLE() = {expression} THEN UPPER(v) \
         ELSE 'hidden' END"
    ))
    .await;
    let year_mask = r("year_mask");
    as_admin(format!(
        "CREATE MASKING POLICY {year_mask} ON (v DATE) AS CASE \
         WHEN CURRENT_ROLE() = {full} THEN v ELSE MASK_YEAR(v) END"
    ))
    .await;
    as_admin(format!(
        "ALTER TABLE {pay} ALTER COLUMN name SET MASKING POLICY {name_mask}"
    ))
    .await;
    as_admin(format!(
        "ALTER TABLE {pay} ALTER COLUMN hired SET MASKING POLICY {year_mask}"
    ))
    .await;
    let masked = format!("SELECT name, hired FROM {pay} ORDER BY salary DESC");
    let expected: [(&String, [String; 2]); 7] = [
        (&full, ["ana|2021-06-15".into(), "bo|2019-02-01".into()]),
        (&null, ["NULL|2021-01-01".into(), "NULL|2019-01-01".into()]),
        (
            &constant,
            ["***|2021-01-01".into(), "***|2019-01-01".into()],
        ),
        (&shape, ["xxx|2021-01-01".into(), "xx|2019-01-01".into()]),
        (
            &hash,
            [
                format!("{}|2021-01-01", sha256_hex("ana")),
                format!("{}|2019-01-01", sha256_hex("bo")),
            ],
        ),
        (
            &expression,
            ["ANA|2021-01-01".into(), "BO|2019-01-01".into()],
        ),
        (
            &unnamed,
            ["hidden|2021-01-01".into(), "hidden|2019-01-01".into()],
        ),
    ];
    for (role, rows) in expected {
        assert_eq!(read(role, masked.clone()).await.unwrap(), rows, "{role}");
    }

    // POL-009: a VARCHAR mask on an INT column is refused; nothing attached.
    let e = run_as(
        &policy,
        &tables,
        "operator",
        "accountadmin",
        &format!("ALTER TABLE {pay} ALTER COLUMN salary SET MASKING POLICY {name_mask}"),
    )
    .await
    .unwrap_err();
    assert_eq!(e.code, ErrorCode::TypeMismatch, "{e:?}");
    let attached: i64 = db
        .query_one(
            "SELECT count(*) FROM lakespace_meta.lakespace_policy_attachments \
             WHERE table_name = $1 AND column_name = 'salary'",
            &[&pay],
        )
        .await
        .unwrap()
        .get(0);
    assert_eq!(attached, 0, "nothing is attached");
    assert_eq!(
        read(&null, format!("SELECT salary FROM {pay} ORDER BY salary"))
            .await
            .unwrap(),
        ["200", "300"]
    );
}

/// [`StoreOwners`] for a session whose catalog has no writable object
/// catalog: `GRANT OWNERSHIP` on a catalog object moves the owner in the
/// store, as `transfer_catalog_object` does before it publishes the
/// catalog's display copy.
#[derive(Debug)]
struct CatalogOwners(StoreOwners);

#[async_trait]
impl OwnerLookup for CatalogOwners {
    async fn owner(&self, object: &Securable) -> Result<Option<String>> {
        self.0.owner(object).await
    }

    async fn transfer_catalog_object(
        &self,
        _: lakespace_sql::ast::ObjectKind,
        object: &Securable,
        role: &str,
        actor: &Actor,
        drop_grants: bool,
    ) -> Result<()> {
        self.0.transfer(object, role, actor, drop_grants).await
    }
}

/// `GRANT ROLE`, `REVOKE ROLE` and `GRANT OWNERSHIP ... KEEP | DROP CURRENT
/// GRANTS` run as SQL statements in sessions over the policy store (0136),
/// with the store as the only source of grants:
///
/// - NSQL-GOV-004: `GRANT ROLE r TO ROLE p` records the hierarchy edge and
///   `p` reads what `r` may on the next statement; `REVOKE ROLE` takes it
///   away on the next statement. `GRANT ROLE r TO USER u` lets `u` activate
///   `r` on the next sign-in, `REVOKE ROLE` stops it. A cycle, an unknown
///   role, a role that is not an administrator, the hierarchy around
///   `accountadmin` (in the session and again in the store), revoking
///   `accountadmin` or a user's default role, and granting `accountadmin`
///   to a user as `securityadmin` are refused and change nothing. Each
///   change is audited under the signed-in user.
/// - NSQL-GOV-005: `GRANT OWNERSHIP` moves the owner in the store; `KEEP
///   CURRENT GRANTS` keeps the table's grants, `DROP CURRENT GRANTS` removes
///   them in the same store transaction (audited), so a grantee is refused
///   on the next statement while the new owner reads. A refused transfer
///   keeps the owner and the grants.
#[test]
#[ignore = "needs a prepared PostgreSQL 17 metadata database (module docs)"]
fn role_grants_and_ownership_transfers_in_sql_change_the_store() {
    std::thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(|| {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(role_grants_and_ownership_scenario())
        })
        .unwrap()
        .join()
        .unwrap();
}

async fn role_grants_and_ownership_scenario() {
    use lakespace_gateway::policy_store::PgPrivileges;
    use lakespace_gateway::store_grants::StoreGrants;
    use lakespace_sql::plan::policy::{RoleChange, RoleGrantee};
    let _serial = SERIAL.lock().await;
    let p = prepared();
    let db = admin(&p).await;
    let s = uuid::Uuid::now_v7().simple().to_string();
    let r = |name: &str| format!("{name}_{s}");
    let (analyst, heir, steward, builder, reader, plain) = (
        r("analyst"),
        r("heir"),
        r("steward"),
        r("builder"),
        r("reader"),
        r("plain"),
    );
    seed_roles(
        &db,
        &[&analyst, &heir, &steward, &builder, &reader, &plain],
        &[],
    )
    .await;
    let bob = r("bob");
    db.batch_execute("BEGIN; SET LOCAL session_replication_role = replica")
        .await
        .unwrap();
    db.execute(
        "INSERT INTO lakespace_meta.lakespace_users (user_name,default_role,created_by,updated_by) \
         VALUES ($1,$2,'test','test')",
        &[&bob, &steward],
    )
    .await
    .unwrap();
    db.execute(
        "INSERT INTO lakespace_meta.lakespace_user_roles (user_name,role_name,granted_by) \
         VALUES ($1,$2,'test')",
        &[&bob, &steward],
    )
    .await
    .unwrap();
    db.batch_execute("COMMIT").await.unwrap();

    let (emp, pay) = (r("emp"), r("pay"));
    let tables = Arc::new(Tables::default());
    for name in [&emp, &pay] {
        tables.0.lock().unwrap().push((
            name.clone(),
            mem_table(&[("eng", 300, "ana", "2021-06-15")]),
        ));
    }
    let table = |name: &str| Securable::Table(TableReference::full("lakespace", "public", name));
    let catalog = Arc::new(Live::default());
    catalog.create(&Securable::Schema {
        database: "lakespace".into(),
        schema: "public".into(),
    });
    catalog.create(&table(&emp));
    let pay_id = catalog.create(&table(&pay));
    let ownership = Arc::new(PgOwnership::new(&p.dsn, &p.epoch).unwrap());
    ownership
        .grant_if_unowned(&pay_id, &builder, Source::Create)
        .await
        .unwrap();

    let writer = Arc::new(PgPrivileges::new(&p.dsn, &p.epoch).unwrap());
    let grants = Arc::new(
        StoreGrants::new(catalog.clone(), std::time::Duration::from_secs(60))
            .with_writer(writer.clone())
            .with_schemas(Arc::new(Schemas(tables.clone())))
            .store_only(),
    );
    grants.load(writer.read().await.unwrap()).await;
    let owners = StoreOwners::new(catalog.clone(), ownership.clone());
    let policy = lakespace_gateway::ownership::over_store(
        Arc::new(NoStaticGrants),
        Arc::new(CatalogOwners(StoreOwners::new(
            catalog.clone(),
            ownership.clone(),
        ))),
        grants.clone(),
        Arc::new(lakespace_gateway::impersonation::Snapshot::new(
            std::time::Duration::from_secs(60),
        )),
        true,
    );
    let run = |user: &str, role: &str, sql: String| {
        let (policy, tables, user, role) = (
            policy.clone(),
            tables.clone(),
            user.to_owned(),
            role.to_owned(),
        );
        async move { run_as(&policy, &tables, &user, &role, &sql).await }
    };
    let as_admin = |sql: String| {
        let done = run("operator", "accountadmin", sql.clone());
        async move {
            done.await.unwrap_or_else(|e| panic!("{sql}: {e:?}"));
        }
    };
    let fails = |result: Result<Vec<String>>, code: ErrorCode| {
        assert_eq!(result.expect_err("refused").code, code);
    };
    let edges = |grantee: String| {
        let db = &db;
        async move {
            db.query(
                "SELECT granted_role FROM lakespace_meta.lakespace_role_grants \
                 WHERE grantee_role = $1 ORDER BY 1",
                &[&grantee],
            )
            .await
            .unwrap()
            .iter()
            .map(|row| row.get::<_, String>(0))
            .collect::<Vec<_>>()
        }
    };
    let audited = |object_type: &'static str, object: String, action: &'static str| {
        let db = &db;
        async move {
            db.query_one(
                "SELECT count(*) FROM lakespace_meta.audit_log WHERE object_type = $1 \
                 AND object_name = $2 AND action = $3 AND user_name = 'operator'",
                &[&object_type, &object, &action],
            )
            .await
            .unwrap()
            .get::<_, i64>(0)
        }
    };

    for role in [&analyst, &heir, &steward, &builder, &reader] {
        as_admin(format!("GRANT USAGE ON DATABASE lakespace TO ROLE {role}")).await;
        as_admin(format!(
            "GRANT USAGE ON SCHEMA lakespace.public TO ROLE {role}"
        ))
        .await;
    }
    as_admin(format!("GRANT SELECT ON TABLE {emp} TO ROLE {analyst}")).await;
    let names = format!("SELECT name FROM {emp}");

    // GOV-004, a role to a role: the next statement reads through it.
    fails(
        run("ana", &heir, names.clone()).await,
        ErrorCode::PermissionDenied,
    );
    as_admin(format!(
        "GRANT ROLE {} TO ROLE {heir}",
        analyst.to_uppercase()
    ))
    .await;
    assert_eq!(edges(heir.clone()).await, [analyst.as_str()]);
    assert_eq!(run("ana", &heir, names.clone()).await.unwrap(), ["ana"]);
    assert_eq!(
        audited("lakespace_role", heir.clone(), "GRANT_ROLE").await,
        1
    );
    // Granting it again changes nothing.
    as_admin(format!("GRANT ROLE {analyst} TO ROLE {heir}")).await;
    assert_eq!(
        audited("lakespace_role", heir.clone(), "GRANT_ROLE").await,
        1
    );

    // A cycle, an unknown role, a role that is not an administrator, and
    // the hierarchy around accountadmin are refused; nothing changes.
    let start = store_revision(&db).await;
    fails(
        run(
            "operator",
            "accountadmin",
            format!("GRANT ROLE {heir} TO ROLE {analyst}"),
        )
        .await,
        ErrorCode::FeatureUnsupported,
    );
    fails(
        run(
            "operator",
            "accountadmin",
            format!("GRANT ROLE {} TO ROLE {heir}", r("ghost")),
        )
        .await,
        ErrorCode::ObjectNotFound,
    );
    fails(
        run(
            "ana",
            &plain,
            format!("GRANT ROLE {analyst} TO ROLE {plain}"),
        )
        .await,
        ErrorCode::PermissionDenied,
    );
    for sql in [
        format!("GRANT ROLE accountadmin TO ROLE {heir}"),
        format!("REVOKE ROLE {analyst} FROM ROLE accountadmin"),
    ] {
        fails(
            run("operator", "accountadmin", sql).await,
            ErrorCode::PermissionDenied,
        );
    }
    // The store refuses them too, without the session's check.
    let operator = Actor {
        user: "operator".into(),
        role: "accountadmin".into(),
    };
    for change in [
        RoleChange {
            grant: true,
            role: "accountadmin".into(),
            grantee: RoleGrantee::Role(heir.clone()),
        },
        RoleChange {
            grant: true,
            role: analyst.clone(),
            grantee: RoleGrantee::Role("accountadmin".into()),
        },
    ] {
        let e = writer.change_role(&change, &operator).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::PermissionDenied, "{e:?}");
    }
    assert_eq!(edges(analyst.clone()).await, Vec::<String>::new());
    assert_eq!(edges(plain.clone()).await, Vec::<String>::new());
    assert_eq!(store_revision(&db).await, start);

    // REVOKE: the next statement is refused.
    as_admin(format!("REVOKE ROLE {analyst} FROM ROLE {heir}")).await;
    assert_eq!(edges(heir.clone()).await, Vec::<String>::new());
    fails(
        run("ana", &heir, names.clone()).await,
        ErrorCode::PermissionDenied,
    );
    assert_eq!(
        audited("lakespace_role", heir.clone(), "REVOKE_ROLE").await,
        1
    );

    // GOV-004, a role to a user: the user may activate it once granted.
    assert!(!policy.may_activate(&bob, &analyst).unwrap());
    as_admin(format!("GRANT ROLE {analyst} TO USER {bob}")).await;
    assert!(policy.may_activate(&bob, &analyst).unwrap());
    assert_eq!(run(&bob, &analyst, names.clone()).await.unwrap(), ["ana"]);
    assert_eq!(
        audited("lakespace_user", bob.clone(), "GRANT_ROLE").await,
        1
    );
    // The default role stays; accountadmin is never revoked here, and only
    // accountadmin grants it.
    fails(
        run(
            "operator",
            "accountadmin",
            format!("REVOKE ROLE {steward} FROM USER {bob}"),
        )
        .await,
        ErrorCode::DependentObjects,
    );
    fails(
        run(
            "operator",
            "accountadmin",
            format!("REVOKE ROLE accountadmin FROM USER {bob}"),
        )
        .await,
        ErrorCode::PermissionDenied,
    );
    fails(
        run(
            "sec",
            "securityadmin",
            format!("GRANT ROLE accountadmin TO USER {bob}"),
        )
        .await,
        ErrorCode::PermissionDenied,
    );
    fails(
        run(
            "operator",
            "accountadmin",
            format!("GRANT ROLE {analyst} TO USER {}", r("nobody")),
        )
        .await,
        ErrorCode::ObjectNotFound,
    );
    assert!(!policy.may_activate(&bob, "accountadmin").unwrap());
    as_admin(format!("REVOKE ROLE {analyst} FROM USER {bob}")).await;
    assert!(!policy.may_activate(&bob, &analyst).unwrap());
    assert!(policy.may_activate(&bob, &steward).unwrap());
    assert_eq!(
        audited("lakespace_user", bob.clone(), "REVOKE_ROLE").await,
        1
    );

    // GOV-005: KEEP CURRENT GRANTS by the owner keeps the table's grants.
    let pay_rows = format!("SELECT name FROM {pay}");
    as_admin(format!("GRANT SELECT ON TABLE {pay} TO ROLE {reader}")).await;
    assert_eq!(
        run("ana", &reader, pay_rows.clone()).await.unwrap(),
        ["ana"]
    );
    run(
        "bo",
        &builder,
        format!("GRANT OWNERSHIP ON TABLE {pay} TO ROLE {steward} KEEP CURRENT GRANTS"),
    )
    .await
    .unwrap();
    assert_eq!(owner(&db, &pay_id).await.unwrap().0, steward);
    assert_eq!(
        run("ana", &reader, pay_rows.clone()).await.unwrap(),
        ["ana"]
    );
    assert_eq!(
        run("ana", &steward, pay_rows.clone()).await.unwrap(),
        ["ana"]
    );
    let object_grants = || {
        let (db, id) = (&db, pay_id.clone());
        async move {
            db.query_one(
                "SELECT count(*) FROM lakespace_meta.lakespace_object_privileges \
                 WHERE object_id = $1::text::uuid",
                &[&id],
            )
            .await
            .unwrap()
            .get::<_, i64>(0)
        }
    };
    assert_eq!(object_grants().await, 1);

    // DROP CURRENT GRANTS: the grants go with the transfer; the grantee is
    // refused on the next statement and the new owner reads.
    run(
        "cy",
        &steward,
        format!("GRANT OWNERSHIP ON TABLE {pay} TO ROLE {heir} DROP CURRENT GRANTS"),
    )
    .await
    .unwrap();
    assert_eq!(
        owner(&db, &pay_id).await,
        Some((heir.clone(), "transfer".into()))
    );
    assert_eq!(object_grants().await, 0);
    fails(
        run("ana", &reader, pay_rows.clone()).await,
        ErrorCode::PermissionDenied,
    );
    assert_eq!(run("ana", &heir, pay_rows.clone()).await.unwrap(), ["ana"]);
    let revoked: i64 = db
        .query_one(
            "SELECT count(*) FROM lakespace_meta.audit_log WHERE object_type = \
             'lakespace_privilege' AND object_name = $1 AND action = 'REVOKE_PRIVILEGE' \
             AND user_name = 'cy'",
            &[&pay_id],
        )
        .await
        .unwrap()
        .get(0);
    assert_eq!(revoked, 1);

    // A refused transfer keeps the owner and the grants: in the session
    // (not the owner) and in the store itself.
    as_admin(format!("GRANT SELECT ON TABLE {pay} TO ROLE {reader}")).await;
    fails(
        run(
            "eve",
            &plain,
            format!("GRANT OWNERSHIP ON TABLE {pay} TO ROLE {plain} DROP CURRENT GRANTS"),
        )
        .await,
        ErrorCode::PermissionDenied,
    );
    let e = owners
        .transfer(
            &table(&pay),
            &plain,
            &Actor {
                user: "eve".into(),
                role: plain.clone(),
            },
            true,
        )
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::PermissionDenied, "{e:?}");
    assert_eq!(owner(&db, &pay_id).await.unwrap().0, heir);
    assert_eq!(object_grants().await, 1);
    assert_eq!(run("ana", &reader, pay_rows).await.unwrap(), ["ana"]);
}
