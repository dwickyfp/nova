//! The policy store's ownership client against PostgreSQL 17 with the
//! Nova metadata schema through migration 0066, activated for one epoch.
//!
//! Needs a prepared metadata database:
//! - `NOVA_POLICY_STORE_TEST_DSN`: libpq settings for the
//!   `nova_meta_maintenance` login;
//! - `NOVA_POLICY_STORE_TEST_ADMIN_DSN`: an administrator on the same
//!   database, to switch maintenance and read what was written;
//!   both with `sslmode=verify-full` and `sslrootcert`, as every metadata
//!   connection;
//! - `NOVA_POLICY_STORE_TEST_EPOCH`: the active metadata epoch.

use std::sync::Arc;

use async_trait::async_trait;
use nova_gateway::pg_tls::VerifiedSettings;
use nova_gateway::policy_store::PgOwnership;
use nova_policy::ownership::{
    CatalogObject, CatalogObjects, Granted, OwnershipStore, Reconciler, RepairSink, Report, Source,
};
use nova_sql::error::{ErrorCode, NovaError, Result};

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
        dsn: var("NOVA_POLICY_STORE_TEST_DSN"),
        admin: var("NOVA_POLICY_STORE_TEST_ADMIN_DSN"),
        epoch: var("NOVA_POLICY_STORE_TEST_EPOCH"),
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
            "SELECT owner_role, source FROM nova_meta.nova_object_ownership \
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
            "SELECT action FROM nova_meta.audit_log \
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
        "UPDATE nova_meta.deployment_state SET maintenance = true",
        &[],
    )
    .await
    .unwrap();
    let held = store
        .grant_if_unowned(&object, "BUILDER", Source::Create)
        .await;
    let read = store.revision().await;
    db.execute(
        "UPDATE nova_meta.deployment_state SET maintenance = false",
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
    fn failed(&self, _: &NovaError) {}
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
