//! Streams (grammar/pipelines.md §4, NOVA-CDC-002): `CREATE | DROP | ALTER
//! STREAM`, `SHOW STREAMS`, `DESCRIBE STREAM` and reading a stream.
//!
//! - **Bound to its source.** A stream records its source table by object
//!   ID and an offset, the last snapshot it has returned. The session's
//!   [`TableDdl`](super::ddl::TableDdl) hook keeps both and reads the
//!   changes. A stream whose source was dropped, or whose history after the
//!   offset expired, is `LAKESPACE_STREAM_STALE`; it never reads a new table of
//!   the same name and is never reset silently.
//! - **Reading does not consume.** `SELECT ... FROM s` returns the change
//!   events after the offset (the source's columns, then `lakespace$action`,
//!   `lakespace$is_update`, `lakespace$row_id` and `lakespace$commit_sequence`) and leaves
//!   the offset where it was; reading again returns the same events plus
//!   newer ones. A statement that consumes a stream arrives with consuming
//!   DML.
//! - **Policy of the source.** Reading needs a grant on the stream (with no
//!   row filter or mask of its own) and on its source. Each read is a scan
//!   named as the source, so the source's row filters and masks apply to
//!   every event, the before image of a delete included.
//! - **Not in other objects.** A stream cannot be read at a point in time
//!   (`AT`, `BEFORE`) or by a view; both are `LAKESPACE_FEATURE_UNSUPPORTED`.

use std::collections::HashMap;
use std::ops::ControlFlow;
use std::sync::Arc;
use std::time::SystemTime;

use arrow::array::{
    Array, ArrayRef, BooleanArray, Int64Array, StringArray, TimestampMicrosecondArray,
};
use arrow::datatypes::{DataType, Field, Schema, TimeUnit};
use arrow::record_batch::RecordBatch;
use datafusion::common::TableReference;
use datafusion::logical_expr::LogicalPlan;
use sqlparser::ast::{
    Ident, ObjectName, ObjectNamePart, Query, TableAlias, TableFactor, Visit, VisitMut, Visitor,
    VisitorMut,
};

use crate::ast::{Alter, AlterAction, Create, CreateBody, Drop, PropertyValue, Show};
use crate::error::{ErrorCode, LakeSpaceError, Result};

use super::discovery::Within;
use super::travel::TravelPoint;
use super::{LakeSpaceSession, engine_error, policy};

/// The catalog and schema a statement's stream reads are registered in.
pub(crate) const CATALOG: &str = "lakespace$stream";
const SCHEMA: &str = "s";

/// What a stream returns.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StreamMode {
    /// Every change event: inserts and deletes, an update as both.
    All,
    /// Inserts that are not half of an update.
    AppendOnly,
}

impl StreamMode {
    pub fn as_str(self) -> &'static str {
        match self {
            StreamMode::All => "ALL",
            StreamMode::AppendOnly => "APPEND_ONLY",
        }
    }
}

/// A stream `CREATE STREAM` defines, ready to record.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewStream {
    /// The source table's full name.
    pub source: TableReference,
    pub mode: StreamMode,
    /// The first read also returns the rows of the starting snapshot.
    pub initial_rows: bool,
    /// Where the stream starts; the source's current snapshot without it.
    pub at: Option<TravelPoint>,
    /// The creating role.
    pub owner_role: Option<String>,
    pub comment: Option<String>,
}

/// A recorded stream, as reading it needs it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StreamDefinition {
    pub id: String,
    pub name: TableReference,
    /// The source's current full name; `None` once it was dropped.
    pub source: Option<TableReference>,
    pub mode: StreamMode,
    pub initial_rows: bool,
    /// The last snapshot the stream returned; `None` before the first.
    pub offset: Option<i64>,
    /// The offset's revision; a consuming statement moves the offset only
    /// from this revision.
    pub revision: i64,
}

/// The changes a stream returns now, and the snapshot they run through.
#[derive(Debug, Clone)]
pub struct StreamRows {
    pub rows: Arc<dyn datafusion::catalog::TableProvider>,
    /// The last snapshot the rows include: the stream's offset once a
    /// statement consumes them. `None` while the source has no snapshot.
    pub through: Option<i64>,
}

/// A stream a statement reads, with the range it read: the changes after
/// `stream.offset` through `through`. A consuming statement moves the
/// offset to `through` once its write commits.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConsumedStream {
    pub stream: StreamDefinition,
    pub through: Option<i64>,
}

/// A stream's state, for `SHOW STREAMS` and `DESCRIBE STREAM`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StreamStatus {
    pub name: TableReference,
    /// The source's current full name; `None` once it was dropped.
    pub source: Option<TableReference>,
    pub mode: StreamMode,
    pub initial_rows: bool,
    pub offset: Option<i64>,
    /// `ACTIVE`, `STALE` (history after the offset is gone) or
    /// `BROKEN_SOURCE` (the source was dropped or lost its change record).
    pub state: String,
    /// Why the stream is not `ACTIVE`.
    pub reason: Option<String>,
    /// The source's current snapshot.
    pub current_snapshot: Option<i64>,
    /// Source commits after the offset; `None` when they cannot be counted.
    pub pending_commits: Option<i64>,
    pub owner_role: Option<String>,
    pub created_at: Option<SystemTime>,
    pub comment: Option<String>,
}

/// `SHOW STREAMS` and `DESCRIBE STREAM` columns.
fn status_schema() -> Arc<Schema> {
    let text = |n: &str, nullable: bool| Field::new(n, DataType::Utf8, nullable);
    Arc::new(Schema::new(vec![
        text("name", false),
        text("database_name", false),
        text("schema_name", false),
        text("table_name", true),
        text("mode", false),
        Field::new("initial_rows", DataType::Boolean, false),
        text("state", false),
        Field::new("stale", DataType::Boolean, false),
        text("reason", true),
        Field::new("offset_snapshot_id", DataType::Int64, true),
        Field::new("current_snapshot_id", DataType::Int64, true),
        Field::new("pending_commits", DataType::Int64, true),
        text("owner_role", true),
        Field::new(
            "created_at",
            DataType::Timestamp(TimeUnit::Microsecond, Some("UTC".into())),
            true,
        ),
        text("comment", true),
    ]))
}

/// The properties `CREATE STREAM` gives and their defaults.
const GIVEN: &[super::discovery::Given] = &[
    ("table_name", None),
    ("mode", Some("ALL")),
    ("initial_rows", Some("false")),
    ("comment", None),
];

fn status_batch(rows: &[StreamStatus]) -> Result<RecordBatch> {
    let text = |f: &dyn Fn(&StreamStatus) -> Option<String>| -> ArrayRef {
        Arc::new(StringArray::from(rows.iter().map(f).collect::<Vec<_>>()))
    };
    let int = |f: &dyn Fn(&StreamStatus) -> Option<i64>| -> ArrayRef {
        Arc::new(Int64Array::from(rows.iter().map(f).collect::<Vec<_>>()))
    };
    let micros = |t: Option<SystemTime>| {
        t.and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
            .map(|d| d.as_micros() as i64)
    };
    let columns: Vec<ArrayRef> = vec![
        text(&|r| Some(r.name.table().to_owned())),
        text(&|r| r.name.catalog().map(str::to_owned)),
        text(&|r| r.name.schema().map(str::to_owned)),
        text(&|r| r.source.as_ref().map(|s| s.to_string())),
        text(&|r| Some(r.mode.as_str().to_owned())),
        Arc::new(BooleanArray::from(
            rows.iter().map(|r| r.initial_rows).collect::<Vec<_>>(),
        )),
        text(&|r| Some(r.state.clone())),
        Arc::new(BooleanArray::from(
            rows.iter().map(|r| r.state != "ACTIVE").collect::<Vec<_>>(),
        )),
        text(&|r| r.reason.clone()),
        int(&|r| r.offset),
        int(&|r| r.current_snapshot),
        int(&|r| r.pending_commits),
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
    RecordBatch::try_new(status_schema(), columns).map_err(|e| engine_error(e.into()))
}

fn unsupported(what: &str) -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::FeatureUnsupported,
        format!("{what} is not served yet"),
    )
}

fn no_ddl(name: &TableReference) -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::FeatureUnsupported,
        format!("the database of stream {name} does not take DDL"),
    )
}

/// Drops the statement's stream tables: they never outlive its planning.
pub(crate) fn clear(ctx: &datafusion::prelude::SessionContext) {
    if let Some(schema) = ctx.catalog(CATALOG).and_then(|c| c.schema(SCHEMA)) {
        for name in schema.table_names() {
            let _ = schema.deregister_table(&name);
        }
    }
}

/// The name a statement's `n`th stream read is registered under.
fn scratch_name(n: usize) -> ObjectName {
    ObjectName(
        [CATALOG, SCHEMA, &format!("t{n}")]
            .into_iter()
            .map(|p| ObjectNamePart::Identifier(Ident::with_quote('"', p)))
            .collect(),
    )
}

/// The plain table names a query reads, as written, with whether each is
/// read at a point in time.
fn read_names(query: &Query) -> Vec<(ObjectName, bool)> {
    struct Names(Vec<(ObjectName, bool)>);
    impl Visitor for Names {
        type Break = ();
        fn pre_visit_table_factor(&mut self, t: &TableFactor) -> ControlFlow<()> {
            if let TableFactor::Table {
                name,
                args: None,
                version,
                ..
            } = t
            {
                self.0.push((name.clone(), version.is_some()));
            }
            ControlFlow::Continue(())
        }
    }
    let mut n = Names(vec![]);
    let _ = query.visit(&mut n);
    n.0
}

/// The direct relation of a single-source SELECT. Nested relation reads require
/// their own authorization and consumption tracking.
pub(super) fn direct_source(query: &Query) -> Option<&ObjectName> {
    use sqlparser::ast::SetExpr;
    let SetExpr::Select(select) = query.body.as_ref() else {
        return None;
    };
    let [from] = select.from.as_slice() else {
        return None;
    };
    let TableFactor::Table {
        name,
        args: None,
        version: None,
        ..
    } = &from.relation
    else {
        return None;
    };
    struct SingleQuery(bool);
    impl Visitor for SingleQuery {
        type Break = ();
        fn pre_visit_query(&mut self, _: &Query) -> ControlFlow<()> {
            if std::mem::replace(&mut self.0, true) {
                ControlFlow::Break(())
            } else {
                ControlFlow::Continue(())
            }
        }
    }
    if query.with.is_some()
        || !from.joins.is_empty()
        || query.visit(&mut SingleQuery(false)).is_break()
    {
        return None;
    }
    Some(name)
}

/// Points each read of a stream in `renames` (by the name as written) at
/// its per-statement table. A read without an alias gets the stream's own
/// name as one, so the query's column qualifiers still resolve.
fn rename_reads(query: &mut Query, renames: &HashMap<String, ObjectName>) {
    struct Rename<'a> {
        ctes: std::collections::HashSet<String>,
        renames: &'a HashMap<String, ObjectName>,
    }
    impl VisitorMut for Rename<'_> {
        type Break = ();
        fn pre_visit_table_factor(&mut self, t: &mut TableFactor) -> ControlFlow<()> {
            let TableFactor::Table {
                name,
                alias,
                args: None,
                ..
            } = t
            else {
                return ControlFlow::Continue(());
            };
            if super::views::is_cte(name, &self.ctes) {
                return ControlFlow::Continue(());
            }
            let Some(to) = self.renames.get(&name.to_string()) else {
                return ControlFlow::Continue(());
            };
            if alias.is_none()
                && let Some(ObjectNamePart::Identifier(last)) = name.0.last()
            {
                *alias = Some(TableAlias {
                    explicit: true,
                    at: None,
                    name: last.clone(),
                    columns: vec![],
                });
            }
            *name = to.clone();
            ControlFlow::Continue(())
        }
    }
    let mut r = Rename {
        ctes: super::views::cte_names(query),
        renames,
    };
    let _ = query.visit(&mut r);
}

impl LakeSpaceSession {
    fn active_role(&self) -> Result<&str> {
        self.role.as_deref().ok_or_else(|| {
            LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                "the session has no active role",
            )
            .with_hint("USE ROLE <role> first")
        })
    }

    /// The role may read the stream itself: a grant without a row filter or
    /// masks (those belong on the source).
    pub(super) async fn check_stream_grant(&self, stream: &TableReference) -> Result<()> {
        let Some(provider) = &self.policy else {
            return Ok(());
        };
        let p = policy::read_policy(provider.as_ref(), stream, self.active_role()?).await?;
        if !p.is_empty() {
            return Err(unsupported("a row filter or mask on a stream")
                .with_hint("put the policy on the stream's source table"));
        }
        Ok(())
    }

    /// Replaces each stream `query` reads with a per-statement table of its
    /// changes; returns each one's source, in registration order, for
    /// [`restore_stream_scans`](Self::restore_stream_scans), and the range
    /// read of each stream. A stream named twice (under two spellings) is
    /// read once.
    pub(crate) async fn lower_streams(
        &self,
        query: &mut Query,
    ) -> Result<(Vec<TableReference>, Vec<ConsumedStream>)> {
        let Some(hook) = self.table_ddl.clone() else {
            return Ok((vec![], vec![]));
        };
        let mut renamed: HashMap<String, ObjectName> = HashMap::new();
        let mut sources = vec![];
        let mut read: Vec<ConsumedStream> = vec![];
        let mut ctes = None;
        for (written, at_point) in read_names(query) {
            if renamed.contains_key(&written.to_string()) {
                if at_point {
                    return Err(unsupported("reading a stream at a point in time"));
                }
                continue;
            }
            // A CTE of the same name is not a stream.
            let ctes = ctes.get_or_insert_with(|| super::views::cte_names(query));
            if super::views::is_cte(&written, ctes) {
                continue;
            }
            let Ok(reference) = self.full_name(&written) else {
                continue;
            };
            let Some(stream) = hook.stream(&reference).await? else {
                continue;
            };
            if at_point {
                return Err(unsupported("reading a stream at a point in time"));
            }
            self.check_stream_grant(&reference).await?;
            let Some(source) = stream.source.clone() else {
                return Err(LakeSpaceError::new(
                    ErrorCode::StreamStale,
                    format!("stream {reference} is stale: its source table was dropped"),
                )
                .with_hint("UNDROP the source table, or create the stream again"));
            };
            if let Some(n) = read.iter().position(|r| r.stream.id == stream.id) {
                renamed.insert(written.to_string(), scratch_name(n));
                continue;
            }
            let rows = hook.stream_rows(&stream).await?;
            let n = sources.len();
            super::travel::scratch_schema(&self.ctx, CATALOG, SCHEMA)
                .register_table(format!("t{n}"), rows.rows)
                .map_err(engine_error)?;
            renamed.insert(written.to_string(), scratch_name(n));
            sources.push(source);
            read.push(ConsumedStream {
                stream,
                through: rows.through,
            });
        }
        if !renamed.is_empty() {
            rename_reads(query, &renamed);
        }
        Ok((sources, read))
    }

    /// Names each stream scan as its source, so the source's policy
    /// applies.
    pub(crate) fn restore_stream_scans(
        &self,
        planned: Result<LogicalPlan>,
        sources: &[TableReference],
    ) -> Result<LogicalPlan> {
        if sources.is_empty() {
            return planned;
        }
        super::travel::rename_scans(planned?, CATALOG, 't', sources)
    }

    /// `CREATE [OR REPLACE] STREAM [IF NOT EXISTS] s ON TABLE t [AT (...)]`.
    pub(crate) async fn create_stream(
        &self,
        c: &Create,
        params: &super::params::Parameters,
    ) -> Result<()> {
        let CreateBody::Stream {
            on_table,
            at,
            properties,
        } = &c.body
        else {
            return Err(LakeSpaceError::new(ErrorCode::Internal, "not a stream"));
        };
        if c.or_replace && c.if_not_exists {
            return Err(LakeSpaceError::new(
                ErrorCode::PropertyConflict,
                "OR REPLACE and IF NOT EXISTS cannot be combined",
            ));
        }
        let reference = self.full_name(&c.name)?;
        self.authorize(
            policy::Privilege::Create,
            &policy::Securable::Schema {
                database: reference.catalog().unwrap_or_default().to_owned(),
                schema: reference.schema().unwrap_or_default().to_owned(),
            },
        )
        .await?;
        let hook = self.table_ddl.clone().ok_or_else(|| no_ddl(&reference))?;
        let source = self.full_name(on_table)?;
        if source.catalog() != reference.catalog() {
            return Err(unsupported("a stream on a table of another database"));
        }
        // The creating role must be able to read the source.
        if let Some(provider) = &self.policy {
            let role = self.active_role()?;
            if let Err(refused) = policy::read_policy(provider.as_ref(), &source, role).await {
                // A row filter or mask is bound to the columns the source was
                // last read with, and a table created in this session may not
                // have been read yet. Opening it lets the policy bind; a source
                // that cannot be opened keeps the refusal, so a missing table
                // and an ungranted one answer alike.
                if refused.code != ErrorCode::PermissionDenied
                    || self.table_of(&source).await.is_err()
                {
                    return Err(refused);
                }
                policy::read_policy(provider.as_ref(), &source, role).await?;
            }
        }
        let replace = c.or_replace && hook.stream(&reference).await?.is_some();
        if replace {
            self.authorize(
                policy::Privilege::Ownership,
                &policy::Securable::Table(reference.clone()),
            )
            .await?;
        }
        let mut new = NewStream {
            source,
            mode: StreamMode::All,
            initial_rows: false,
            at: None,
            owner_role: self.role.clone(),
            comment: None,
        };
        for p in properties {
            match (p.key.as_str(), &p.value) {
                ("COMMENT", PropertyValue::String(s)) => new.comment = Some(s.clone()),
                ("INITIAL_ROWS", PropertyValue::Boolean(b)) => new.initial_rows = *b,
                ("MODE", PropertyValue::Name(n)) => {
                    new.mode = match n.to_string().to_uppercase().as_str() {
                        "APPEND_ONLY" => StreamMode::AppendOnly,
                        _ => StreamMode::All,
                    }
                }
                (key, _) => return Err(unsupported(&format!("the stream property {key}"))),
            }
        }
        if let Some(point) = at {
            new.at = Some(self.travel_point(point, params).await?);
        }
        match hook.create_stream(&reference, &new, replace).await {
            Err(e) if e.code == ErrorCode::ObjectExists && c.if_not_exists => {
                self.leave_notice(format!(
                    "stream {reference} already exists; nothing was created"
                ));
                Ok(())
            }
            other => other,
        }
    }

    /// `DROP STREAM [IF EXISTS] s`.
    pub(crate) async fn drop_stream(&self, d: &Drop) -> Result<()> {
        let reference = self.full_name(&d.name)?;
        let exists = async {
            Ok(match &self.table_ddl {
                Some(hook) => hook.stream(&reference).await?.is_some(),
                None => false,
            })
        };
        if !self
            .authorize_drop(
                policy::Privilege::Drop,
                &policy::Securable::Table(reference.clone()),
                d.if_exists,
                exists,
            )
            .await?
        {
            self.leave_notice(format!(
                "stream {reference} does not exist; nothing was dropped"
            ));
            return Ok(());
        }
        let hook = self.table_ddl.clone().ok_or_else(|| no_ddl(&reference))?;
        match hook.drop_stream(&reference).await {
            Err(e) if e.code == ErrorCode::ObjectNotFound && d.if_exists => {
                self.leave_notice(format!(
                    "stream {reference} does not exist; nothing was dropped"
                ));
                Ok(())
            }
            other => other,
        }
    }

    /// `ALTER STREAM [IF EXISTS] s SET | UNSET COMMENT`. `MODE` is fixed at
    /// `CREATE`, which the parser enforces.
    pub(crate) async fn alter_stream(&self, a: &Alter) -> Result<()> {
        let reference = self.full_name(&a.name)?;
        self.authorize(
            policy::Privilege::Alter,
            &policy::Securable::Table(reference.clone()),
        )
        .await?;
        let comment = match &a.action {
            AlterAction::Set(props) => match props.as_slice() {
                [p] if p.key == "COMMENT" => match &p.value {
                    PropertyValue::String(s) => Some(s.clone()),
                    PropertyValue::Null => None,
                    _ => return Err(unsupported("this COMMENT value")),
                },
                _ => {
                    return Err(unsupported(
                        "ALTER STREAM SET of a property other than COMMENT",
                    ));
                }
            },
            AlterAction::Unset(keys) if keys.iter().all(|k| k == "COMMENT") => None,
            _ => return Err(unsupported("this ALTER STREAM action")),
        };
        let hook = self.table_ddl.clone().ok_or_else(|| no_ddl(&reference))?;
        match hook.comment_stream(&reference, comment).await {
            Err(e) if e.code == ErrorCode::ObjectNotFound && a.if_exists => {
                self.leave_notice(format!(
                    "stream {reference} does not exist; nothing was altered"
                ));
                Ok(())
            }
            other => other,
        }
    }

    /// The streams of `within` the role holds a grant on.
    async fn visible_streams(&self, within: &Within) -> Result<Vec<StreamStatus>> {
        let Some(hook) = &self.table_ddl else {
            return Ok(vec![]);
        };
        let databases: Vec<String> = match within {
            Within::Account => {
                let mut d = self.ctx.catalog_names();
                d.retain(|d| !d.starts_with("lakespace$"));
                d.sort();
                d
            }
            Within::Database(d) | Within::Schema(d, _) | Within::Table(d, _, _) => vec![d.clone()],
        };
        let mut out = vec![];
        for database in databases {
            for s in hook.stream_status(&database, None).await? {
                if let Within::Schema(_, schema) = within
                    && s.name.schema() != Some(schema.as_str())
                {
                    continue;
                }
                match self.check_stream_grant(&s.name).await {
                    Ok(()) => out.push(s),
                    Err(e) if e.code == ErrorCode::PermissionDenied => {}
                    Err(e) => return Err(e),
                }
            }
        }
        Ok(out)
    }

    /// `SHOW STREAMS [LIKE '...'] [IN ACCOUNT | DATABASE d | SCHEMA s]`.
    pub(crate) async fn show_streams(&self, show: &Show) -> Result<RecordBatch> {
        let listed = self.list_streams(show).await?;
        super::discovery::limited(listed, show.limit, self.show_limit)
    }

    /// The rows of `SHOW STREAMS`, before `LIMIT` and the server limit; also
    /// `information_schema.streams`.
    pub(crate) async fn list_streams(&self, show: &Show) -> Result<RecordBatch> {
        let (database, schema) = self.current();
        let within = super::discovery::object_scope(show, (&database, &schema))?;
        let mut rows = self.visible_streams(&within).await?;
        if let Some(pattern) = &show.like {
            let names = StringArray::from(
                rows.iter()
                    .map(|r| r.name.table().to_owned())
                    .collect::<Vec<_>>(),
            );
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
        status_batch(&rows)
    }

    /// `DESCRIBE STREAM s`: the properties of its `SHOW STREAMS` row.
    pub(crate) async fn describe_stream(&self, name: &ObjectName) -> Result<RecordBatch> {
        let reference = self.full_name(name)?;
        let not_found = || {
            LakeSpaceError::new(
                ErrorCode::ObjectNotFound,
                format!("stream {reference} does not exist"),
            )
        };
        let hook = self.table_ddl.clone().ok_or_else(not_found)?;
        // A role without a grant learns nothing about whether it exists.
        self.check_stream_grant(&reference).await?;
        let database = reference.catalog().unwrap_or_default().to_owned();
        let rows = hook.stream_status(&database, Some(&reference)).await?;
        if rows.is_empty() {
            return Err(not_found());
        }
        super::discovery::properties(&status_batch(&rows)?, GIVEN)
    }
}
