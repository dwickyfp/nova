//! Connections in the session (grammar/ddl.md §5): NSQL-DDL-021, `CREATE
//! CONNECTION` stores a secret reference and `DESCRIBE` never shows a
//! credential. The privilege check comes first; what reaches the hook is the
//! checked form; a value that is not a reference is refused without being
//! repeated. The gateway's catalog-stack test checks the stored half.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use arrow::array::RecordBatch;
use arrow::util::display::{ArrayFormatter, FormatOptions};
use async_trait::async_trait;
use datafusion::common::TableReference;
use lakespace_sql::ErrorCode;
use lakespace_sql::error::{LakeSpaceError, Result};
use lakespace_sql::plan::LakeSpaceSession;
use lakespace_sql::plan::connections::{
    ConnectionCatalog, ConnectionChange, ConnectionInfo, NewConnection, endpoint, secret_reference,
};
use lakespace_sql::plan::policy::{PolicyProvider, Privilege, Securable, TablePolicy};

/// `admin` may create connections; `user` holds `USAGE` on `shared`;
/// `stranger` holds nothing.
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
        Ok(match (role, privilege, object) {
            ("admin", Privilege::CreateConnection, Securable::Account) => true,
            ("user", Privilege::Usage, Securable::Connection(c)) => c == "shared",
            _ => false,
        })
    }
}

/// Keeps connections in memory and records each change.
#[derive(Debug, Default)]
struct Store {
    rows: Mutex<BTreeMap<String, ConnectionInfo>>,
    calls: Mutex<Vec<String>>,
}

#[async_trait]
impl ConnectionCatalog for Store {
    async fn create_connection(&self, new: &NewConnection, replace: bool) -> Result<()> {
        self.calls
            .lock()
            .unwrap()
            .push(format!("create {} replace={replace}", new.name));
        let mut rows = self.rows.lock().unwrap();
        if rows.contains_key(&new.name) && !replace {
            return Err(LakeSpaceError::new(ErrorCode::ObjectExists, "exists"));
        }
        rows.insert(
            new.name.clone(),
            ConnectionInfo {
                id: "00000000-0000-0000-0000-000000000001".into(),
                endpoint_revision: 1,
                name: new.name.clone(),
                connector_type: new.connector_type.clone(),
                endpoint: new.endpoint.clone(),
                secret: new.secret.clone(),
                owner_role: new.owner_role.clone(),
                comment: new.comment.clone(),
                created_at: None,
            },
        );
        Ok(())
    }

    async fn drop_connection(&self, name: &str) -> Result<()> {
        self.calls.lock().unwrap().push(format!("drop {name}"));
        self.rows
            .lock()
            .unwrap()
            .remove(name)
            .map(|_| ())
            .ok_or_else(|| LakeSpaceError::new(ErrorCode::ObjectNotFound, "gone"))
    }

    async fn alter_connection(&self, name: &str, change: &ConnectionChange) -> Result<()> {
        self.calls.lock().unwrap().push(format!("alter {name}"));
        let mut rows = self.rows.lock().unwrap();
        let row = rows
            .get_mut(name)
            .ok_or_else(|| LakeSpaceError::new(ErrorCode::ObjectNotFound, "gone"))?;
        if let Some(e) = &change.endpoint {
            row.endpoint = e.clone();
        }
        if let Some(s) = &change.secret {
            row.secret = s.clone();
        }
        if let Some(c) = &change.comment {
            row.comment = c.clone();
        }
        Ok(())
    }

    async fn connections(&self, name: Option<&str>) -> Result<Vec<ConnectionInfo>> {
        Ok(self
            .rows
            .lock()
            .unwrap()
            .values()
            .filter(|r| name.is_none_or(|n| r.name == n))
            .cloned()
            .collect())
    }
}

fn session(role: &str, store: &Arc<Store>) -> LakeSpaceSession {
    let mut s = LakeSpaceSession::new();
    s.set_policy_provider(Arc::new(Grants));
    s.set_role(role);
    s.set_connections(store.clone());
    s
}

fn text(batches: &[RecordBatch]) -> Vec<Vec<String>> {
    let options = FormatOptions::default().with_null("NULL");
    let mut out = vec![];
    for b in batches {
        let formatters: Vec<_> = b
            .columns()
            .iter()
            .map(|c| ArrayFormatter::try_new(c.as_ref(), &options).unwrap())
            .collect();
        for row in 0..b.num_rows() {
            out.push(
                formatters
                    .iter()
                    .map(|f| f.value(row).to_string())
                    .collect(),
            );
        }
    }
    out
}

async fn rows(s: &mut LakeSpaceSession, sql: &str) -> Result<Vec<Vec<String>>> {
    Ok(text(&s.execute(sql).await?))
}

const SHARED: &str = "create connection shared type = postgres \
    endpoint = 'pg.internal:5432/sales' secret = 'aws://lakespace/sales-reader' \
    comment = 'sales replica'";

/// NSQL-DDL-021: the connection keeps the reference; `DESCRIBE` and `SHOW`
/// return it, never a credential, and only to a role that may use it.
#[tokio::test]
async fn nsql_ddl_021_a_connection_keeps_only_its_secret_reference() {
    let store = Arc::new(Store::default());
    let mut admin = session("admin", &store);
    rows(&mut admin, SHARED).await.unwrap();
    assert_eq!(
        store.calls.lock().unwrap().as_slice(),
        ["create shared replace=false"]
    );
    let described = rows(&mut admin, "describe connection shared")
        .await
        .unwrap();
    assert_eq!(
        described,
        [
            ["name", "shared", "NULL", "SYSTEM"],
            ["type", "POSTGRES", "NULL", "USER"],
            ["endpoint", "pg.internal:5432/sales", "NULL", "USER"],
            ["secret", "aws://lakespace/sales-reader", "NULL", "USER"],
            ["owner_role", "admin", "NULL", "SYSTEM"],
            ["created_at", "NULL", "NULL", "SYSTEM"],
            ["comment", "sales replica", "NULL", "USER"],
            [
                "object_id",
                "00000000-0000-0000-0000-000000000001",
                "NULL",
                "SYSTEM"
            ],
            ["endpoint_revision", "1", "NULL", "SYSTEM"],
        ]
    );

    // A role that holds USAGE sees it; one that does not learns nothing.
    let mut user = session("user", &store);
    let shown = rows(&mut user, "show connections").await.unwrap();
    assert_eq!(shown.len(), 1);
    assert_eq!(
        shown[0][..4],
        [
            "shared",
            "POSTGRES",
            "pg.internal:5432/sales",
            "aws://lakespace/sales-reader"
        ]
    );
    let mut stranger = session("stranger", &store);
    assert!(
        rows(&mut stranger, "show connections")
            .await
            .unwrap()
            .is_empty()
    );
    let e = rows(&mut stranger, "describe connection shared")
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::ObjectNotFound);
    let missing = rows(&mut stranger, "describe connection nothing")
        .await
        .unwrap_err();
    assert_eq!(missing.message.replace("nothing", "shared"), e.message);

    // Only the owner changes it.
    let e = rows(
        &mut user,
        "alter connection shared set secret = 'aws://other'",
    )
    .await
    .unwrap_err();
    assert_eq!(e.code, ErrorCode::PermissionDenied);
    let e = rows(&mut user, "drop connection shared").await.unwrap_err();
    assert_eq!(e.code, ErrorCode::PermissionDenied);
    rows(
        &mut admin,
        "alter connection shared set secret = 'lakespace://shared' comment = 'rotated'",
    )
    .await
    .unwrap();
    let shown = rows(&mut admin, "show connections like 'SHA%'")
        .await
        .unwrap();
    assert_eq!(
        (shown[0][3].as_str(), shown[0][6].as_str()),
        ("lakespace://shared", "rotated")
    );
    rows(&mut admin, "alter connection shared unset comment")
        .await
        .unwrap();
    let e = rows(&mut admin, "alter connection shared set type = snowflake")
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::InvalidProperty);

    // Creating needs CREATE CONNECTION on the account.
    let e = rows(&mut user, &SHARED.replace("shared", "mine"))
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::PermissionDenied);
    assert!(e.message.contains("CREATE CONNECTION"), "{}", e.message);

    // Exists, IF NOT EXISTS, OR REPLACE, IF EXISTS.
    let e = rows(&mut admin, SHARED).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::ObjectExists);
    rows(
        &mut admin,
        &SHARED.replace("create connection", "create connection if not exists"),
    )
    .await
    .unwrap();
    assert!(admin.notice().unwrap().contains("already exists"));
    rows(
        &mut admin,
        &SHARED.replace("create connection", "create or replace connection"),
    )
    .await
    .unwrap();
    assert_eq!(
        store.calls.lock().unwrap().last().unwrap(),
        "create shared replace=true"
    );
    rows(&mut admin, "drop connection shared").await.unwrap();
    let e = rows(&mut admin, "drop connection shared")
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::ObjectNotFound);
    rows(&mut admin, "drop connection if exists shared")
        .await
        .unwrap();
    assert!(admin.notice().unwrap().contains("does not exist"));
    rows(
        &mut admin,
        "alter connection if exists shared set comment = 'x'",
    )
    .await
    .unwrap();
}

/// A credential written where a reference or an address belongs is
/// refused before anything is stored, and never repeated in the error.
#[tokio::test]
async fn a_credential_is_never_stored_or_repeated() {
    let store = Arc::new(Store::default());
    let mut admin = session("admin", &store);
    for (secret, address) in [
        ("hunter2-secret", "pg.internal:5432/sales"),
        ("sales:hunter2-secret", "pg.internal:5432/sales"),
        (
            "postgres://sales:hunter2-secret@pg",
            "pg.internal:5432/sales",
        ),
        ("aws://", "pg.internal:5432/sales"),
        ("lakespace://bad name", "pg.internal:5432/sales"),
        (
            "arn:aws:secretsmanager:us-east-1:12:secret:x",
            "pg.internal:5432/sales",
        ),
        (
            "aws://lakespace/s3",
            "postgres://sales:hunter2-secret@pg.internal:5432/sales",
        ),
        (
            "aws://lakespace/s3",
            "pg.internal:5432/sales?password=hunter2-secret",
        ),
        ("aws://lakespace/s3", "pg internal hunter2-secret"),
    ] {
        let sql = format!(
            "create connection c type = postgres endpoint = '{address}' secret = '{secret}'"
        );
        let e = rows(&mut admin, &sql).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::InvalidProperty, "{sql}");
        let shown = format!("{} {}", e.message, e.hint.clone().unwrap_or_default());
        assert!(!shown.contains("hunter2"), "{shown}");
        assert!(
            !shown.contains("bad name") && !shown.contains(":12:"),
            "{shown}"
        );
    }
    assert!(store.calls.lock().unwrap().is_empty());
    // Every required property.
    let e = rows(
        &mut admin,
        "create connection c type = s3 endpoint = 's3://landing'",
    )
    .await
    .unwrap_err();
    assert_eq!(e.code, ErrorCode::InvalidProperty);
    let e = rows(
        &mut admin,
        "alter connection c set secret = 'hunter2-secret'",
    )
    .await
    .unwrap_err();
    assert_eq!(e.code, ErrorCode::InvalidProperty);
    assert!(!e.message.contains("hunter2"));

    // The forms the control plane resolves.
    for good in [
        "aws://lakespace/s3",
        "aws-sm://prod/reader",
        "secretsmanager://prod/reader",
        "aws_secrets_manager://prod/reader",
        "lakespace://sales_replica",
        "arn:aws:secretsmanager:us-east-1:123456789012:secret:lakespace/s3-AbCdEf",
        "arn:aws-us-gov:secretsmanager:us-gov-west-1:123456789012:secret:x",
    ] {
        assert_eq!(secret_reference(good).unwrap(), good);
    }
    for good in [
        "s3://landing/orders",
        "pg.internal:5432/sales",
        "acme-xy12345.snowflakecomputing.com",
    ] {
        assert_eq!(endpoint(good).unwrap(), good);
    }
}

/// A connection is account-level: one name part, no schema scope.
#[tokio::test]
async fn a_connection_has_a_one_part_name() {
    let store = Arc::new(Store::default());
    let mut admin = session("admin", &store);
    let e = rows(
        &mut admin,
        "create connection lakespace.public.c type = s3 endpoint = 's3://b' secret = 'aws://x'",
    )
    .await
    .unwrap_err();
    assert_eq!(e.code, ErrorCode::SyntaxError);
    let e = rows(&mut admin, "show connections in schema lakespace.public")
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::SyntaxError);
    rows(&mut admin, "show connections in account")
        .await
        .unwrap();
    // Without the hook, connections are not served.
    let mut bare = LakeSpaceSession::new();
    let e = rows(&mut bare, "show connections").await.unwrap_err();
    assert_eq!(e.code, ErrorCode::FeatureUnsupported);
}
