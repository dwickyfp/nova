//! The account's connections (`lakespace_engine.engine_connections`, migration
//! `0025_connections.sql`; grammar/ddl.md §5, NSQL-DDL-021), kept in the
//! coordinator's engine database.
//!
//! A row holds a connection's type, endpoint and secret *reference*; the
//! secret itself stays in the store the reference names, and nothing here
//! resolves it. Each change is one statement: a replace or alter is a
//! compare-and-swap on `revision`, so a concurrent change is
//! `LAKESPACE_CATALOG_CONFLICT` and nothing is overwritten. A database error is
//! never quoted, since it may name the server or its login.

use async_trait::async_trait;
use lakespace_sql::error::{ErrorCode, LakeSpaceError, Result};
use lakespace_sql::plan::connections::{
    ConnectionCatalog, ConnectionChange, ConnectionInfo, NewConnection,
};
use tokio::sync::Mutex;
use tokio_postgres::Client;
use tokio_postgres::error::SqlState;

/// The connections over one database connection, made again when the
/// engine database closes it.
pub struct SourceConnections {
    client: Mutex<Client>,
    /// libpq settings the connection is made again from. Never printed.
    config: String,
    retry: std::sync::Mutex<lakespace_iceberg_write::pg_connection::Backoff>,
    table: String,
    links: String,
    broker: Option<crate::postgres_broker::Broker>,
}

fn unavailable() -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::StorageUnavailable,
        "the connection catalog cannot be reached",
    )
}

fn unreadable() -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::Internal,
        "the connection catalog holds a row it cannot read",
    )
}

fn conflict() -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::CatalogConflict,
        "the connection was changed concurrently",
    )
    .with_hint("run the statement again")
}

fn not_found(name: &str) -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::ObjectNotFound,
        format!("connection {name} does not exist"),
    )
}

/// Maps a database error without quoting it.
fn pg(e: tokio_postgres::Error) -> LakeSpaceError {
    match e.code() {
        Some(c) if *c == SqlState::T_R_SERIALIZATION_FAILURE => conflict(),
        Some(c) if *c == SqlState::FOREIGN_KEY_VIOLATION => LakeSpaceError::new(
            ErrorCode::DependentObjects,
            "the connection has a linked database",
        ),
        // The table's CHECK refused a value the planner let through: report
        // it as a property error, still without repeating the value.
        Some(c) if *c == SqlState::CHECK_VIOLATION => LakeSpaceError::new(
            ErrorCode::InvalidProperty,
            "the connection's TYPE, ENDPOINT or SECRET is not accepted",
        ),
        _ => {
            log::warn!(
                "connection catalog: {}",
                e.code().map_or("connection", |c| c.code())
            );
            unavailable()
        }
    }
}

const COLUMNS: &str = "connection_name, connector_type, endpoint, secret_ref, owner_role, comment, created_at, connection_id::text, endpoint_revision";

impl SourceConnections {
    pub(crate) fn with_broker(mut self, broker: Option<crate::postgres_broker::Broker>) -> Self {
        self.broker = broker;
        self
    }

    /// Connects to the engine database (libpq `key=value` settings) and
    /// uses schema `lakespace_engine`.
    pub async fn connect(config: &str) -> Result<Self> {
        Self::connect_to(config, "lakespace_engine").await
    }

    /// Like [`connect`](Self::connect), with another schema (tests).
    pub async fn connect_to(config: &str, schema: &str) -> Result<Self> {
        if schema.is_empty()
            || !schema
                .chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
        {
            return Err(LakeSpaceError::new(
                ErrorCode::Internal,
                "the connection catalog schema name is not a plain identifier",
            ));
        }
        let client = lakespace_iceberg_write::pg_connection::dial(config, "connection catalog")
            .await
            .map_err(|_| unavailable())?;
        Ok(Self {
            client: Mutex::new(client),
            config: config.to_owned(),
            retry: std::sync::Mutex::new(Default::default()),
            table: format!("{schema}.engine_connections"),
            links: format!("{schema}.linked_databases"),
            broker: None,
        })
    }

    /// The connection, made again first when the engine database closed it.
    /// A failed reconnect is not tried again until its backoff passes.
    async fn client(&self) -> Result<tokio::sync::MutexGuard<'_, Client>> {
        let mut client = self.client.lock().await;
        if !client.is_closed() {
            return Ok(client);
        }
        let ready = self
            .retry
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .ready(std::time::Instant::now());
        if !ready {
            return Err(unavailable());
        }
        match lakespace_iceberg_write::pg_connection::dial(&self.config, "connection catalog").await
        {
            Ok(fresh) => {
                *client = fresh;
                self.retry.lock().unwrap_or_else(|e| e.into_inner()).reset();
                Ok(client)
            }
            Err(_) => {
                self.retry
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .failed(std::time::Instant::now());
                Err(unavailable())
            }
        }
    }
}

fn read(row: &tokio_postgres::Row) -> Result<ConnectionInfo> {
    let text = |i: usize| -> Result<String> { row.try_get(i).map_err(|_| unreadable()) };
    let opt = |i: usize| -> Result<Option<String>> { row.try_get(i).map_err(|_| unreadable()) };
    Ok(ConnectionInfo {
        id: text(7)?,
        endpoint_revision: row.try_get(8).map_err(|_| unreadable())?,
        name: text(0)?,
        connector_type: text(1)?,
        endpoint: text(2)?,
        secret: text(3)?,
        owner_role: opt(4)?,
        comment: opt(5)?,
        created_at: Some(row.try_get(6).map_err(|_| unreadable())?),
    })
}

#[async_trait]
impl ConnectionCatalog for SourceConnections {
    async fn create_connection(&self, new: &NewConnection, replace: bool) -> Result<()> {
        let client = self.client().await?;
        let params: [&(dyn tokio_postgres::types::ToSql + Sync); 7] = [
            &new.name,
            &new.connector_type,
            &new.endpoint,
            &new.secret,
            &new.owner_role,
            &new.comment,
            &uuid::Uuid::now_v7().to_string(),
        ];
        if replace {
            // A replaced connection is a new object of the same name.
            let changed = client
                .execute(
                    &format!(
                        "UPDATE {} SET connector_type = $2, endpoint = $3, secret_ref = $4, \
                         owner_role = $5, comment = $6, connection_id = $7::text::uuid, created_at = now(), \
                         altered_at = now(), revision = revision + 1 \
                         WHERE connection_name = $1",
                        self.table
                    ),
                    &params,
                )
                .await
                .map_err(pg)?;
            if changed == 1 {
                return Ok(());
            }
        }
        match client
            .execute(
                &format!(
                    "INSERT INTO {} (connection_name, connector_type, endpoint, secret_ref, \
                     owner_role, comment, connection_id) VALUES ($1, $2, $3, $4, $5, $6, $7::text::uuid)",
                    self.table
                ),
                &params,
            )
            .await
        {
            Ok(_) => Ok(()),
            Err(e) if e.code() == Some(&SqlState::UNIQUE_VIOLATION) => Err(LakeSpaceError::new(
                ErrorCode::ObjectExists,
                format!("connection {} already exists", new.name),
            )),
            Err(e) => Err(pg(e)),
        }
    }

    async fn drop_connection(&self, name: &str) -> Result<()> {
        let client = self.client().await?;
        let dropped = client
            .execute(
                &format!("DELETE FROM {} WHERE connection_name = $1", self.table),
                &[&name],
            )
            .await
            .map_err(pg)?;
        if dropped == 0 {
            return Err(not_found(name));
        }
        Ok(())
    }

    async fn alter_connection(&self, name: &str, change: &ConnectionChange) -> Result<()> {
        let client = self.client().await?;
        let row = client
            .query_opt(
                &format!(
                    "SELECT endpoint, secret_ref, comment, revision FROM {} \
                     WHERE connection_name = $1",
                    self.table
                ),
                &[&name],
            )
            .await
            .map_err(pg)?
            .ok_or_else(|| not_found(name))?;
        let endpoint: String = match &change.endpoint {
            Some(e) => e.clone(),
            None => row.try_get(0).map_err(|_| unreadable())?,
        };
        let secret: String = match &change.secret {
            Some(s) => s.clone(),
            None => row.try_get(1).map_err(|_| unreadable())?,
        };
        let comment: Option<String> = match &change.comment {
            Some(c) => c.clone(),
            None => row.try_get(2).map_err(|_| unreadable())?,
        };
        let revision: i64 = row.try_get(3).map_err(|_| unreadable())?;
        let changed = client
            .execute(
                &format!(
                    "UPDATE {} SET endpoint = $2, secret_ref = $3, comment = $4, \
                     altered_at = now(), revision = revision + 1, \
                     endpoint_revision = endpoint_revision + \
                       (endpoint IS DISTINCT FROM $2 OR secret_ref IS DISTINCT FROM $3)::int \
                     WHERE connection_name = $1 AND revision = $5",
                    self.table
                ),
                &[&name, &endpoint, &secret, &comment, &revision],
            )
            .await
            .map_err(pg)?;
        if changed == 0 {
            return Err(conflict());
        }
        Ok(())
    }

    async fn connections(&self, name: Option<&str>) -> Result<Vec<ConnectionInfo>> {
        let client = self.client().await?;
        let rows = match name {
            Some(n) => {
                client
                    .query(
                        &format!(
                            "SELECT {COLUMNS} FROM {} WHERE connection_name = $1",
                            self.table
                        ),
                        &[&n],
                    )
                    .await
            }
            None => {
                client
                    .query(
                        &format!(
                            "SELECT {COLUMNS} FROM {} ORDER BY connection_name",
                            self.table
                        ),
                        &[],
                    )
                    .await
            }
        }
        .map_err(pg)?;
        rows.iter().map(read).collect()
    }
}

#[async_trait]
impl lakespace_sql::plan::linked::LinkedCatalog for SourceConnections {
    async fn get(
        &self,
        database: &str,
    ) -> Result<Option<lakespace_sql::plan::linked::LinkedDatabase>> {
        let sql = format!(
            "SELECT c.connection_name,c.connector_type,c.endpoint,c.secret_ref,c.owner_role,
            c.comment,c.created_at,c.connection_id::text,c.endpoint_revision,l.owner_role
            FROM {} l JOIN {} c USING (connection_id) WHERE l.database_name=$1",
            self.links, self.table
        );
        self.client()
            .await?
            .query_opt(&sql, &[&database])
            .await
            .map_err(pg)?
            .map(|row| {
                Ok(lakespace_sql::plan::linked::LinkedDatabase {
                    connection: read(&row)?,
                    owner: row.try_get(9).map_err(|_| unreadable())?,
                })
            })
            .transpose()
    }

    async fn create(
        &self,
        database: &str,
        connection: &ConnectionInfo,
        owner: &str,
        if_missing: bool,
    ) -> Result<()> {
        if self.broker.is_none() {
            return Err(LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                "the PostgreSQL credential broker is not configured",
            ));
        }
        let sql = format!(
            "INSERT INTO {} (database_name,connection_id,owner_role)
            SELECT $1,connection_id,$2 FROM {} WHERE connection_id=$3::text::uuid AND
            endpoint_revision=$4 AND connector_type='POSTGRES'",
            self.links, self.table
        );
        match self
            .client()
            .await?
            .execute(
                &sql,
                &[
                    &database,
                    &owner,
                    &connection.id,
                    &connection.endpoint_revision,
                ],
            )
            .await
        {
            Ok(1) => Ok(()),
            Ok(_) => Err(conflict()),
            Err(e) if e.code() == Some(&SqlState::UNIQUE_VIOLATION) && if_missing => Ok(()),
            Err(e) if e.code() == Some(&SqlState::UNIQUE_VIOLATION) => Err(LakeSpaceError::new(
                ErrorCode::ObjectExists,
                "database already exists",
            )),
            Err(e) => Err(pg(e)),
        }
    }

    async fn drop_link(&self, database: &str, connection_id: &str, owner: &str) -> Result<()> {
        let sql = format!(
            "DELETE FROM {} WHERE database_name=$1 AND connection_id=$2::text::uuid AND owner_role=$3",
            self.links
        );
        match self
            .client()
            .await?
            .execute(&sql, &[&database, &connection_id, &owner])
            .await
            .map_err(pg)?
        {
            1 => Ok(()),
            _ => Err(conflict()),
        }
    }

    async fn table(
        &self,
        reader: &lakespace_sql::plan::linked::Reader,
        connection: &ConnectionInfo,
        db: &str,
        schema: &str,
        table: &str,
    ) -> Result<std::sync::Arc<dyn datafusion::catalog::TableProvider>> {
        let broker = self.broker.as_ref().ok_or_else(unavailable)?;
        let client = broker.open(reader, connection, db).await?;
        let relation = crate::postgres_reader::PostgresTable::open(client, schema, table)
            .await
            .map_err(lakespace_sql::plan::engine_error)?;
        Ok(std::sync::Arc::new(relation))
    }
}
