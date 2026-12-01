//! The engine object catalog (`nova_engine.engine_objects`, migration
//! `0013_object_catalog.sql`): the Nova metadata of each table, view, schema
//! and stream of a catalog database, bound by object ID. A stream's binding
//! and offset are in `engine_streams` (migration `0016_streams.sql`).
//!
//! Every change runs in one SERIALIZABLE transaction and is a
//! compare-and-swap on the object's `revision`. The same transaction bumps
//! the catalog's change counter (`engine_object_clock`, migration
//! `0014_object_clock.sql`), so a reader that sees a new
//! [`change_counter`](ObjectCatalog::change_counter) also sees the change. A lost race, a stale
//! revision or a serialization failure that persists after a few retries is
//! `NOVA_CATALOG_CONFLICT` (retryable): nothing is overwritten. A database
//! error is never quoted, since it may name the server or its login.

use std::time::{Duration, SystemTime};

use nova_sql::error::{ErrorCode, NovaError, Result};
use tokio::sync::Mutex;
use tokio_postgres::error::SqlState;
use tokio_postgres::{Client, IsolationLevel, Row, Transaction};

/// A transaction that loses a serialization race is run again this often
/// before the change is reported as a conflict.
const SERIALIZATION_RETRIES: usize = 3;

/// The kind of an object.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Table,
    View,
    /// A schema made with `CREATE SCHEMA`; its name is `schema.schema`.
    Schema,
    /// A stream on a table (migration `0016_streams.sql`).
    Stream,
}

impl Kind {
    pub fn as_str(self) -> &'static str {
        match self {
            Kind::Table => "table",
            Kind::View => "view",
            Kind::Schema => "schema",
            Kind::Stream => "stream",
        }
    }

    fn parse(s: &str) -> Result<Self> {
        match s {
            "table" => Ok(Kind::Table),
            "view" => Ok(Kind::View),
            "schema" => Ok(Kind::Schema),
            "stream" => Ok(Kind::Stream),
            _ => Err(unreadable()),
        }
    }
}

/// `database.schema.name`, folded as the session folds it.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct ObjectName {
    pub database: String,
    pub schema: String,
    pub name: String,
}

impl ObjectName {
    pub fn new(database: &str, schema: &str, name: &str) -> Self {
        Self {
            database: database.into(),
            schema: schema.into(),
            name: name.into(),
        }
    }
}

impl std::fmt::Display for ObjectName {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}.{}.{}", self.database, self.schema, self.name)
    }
}

/// One object as the catalog holds it.
#[derive(Debug, Clone, PartialEq)]
pub struct Object {
    pub id: String,
    pub name: ObjectName,
    pub kind: Kind,
    /// Tables: the Iceberg table UUID.
    pub table_uuid: Option<String>,
    /// Dropped tables: the metadata file UNDROP registers again.
    pub metadata_location: Option<String>,
    /// Views: the query as written.
    pub definition: Option<String>,
    /// Views: the columns the query returned when the view was created.
    pub columns: Option<serde_json::Value>,
    /// The role that created the object; `None` when Nova did not see its
    /// creation.
    pub owner_role: Option<String>,
    pub comment: Option<String>,
    pub retention_days: Option<i32>,
    pub created_at: SystemTime,
    pub altered_at: SystemTime,
    pub revision: i64,
    pub dropped_at: Option<SystemTime>,
    /// Views: why the view can no longer be read.
    pub invalid_reason: Option<String>,
}

/// What a new object is.
#[derive(Debug, Clone)]
pub enum NewKind {
    Table {
        table_uuid: String,
    },
    View {
        definition: String,
        columns: serde_json::Value,
        /// The object IDs the view reads; each must be live.
        sources: Vec<String>,
    },
    /// A schema; the object's name is the schema's own (`name == schema`).
    Schema,
    /// A stream on the live table `source_id`.
    Stream(NewStream),
}

/// What a stream returns.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StreamMode {
    /// Every change event.
    All,
    /// Inserts only.
    AppendOnly,
}

impl StreamMode {
    fn as_str(self) -> &'static str {
        match self {
            StreamMode::All => "all",
            StreamMode::AppendOnly => "append_only",
        }
    }

    fn parse(s: &str) -> Result<Self> {
        match s {
            "all" => Ok(StreamMode::All),
            "append_only" => Ok(StreamMode::AppendOnly),
            _ => Err(unreadable()),
        }
    }
}

/// A new stream's binding and starting offset.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewStream {
    /// The object ID of the source table; it must be a live table.
    pub source_id: String,
    /// The source's Iceberg table UUID, as recorded for `source_id`.
    pub source_table_uuid: String,
    pub mode: StreamMode,
    pub initial_rows: bool,
    /// The snapshot the stream starts after; `None` before the first.
    pub offset_snapshot_id: Option<i64>,
}

/// A stream as the catalog holds it.
#[derive(Debug, Clone, PartialEq)]
pub struct Stream {
    pub object: Object,
    /// `None` once the source's record was purged.
    pub source_id: Option<String>,
    pub source_table_uuid: String,
    pub mode: StreamMode,
    pub initial_rows: bool,
    pub offset_snapshot_id: Option<i64>,
    /// The offset's revision: every advance is a compare-and-swap on it.
    pub revision: i64,
    pub advanced_at: SystemTime,
}

/// A new object.
#[derive(Debug, Clone)]
pub struct NewObject {
    pub name: ObjectName,
    pub kind: NewKind,
    pub owner_role: Option<String>,
    pub comment: Option<String>,
    pub retention_days: Option<i32>,
    /// When the object was created, if before it is recorded; now otherwise.
    pub created_at: Option<SystemTime>,
}

/// A change to a live object; `None` leaves a field as it is.
#[derive(Debug, Clone, Default)]
pub struct Change {
    pub rename: Option<String>,
    pub owner_role: Option<String>,
    pub comment: Option<Option<String>>,
    pub retention_days: Option<Option<i32>>,
    pub invalid_reason: Option<Option<String>>,
}

/// The object catalog over one connection.
pub struct ObjectCatalog {
    client: Mutex<Client>,
    schema: String,
}

const COLUMNS: &str = "object_id::text, database_name, schema_name, object_name, kind, \
    table_uuid::text, metadata_location, definition, columns, owner_role, comment, \
    retention_days, created_at, altered_at, revision, dropped_at, invalid_reason";

fn unreadable() -> NovaError {
    NovaError::new(
        ErrorCode::Internal,
        "the object catalog holds a row it cannot read",
    )
}

fn unavailable() -> NovaError {
    NovaError::new(
        ErrorCode::StorageUnavailable,
        "the object catalog cannot be reached",
    )
}

fn conflict() -> NovaError {
    NovaError::new(
        ErrorCode::CatalogConflict,
        "the object was changed concurrently",
    )
    .with_hint("run the statement again")
}

/// What a lost serialization race reports; run again before it surfaces.
const RACE: &str = "the object catalog was changed concurrently";

fn race() -> NovaError {
    NovaError::new(ErrorCode::CatalogConflict, RACE).with_hint("run the statement again")
}

fn is_serialization_failure(e: &NovaError) -> bool {
    e.code == ErrorCode::CatalogConflict && e.message == RACE
}

/// Maps a database error without quoting it.
fn pg(e: tokio_postgres::Error) -> NovaError {
    match e.code() {
        Some(c)
            if *c == SqlState::T_R_SERIALIZATION_FAILURE
                || *c == SqlState::T_R_DEADLOCK_DETECTED =>
        {
            race()
        }
        _ => {
            log::warn!(
                "object catalog: {}",
                e.code().map_or("connection", |c| c.code())
            );
            unavailable()
        }
    }
}

fn unique_violation(e: &tokio_postgres::Error) -> bool {
    e.code() == Some(&SqlState::UNIQUE_VIOLATION)
}

fn exists(name: &ObjectName) -> NovaError {
    NovaError::new(
        ErrorCode::ObjectExists,
        format!("object {name} already exists"),
    )
}

fn not_found(what: &str) -> NovaError {
    NovaError::new(ErrorCode::ObjectNotFound, format!("{what} does not exist"))
}

const STREAM_COLUMNS: &str = "o.object_id::text, o.database_name, o.schema_name, \
    o.object_name, o.kind, o.table_uuid::text, o.metadata_location, o.definition, o.columns, \
    o.owner_role, o.comment, o.retention_days, o.created_at, o.altered_at, o.revision, \
    o.dropped_at, o.invalid_reason, s.source_id::text, s.source_table_uuid::text, s.mode, \
    s.initial_rows, s.offset_snapshot_id, s.revision, s.advanced_at";

fn read_stream(row: &Row) -> Result<Stream> {
    let object = read(row)?;
    let get = |i: usize| -> Result<String> { row.try_get(i).map_err(|_| unreadable()) };
    Ok(Stream {
        object,
        source_id: row.try_get(17).map_err(|_| unreadable())?,
        source_table_uuid: get(18)?,
        mode: StreamMode::parse(&get(19)?)?,
        initial_rows: row.try_get(20).map_err(|_| unreadable())?,
        offset_snapshot_id: row.try_get(21).map_err(|_| unreadable())?,
        revision: row.try_get(22).map_err(|_| unreadable())?,
        advanced_at: row.try_get(23).map_err(|_| unreadable())?,
    })
}

fn read(row: &Row) -> Result<Object> {
    let get_text = |i: usize| -> Result<String> { row.try_get(i).map_err(|_| unreadable()) };
    let get_opt = |i: usize| -> Result<Option<String>> { row.try_get(i).map_err(|_| unreadable()) };
    Ok(Object {
        id: get_text(0)?,
        name: ObjectName {
            database: get_text(1)?,
            schema: get_text(2)?,
            name: get_text(3)?,
        },
        kind: Kind::parse(&get_text(4)?)?,
        table_uuid: get_opt(5)?,
        metadata_location: get_opt(6)?,
        definition: get_opt(7)?,
        columns: row.try_get(8).map_err(|_| unreadable())?,
        owner_role: get_opt(9)?,
        comment: get_opt(10)?,
        retention_days: row.try_get(11).map_err(|_| unreadable())?,
        created_at: row.try_get(12).map_err(|_| unreadable())?,
        altered_at: row.try_get(13).map_err(|_| unreadable())?,
        revision: row.try_get(14).map_err(|_| unreadable())?,
        dropped_at: row.try_get(15).map_err(|_| unreadable())?,
        invalid_reason: get_opt(16)?,
    })
}

impl ObjectCatalog {
    /// Connects to the engine database (libpq `key=value` settings) and
    /// uses schema `nova_engine`.
    pub async fn connect(config: &str) -> Result<Self> {
        Self::connect_to(config, "nova_engine").await
    }

    /// Like [`connect`](Self::connect), with another schema (tests).
    pub async fn connect_to(config: &str, schema: &str) -> Result<Self> {
        if schema.is_empty()
            || !schema
                .chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
        {
            return Err(NovaError::new(
                ErrorCode::Internal,
                "the object catalog schema name is not a plain identifier",
            ));
        }
        let (client, connection) = tokio_postgres::connect(config, tokio_postgres::NoTls)
            .await
            .map_err(|_| unavailable())?;
        tokio::spawn(async move {
            if connection.await.is_err() {
                log::warn!("object catalog connection closed");
            }
        });
        Ok(Self {
            client: Mutex::new(client),
            schema: schema.into(),
        })
    }

    fn objects(&self) -> String {
        format!("{}.engine_objects", self.schema)
    }

    fn clock(&self) -> String {
        format!("{}.engine_object_clock", self.schema)
    }

    fn dependencies(&self) -> String {
        format!("{}.engine_view_dependencies", self.schema)
    }

    fn streams(&self) -> String {
        format!("{}.engine_streams", self.schema)
    }

    /// Runs `body` in a SERIALIZABLE transaction, again on a serialization
    /// failure, and commits it.
    async fn serializable<T, F>(&self, body: F) -> Result<T>
    where
        F: for<'t> Fn(
            &'t Transaction<'t>,
        ) -> std::pin::Pin<
            Box<dyn std::future::Future<Output = Result<T>> + Send + 't>,
        >,
    {
        let mut client = self.client.lock().await;
        let mut last = race();
        for attempt in 0..SERIALIZATION_RETRIES {
            if attempt > 0 {
                tokio::time::sleep(Duration::from_millis(10 * attempt as u64)).await;
            }
            let tx = client
                .build_transaction()
                .isolation_level(IsolationLevel::Serializable)
                .start()
                .await
                .map_err(pg)?;
            let out = match body(&tx).await {
                Ok(out) => match tx
                    .execute(&format!("UPDATE {} SET n = n + 1", self.clock()), &[])
                    .await
                    .map_err(pg)
                {
                    Ok(_) => out,
                    Err(e) => {
                        drop(tx);
                        if is_serialization_failure(&e) {
                            last = e;
                            continue;
                        }
                        return Err(e);
                    }
                },
                Err(e) => {
                    // Dropping the transaction rolls it back.
                    drop(tx);
                    if is_serialization_failure(&e) {
                        last = e;
                        continue;
                    }
                    return Err(e);
                }
            };
            match tx.commit().await.map_err(pg) {
                Ok(()) => return Ok(out),
                Err(e) if is_serialization_failure(&e) => last = e,
                Err(e) => return Err(e),
            }
        }
        Err(last)
    }

    /// The live object of `name`, if any.
    pub async fn get(&self, name: &ObjectName) -> Result<Option<Object>> {
        let client = self.client.lock().await;
        let row = client
            .query_opt(
                &format!(
                    "SELECT {COLUMNS} FROM {} WHERE database_name = $1 AND schema_name = $2 \
                     AND object_name = $3 AND dropped_at IS NULL AND kind <> 'schema'",
                    self.objects()
                ),
                &[&name.database, &name.schema, &name.name],
            )
            .await
            .map_err(pg)?;
        row.as_ref().map(read).transpose()
    }

    /// The object with `id`, live or dropped.
    pub async fn by_id(&self, id: &str) -> Result<Option<Object>> {
        let client = self.client.lock().await;
        let row = client
            .query_opt(
                &format!(
                    "SELECT {COLUMNS} FROM {} WHERE object_id = $1::text::uuid",
                    self.objects()
                ),
                &[&id],
            )
            .await
            .map_err(pg)?;
        row.as_ref().map(read).transpose()
    }

    /// The catalog's change counter: it grows with every committed change
    /// (create, update, drop, undrop) and never otherwise. A reader that
    /// sees a value also sees every change it counts.
    pub async fn change_counter(&self) -> Result<i64> {
        let client = self.client.lock().await;
        let row = client
            .query_one(&format!("SELECT n FROM {}", self.clock()), &[])
            .await
            .map_err(pg)?;
        Ok(row.get(0))
    }

    /// Every object, live or dropped, in `object_id` order after `after`
    /// (from the first without it), at most `limit` (1 to 10000). Pass the
    /// last ID returned to read the next page; an empty page is the end.
    pub async fn scan(&self, after: Option<&str>, limit: i64) -> Result<Vec<Object>> {
        if !(1..=10_000).contains(&limit) {
            return Err(NovaError::new(
                ErrorCode::Internal,
                "an object catalog scan reads 1 to 10000 objects at a time",
            ));
        }
        let client = self.client.lock().await;
        let rows = client
            .query(
                &format!(
                    "SELECT {COLUMNS} FROM {} \
                     WHERE $1::text IS NULL OR object_id > $1::text::uuid \
                     ORDER BY object_id LIMIT $2",
                    self.objects()
                ),
                &[&after, &limit],
            )
            .await
            .map_err(pg)?;
        rows.iter().map(read).collect()
    }

    /// Those of `ids` that name no object, live or dropped, in the order
    /// given: purged objects, or IDs that never existed. An ID that is not
    /// a UUID names no object.
    pub async fn missing(&self, ids: &[String]) -> Result<Vec<String>> {
        let valid: Vec<String> = ids
            .iter()
            .filter(|id| uuid::Uuid::parse_str(id).is_ok())
            .cloned()
            .collect();
        let client = self.client.lock().await;
        let rows = client
            .query(
                &format!(
                    "SELECT object_id::text FROM {} WHERE object_id = ANY($1::text[]::uuid[])",
                    self.objects()
                ),
                &[&valid],
            )
            .await
            .map_err(pg)?;
        let found: std::collections::HashSet<uuid::Uuid> = rows
            .iter()
            .filter_map(|r| uuid::Uuid::parse_str(r.get::<_, &str>(0)).ok())
            .collect();
        Ok(ids
            .iter()
            .filter(|id| !uuid::Uuid::parse_str(id).is_ok_and(|u| found.contains(&u)))
            .cloned()
            .collect())
    }

    /// The live record of schema `schema` of `database`, if Nova made it.
    pub async fn schema(&self, database: &str, schema: &str) -> Result<Option<Object>> {
        let client = self.client.lock().await;
        let row = client
            .query_opt(
                &format!(
                    "SELECT {COLUMNS} FROM {} WHERE database_name = $1 AND schema_name = $2 \
                     AND object_name = $2 AND kind = 'schema' AND dropped_at IS NULL",
                    self.objects()
                ),
                &[&database, &schema],
            )
            .await
            .map_err(pg)?;
        row.as_ref().map(read).transpose()
    }

    /// The live objects of a database, or of one of its schemas, by name:
    /// tables, views and schema records.
    pub async fn list(&self, database: &str, schema: Option<&str>) -> Result<Vec<Object>> {
        let client = self.client.lock().await;
        let rows = client
            .query(
                &format!(
                    "SELECT {COLUMNS} FROM {} WHERE database_name = $1 \
                     AND ($2::text IS NULL OR schema_name = $2) AND dropped_at IS NULL \
                     ORDER BY schema_name, object_name",
                    self.objects()
                ),
                &[&database, &schema],
            )
            .await
            .map_err(pg)?;
        rows.iter().map(read).collect()
    }

    /// The dropped objects that held `name`, the most recently dropped first.
    pub async fn dropped(&self, name: &ObjectName) -> Result<Vec<Object>> {
        let client = self.client.lock().await;
        let rows = client
            .query(
                &format!(
                    "SELECT {COLUMNS} FROM {} WHERE database_name = $1 AND schema_name = $2 \
                     AND object_name = $3 AND dropped_at IS NOT NULL AND kind <> 'schema' \
                     ORDER BY dropped_at DESC",
                    self.objects()
                ),
                &[&name.database, &name.schema, &name.name],
            )
            .await
            .map_err(pg)?;
        rows.iter().map(read).collect()
    }

    /// The live views that read `id` directly.
    pub async fn dependents(&self, id: &str) -> Result<Vec<Object>> {
        let client = self.client.lock().await;
        let rows = client
            .query(
                &format!(
                    "SELECT {COLUMNS} FROM {o} o JOIN {d} d ON d.view_id = o.object_id \
                     WHERE d.source_id = $1::text::uuid AND o.dropped_at IS NULL \
                     ORDER BY o.database_name, o.schema_name, o.object_name",
                    o = self.objects(),
                    d = self.dependencies(),
                ),
                &[&id],
            )
            .await
            .map_err(pg)?;
        rows.iter().map(read).collect()
    }

    /// The objects the view `id` reads, live or dropped.
    pub async fn sources(&self, id: &str) -> Result<Vec<Object>> {
        let client = self.client.lock().await;
        let rows = client
            .query(
                &format!(
                    "SELECT {COLUMNS} FROM {o} o JOIN {d} d ON d.source_id = o.object_id \
                     WHERE d.view_id = $1::text::uuid \
                     ORDER BY o.database_name, o.schema_name, o.object_name",
                    o = self.objects(),
                    d = self.dependencies(),
                ),
                &[&id],
            )
            .await
            .map_err(pg)?;
        rows.iter().map(read).collect()
    }

    /// Records a new object. A live object of the same name, or a table
    /// already recorded under another name, is `NOVA_OBJECT_EXISTS`; a view
    /// source that is not live is `NOVA_OBJECT_NOT_FOUND`.
    pub async fn create(&self, new: &NewObject) -> Result<Object> {
        let names = (self.objects(), self.dependencies(), self.streams());
        self.serializable(|tx| {
            let names = names.clone();
            let new = new.clone();
            Box::pin(async move { insert(tx, &names, &new).await })
        })
        .await
    }

    /// Drops the live stream `id` at `revision` and records `new` (a
    /// stream of the same name) in one transaction: `CREATE OR REPLACE
    /// STREAM`. A stale revision is `NOVA_CATALOG_CONFLICT`.
    pub async fn replace_stream(&self, id: &str, revision: i64, new: &NewObject) -> Result<Object> {
        let names = (self.objects(), self.dependencies(), self.streams());
        self.serializable(|tx| {
            let names = names.clone();
            let new = new.clone();
            let id = id.to_string();
            Box::pin(async move {
                let current = locked_live(tx, &names.0, &id).await?;
                if current.revision != revision || current.kind != Kind::Stream {
                    return Err(conflict());
                }
                tx.execute(
                    &format!(
                        "UPDATE {} SET dropped_at = now(), revision = revision + 1 \
                         WHERE object_id = $1::text::uuid",
                        names.0
                    ),
                    &[&id],
                )
                .await
                .map_err(pg)?;
                insert(tx, &names, &new).await
            })
        })
        .await
    }

    /// The stream with object ID `id`, live or dropped; `None` when `id` is
    /// not a stream.
    pub async fn stream(&self, id: &str) -> Result<Option<Stream>> {
        let client = self.client.lock().await;
        let row = client
            .query_opt(
                &format!(
                    "SELECT {STREAM_COLUMNS} FROM {} o JOIN {} s ON s.stream_id = o.object_id \
                     WHERE o.object_id = $1::text::uuid",
                    self.objects(),
                    self.streams()
                ),
                &[&id],
            )
            .await
            .map_err(pg)?;
        row.as_ref().map(read_stream).transpose()
    }

    /// The live streams of `database`, by name.
    pub async fn streams_of(&self, database: &str) -> Result<Vec<Stream>> {
        let client = self.client.lock().await;
        let rows = client
            .query(
                &format!(
                    "SELECT {STREAM_COLUMNS} FROM {} o JOIN {} s ON s.stream_id = o.object_id \
                     WHERE o.database_name = $1 AND o.dropped_at IS NULL \
                     ORDER BY o.schema_name, o.object_name",
                    self.objects(),
                    self.streams()
                ),
                &[&database],
            )
            .await
            .map_err(pg)?;
        rows.iter().map(read_stream).collect()
    }

    /// The offsets of the live streams on the table with Iceberg UUID
    /// `table_uuid`: snapshot expiry keeps each of them and every later
    /// snapshot of the table's main branch. `None` is an offset before the
    /// table's first snapshot.
    pub async fn stream_offsets(&self, table_uuid: &str) -> Result<Vec<Option<i64>>> {
        let client = self.client.lock().await;
        let rows = client
            .query(
                &format!(
                    "SELECT s.offset_snapshot_id FROM {} s JOIN {} o ON o.object_id = s.stream_id \
                     WHERE s.source_table_uuid = $1::text::uuid AND o.dropped_at IS NULL",
                    self.streams(),
                    self.objects()
                ),
                &[&table_uuid],
            )
            .await
            .map_err(pg)?;
        rows.iter()
            .map(|r| r.try_get(0).map_err(|_| unreadable()))
            .collect()
    }

    /// Moves the offset of the live stream `id` from `revision` to
    /// `offset`. A stale revision is `NOVA_CATALOG_CONFLICT`: the offset
    /// another statement set is never overwritten.
    pub async fn advance_stream(
        &self,
        id: &str,
        revision: i64,
        offset: Option<i64>,
    ) -> Result<Stream> {
        let objects = self.objects();
        let streams = self.streams();
        self.serializable(|tx| {
            let (objects, streams) = (objects.clone(), streams.clone());
            let id = id.to_string();
            Box::pin(async move {
                let current = locked_live(tx, &objects, &id).await?;
                if current.kind != Kind::Stream {
                    return Err(not_found("the stream"));
                }
                let n = tx
                    .execute(
                        &format!(
                            "UPDATE {streams} SET offset_snapshot_id = $3, initial_rows = false, \
                               revision = revision + 1, advanced_at = now() \
                             WHERE stream_id = $1::text::uuid AND revision = $2"
                        ),
                        &[&id, &revision, &offset],
                    )
                    .await
                    .map_err(pg)?;
                if n != 1 {
                    return Err(conflict());
                }
                let row = tx
                    .query_one(
                        &format!(
                            "SELECT {STREAM_COLUMNS} FROM {objects} o \
                             JOIN {streams} s ON s.stream_id = o.object_id \
                             WHERE o.object_id = $1::text::uuid"
                        ),
                        &[&id],
                    )
                    .await
                    .map_err(pg)?;
                read_stream(&row)
            })
        })
        .await
    }

    /// Applies `change` to the live object `id` at `revision`.
    pub async fn update(&self, id: &str, revision: i64, change: &Change) -> Result<Object> {
        let objects = self.objects();
        self.serializable(|tx| {
            let objects = objects.clone();
            let change = change.clone();
            let id = id.to_string();
            Box::pin(async move {
                let current = locked_live(tx, &objects, &id).await?;
                if current.revision != revision {
                    return Err(conflict());
                }
                let comment = change.comment.clone().unwrap_or(current.comment.clone());
                let retention = change.retention_days.unwrap_or(current.retention_days);
                let invalid = change
                    .invalid_reason
                    .clone()
                    .unwrap_or(current.invalid_reason.clone());
                let name = change.rename.clone().unwrap_or(current.name.name.clone());
                let owner = change.owner_role.clone().or(current.owner_role.clone());
                let row = tx
                    .query_one(
                        &format!(
                            "UPDATE {objects} SET object_name = $2, owner_role = $3, comment = $4, \
                               retention_days = $5, invalid_reason = $6, altered_at = now(), \
                               revision = revision + 1 \
                             WHERE object_id = $1::text::uuid RETURNING {COLUMNS}"
                        ),
                        &[&id, &name, &owner, &comment, &retention, &invalid],
                    )
                    .await
                    .map_err(|e| {
                        if unique_violation(&e) {
                            exists(&ObjectName {
                                name: name.clone(),
                                ..current.name.clone()
                            })
                        } else {
                            pg(e)
                        }
                    })?;
                read(&row)
            })
        })
        .await
    }

    /// Replaces the live table `id` at `revision` with the new table `new`
    /// (same name), in one transaction: the old table is marked dropped with
    /// its last metadata file `metadata_location` (restorable with UNDROP),
    /// and `new` is recorded with an object ID of its own. A live view that
    /// reads the old table is `NOVA_DEPENDENT_OBJECTS`. Returns the dropped
    /// old record and the new one.
    pub async fn replace_table(
        &self,
        id: &str,
        revision: i64,
        metadata_location: Option<&str>,
        new: &NewObject,
    ) -> Result<(Object, Object)> {
        let objects = self.objects();
        let dependencies = self.dependencies();
        self.serializable(|tx| {
            let (objects, dependencies) = (objects.clone(), dependencies.clone());
            let id = id.to_string();
            let location = metadata_location.map(str::to_string);
            let new = new.clone();
            Box::pin(async move {
                let NewKind::Table { table_uuid } = &new.kind else {
                    return Err(NovaError::new(ErrorCode::Internal, "not a table"));
                };
                let current = locked_live(tx, &objects, &id).await?;
                if current.revision != revision
                    || current.kind != Kind::Table
                    || current.name != new.name
                {
                    return Err(conflict());
                }
                let readers: Vec<String> = tx
                    .query(
                        &format!(
                            "SELECT o.database_name || '.' || o.schema_name || '.' || o.object_name \
                             FROM {dependencies} d JOIN {objects} o ON o.object_id = d.view_id \
                             WHERE d.source_id = $1::text::uuid AND o.dropped_at IS NULL \
                             ORDER BY 1 FOR SHARE OF o"
                        ),
                        &[&id],
                    )
                    .await
                    .map_err(pg)?
                    .iter()
                    .map(|r| r.get::<_, String>(0))
                    .collect();
                if !readers.is_empty() {
                    return Err(NovaError::new(
                        ErrorCode::DependentObjects,
                        format!(
                            "table {} cannot be replaced: {} read it",
                            current.name,
                            readers.join(", ")
                        ),
                    )
                    .with_hint("drop or replace those views first"));
                }
                let old = tx
                    .query_one(
                        &format!(
                            "UPDATE {objects} SET dropped_at = now(), metadata_location = $2, \
                               revision = revision + 1 \
                             WHERE object_id = $1::text::uuid RETURNING {COLUMNS}"
                        ),
                        &[&id, &location],
                    )
                    .await
                    .map_err(pg)?;
                let new_id = uuid::Uuid::now_v7().to_string();
                let row = tx
                    .query_one(
                        &format!(
                            "INSERT INTO {objects} (object_id, database_name, schema_name, \
                               object_name, kind, table_uuid, owner_role, comment, \
                               retention_days, created_at) \
                             VALUES ($1::text::uuid, $2, $3, $4, 'table', $5::text::uuid, $6, \
                               $7, $8, now()) \
                             RETURNING {COLUMNS}"
                        ),
                        &[
                            &new_id,
                            &new.name.database,
                            &new.name.schema,
                            &new.name.name,
                            table_uuid,
                            &new.owner_role,
                            &new.comment,
                            &new.retention_days,
                        ],
                    )
                    .await
                    .map_err(|e| {
                        if unique_violation(&e) {
                            exists(&new.name)
                        } else {
                            pg(e)
                        }
                    })?;
                Ok((read(&old)?, read(&row)?))
            })
        })
        .await
    }

    /// Replaces the definition, output columns and sources of the live
    /// view `id` at `revision`, in one transaction: the view keeps its
    /// object ID, so its grants, owner and the views that read it stay
    /// bound. The invalid mark is cleared. A source that is not live is
    /// `NOVA_OBJECT_NOT_FOUND`; a source that is the view or reads it,
    /// directly or not, is `NOVA_DEPENDENT_OBJECTS` (a view cannot read
    /// itself).
    pub async fn replace_view(
        &self,
        id: &str,
        revision: i64,
        definition: &str,
        columns: &serde_json::Value,
        sources: &[String],
        comment: Option<&str>,
    ) -> Result<Object> {
        let objects = self.objects();
        let dependencies = self.dependencies();
        self.serializable(|tx| {
            let (objects, dependencies) = (objects.clone(), dependencies.clone());
            let id = id.to_string();
            let definition = definition.to_string();
            let columns = columns.clone();
            let sources = sources.to_vec();
            let comment = comment.map(str::to_string);
            Box::pin(async move {
                let current = locked_live(tx, &objects, &id).await?;
                if current.revision != revision || current.kind != Kind::View {
                    return Err(conflict());
                }
                for source in &sources {
                    let live = tx
                        .query_opt(
                            &format!(
                                "SELECT 1 FROM {objects} WHERE object_id = $1::text::uuid \
                                 AND dropped_at IS NULL FOR SHARE"
                            ),
                            &[source],
                        )
                        .await
                        .map_err(pg)?;
                    if live.is_none() {
                        return Err(not_found("a source of the view"));
                    }
                }
                // The view and every view that reads it, directly or not:
                // none of them may become a source.
                let readers: Vec<String> = tx
                    .query(
                        &format!(
                            "WITH RECURSIVE dep(id) AS ( \
                               SELECT $1::text::uuid \
                               UNION SELECT d.view_id FROM {dependencies} d JOIN dep ON d.source_id = dep.id) \
                             SELECT id::text FROM dep"
                        ),
                        &[&id],
                    )
                    .await
                    .map_err(pg)?
                    .iter()
                    .map(|r| r.get::<_, String>(0))
                    .collect();
                if sources.iter().any(|s| {
                    readers
                        .iter()
                        .any(|r| uuid::Uuid::parse_str(s).ok() == uuid::Uuid::parse_str(r).ok())
                }) {
                    return Err(NovaError::new(
                        ErrorCode::DependentObjects,
                        format!("view {} cannot read itself", current.name),
                    )
                    .with_hint("a view's query may not read the view or a view that reads it"));
                }
                tx.execute(
                    &format!("DELETE FROM {dependencies} WHERE view_id = $1::text::uuid"),
                    &[&id],
                )
                .await
                .map_err(pg)?;
                for source in &sources {
                    tx.execute(
                        &format!(
                            "INSERT INTO {dependencies} (view_id, source_id) \
                             VALUES ($1::text::uuid, $2::text::uuid) ON CONFLICT DO NOTHING"
                        ),
                        &[&id, source],
                    )
                    .await
                    .map_err(pg)?;
                }
                let row = tx
                    .query_one(
                        &format!(
                            "UPDATE {objects} SET definition = $2, columns = $3, comment = $4, \
                               invalid_reason = NULL, altered_at = now(), revision = revision + 1 \
                             WHERE object_id = $1::text::uuid RETURNING {COLUMNS}"
                        ),
                        &[&id, &definition, &columns, &comment],
                    )
                    .await
                    .map_err(pg)?;
                read(&row)
            })
        })
        .await
    }

    /// Drops the live object `id` at `revision`, keeping its row for
    /// UNDROP; `metadata_location` is a table's current metadata file.
    /// While live views read it, RESTRICT is `NOVA_DEPENDENT_OBJECTS`
    /// naming them and CASCADE drops them too, transitively, in the same
    /// transaction. Returns every object dropped, `id` first.
    pub async fn drop_object(
        &self,
        id: &str,
        revision: i64,
        cascade: bool,
        metadata_location: Option<&str>,
    ) -> Result<Vec<Object>> {
        let objects = self.objects();
        let dependencies = self.dependencies();
        self.serializable(|tx| {
            let (objects, dependencies) = (objects.clone(), dependencies.clone());
            let id = id.to_string();
            let metadata_location = metadata_location.map(str::to_string);
            Box::pin(async move {
                let current = locked_live(tx, &objects, &id).await?;
                if current.revision != revision {
                    return Err(conflict());
                }
                // Every live view that reads the object, directly or not,
                // locked so a concurrent change to one of them conflicts.
                let rows = tx
                    .query(
                        &format!(
                            "WITH RECURSIVE dep(view_id) AS ( \
                               SELECT d.view_id FROM {dependencies} d WHERE d.source_id = $1::text::uuid \
                               UNION SELECT d.view_id FROM {dependencies} d JOIN dep ON d.source_id = dep.view_id) \
                             SELECT {COLUMNS} FROM {objects} o \
                             WHERE o.object_id IN (SELECT view_id FROM dep) AND o.dropped_at IS NULL \
                             ORDER BY o.database_name, o.schema_name, o.object_name FOR UPDATE"
                        ),
                        &[&id],
                    )
                    .await
                    .map_err(pg)?;
                let dependents: Vec<Object> = rows.iter().map(read).collect::<Result<_>>()?;
                if !dependents.is_empty() && !cascade {
                    let names: Vec<String> =
                        dependents.iter().map(|o| o.name.to_string()).collect();
                    return Err(NovaError::new(
                        ErrorCode::DependentObjects,
                        format!(
                            "{} {} cannot be dropped: views read it ({})",
                            current.kind.as_str(),
                            current.name,
                            names.join(", ")
                        ),
                    )
                    .with_hint("drop the views first, or use DROP ... CASCADE"));
                }
                let mut dropped = Vec::with_capacity(1 + dependents.len());
                let row = tx
                    .query_one(
                        &format!(
                            "UPDATE {objects} SET dropped_at = now(), \
                               metadata_location = CASE WHEN kind = 'table' THEN $2 END, \
                               revision = revision + 1 \
                             WHERE object_id = $1::text::uuid RETURNING {COLUMNS}"
                        ),
                        &[&id, &metadata_location],
                    )
                    .await
                    .map_err(pg)?;
                dropped.push(read(&row)?);
                for view in &dependents {
                    let row = tx
                        .query_one(
                            &format!(
                                "UPDATE {objects} SET dropped_at = now(), revision = revision + 1 \
                                 WHERE object_id = $1::text::uuid RETURNING {COLUMNS}"
                            ),
                            &[&view.id],
                        )
                        .await
                        .map_err(pg)?;
                    dropped.push(read(&row)?);
                }
                Ok(dropped)
            })
        })
        .await
    }

    /// Drops the live tables and views of schema `schema` of `database` and
    /// the schema's record `schema_id` (at `revision`), when Nova made it,
    /// in one transaction. While the schema holds a table or view that is
    /// `NOVA_DEPENDENT_OBJECTS`, unless `cascade`, which also drops the
    /// views elsewhere that read them. `locations` gives each live table's
    /// last metadata file by object ID; a live table missing from it is
    /// `NOVA_CATALOG_CONFLICT` (it was made meanwhile). Returns what was
    /// dropped.
    pub async fn drop_schema(
        &self,
        database: &str,
        schema: &str,
        record: Option<(&str, i64)>,
        cascade: bool,
        locations: &std::collections::HashMap<String, Option<String>>,
    ) -> Result<Vec<Object>> {
        let objects = self.objects();
        let dependencies = self.dependencies();
        self.serializable(|tx| {
            let (objects, dependencies) = (objects.clone(), dependencies.clone());
            let (database, schema) = (database.to_string(), schema.to_string());
            let record = record.map(|(id, r)| (id.to_string(), r));
            let locations = locations.clone();
            Box::pin(async move {
                if let Some((id, revision)) = &record {
                    let current = locked_live(tx, &objects, id).await?;
                    if current.revision != *revision || current.kind != Kind::Schema {
                        return Err(conflict());
                    }
                }
                // The schema's objects, and every live view elsewhere that
                // reads one of them, directly or not; locked, so a concurrent
                // change to one conflicts.
                let rows = tx
                    .query(
                        &format!(
                            "WITH RECURSIVE inside AS ( \
                               SELECT object_id FROM {objects} WHERE database_name = $1 \
                                 AND schema_name = $2 AND kind <> 'schema' AND dropped_at IS NULL), \
                             dep(id) AS ( \
                               SELECT object_id FROM inside \
                               UNION SELECT d.view_id FROM {dependencies} d JOIN dep ON d.source_id = dep.id) \
                             SELECT {COLUMNS} FROM {objects} o \
                             WHERE o.object_id IN (SELECT id FROM dep) AND o.dropped_at IS NULL \
                             ORDER BY o.database_name, o.schema_name, o.object_name FOR UPDATE"
                        ),
                        &[&database, &schema],
                    )
                    .await
                    .map_err(pg)?;
                let held: Vec<Object> = rows.iter().map(read).collect::<Result<_>>()?;
                if !held.is_empty() && !cascade {
                    let names: Vec<String> = held.iter().map(|o| o.name.to_string()).collect();
                    return Err(NovaError::new(
                        ErrorCode::DependentObjects,
                        format!(
                            "schema {database}.{schema} cannot be dropped: it holds {}",
                            names.join(", ")
                        ),
                    )
                    .with_hint("drop them first, or use DROP SCHEMA ... CASCADE"));
                }
                let mut dropped = Vec::with_capacity(held.len() + 1);
                for o in &held {
                    let location = match o.kind {
                        Kind::Table => match locations.get(&o.id) {
                            Some(l) => l.clone(),
                            None => return Err(conflict()),
                        },
                        _ => None,
                    };
                    let row = tx
                        .query_one(
                            &format!(
                                "UPDATE {objects} SET dropped_at = now(), \
                                   metadata_location = CASE WHEN kind = 'table' THEN $2 END, \
                                   revision = revision + 1 \
                                 WHERE object_id = $1::text::uuid RETURNING {COLUMNS}"
                            ),
                            &[&o.id, &location],
                        )
                        .await
                        .map_err(pg)?;
                    dropped.push(read(&row)?);
                }
                if let Some((id, _)) = &record {
                    let row = tx
                        .query_one(
                            &format!(
                                "UPDATE {objects} SET dropped_at = now(), revision = revision + 1 \
                                 WHERE object_id = $1::text::uuid RETURNING {COLUMNS}"
                            ),
                            &[id],
                        )
                        .await
                        .map_err(pg)?;
                    dropped.push(read(&row)?);
                }
                Ok(dropped)
            })
        })
        .await
    }

    /// Restores the dropped object `id` at `revision`, under `rename` when
    /// given. A live object holding the name is `NOVA_OBJECT_EXISTS`.
    /// Whether the object is still within its retention is the caller's
    /// decision.
    pub async fn undrop(&self, id: &str, revision: i64, rename: Option<&str>) -> Result<Object> {
        let objects = self.objects();
        self.serializable(|tx| {
            let objects = objects.clone();
            let id = id.to_string();
            let rename = rename.map(str::to_string);
            Box::pin(async move {
                let row = tx
                    .query_opt(
                        &format!(
                            "SELECT {COLUMNS} FROM {objects} WHERE object_id = $1::text::uuid \
                             AND dropped_at IS NOT NULL FOR UPDATE"
                        ),
                        &[&id],
                    )
                    .await
                    .map_err(pg)?
                    .ok_or_else(|| not_found("the dropped object"))?;
                let current = read(&row)?;
                if current.revision != revision {
                    return Err(conflict());
                }
                let name = rename.unwrap_or(current.name.name.clone());
                let row = tx
                    .query_one(
                        &format!(
                            "UPDATE {objects} SET dropped_at = NULL, metadata_location = NULL, \
                               object_name = $2, altered_at = now(), revision = revision + 1 \
                             WHERE object_id = $1::text::uuid RETURNING {COLUMNS}"
                        ),
                        &[&id, &name],
                    )
                    .await
                    .map_err(|e| {
                        if unique_violation(&e) {
                            exists(&ObjectName {
                                name: name.clone(),
                                ..current.name.clone()
                            })
                        } else {
                            pg(e)
                        }
                    })?;
                read(&row)
            })
        })
        .await
    }
}

/// The live object `id`, locked for update.
/// Records `new` inside `tx`; `names` is (objects, dependencies, streams).
async fn insert(
    tx: &Transaction<'_>,
    names: &(String, String, String),
    new: &NewObject,
) -> Result<Object> {
    let (objects, dependencies, streams) = names;
    let id = uuid::Uuid::now_v7().to_string();
    let (kind, table_uuid, definition, columns, sources) = match &new.kind {
        NewKind::Table { table_uuid } => {
            (Kind::Table, Some(table_uuid.clone()), None, None, vec![])
        }
        NewKind::View {
            definition,
            columns,
            sources,
        } => (
            Kind::View,
            None,
            Some(definition.clone()),
            Some(columns.clone()),
            sources.clone(),
        ),
        NewKind::Schema => (Kind::Schema, None, None, None, vec![]),
        NewKind::Stream(_) => (Kind::Stream, None, None, None, vec![]),
    };
    if let NewKind::Stream(st) = &new.kind {
        // The source must be the live table it was resolved as.
        let live = tx
            .query_opt(
                &format!(
                    "SELECT 1 FROM {objects} WHERE object_id = $1::text::uuid \
                         AND kind = 'table' AND table_uuid = $2::text::uuid \
                         AND dropped_at IS NULL FOR SHARE"
                ),
                &[&st.source_id, &st.source_table_uuid],
            )
            .await
            .map_err(pg)?;
        if live.is_none() {
            return Err(not_found("the source table of the stream"));
        }
    }
    for source in &sources {
        let live = tx
            .query_opt(
                &format!(
                    "SELECT 1 FROM {objects} WHERE object_id = $1::text::uuid \
                         AND dropped_at IS NULL FOR SHARE"
                ),
                &[source],
            )
            .await
            .map_err(pg)?;
        if live.is_none() {
            return Err(not_found("a source of the view"));
        }
    }
    let row = tx
        .query_one(
            &format!(
                "INSERT INTO {objects} (object_id, database_name, schema_name, \
                       object_name, kind, table_uuid, definition, columns, owner_role, \
                       comment, retention_days, created_at) \
                     VALUES ($1::text::uuid, $2, $3, $4, $5, $6::text::uuid, $7, $8, $9, \
                       $10, $11, coalesce($12, now())) \
                     RETURNING {COLUMNS}"
            ),
            &[
                &id,
                &new.name.database,
                &new.name.schema,
                &new.name.name,
                &kind.as_str(),
                &table_uuid,
                &definition,
                &columns,
                &new.owner_role,
                &new.comment,
                &new.retention_days,
                &new.created_at,
            ],
        )
        .await
        .map_err(|e| {
            if unique_violation(&e) {
                exists(&new.name)
            } else {
                pg(e)
            }
        })?;
    for source in &sources {
        tx.execute(
            &format!(
                "INSERT INTO {dependencies} (view_id, source_id) \
                     VALUES ($1::text::uuid, $2::text::uuid) ON CONFLICT DO NOTHING"
            ),
            &[&id, source],
        )
        .await
        .map_err(pg)?;
    }
    if let NewKind::Stream(st) = &new.kind {
        tx.execute(
            &format!(
                "INSERT INTO {streams} (stream_id, source_id, source_table_uuid, \
                       mode, initial_rows, offset_snapshot_id) \
                     VALUES ($1::text::uuid, $2::text::uuid, $3::text::uuid, $4, $5, $6)"
            ),
            &[
                &id,
                &st.source_id,
                &st.source_table_uuid,
                &st.mode.as_str(),
                &st.initial_rows,
                &st.offset_snapshot_id,
            ],
        )
        .await
        .map_err(pg)?;
    }
    read(&row)
}

async fn locked_live(tx: &Transaction<'_>, objects: &str, id: &str) -> Result<Object> {
    let row = tx
        .query_opt(
            &format!(
                "SELECT {COLUMNS} FROM {objects} WHERE object_id = $1::text::uuid \
                 AND dropped_at IS NULL FOR UPDATE"
            ),
            &[&id],
        )
        .await
        .map_err(pg)?
        .ok_or_else(|| not_found("the object"))?;
    read(&row)
}

/// Snapshot expiry keeps the offsets of the live streams on a table.
#[async_trait::async_trait]
impl nova_iceberg_write::maintenance::StreamOffsets for ObjectCatalog {
    async fn stream_offsets(&self, table_uuid: &str) -> iceberg::Result<Vec<Option<i64>>> {
        ObjectCatalog::stream_offsets(self, table_uuid)
            .await
            .map_err(|e| iceberg::Error::new(iceberg::ErrorKind::Unexpected, e.message))
    }
}
