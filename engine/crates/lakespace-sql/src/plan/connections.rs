//! Connections (grammar/ddl.md §5, NSQL-DDL-021): `CREATE | ALTER | DROP
//! CONNECTION`, `SHOW CONNECTIONS` and `DESCRIBE CONNECTION`.
//!
//! - **Account-level.** A connection has a one-part name. Creating one
//!   needs `CREATE CONNECTION` on the account; using, listing or describing
//!   it needs `USAGE` on it; altering, replacing or dropping it needs its
//!   ownership. The role that creates a connection owns it.
//! - **A reference, never a secret.** `SECRET` names an entry of the secret
//!   store LakeSpace already resolves storage and catalog connections through:
//!   `aws://<name>` (or `aws-sm://`, `secretsmanager://`,
//!   `aws_secrets_manager://`), an AWS Secrets Manager ARN, or
//!   `lakespace://<connection>` for a credential entered through LakeSpace. Anything
//!   else is `LAKESPACE_INVALID_PROPERTY`, and the error never repeats what was
//!   written, since it may be the credential itself. The engine stores and
//!   returns only the reference; it never resolves it.
//! - **No credential in the endpoint.** An `ENDPOINT` with user
//!   information (`user:password@host`) or a query string is refused the
//!   same way, so a credential cannot be stored as an address.
//! - The session's [`ConnectionCatalog`] hook keeps connections. Without it
//!   every connection statement is `LAKESPACE_FEATURE_UNSUPPORTED`.

use std::sync::Arc;
use std::time::SystemTime;

use arrow::array::{Array, ArrayRef, StringArray, TimestampMicrosecondArray};
use arrow::datatypes::{DataType, Field, Schema, TimeUnit};
use arrow::record_batch::RecordBatch;
use async_trait::async_trait;
use sqlparser::ast::{ObjectName, ObjectNamePart};

use crate::ast::{Alter, AlterAction, Create, CreateBody, Drop, PropertyValue, Show};
use crate::error::{ErrorCode, LakeSpaceError, Result};

use super::{LakeSpaceSession, engine_error, policy};

/// A connection to create.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewConnection {
    pub name: String,
    /// `POSTGRES`, `STARROCKS`, `SNOWFLAKE`, `S3`, `GCS` or `AZURE`.
    pub connector_type: String,
    pub endpoint: String,
    /// The secret reference, checked by [`secret_reference`].
    pub secret: String,
    pub owner_role: Option<String>,
    pub comment: Option<String>,
}

/// A change to a connection: each `Some` replaces that property.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ConnectionChange {
    pub endpoint: Option<String>,
    pub secret: Option<String>,
    pub comment: Option<Option<String>>,
}

/// A stored connection, as `SHOW CONNECTIONS` lists it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConnectionInfo {
    pub id: String,
    pub endpoint_revision: i64,
    pub name: String,
    pub connector_type: String,
    pub endpoint: String,
    /// The secret reference; never a secret value.
    pub secret: String,
    pub owner_role: Option<String>,
    pub comment: Option<String>,
    pub created_at: Option<SystemTime>,
}

/// Keeps the account's connections.
#[async_trait]
pub trait ConnectionCatalog: Send + Sync {
    /// Creates `new`, or replaces the connection of its name when `replace`.
    /// A live connection of that name without `replace` is
    /// `LAKESPACE_OBJECT_EXISTS`.
    async fn create_connection(&self, new: &NewConnection, replace: bool) -> Result<()>;
    /// `LAKESPACE_OBJECT_NOT_FOUND` when there is no such connection.
    async fn drop_connection(&self, name: &str) -> Result<()>;
    /// `LAKESPACE_OBJECT_NOT_FOUND` when there is no such connection.
    async fn alter_connection(&self, name: &str, change: &ConnectionChange) -> Result<()>;
    /// The connection `name`, or every connection, by name.
    async fn connections(&self, name: Option<&str>) -> Result<Vec<ConnectionInfo>>;
}

/// The schemes of the secret store LakeSpace resolves references through.
const SECRET_SCHEMES: &[&str] = &["aws", "aws-sm", "secretsmanager", "aws_secrets_manager"];
/// Credentials entered through LakeSpace, stored encrypted by the control plane.
pub const MANAGED_SCHEME: &str = "lakespace://";

fn invalid_secret() -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::InvalidProperty,
        "SECRET must be a secret reference, not a credential",
    )
    .with_hint(
        "use aws://<name>, an AWS Secrets Manager ARN, or lakespace://<connection> for a \
         credential entered through LakeSpace",
    )
}

fn plain_name(s: &str) -> bool {
    let mut chars = s.chars();
    chars
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && s.len() <= 128
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// Characters a reference path may hold (as the control plane checks them).
fn reference_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || "_/+=.@:-".contains(c)
}

/// `value` when it is a secret reference; `LAKESPACE_INVALID_PROPERTY`, which
/// never repeats `value`, otherwise.
pub fn secret_reference(value: &str) -> Result<String> {
    let reference = value.trim();
    if let Some(name) = reference
        .strip_prefix(MANAGED_SCHEME)
        .or_else(|| crate::legacy::earlier_managed_name(reference))
    {
        return if plain_name(name) {
            Ok(reference.to_owned())
        } else {
            Err(invalid_secret())
        };
    }
    if let Some((scheme, path)) = reference.split_once("://") {
        return if SECRET_SCHEMES.contains(&scheme)
            && !path.is_empty()
            && path.len() <= 1000
            && path.chars().all(reference_char)
        {
            Ok(reference.to_owned())
        } else {
            Err(invalid_secret())
        };
    }
    // arn:aws[-partition]:secretsmanager:<region>:<12 digits>:secret:<name>
    let parts: Vec<&str> = reference.splitn(7, ':').collect();
    let arn = matches!(
        parts.as_slice(),
        ["arn", partition, "secretsmanager", region, account, "secret", name]
            if partition.starts_with("aws")
                && partition[3..].chars().all(|c| c.is_ascii_lowercase() || c == '-')
                && !region.is_empty()
                && region.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
                && account.len() == 12
                && account.chars().all(|c| c.is_ascii_digit())
                && !name.is_empty()
                && name.chars().all(|c| c.is_ascii_alphanumeric() || "_/+=.@-".contains(c))
    );
    if arn {
        Ok(reference.to_owned())
    } else {
        Err(invalid_secret())
    }
}

/// `value` when it is an address without a credential in it.
pub fn endpoint(value: &str) -> Result<String> {
    let endpoint = value.trim();
    let refused = || {
        LakeSpaceError::new(
            ErrorCode::InvalidProperty,
            "ENDPOINT must be an address without credentials or options",
        )
        .with_hint("put the credential in the secret the SECRET reference names")
    };
    if endpoint.is_empty()
        || endpoint
            .chars()
            .any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(refused());
    }
    let rest = endpoint
        .split_once("://")
        .map_or(endpoint, |(_, rest)| rest);
    let authority = rest.split('/').next().unwrap_or_default();
    if authority.contains('@') || endpoint.contains('?') || endpoint.contains('#') {
        return Err(refused());
    }
    Ok(endpoint.to_owned())
}

fn unsupported(what: &str) -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::FeatureUnsupported,
        format!("{what} is not served yet"),
    )
}

fn not_found(name: &str) -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::ObjectNotFound,
        format!("connection {name} does not exist"),
    )
}

/// The one-part name of a connection.
pub(super) fn connection_name(name: &ObjectName) -> Result<String> {
    match name.0.as_slice() {
        [ObjectNamePart::Identifier(id)] => Ok(crate::ast::folded(id)),
        _ => Err(LakeSpaceError::new(
            ErrorCode::SyntaxError,
            format!("connection name {name} has more than one part"),
        )
        .with_hint("a connection belongs to the account: name it with one identifier")),
    }
}

/// `SHOW CONNECTIONS` columns.
fn schema() -> Arc<Schema> {
    let text = |n: &str, nullable: bool| Field::new(n, DataType::Utf8, nullable);
    Arc::new(Schema::new(vec![
        text("name", false),
        text("type", false),
        text("endpoint", false),
        text("secret", false),
        text("owner_role", true),
        Field::new(
            "created_at",
            DataType::Timestamp(TimeUnit::Microsecond, Some("UTC".into())),
            true,
        ),
        text("comment", true),
    ]))
}

/// The properties a connection is given, for `DESCRIBE CONNECTION`.
const GIVEN: &[super::discovery::Given] = &[
    ("type", None),
    ("endpoint", None),
    ("secret", None),
    ("comment", None),
];

fn batch(rows: &[ConnectionInfo]) -> Result<RecordBatch> {
    let text = |f: &dyn Fn(&ConnectionInfo) -> Option<String>| -> ArrayRef {
        Arc::new(StringArray::from(rows.iter().map(f).collect::<Vec<_>>()))
    };
    let micros = |t: Option<SystemTime>| {
        t.and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
            .map(|d| d.as_micros() as i64)
    };
    let columns: Vec<ArrayRef> = vec![
        text(&|r| Some(r.name.clone())),
        text(&|r| Some(r.connector_type.clone())),
        text(&|r| Some(r.endpoint.clone())),
        text(&|r| Some(r.secret.clone())),
        text(&|r| r.owner_role.clone()),
        Arc::new(
            TimestampMicrosecondArray::from(
                rows.iter()
                    .map(|r| micros(r.created_at))
                    .collect::<Vec<_>>(),
            )
            .with_timezone("UTC"),
        ),
        text(&|r| r.comment.clone()),
    ];
    RecordBatch::try_new(schema(), columns).map_err(|e| engine_error(e.into()))
}

impl LakeSpaceSession {
    pub(super) fn connection_catalog(&self) -> Result<Arc<dyn ConnectionCatalog>> {
        self.connections
            .clone()
            .ok_or_else(|| unsupported("CONNECTION on this gateway"))
    }

    /// Whether the active role holds `privilege` on `connection`, or is
    /// the role that owns it.
    pub(super) async fn authorize_connection(
        &self,
        privilege: policy::Privilege,
        connection: &ConnectionInfo,
    ) -> Result<()> {
        if self.role.is_some() && connection.owner_role == self.role {
            return Ok(());
        }
        self.authorize(
            privilege,
            &policy::Securable::Connection(connection.name.clone()),
        )
        .await
    }

    /// The connection `name`, when the active role may see it: one it does
    /// not hold `USAGE` on is reported as missing.
    pub(super) async fn visible_connection(
        &self,
        catalog: &dyn ConnectionCatalog,
        name: &str,
    ) -> Result<Option<ConnectionInfo>> {
        let Some(found) = catalog.connections(Some(name)).await?.into_iter().next() else {
            return Ok(None);
        };
        match self
            .authorize_connection(policy::Privilege::Usage, &found)
            .await
        {
            Ok(()) => Ok(Some(found)),
            Err(e) if e.code == ErrorCode::PermissionDenied => Ok(None),
            Err(e) => Err(e),
        }
    }

    /// The connection `name` for a change that needs `privilege` on it.
    async fn owned_connection(
        &self,
        catalog: &dyn ConnectionCatalog,
        name: &str,
        privilege: policy::Privilege,
    ) -> Result<Option<ConnectionInfo>> {
        let Some(found) = catalog.connections(Some(name)).await?.into_iter().next() else {
            return Ok(None);
        };
        self.authorize_connection(privilege, &found).await?;
        Ok(Some(found))
    }

    /// `CREATE [OR REPLACE] CONNECTION [IF NOT EXISTS] c TYPE = ...
    /// ENDPOINT = '...' SECRET = '<reference>' [COMMENT = '...']`.
    pub(crate) async fn create_connection(&self, c: &Create) -> Result<()> {
        let CreateBody::Connection { properties } = &c.body else {
            return Err(LakeSpaceError::new(ErrorCode::Internal, "not a connection"));
        };
        if c.or_replace && c.if_not_exists {
            return Err(LakeSpaceError::new(
                ErrorCode::PropertyConflict,
                "OR REPLACE and IF NOT EXISTS cannot be combined",
            ));
        }
        let name = connection_name(&c.name)?;
        self.authorize(
            policy::Privilege::CreateConnection,
            &policy::Securable::Account,
        )
        .await?;
        let (mut connector_type, mut address, mut secret, mut comment) = (None, None, None, None);
        for p in properties {
            match (p.key.as_str(), &p.value) {
                ("TYPE", PropertyValue::Name(n)) => {
                    connector_type = Some(n.to_string().to_uppercase())
                }
                ("ENDPOINT", PropertyValue::String(s)) => address = Some(endpoint(s)?),
                ("SECRET", PropertyValue::String(s)) => secret = Some(secret_reference(s)?),
                ("SECRET", _) => return Err(invalid_secret()),
                ("COMMENT", PropertyValue::String(s)) => comment = Some(s.clone()),
                ("COMMENT", PropertyValue::Null) => comment = None,
                (key, _) => {
                    return Err(LakeSpaceError::new(
                        ErrorCode::InvalidProperty,
                        format!("{key} is not a connection property here"),
                    ));
                }
            }
        }
        let (Some(connector_type), Some(endpoint), Some(secret)) =
            (connector_type, address, secret)
        else {
            return Err(LakeSpaceError::new(
                ErrorCode::InvalidProperty,
                "CREATE CONNECTION needs TYPE, ENDPOINT and SECRET",
            ));
        };
        let catalog = self.connection_catalog()?;
        let replace = c.or_replace
            && self
                .owned_connection(catalog.as_ref(), &name, policy::Privilege::Ownership)
                .await?
                .is_some();
        let new = NewConnection {
            name: name.clone(),
            connector_type,
            endpoint,
            secret,
            owner_role: self.role.clone(),
            comment,
        };
        match catalog.create_connection(&new, replace).await {
            Err(e) if e.code == ErrorCode::ObjectExists && c.if_not_exists => {
                self.leave_notice(format!(
                    "connection {name} already exists; nothing was created"
                ));
                Ok(())
            }
            other => other,
        }
    }

    /// `DROP CONNECTION [IF EXISTS] c`.
    pub(crate) async fn drop_connection(&self, d: &Drop) -> Result<()> {
        let name = connection_name(&d.name)?;
        let catalog = self.connection_catalog()?;
        let missing = match self
            .owned_connection(catalog.as_ref(), &name, policy::Privilege::Drop)
            .await?
        {
            Some(_) => match catalog.drop_connection(&name).await {
                Err(e) if e.code == ErrorCode::ObjectNotFound => true,
                other => return other,
            },
            None => true,
        };
        if missing && d.if_exists {
            self.leave_notice(format!(
                "connection {name} does not exist; nothing was dropped"
            ));
            return Ok(());
        }
        Err(not_found(&name))
    }

    /// `ALTER CONNECTION [IF EXISTS] c SET ENDPOINT | SECRET | COMMENT` and
    /// `UNSET COMMENT`. `TYPE` is fixed at `CREATE`.
    pub(crate) async fn alter_connection(&self, a: &Alter) -> Result<()> {
        let name = connection_name(&a.name)?;
        let mut change = ConnectionChange::default();
        match &a.action {
            AlterAction::Set(props) => {
                for p in props {
                    match (p.key.as_str(), &p.value) {
                        ("ENDPOINT", PropertyValue::String(s)) => {
                            change.endpoint = Some(endpoint(s)?)
                        }
                        ("SECRET", PropertyValue::String(s)) => {
                            change.secret = Some(secret_reference(s)?)
                        }
                        ("SECRET", _) => return Err(invalid_secret()),
                        ("COMMENT", PropertyValue::String(s)) => {
                            change.comment = Some(Some(s.clone()))
                        }
                        ("COMMENT", PropertyValue::Null) => change.comment = Some(None),
                        ("TYPE", _) => {
                            return Err(LakeSpaceError::new(
                                ErrorCode::InvalidProperty,
                                "a connection's TYPE is fixed when it is created",
                            )
                            .with_hint("create a new connection of the other type"));
                        }
                        (key, _) => {
                            return Err(LakeSpaceError::new(
                                ErrorCode::InvalidProperty,
                                format!("{key} is not a connection property here"),
                            ));
                        }
                    }
                }
            }
            AlterAction::Unset(keys) if keys.iter().all(|k| k == "COMMENT") => {
                change.comment = Some(None)
            }
            AlterAction::Unset(_) => {
                return Err(LakeSpaceError::new(
                    ErrorCode::InvalidProperty,
                    "only COMMENT can be unset on a connection",
                ));
            }
            _ => return Err(unsupported("this ALTER CONNECTION action")),
        }
        let catalog = self.connection_catalog()?;
        let missing = match self
            .owned_connection(catalog.as_ref(), &name, policy::Privilege::Alter)
            .await?
        {
            Some(_) => match catalog.alter_connection(&name, &change).await {
                Err(e) if e.code == ErrorCode::ObjectNotFound => true,
                other => return other,
            },
            None => true,
        };
        if missing && a.if_exists {
            self.leave_notice(format!(
                "connection {name} does not exist; nothing was altered"
            ));
            return Ok(());
        }
        Err(not_found(&name))
    }

    /// `SHOW CONNECTIONS [LIKE '...']`: the connections the role may use.
    pub(crate) async fn show_connections(&self, show: &Show) -> Result<RecordBatch> {
        if !matches!(show.scope, None | Some(crate::ast::Scope::Account)) {
            return Err(LakeSpaceError::new(
                ErrorCode::SyntaxError,
                "connections belong to the account; SHOW CONNECTIONS takes no IN scope",
            ));
        }
        let catalog = self.connection_catalog()?;
        let mut rows = vec![];
        for c in catalog.connections(None).await? {
            match self
                .authorize_connection(policy::Privilege::Usage, &c)
                .await
            {
                Ok(()) => rows.push(c),
                Err(e) if e.code == ErrorCode::PermissionDenied => {}
                Err(e) => return Err(e),
            }
        }
        if let Some(pattern) = &show.like {
            let names = StringArray::from(rows.iter().map(|r| r.name.clone()).collect::<Vec<_>>());
            let matched = arrow::compute::kernels::comparison::ilike(
                &names,
                &StringArray::new_scalar(pattern.as_str()),
            )
            .map_err(|e| engine_error(e.into()))?;
            let mut i = 0;
            rows.retain(|_| {
                let keep = matched.is_valid(i) && matched.value(i);
                i += 1;
                keep
            });
        }
        super::discovery::limited(batch(&rows)?, show.limit, self.show_limit)
    }

    /// `DESCRIBE CONNECTION c`: one row per property; `secret` is the
    /// reference, never a credential.
    pub(crate) async fn describe_connection(&self, name: &ObjectName) -> Result<RecordBatch> {
        let name = connection_name(name)?;
        let catalog = self.connection_catalog()?;
        let found = self
            .visible_connection(catalog.as_ref(), &name)
            .await?
            .ok_or_else(|| not_found(&name))?;
        let identity = [
            ("object_id", found.id.clone()),
            ("endpoint_revision", found.endpoint_revision.to_string()),
        ];
        let mut properties = batch(&[found])?;
        for (name, value) in identity {
            let mut fields = properties.schema().fields().to_vec();
            fields.push(Arc::new(Field::new(name, DataType::Utf8, false)));
            let mut columns = properties.columns().to_vec();
            columns.push(Arc::new(StringArray::from(vec![value])));
            properties = RecordBatch::try_new(Arc::new(Schema::new(fields)), columns)
                .map_err(|e| engine_error(e.into()))?;
        }
        super::discovery::properties(&properties, GIVEN)
    }
}
