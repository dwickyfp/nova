//! The engine object catalog (`lakespace_engine.engine_objects`, migration
//! `0013_object_catalog.sql`): the LakeSpace metadata of each table, view, schema
//! and stream of a catalog database, bound by object ID. A stream's binding
//! and offset are in `engine_streams` (migration `0016_streams.sql`), and
//! the ranges consuming statements claim in `engine_stream_batches`
//! (migration `0017_stream_batches.sql`).
//!
//! Every change runs in one SERIALIZABLE transaction and is a
//! compare-and-swap on the object's `revision`. The same transaction bumps
//! the catalog's change counter (`engine_object_clock`, migration
//! `0014_object_clock.sql`), so a reader that sees a new
//! [`change_counter`](ObjectCatalog::change_counter) also sees the change. A lost race, a stale
//! revision or a serialization failure that persists after a few retries is
//! `LAKESPACE_CATALOG_CONFLICT` (retryable): nothing is overwritten. A database
//! error is never quoted, since it may name the server or its login.

use std::time::{Duration, SystemTime};

use lakespace_iceberg_write::pg_connection::Backoff;
use lakespace_sql::error::{ErrorCode, LakeSpaceError, Result};
use lakespace_sql::plan::tasks::TaskKind;
use tokio::sync::Mutex;
use tokio_postgres::error::SqlState;
use tokio_postgres::{Client, IsolationLevel, Row, Transaction};

pub mod dynamic;
pub mod functions;
mod graphs;
pub mod loads;
pub mod stages;
pub mod tasks;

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
    Task,
    DynamicTable,
    /// A stage (migration `0027_stages.sql`).
    Stage,
    /// A pipe: a task whose body is one `COPY INTO` (migration
    /// `0029_pipes.sql`).
    Pipe,
    /// A SQL function (migration `0030_functions.sql`).
    Function,
}

impl Kind {
    pub fn as_str(self) -> &'static str {
        match self {
            Kind::Table => "table",
            Kind::View => "view",
            Kind::Schema => "schema",
            Kind::Stream => "stream",
            Kind::Task => "task",
            Kind::DynamicTable => "dynamic_table",
            Kind::Stage => "stage",
            Kind::Pipe => "pipe",
            Kind::Function => "function",
        }
    }

    fn parse(s: &str) -> Result<Self> {
        match s {
            "table" => Ok(Kind::Table),
            "view" => Ok(Kind::View),
            "schema" => Ok(Kind::Schema),
            "stream" => Ok(Kind::Stream),
            "task" => Ok(Kind::Task),
            "dynamic_table" => Ok(Kind::DynamicTable),
            "stage" => Ok(Kind::Stage),
            "pipe" => Ok(Kind::Pipe),
            "function" => Ok(Kind::Function),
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
    /// The role that created the object; `None` when LakeSpace did not see its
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
    Task(Box<lakespace_sql::plan::tasks::NewTask>),
    DynamicTable(Box<dynamic::Definition>),
    Stage(Box<lakespace_sql::plan::stages::NewStage>),
    Function(Box<lakespace_sql::plan::sql_functions::NewFunction>),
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

/// Where a consuming statement's claim on a stream range stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BatchState {
    /// Held by a statement; its sink write is not resolved yet.
    Claimed,
    /// The write committed (or wrote nothing) and the offset moved.
    Done,
    /// The write never committed; the offset did not move.
    Aborted,
}

impl BatchState {
    fn parse(s: &str) -> Result<Self> {
        match s {
            "CLAIMED" => Ok(Self::Claimed),
            "DONE" => Ok(Self::Done),
            "ABORTED" => Ok(Self::Aborted),
            _ => Err(unreadable()),
        }
    }
}

/// The range of a stream one consuming statement reads: the changes after
/// `start` through `end`, read at the stream's `revision`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BatchClaim {
    pub stream_id: String,
    pub revision: i64,
    pub start: Option<i64>,
    pub end: Option<i64>,
}

/// A claimed range of a stream (migration `0017_stream_batches.sql`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StreamBatch {
    pub batch_id: String,
    pub stream_id: String,
    pub stream_revision: i64,
    pub start_snapshot_id: Option<i64>,
    pub end_snapshot_id: Option<i64>,
    pub sink_table_uuid: String,
    /// The sink transaction, recorded before its commit.
    pub sink_txn_id: Option<String>,
    pub state: BatchState,
    pub claimed_by: String,
    /// The claim's lease has run out: its statement is taken to be gone.
    pub lease_expired: bool,
}

/// What [`ObjectCatalog::claim_batches`] found.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Claimed {
    /// One batch per claim, in the order of the claims.
    Batches(Vec<StreamBatch>),
    /// Another statement's batch holds one of the streams; nothing was
    /// claimed.
    Held(StreamBatch),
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

/// The object catalog over one connection, made again when the engine
/// database closes it (a restart or a reset of every connection).
pub struct ObjectCatalog {
    client: Mutex<Client>,
    /// libpq settings the connection is made again from. Never printed.
    config: String,
    /// When a reconnect may next be tried, and the wait after another
    /// failure.
    retry: std::sync::Mutex<Backoff>,
    schema: String,
}

const COLUMNS: &str = "object_id::text, database_name, schema_name, object_name, kind, \
    table_uuid::text, metadata_location, definition, columns, owner_role, comment, \
    retention_days, created_at, altered_at, revision, dropped_at, invalid_reason";

fn unreadable() -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::Internal,
        "the object catalog holds a row it cannot read",
    )
}

fn unavailable() -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::StorageUnavailable,
        "the object catalog cannot be reached",
    )
}

fn conflict() -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::CatalogConflict,
        "the object was changed concurrently",
    )
    .with_hint("run the statement again")
}

/// What `DROP DYNAMIC TABLE` reports while a refresh of the table is
/// running; the drop waits for the refresh before it surfaces.
const REFRESHING: &str = "a refresh of the dynamic table is running";

pub(crate) fn refreshing() -> LakeSpaceError {
    LakeSpaceError::new(ErrorCode::CatalogConflict, REFRESHING)
        .with_hint("run the statement again when the refresh finishes")
}

pub(crate) fn is_refreshing(e: &LakeSpaceError) -> bool {
    e.code == ErrorCode::CatalogConflict && e.message == REFRESHING
}

/// What a lost serialization race reports; run again before it surfaces.
const RACE: &str = "the object catalog was changed concurrently";

fn race() -> LakeSpaceError {
    LakeSpaceError::new(ErrorCode::CatalogConflict, RACE).with_hint("run the statement again")
}

fn is_serialization_failure(e: &LakeSpaceError) -> bool {
    e.code == ErrorCode::CatalogConflict && e.message == RACE
}

/// Maps a database error without quoting it.
fn pg(e: tokio_postgres::Error) -> LakeSpaceError {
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

fn exists(name: &ObjectName) -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::ObjectExists,
        format!("object {name} already exists"),
    )
}

fn not_found(what: &str) -> LakeSpaceError {
    LakeSpaceError::new(ErrorCode::ObjectNotFound, format!("{what} does not exist"))
}

const STREAM_COLUMNS: &str = "o.object_id::text, o.database_name, o.schema_name, \
    o.object_name, o.kind, o.table_uuid::text, o.metadata_location, o.definition, o.columns, \
    o.owner_role, o.comment, o.retention_days, o.created_at, o.altered_at, o.revision, \
    o.dropped_at, o.invalid_reason, s.source_id::text, s.source_table_uuid::text, s.mode, \
    s.initial_rows, s.offset_snapshot_id, s.revision, s.advanced_at";

const BATCH_COLUMNS: &str = "batch_id::text, stream_id::text, stream_revision, \
    start_snapshot_id, end_snapshot_id, sink_table_uuid::text, sink_txn_id, state, claimed_by, \
    lease_until < now()";

fn read_batch(row: &Row) -> Result<StreamBatch> {
    let state: String = row.try_get(7).map_err(|_| unreadable())?;
    Ok(StreamBatch {
        batch_id: row.try_get(0).map_err(|_| unreadable())?,
        stream_id: row.try_get(1).map_err(|_| unreadable())?,
        stream_revision: row.try_get(2).map_err(|_| unreadable())?,
        start_snapshot_id: row.try_get(3).map_err(|_| unreadable())?,
        end_snapshot_id: row.try_get(4).map_err(|_| unreadable())?,
        sink_table_uuid: row.try_get(5).map_err(|_| unreadable())?,
        sink_txn_id: row.try_get(6).map_err(|_| unreadable())?,
        state: BatchState::parse(&state)?,
        claimed_by: row.try_get(8).map_err(|_| unreadable())?,
        lease_expired: row.try_get(9).map_err(|_| unreadable())?,
    })
}

/// A batch that was no longer claimed when its sink transaction was to be
/// recorded.
const HELD: &str = "the stream batch is no longer claimed";

fn held() -> LakeSpaceError {
    LakeSpaceError::new(ErrorCode::CatalogConflict, HELD)
}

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
                "the object catalog schema name is not a plain identifier",
            ));
        }
        let client = Self::dial(config).await?;
        Ok(Self {
            client: Mutex::new(client),
            config: config.to_owned(),
            retry: std::sync::Mutex::new(Backoff::default()),
            schema: schema.into(),
        })
    }

    async fn dial(config: &str) -> Result<Client> {
        lakespace_iceberg_write::pg_connection::dial(config, "object catalog")
            .await
            .map_err(|_| unavailable())
    }

    /// The connection, made again first when the engine database closed it.
    /// A failed reconnect is not tried again until its backoff passes.
    pub(crate) async fn client(&self) -> Result<tokio::sync::MutexGuard<'_, Client>> {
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
        match Self::dial(&self.config).await {
            Ok(fresh) => {
                *client = fresh;
                self.retry.lock().unwrap_or_else(|e| e.into_inner()).reset();
                eprintln!(
                    "lakespace: the object catalog connection to the engine database is open again"
                );
                Ok(client)
            }
            Err(e) => {
                self.retry
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .failed(std::time::Instant::now());
                Err(e)
            }
        }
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

    fn batches(&self) -> String {
        format!("{}.engine_stream_batches", self.schema)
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
        let mut client = self.client().await?;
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
        let client = self.client().await?;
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
        let client = self.client().await?;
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
        let client = self.client().await?;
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
            return Err(LakeSpaceError::new(
                ErrorCode::Internal,
                "an object catalog scan reads 1 to 10000 objects at a time",
            ));
        }
        let client = self.client().await?;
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
        let client = self.client().await?;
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

    /// The live record of schema `schema` of `database`, if LakeSpace made it.
    pub async fn schema(&self, database: &str, schema: &str) -> Result<Option<Object>> {
        let client = self.client().await?;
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
        let client = self.client().await?;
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
        let client = self.client().await?;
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
        let client = self.client().await?;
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
        let client = self.client().await?;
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
    /// already recorded under another name, is `LAKESPACE_OBJECT_EXISTS`; a view
    /// source that is not live is `LAKESPACE_OBJECT_NOT_FOUND`.
    pub async fn create(&self, new: &NewObject) -> Result<Object> {
        self.create_with_id(new, uuid::Uuid::now_v7()).await
    }

    pub async fn create_with_id(&self, new: &NewObject, id: uuid::Uuid) -> Result<Object> {
        let names = (self.objects(), self.dependencies(), self.streams());
        let schema = self.schema.clone();
        self.serializable(|tx| {
            let schema = schema.clone();
            let names = names.clone();
            let new = new.clone();
            Box::pin(async move { insert_with_id(tx, &names, &schema, &new, id).await })
        })
        .await
    }

    /// Drops the live stream `id` at `revision` and records `new` (a
    /// stream of the same name) in one transaction: `CREATE OR REPLACE
    /// STREAM`. A stale revision is `LAKESPACE_CATALOG_CONFLICT`.
    pub async fn replace_stream(&self, id: &str, revision: i64, new: &NewObject) -> Result<Object> {
        let names = (self.objects(), self.dependencies(), self.streams());
        let schema = self.schema.clone();
        self.serializable(|tx| {
            let schema = schema.clone();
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
                insert(tx, &names, &schema, &new).await
            })
        })
        .await
    }

    /// The stream with object ID `id`, live or dropped; `None` when `id` is
    /// not a stream.
    pub async fn stream(&self, id: &str) -> Result<Option<Stream>> {
        let client = self.client().await?;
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
        let client = self.client().await?;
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
        let client = self.client().await?;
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
    /// `offset`. A stale revision is `LAKESPACE_CATALOG_CONFLICT`: the offset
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

    /// Claims one batch per claim for a consuming statement, all or none,
    /// locking the streams in ID order. A stream whose revision moved since
    /// it was read is `LAKESPACE_CATALOG_CONFLICT`; a stream another statement's
    /// batch holds is [`Claimed::Held`] with that batch.
    pub async fn claim_batches(
        &self,
        claims: &[BatchClaim],
        sink_table_uuid: &str,
        claimed_by: &str,
        lease: Duration,
    ) -> Result<Claimed> {
        let mut order: Vec<usize> = (0..claims.len()).collect();
        order.sort_by(|a, b| claims[*a].stream_id.cmp(&claims[*b].stream_id));
        let (objects, streams, batches) = (self.objects(), self.streams(), self.batches());
        let lease = lease.as_secs_f64();
        let (claims, sink_table_uuid, claimed_by) = (
            claims.to_vec(),
            sink_table_uuid.to_string(),
            claimed_by.to_string(),
        );
        self.serializable(|tx| {
            let (objects, streams, batches) = (objects.clone(), streams.clone(), batches.clone());
            let (order, claims) = (order.clone(), claims.clone());
            let (sink_table_uuid, claimed_by) = (sink_table_uuid.clone(), claimed_by.clone());
            Box::pin(async move {
                // Every stream is locked and checked before any batch is
                // inserted: a held stream returns with nothing claimed.
                for &i in &order {
                    let claim = &claims[i];
                    let current = locked_live(tx, &objects, &claim.stream_id).await?;
                    if current.kind != Kind::Stream {
                        return Err(not_found("the stream"));
                    }
                    let revision: i64 = tx
                        .query_one(
                            &format!(
                                "SELECT revision FROM {streams} WHERE stream_id = $1::text::uuid"
                            ),
                            &[&claim.stream_id],
                        )
                        .await
                        .map_err(pg)?
                        .try_get(0)
                        .map_err(|_| unreadable())?;
                    if revision != claim.revision {
                        return Err(LakeSpaceError::new(
                            ErrorCode::CatalogConflict,
                            "the stream was consumed by another statement since it was read",
                        )
                        .with_hint("run the statement again"));
                    }
                    if let Some(row) = tx
                        .query_opt(
                            &format!(
                                "SELECT {BATCH_COLUMNS} FROM {batches} \
                                 WHERE stream_id = $1::text::uuid AND state = 'CLAIMED'"
                            ),
                            &[&claim.stream_id],
                        )
                        .await
                        .map_err(pg)?
                    {
                        return Ok(Claimed::Held(read_batch(&row)?));
                    }
                }
                let mut out: Vec<Option<StreamBatch>> = vec![None; claims.len()];
                for i in order {
                    let claim = &claims[i];
                    let row = tx
                        .query_one(
                            &format!(
                                "INSERT INTO {batches} (batch_id, stream_id, stream_revision, \
                                   start_snapshot_id, end_snapshot_id, sink_table_uuid, state, \
                                   claimed_by, lease_until) \
                                 VALUES ($1::text::uuid, $2::text::uuid, $3, $4, $5, \
                                   $6::text::uuid, 'CLAIMED', $7, now() + make_interval(secs => $8)) \
                                 RETURNING {BATCH_COLUMNS}"
                            ),
                            &[
                                &uuid::Uuid::now_v7().to_string(),
                                &claim.stream_id,
                                &claim.revision,
                                &claim.start,
                                &claim.end,
                                &sink_table_uuid,
                                &claimed_by,
                                &lease,
                            ],
                        )
                        .await
                        .map_err(pg)?;
                    out[i] = Some(read_batch(&row)?);
                }
                Ok(Claimed::Batches(out.into_iter().flatten().collect()))
            })
        })
        .await
    }

    /// Records `txn_id` as the sink transaction of the claimed batches,
    /// before the sink commit. False, recording nothing, when one of them is
    /// no longer claimed without a transaction (a later statement released
    /// it after its lease ran out): the sink must then not commit.
    pub async fn record_sink_txn(&self, batch_ids: &[String], txn_id: &str) -> Result<bool> {
        let batches = self.batches();
        let n = batch_ids.len();
        let (batch_ids, txn_id) = (batch_ids.to_vec(), txn_id.to_string());
        self.serializable(|tx| {
            let batches = batches.clone();
            let (batch_ids, txn_id) = (batch_ids.clone(), txn_id.clone());
            Box::pin(async move {
                let changed = tx
                    .execute(
                        &format!(
                            "UPDATE {batches} SET sink_txn_id = $2, updated_at = now() \
                             WHERE batch_id = ANY($1::text[]::uuid[]) AND state = 'CLAIMED' \
                               AND sink_txn_id IS NULL"
                        ),
                        &[&batch_ids, &txn_id],
                    )
                    .await
                    .map_err(pg)?;
                if changed as usize != n {
                    // Dropping the transaction would keep the rows it did
                    // change; fail it so nothing is recorded.
                    return Err(held());
                }
                Ok(())
            })
        })
        .await
        .map(|()| true)
        .or_else(|e| if e.message == HELD { Ok(false) } else { Err(e) })
    }

    /// Completes the batches after their sink write committed, or wrote
    /// nothing: each stream's offset moves to its batch's end (and its
    /// revision on) and the batch is DONE, in one transaction. A batch that
    /// is already DONE is left as it is; an ABORTED one is
    /// `LAKESPACE_INTERNAL_ERROR`, since its write was taken not to have
    /// committed.
    pub async fn complete_batches(&self, batch_ids: &[String]) -> Result<()> {
        let (streams, batches) = (self.streams(), self.batches());
        let batch_ids = batch_ids.to_vec();
        self.serializable(|tx| {
            let (streams, batches) = (streams.clone(), batches.clone());
            let batch_ids = batch_ids.clone();
            Box::pin(async move {
                let rows = tx
                    .query(
                        &format!(
                            "SELECT {BATCH_COLUMNS} FROM {batches} \
                             WHERE batch_id = ANY($1::text[]::uuid[]) ORDER BY stream_id FOR UPDATE"
                        ),
                        &[&batch_ids],
                    )
                    .await
                    .map_err(pg)?;
                for row in &rows {
                    let b = read_batch(row)?;
                    match b.state {
                        BatchState::Done => continue,
                        BatchState::Aborted => {
                            return Err(LakeSpaceError::new(
                                ErrorCode::Internal,
                                "a stream batch that was released has a committed write",
                            ));
                        }
                        BatchState::Claimed => {}
                    }
                    let moved = tx
                        .execute(
                            &format!(
                                "UPDATE {streams} SET offset_snapshot_id = $3, initial_rows = false, \
                                   revision = revision + 1, advanced_at = now() \
                                 WHERE stream_id = $1::text::uuid AND revision = $2"
                            ),
                            &[&b.stream_id, &b.stream_revision, &b.end_snapshot_id],
                        )
                        .await
                        .map_err(pg)?;
                    if moved != 1 {
                        // Only a batch moves the offset, and the claim held
                        // the stream: its revision cannot have moved.
                        log::warn!(
                            "stream {} changed while batch {} held it; offset left as is",
                            b.stream_id,
                            b.batch_id
                        );
                    }
                    tx.execute(
                        &format!(
                            "UPDATE {batches} SET state = 'DONE', updated_at = now() \
                             WHERE batch_id = $1::text::uuid"
                        ),
                        &[&b.batch_id],
                    )
                    .await
                    .map_err(pg)?;
                }
                Ok(())
            })
        })
        .await
    }

    /// Releases claimed batches whose sink write never committed
    /// (ABORTED); the offsets stay. With `unrecorded`, only a batch with no
    /// sink transaction recorded is released. Returns how many it released.
    pub async fn release_batches(&self, batch_ids: &[String], unrecorded: bool) -> Result<u64> {
        let batches = self.batches();
        let batch_ids = batch_ids.to_vec();
        self.serializable(|tx| {
            let batches = batches.clone();
            let batch_ids = batch_ids.clone();
            Box::pin(async move {
                tx.execute(
                    &format!(
                        "UPDATE {batches} SET state = 'ABORTED', updated_at = now() \
                         WHERE batch_id = ANY($1::text[]::uuid[]) AND state = 'CLAIMED' \
                           AND (NOT $2 OR sink_txn_id IS NULL)"
                    ),
                    &[&batch_ids, &unrecorded],
                )
                .await
                .map_err(pg)
            })
        })
        .await
    }

    /// The batches whose sink transaction is `txn_id`.
    pub async fn batches_of_txn(&self, txn_id: &str) -> Result<Vec<StreamBatch>> {
        let client = self.client().await?;
        let rows = client
            .query(
                &format!(
                    "SELECT {BATCH_COLUMNS} FROM {} WHERE sink_txn_id = $1 ORDER BY stream_id",
                    self.batches()
                ),
                &[&txn_id],
            )
            .await
            .map_err(pg)?;
        rows.iter().map(read_batch).collect()
    }

    /// The batch `batch_id`.
    pub async fn stream_batch(&self, batch_id: &str) -> Result<Option<StreamBatch>> {
        let client = self.client().await?;
        client
            .query_opt(
                &format!(
                    "SELECT {BATCH_COLUMNS} FROM {} WHERE batch_id = $1::text::uuid",
                    self.batches()
                ),
                &[&batch_id],
            )
            .await
            .map_err(pg)?
            .map(|r| read_batch(&r))
            .transpose()
    }

    /// Applies `change` to the live object `id` at `revision`.
    pub async fn update(&self, id: &str, revision: i64, change: &Change) -> Result<Object> {
        let objects = self.objects();
        let dynamic_tables = self.dynamic_tables();
        self.serializable(|tx| {
            let objects = objects.clone();
            let dynamic_tables = dynamic_tables.clone();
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
                if current.kind == Kind::DynamicTable && let Some(role) = &change.owner_role {
                    tx.query_one(&format!("UPDATE {dynamic_tables} SET run_role=$2 WHERE object_id=$1::text::uuid RETURNING object_id"), &[&id, role])
                        .await.map_err(pg)?;
                }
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
    /// reads the old table is `LAKESPACE_DEPENDENT_OBJECTS`. Returns the dropped
    /// old record and the new one.
    pub async fn replace_table(
        &self,
        id: &str,
        revision: i64,
        metadata_location: Option<&str>,
        new: &NewObject,
    ) -> Result<(Object, Object)> {
        self.replace_table_with_id(id, revision, metadata_location, new, uuid::Uuid::now_v7())
            .await
    }

    pub async fn replace_table_with_id(
        &self,
        id: &str,
        revision: i64,
        metadata_location: Option<&str>,
        new: &NewObject,
        new_id: uuid::Uuid,
    ) -> Result<(Object, Object)> {
        let namespace = self.schema.clone();
        let objects = self.objects();
        let dependencies = self.dependencies();
        self.serializable(|tx| {
            let (objects, dependencies) = (objects.clone(), dependencies.clone());
            let id = id.to_string();
            let location = metadata_location.map(str::to_string);
            let new = new.clone();
            let namespace = namespace.clone();
            Box::pin(async move {
                let NewKind::Table { table_uuid } = &new.kind else {
                    return Err(LakeSpaceError::new(ErrorCode::Internal, "not a table"));
                };
                let current = locked_live(tx, &objects, &id).await?;
                if current.revision != revision
                    || current.kind != Kind::Table
                    || current.name != new.name
                {
                    return Err(conflict());
                }
                dynamic::reject_live_readers(tx, &namespace, &id).await?;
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
                    return Err(LakeSpaceError::new(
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
                let new_id = new_id.to_string();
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
    /// `LAKESPACE_OBJECT_NOT_FOUND`; a source that is the view or reads it,
    /// directly or not, is `LAKESPACE_DEPENDENT_OBJECTS` (a view cannot read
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
                    return Err(LakeSpaceError::new(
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
    /// While live views read it, RESTRICT is `LAKESPACE_DEPENDENT_OBJECTS`
    /// naming them and CASCADE drops them too, transitively, in the same
    /// transaction. Returns every object dropped, `id` first.
    pub async fn drop_object(
        &self,
        id: &str,
        revision: i64,
        cascade: bool,
        metadata_location: Option<&str>,
    ) -> Result<Vec<Object>> {
        let namespace = self.schema.clone();
        let objects = self.objects();
        let dependencies = self.dependencies();
        self.serializable(|tx| {
            let (objects, dependencies) = (objects.clone(), dependencies.clone());
            let id = id.to_string();
            let metadata_location = metadata_location.map(str::to_string);
            let namespace = namespace.clone();
            Box::pin(async move {
                let current = locked_live(tx, &objects, &id).await?;
                if current.revision != revision {
                    return Err(conflict());
                }
                dynamic::reject_live_readers(tx, &namespace, &id).await?;
                if current.kind == Kind::DynamicTable {
                    let dropping=format!("SELECT 1 FROM {namespace}.engine_dynamic_tables WHERE object_id=$1::text::uuid AND lifecycle='dropping'");
                    if tx.query_opt(&dropping,&[&id]).await.map_err(pg)?.is_none(){return Err(conflict());}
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
                    return Err(LakeSpaceError::new(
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
    /// the schema's record `schema_id` (at `revision`), when LakeSpace made it,
    /// in one transaction. While the schema holds a table or view that is
    /// `LAKESPACE_DEPENDENT_OBJECTS`, unless `cascade`, which also drops the
    /// views elsewhere that read them. `locations` gives each live table's
    /// last metadata file by object ID; a live table missing from it is
    /// `LAKESPACE_CATALOG_CONFLICT` (it was made meanwhile). Returns what was
    /// dropped.
    pub async fn drop_schema(
        &self,
        database: &str,
        schema: &str,
        record: Option<(&str, i64)>,
        cascade: bool,
        locations: &std::collections::HashMap<String, Option<String>>,
    ) -> Result<Vec<Object>> {
        let namespace = self.schema.clone();
        let objects = self.objects();
        let dependencies = self.dependencies();
        self.serializable(|tx| {
            let (objects, dependencies) = (objects.clone(), dependencies.clone());
            let (database, schema) = (database.to_string(), schema.to_string());
            let record = record.map(|(id, r)| (id.to_string(), r));
            let locations = locations.clone();
            let namespace = namespace.clone();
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
                    return Err(LakeSpaceError::new(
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
                    if o.kind == Kind::DynamicTable {
                        let message = format!("drop dynamic table {} before dropping its schema", o.name);
                        return Err(LakeSpaceError::new(ErrorCode::DependentObjects, message));
                    }
                    dynamic::reject_live_readers(tx, &namespace, &o.id).await?;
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
    /// given. A live object holding the name is `LAKESPACE_OBJECT_EXISTS`.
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
    schema: &str,
    new: &NewObject,
) -> Result<Object> {
    insert_with_id(tx, names, schema, new, uuid::Uuid::now_v7()).await
}

async fn insert_with_id(
    tx: &Transaction<'_>,
    names: &(String, String, String),
    schema: &str,
    new: &NewObject,
    id: uuid::Uuid,
) -> Result<Object> {
    let (objects, dependencies, streams) = names;
    let id = id.to_string();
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
        NewKind::Task(task) => match task.kind {
            TaskKind::Task => (Kind::Task, None, None, None, vec![]),
            TaskKind::Pipe => (Kind::Pipe, None, None, None, vec![]),
        },
        NewKind::DynamicTable(_) => (Kind::DynamicTable, None, None, None, vec![]),
        NewKind::Schema => (Kind::Schema, None, None, None, vec![]),
        NewKind::Stage(_) => (Kind::Stage, None, None, None, vec![]),
        NewKind::Function(_) => (Kind::Function, None, None, None, vec![]),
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
    if let NewKind::DynamicTable(definition) = &new.kind {
        dynamic::reserve_definition(tx, schema, &id, definition).await?;
    }
    if let NewKind::Task(task) = &new.kind {
        tasks::insert_definition(tx, objects, &format!("{schema}.engine_tasks"), &id, task).await?;
    }
    if let NewKind::Stage(stage) = &new.kind {
        stages::insert_definition(tx, &format!("{schema}.engine_stages"), &id, stage).await?;
    }
    if let NewKind::Function(function) = &new.kind {
        functions::insert_definition(tx, &format!("{schema}.engine_functions"), &id, function)
            .await?;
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
impl lakespace_iceberg_write::maintenance::StreamOffsets for ObjectCatalog {
    async fn stream_offsets(&self, table_uuid: &str) -> iceberg::Result<Vec<Option<i64>>> {
        ObjectCatalog::stream_offsets(self, table_uuid)
            .await
            .map_err(|e| iceberg::Error::new(iceberg::ErrorKind::Unexpected, e.message))
    }
}
