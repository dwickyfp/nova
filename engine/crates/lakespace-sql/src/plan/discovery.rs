//! Discovery: the `information_schema` views, `SHOW <kinds>` and `DESCRIBE`
//! (grammar/ddl.md §7, NSQL-SHOW-001..005).
//!
//! Every row comes from [`LakeSpaceSession::readable_tables`], so discovery shows
//! what the active role may read and nothing more: a table the role has no
//! grant on is absent, and a column shows the type and nullability a read
//! returns under the role's policy. A database or schema appears only when
//! it holds such a table.
//!
//! - `<db>.information_schema.<view>` (or `information_schema.<view>` in the
//!   current database) is lowered to a per-statement table
//!   `"lakespace$info"."s"."i<N>"` holding the view's rows for that database.
//!   After planning, the scan gets the written name back. The role's policy
//!   does not apply to it, because its rows are already the role's.
//! - `SHOW <kinds>` returns the rows and columns of the matching view, cut
//!   by `IN`, `LIKE` (case-insensitive) and `LIMIT`. The server limit caps
//!   every result; a result it cuts carries [`WARNING`] in its schema
//!   metadata.
//! - `DESCRIBE TABLE | VIEW t` returns one row per column, as the `columns`
//!   view does for `t`; a table the role may not read is
//!   `LAKESPACE_PERMISSION_DENIED`, as a `SELECT` of it is.
//! - `information_schema.streams`, `.tasks` and `.dynamic_tables` hold the
//!   rows `SHOW STREAMS | TASKS | DYNAMIC TABLES IN DATABASE <db>` returns
//!   ([`ObjectView`]); the session lists them before planning.
//! - `DESCRIBE <kind>` of any other kind returns one row per property of the
//!   object's `SHOW` row ([`properties`]).
//!
//! `owner_role`, `created_at` and `comment` of a table come from the LakeSpace
//! object catalog ([`ListedTable`]); they are `NULL` for a table it has no
//! record of, and for databases and schemas until it records those. `SHOW
//! DATABASES` returns an internal database's creating role as its
//! `owner_role` ([`super::internal::InternalDatabases::owner`]). A column's
//! `comment` is its documentation in the table format.

use std::ops::ControlFlow;
use std::sync::Arc;

use arrow::array::{
    Array, ArrayRef, BooleanArray, Int64Array, RecordBatch, StringArray, TimestampMicrosecondArray,
};
use arrow::datatypes::{DataType, Field, Schema, SchemaRef, TimeUnit};
use async_trait::async_trait;
use datafusion::catalog::{Session, TableProvider};
use datafusion::common::TableReference;
use datafusion::datasource::MemTable;
use datafusion::logical_expr::{Expr, TableType};
use datafusion::physical_plan::ExecutionPlan;
use sqlparser::ast::{
    Ident, ObjectName, ObjectNamePart, Query, TableAlias, TableFactor, VisitMut, VisitorMut,
};

use crate::ast::{Scope, Show};
use crate::error::{ErrorCode, LakeSpaceError, Result};

use super::ListedTable;

/// The catalog and schema per-statement `information_schema` tables live in.
pub(crate) const CATALOG: &str = "lakespace$info";
const SCHEMA: &str = "s";
/// The schema name a query writes.
const INFORMATION_SCHEMA: &str = "information_schema";

/// Schema metadata key of a result's warning, for example a truncation.
pub const WARNING: &str = "lakespace.warning";

/// The rows `SHOW` returns when it has no `LIMIT`, and at most otherwise.
pub const SERVER_LIMIT: usize = 10_000;

/// The views of `information_schema`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum View {
    Databases,
    Schemata,
    Tables,
    Views,
    Columns,
}

impl View {
    const ALL: [View; 5] = [
        View::Databases,
        View::Schemata,
        View::Tables,
        View::Views,
        View::Columns,
    ];

    fn name(self) -> &'static str {
        match self {
            View::Databases => "databases",
            View::Schemata => "schemata",
            View::Tables => "tables",
            View::Views => "views",
            View::Columns => "columns",
        }
    }

    fn named(name: &str) -> Option<View> {
        View::ALL.into_iter().find(|v| v.name() == name)
    }

    /// The view `SHOW <kind>` returns.
    fn of_show(kind: &[&str]) -> Option<View> {
        Some(match kind {
            ["DATABASES"] => View::Databases,
            ["SCHEMAS"] => View::Schemata,
            ["TABLES"] => View::Tables,
            ["VIEWS"] => View::Views,
            ["COLUMNS"] => View::Columns,
            _ => return None,
        })
    }

    /// The view's columns: `name`, the names of its container, the common
    /// columns, then its own.
    fn schema(self) -> SchemaRef {
        let text = |n: &str, null: bool| Field::new(n, DataType::Utf8, null);
        let mut fields = vec![text("name", false)];
        match self {
            View::Databases => {}
            View::Schemata => fields.push(text("database_name", false)),
            View::Tables | View::Views | View::Columns => {
                fields.push(text("database_name", false));
                fields.push(text("schema_name", false));
            }
        }
        if self == View::Columns {
            fields.extend([
                text("table_name", false),
                Field::new("ordinal_position", DataType::Int64, false),
                text("data_type", false),
                Field::new("is_nullable", DataType::Boolean, false),
                text("comment", true),
            ]);
        } else {
            fields.extend([
                text("owner_role", true),
                Field::new(
                    "created_at",
                    DataType::Timestamp(TimeUnit::Microsecond, Some("UTC".into())),
                    true,
                ),
                text("comment", true),
            ]);
        }
        Arc::new(Schema::new(fields))
    }
}

/// One row of a view, before it is cut by scope.
struct Row {
    database: String,
    schema: Option<String>,
    table: Option<String>,
    /// `name`, then the view's own text columns after the container names.
    name: String,
    column: Option<ColumnRow>,
    owner_role: Option<String>,
    created_at: Option<i64>,
    comment: Option<String>,
}

struct ColumnRow {
    ordinal: i64,
    data_type: String,
    nullable: bool,
}

/// Microseconds since the epoch, as `created_at` holds them.
fn micros(t: std::time::SystemTime) -> Option<i64> {
    let d = t.duration_since(std::time::UNIX_EPOCH).ok()?;
    i64::try_from(d.as_micros()).ok()
}

/// A column's documentation, as the table format keeps it.
fn doc(f: &Field) -> Option<String> {
    f.metadata().get("doc").cloned()
}

/// The rows of `view` over the role's readable tables, in name order.
fn rows(view: View, tables: &[ListedTable]) -> Vec<Row> {
    let mut out: Vec<Row> = vec![];
    for t in tables {
        let row = |name: String, schema: Option<&str>, table: Option<&str>| Row {
            database: t.database.clone(),
            schema: schema.map(str::to_owned),
            table: table.map(str::to_owned),
            name,
            column: None,
            owner_role: None,
            created_at: None,
            comment: None,
        };
        match view {
            View::Databases => {
                if out.last().map(|r| &r.name) != Some(&t.database) {
                    out.push(row(t.database.clone(), None, None));
                }
            }
            View::Schemata => {
                let last = out.last().map(|r| (&r.database, &r.name));
                if last != Some((&t.database, &t.schema)) {
                    let s = t.schema_record.as_ref();
                    out.push(Row {
                        owner_role: s.and_then(|s| s.owner_role.clone()),
                        created_at: s.and_then(|s| s.created_at).and_then(micros),
                        comment: s.and_then(|s| s.comment.clone()),
                        ..row(t.schema.clone(), None, None)
                    });
                }
            }
            View::Tables if t.table_type == "TABLE" => {
                out.push(Row {
                    owner_role: t.owner_role.clone(),
                    created_at: t.created_at.and_then(micros),
                    comment: t.comment.clone(),
                    ..row(t.name.clone(), Some(&t.schema), None)
                });
            }
            View::Views if t.table_type == "VIEW" => {
                out.push(Row {
                    owner_role: t.owner_role.clone(),
                    created_at: t.created_at.and_then(micros),
                    comment: t.comment.clone(),
                    ..row(t.name.clone(), Some(&t.schema), None)
                });
            }
            View::Columns => {
                for (i, f) in t.columns.fields().iter().enumerate() {
                    let mut r = row(f.name().clone(), Some(&t.schema), Some(&t.name));
                    r.column = Some(ColumnRow {
                        ordinal: i as i64 + 1,
                        data_type: super::types::type_name(f),
                        nullable: f.is_nullable(),
                    });
                    r.comment = doc(f);
                    out.push(r);
                }
            }
            View::Tables | View::Views => {}
        }
    }
    // The schemata of a database are listed once each, whatever their order
    // among the database's tables.
    if view == View::Schemata {
        out.sort_by(|a, b| (&a.database, &a.name).cmp(&(&b.database, &b.name)));
        out.dedup_by(|a, b| a.database == b.database && a.name == b.name);
    }
    out
}

/// The rows as a batch of `view`.
fn batch(view: View, rows: &[Row]) -> Result<RecordBatch> {
    let schema = view.schema();
    let text = |f: &dyn Fn(&Row) -> Option<String>| -> ArrayRef {
        Arc::new(StringArray::from(rows.iter().map(f).collect::<Vec<_>>()))
    };
    let mut columns: Vec<ArrayRef> = vec![text(&|r| Some(r.name.clone()))];
    match view {
        View::Databases => {}
        View::Schemata => columns.push(text(&|r| Some(r.database.clone()))),
        View::Tables | View::Views => {
            columns.push(text(&|r| Some(r.database.clone())));
            columns.push(text(&|r| r.schema.clone()));
        }
        View::Columns => {
            columns.push(text(&|r| Some(r.database.clone())));
            columns.push(text(&|r| r.schema.clone()));
            columns.push(text(&|r| r.table.clone()));
            let col = |r: &Row| r.column.as_ref().map(|c| (c.ordinal, c.nullable));
            columns.push(Arc::new(Int64Array::from(
                rows.iter()
                    .map(|r| col(r).map_or(0, |c| c.0))
                    .collect::<Vec<_>>(),
            )));
            columns.push(text(&|r| r.column.as_ref().map(|c| c.data_type.clone())));
            columns.push(Arc::new(BooleanArray::from(
                rows.iter()
                    .map(|r| col(r).is_some_and(|c| c.1))
                    .collect::<Vec<_>>(),
            )));
        }
    }
    if view != View::Columns {
        columns.push(text(&|r| r.owner_role.clone()));
        columns.push(Arc::new(
            TimestampMicrosecondArray::from(rows.iter().map(|r| r.created_at).collect::<Vec<_>>())
                .with_timezone("UTC"),
        ));
    }
    columns.push(text(&|r| r.comment.clone()));
    RecordBatch::try_new(schema, columns).map_err(|e| super::engine_error(e.into()))
}

/// The `information_schema` views of objects the session lists through its
/// hook, with the rows of `SHOW <kind> IN DATABASE <db>`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ObjectView {
    Streams,
    Tasks,
    DynamicTables,
    TaskRuns,
    Loads,
}

impl ObjectView {
    const ALL: [ObjectView; 5] = [
        ObjectView::Streams,
        ObjectView::Tasks,
        ObjectView::DynamicTables,
        ObjectView::TaskRuns,
        ObjectView::Loads,
    ];

    fn name(self) -> &'static str {
        match self {
            ObjectView::Streams => "streams",
            ObjectView::Tasks => "tasks",
            ObjectView::DynamicTables => "dynamic_tables",
            ObjectView::TaskRuns => "task_runs",
            ObjectView::Loads => "loads",
        }
    }

    /// The `SHOW` whose rows the view holds for `database`: no `LIKE`, no
    /// `LIMIT`.
    pub(crate) fn show(self, database: &str) -> Show {
        Show {
            kind: match self {
                ObjectView::Streams => vec!["STREAMS"],
                ObjectView::Tasks => vec!["TASKS"],
                ObjectView::DynamicTables => vec!["DYNAMIC", "TABLES"],
                ObjectView::TaskRuns => vec!["TASK", "RUNS"],
                ObjectView::Loads => vec!["LOADS"],
            },
            like: None,
            scope: Some(Scope::Database(ObjectName(vec![
                ObjectNamePart::Identifier(Ident::with_quote('"', database)),
            ]))),
            limit: None,
        }
    }
}

/// What an `information_schema` view holds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum InfoView {
    /// Rows built from the role's readable tables.
    Tables(View),
    /// Rows the session lists through its hook.
    Objects(ObjectView),
}

/// The rows of a view inside one scope, as `SHOW ... IN` cuts them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Within {
    Account,
    Database(String),
    Schema(String, String),
    Table(String, String, String),
}

impl Within {
    fn holds(&self, r: &Row) -> bool {
        match self {
            Within::Account => true,
            Within::Database(d) => &r.database == d,
            Within::Schema(d, s) => &r.database == d && r.schema.as_ref() == Some(s),
            Within::Table(d, s, t) => {
                &r.database == d && r.schema.as_ref() == Some(s) && r.table.as_ref() == Some(t)
            }
        }
    }
}

/// An `information_schema` view, read by one statement. Its rows are
/// already the active role's, so no table policy applies to it.
#[derive(Debug)]
pub(crate) struct Information(MemTable);

impl Information {
    /// Whether a provider is one of these.
    pub(crate) fn is(provider: &dyn TableProvider) -> bool {
        (provider as &dyn std::any::Any).is::<Information>()
    }
}

#[async_trait]
impl TableProvider for Information {
    fn schema(&self) -> SchemaRef {
        self.0.schema()
    }

    fn table_type(&self) -> TableType {
        TableType::View
    }

    async fn scan(
        &self,
        state: &dyn Session,
        projection: Option<&[usize]>,
        filters: &[Expr],
        limit: Option<usize>,
    ) -> datafusion::error::Result<Arc<dyn ExecutionPlan>> {
        self.0.scan(state, projection, filters, limit).await
    }
}

/// One `information_schema` view a statement reads.
pub(crate) struct InfoRef {
    /// The name the query wrote, resolved: `<db>.information_schema.<view>`.
    pub name: TableReference,
    pub database: String,
    pub view: InfoView,
}

struct Lower<'a> {
    database: &'a str,
    found: Vec<InfoRef>,
    error: Option<LakeSpaceError>,
}

fn word(p: &ObjectNamePart) -> Option<String> {
    match p {
        ObjectNamePart::Identifier(Ident {
            value,
            quote_style: None,
            ..
        }) => Some(value.to_lowercase()),
        ObjectNamePart::Identifier(id) => Some(id.value.clone()),
        _ => None,
    }
}

impl VisitorMut for Lower<'_> {
    type Break = ();

    fn post_visit_table_factor(&mut self, t: &mut TableFactor) -> ControlFlow<()> {
        let TableFactor::Table {
            name, alias, args, ..
        } = t
        else {
            return ControlFlow::Continue(());
        };
        if args.is_some() {
            return ControlFlow::Continue(());
        }
        let parts: Option<Vec<String>> = name.0.iter().map(word).collect();
        let (database, view) = match parts.as_deref() {
            Some([s, v]) if s == INFORMATION_SCHEMA => (self.database.to_owned(), v.clone()),
            Some([d, s, v]) if s == INFORMATION_SCHEMA => (d.clone(), v.clone()),
            _ => return ControlFlow::Continue(()),
        };
        let known = match View::named(&view) {
            Some(v) => InfoView::Tables(v),
            None => match ObjectView::ALL.into_iter().find(|v| v.name() == view) {
                Some(v) => InfoView::Objects(v),
                None => {
                    self.error = Some(
                        LakeSpaceError::new(
                            ErrorCode::ObjectNotFound,
                            format!("information_schema has no view {view}"),
                        )
                        .with_hint(
                            "its views are databases, schemata, tables, views, columns, \
                             streams, tasks and dynamic_tables",
                        ),
                    );
                    return ControlFlow::Break(());
                }
            },
        };
        if alias.is_none() {
            *alias = Some(TableAlias {
                explicit: true,
                at: None,
                name: Ident::new(view.clone()),
                columns: vec![],
            });
        }
        let n = self.found.len();
        *name = ObjectName(
            [CATALOG, SCHEMA, &format!("i{n}")]
                .into_iter()
                .map(|p| ObjectNamePart::Identifier(Ident::with_quote('"', p)))
                .collect(),
        );
        self.found.push(InfoRef {
            name: TableReference::full(database.as_str(), INFORMATION_SCHEMA, view.as_str()),
            database,
            view: known,
        });
        ControlFlow::Continue(())
    }
}

/// Replaces each `information_schema` view `query` reads; returns them in
/// order. `database` is the current database.
pub(crate) fn lower(query: &mut Query, database: &str) -> Result<Vec<InfoRef>> {
    let mut l = Lower {
        database,
        found: vec![],
        error: None,
    };
    let _ = query.visit(&mut l);
    match l.error {
        Some(e) => Err(e),
        None => Ok(l.found),
    }
}

/// Registers the statement's views as `i<N>` of the per-statement schema.
/// `listed` holds, per view of `found`, the rows the session listed for an
/// [`InfoView::Objects`] view.
/// Adds to the schemata `rows` the recorded `schemas` inside `within` they
/// lack: a schema the role owns or uses is listed while it holds no table
/// the role reads, by `SHOW SCHEMAS` and `information_schema.schemata`
/// alike (NSQL-SHOW-001).
fn add_schemas(rows: &mut Vec<Row>, within: &Within, schemas: &[(String, super::ddl::ObjectInfo)]) {
    for (database, schema) in schemas {
        let row = Row {
            database: database.clone(),
            schema: None,
            table: None,
            name: schema.name.clone(),
            column: None,
            owner_role: schema.owner_role.clone(),
            created_at: schema.created_at.and_then(micros),
            comment: schema.comment.clone(),
        };
        if within.holds(&row)
            && !rows
                .iter()
                .any(|r| r.database == row.database && r.name == row.name)
        {
            rows.push(row);
        }
    }
    rows.sort_by(|a, b| (&a.database, &a.name).cmp(&(&b.database, &b.name)));
}

/// Sets the `owner_role` of database rows to the role that created each
/// internal database (`owners`), where the row names none.
fn add_database_owners(rows: &mut [Row], owners: &[(String, String)]) {
    for row in rows {
        if row.owner_role.is_none() {
            row.owner_role = owners
                .iter()
                .find(|(database, _)| database == &row.name)
                .map(|(_, owner)| owner.clone());
        }
    }
}

/// Registers the statement's `information_schema` views. `schemas` are the
/// recorded schemas the role owns or uses, by database, and `owners` the
/// creating role of each internal database (see [`show`]).
pub(crate) fn register(
    ctx: &datafusion::prelude::SessionContext,
    found: &[InfoRef],
    tables: &[ListedTable],
    listed: Vec<Option<RecordBatch>>,
    schemas: &[(String, super::ddl::ObjectInfo)],
    owners: &[(String, String)],
) -> Result<()> {
    let schema = super::travel::scratch_schema(ctx, CATALOG, SCHEMA);
    for (n, (info, listed)) in found.iter().zip(listed).enumerate() {
        let batch = match (info.view, listed) {
            (InfoView::Tables(view), _) => {
                let within = Within::Database(info.database.clone());
                let mut rows: Vec<Row> = rows(view, tables)
                    .into_iter()
                    .filter(|r| view == View::Databases || within.holds(r))
                    .collect();
                if view == View::Schemata {
                    add_schemas(&mut rows, &within, schemas);
                }
                if view == View::Databases {
                    add_database_owners(&mut rows, owners);
                }
                batch(view, &rows)?
            }
            (InfoView::Objects(_), Some(listed)) => listed,
            (InfoView::Objects(view), None) => {
                return Err(LakeSpaceError::new(
                    ErrorCode::Internal,
                    format!("information_schema.{} was not listed", view.name()),
                ));
            }
        };
        let table =
            MemTable::try_new(batch.schema(), vec![vec![batch]]).map_err(super::engine_error)?;
        schema
            .register_table(format!("i{n}"), Arc::new(Information(table)))
            .map_err(super::engine_error)?;
    }
    Ok(())
}

/// Drops the statement's views.
pub(crate) fn clear(ctx: &datafusion::prelude::SessionContext) {
    let schema = super::travel::scratch_schema(ctx, CATALOG, SCHEMA);
    for name in schema.table_names() {
        let _ = schema.deregister_table(&name);
    }
}

/// The rows of `SHOW`, and whether the server limit cut them. `current` is
/// the current database and schema; `tables` the role's readable tables;
/// `usable` the databases the role holds `USAGE` on, which `SHOW DATABASES`
/// lists even when the role reads no table in them (a new, empty database);
/// `schemas` the recorded schemas, by database, the role uses or owns, which
/// `SHOW SCHEMAS` lists even when they hold no table the role reads;
/// `owners` the role that created each internal database, which `SHOW
/// DATABASES` returns as its `owner_role`.
pub(crate) fn show(
    show: &Show,
    current: (&str, &str),
    tables: &[ListedTable],
    usable: &[String],
    schemas: &[(String, super::ddl::ObjectInfo)],
    owners: &[(String, String)],
    server_limit: usize,
) -> Result<RecordBatch> {
    let kind = show.kind.join(" ");
    let Some(view) = View::of_show(&show.kind) else {
        return Err(LakeSpaceError::new(
            ErrorCode::FeatureUnsupported,
            format!("SHOW {kind} is not served yet"),
        ));
    };
    let within = within(view, &kind, show.scope.as_ref(), current)?;
    let mut rows: Vec<Row> = rows(view, tables)
        .into_iter()
        .filter(|r| view == View::Databases || within.holds(r))
        .collect();
    if view == View::Databases {
        for database in usable {
            if !rows.iter().any(|r| &r.name == database) {
                rows.push(Row {
                    database: database.clone(),
                    schema: None,
                    table: None,
                    name: database.clone(),
                    column: None,
                    owner_role: None,
                    created_at: None,
                    comment: None,
                });
            }
        }
        rows.sort_by(|a, b| a.name.cmp(&b.name));
        add_database_owners(&mut rows, owners);
    }
    if view == View::Schemata {
        add_schemas(&mut rows, &within, schemas);
    }
    if let Some(pattern) = &show.like {
        let names = StringArray::from(rows.iter().map(|r| r.name.as_str()).collect::<Vec<_>>());
        let matched = arrow::compute::kernels::comparison::ilike(
            &names,
            &StringArray::new_scalar(pattern.as_str()),
        )
        .map_err(|e| super::engine_error(e.into()))?;
        let mut i = 0;
        rows.retain(|_| {
            let keep = matched.is_valid(i) && matched.value(i);
            i += 1;
            keep
        });
    }
    limited(batch(view, &rows)?, show.limit, server_limit)
}

/// Applies `LIMIT` and the server limit to a `SHOW` result. A result the
/// server limit cuts carries [`WARNING`] in its schema metadata
/// (NSQL-SHOW-003); a `LIMIT` the user wrote cuts silently.
pub(crate) fn limited(
    batch: RecordBatch,
    user_limit: Option<u64>,
    server_limit: usize,
) -> Result<RecordBatch> {
    let rows = batch.num_rows();
    let limit = user_limit.map_or(server_limit, |l| {
        usize::try_from(l).map_or(server_limit, |l| l.min(server_limit))
    });
    let cut_by_server = rows > server_limit && user_limit.is_none_or(|l| l as usize > server_limit);
    let batch = batch.slice(0, limit.min(rows));
    if !cut_by_server {
        return Ok(batch);
    }
    let warning = format!(
        "the result was cut at the server limit of {server_limit} rows; narrow it with LIKE or IN"
    );
    let schema = Schema::new(batch.schema().fields().clone()).with_metadata(
        std::collections::HashMap::from([(WARNING.to_owned(), warning)]),
    );
    batch
        .with_schema(Arc::new(schema))
        .map_err(|e| super::engine_error(e.into()))
}

/// The scope `SHOW <kind>` reads. Without `IN`, `SHOW DATABASES` reads the
/// account, `SHOW SCHEMAS` the current database and the other kinds the
/// current schema.
fn within(
    view: View,
    kind: &str,
    scope: Option<&Scope>,
    (database, schema): (&str, &str),
) -> Result<Within> {
    let names = |n: &ObjectName| -> Vec<String> { n.0.iter().filter_map(word).collect() };
    let refused = || {
        LakeSpaceError::new(
            ErrorCode::SyntaxError,
            format!(
                "SHOW {kind} takes IN {}",
                match view {
                    View::Databases => "ACCOUNT",
                    View::Schemata => "ACCOUNT or IN DATABASE",
                    View::Tables | View::Views => "ACCOUNT, IN DATABASE or IN SCHEMA",
                    View::Columns => "ACCOUNT, IN DATABASE, IN SCHEMA or IN TABLE",
                }
            ),
        )
    };
    let too_long = |what: &str| {
        LakeSpaceError::new(
            ErrorCode::SyntaxError,
            format!("the {what} name has too many parts"),
        )
    };
    Ok(match (view, scope) {
        (View::Databases, None) | (_, Some(Scope::Account)) => Within::Account,
        (View::Schemata, None) => Within::Database(database.to_owned()),
        (_, None) => Within::Schema(database.to_owned(), schema.to_owned()),
        (View::Databases, Some(_)) => return Err(refused()),
        (_, Some(Scope::Database(n))) => match names(n).as_slice() {
            [d] => Within::Database(d.clone()),
            _ => return Err(too_long("database")),
        },
        (View::Schemata, Some(_)) => return Err(refused()),
        (_, Some(Scope::Schema(n))) => match names(n).as_slice() {
            [s] => Within::Schema(database.to_owned(), s.clone()),
            [d, s] => Within::Schema(d.clone(), s.clone()),
            _ => return Err(too_long("schema")),
        },
        (View::Columns, Some(Scope::Table(n))) => match names(n).as_slice() {
            [t] => Within::Table(database.to_owned(), schema.to_owned(), t.clone()),
            [s, t] => Within::Table(database.to_owned(), s.clone(), t.clone()),
            [d, s, t] => Within::Table(d.clone(), s.clone(), t.clone()),
            _ => return Err(too_long("table")),
        },
        (_, Some(_)) => return Err(refused()),
    })
}

/// The scope of a `SHOW` of objects in schemas (views, streams).
pub(crate) fn object_scope(show: &Show, current: (&str, &str)) -> Result<Within> {
    within(
        View::Views,
        &show.kind.join(" "),
        show.scope.as_ref(),
        current,
    )
}

/// The tables (not views) in `show`'s scope whose name matches its `LIKE`,
/// as full names: what `SHOW TABLE HEALTH` reports on.
pub(crate) fn tables_in_scope(
    show: &Show,
    current: (&str, &str),
    tables: &[ListedTable],
) -> Result<Vec<datafusion::common::TableReference>> {
    let kind = show.kind.join(" ");
    let within = within(View::Tables, &kind, show.scope.as_ref(), current)?;
    let mut rows: Vec<Row> = rows(View::Tables, tables)
        .into_iter()
        .filter(|r| within.holds(r))
        .collect();
    if let Some(pattern) = &show.like {
        let names = StringArray::from(rows.iter().map(|r| r.name.as_str()).collect::<Vec<_>>());
        let matched = arrow::compute::kernels::comparison::ilike(
            &names,
            &StringArray::new_scalar(pattern.as_str()),
        )
        .map_err(|e| super::engine_error(e.into()))?;
        let mut i = 0;
        rows.retain(|_| {
            let keep = matched.is_valid(i) && matched.value(i);
            i += 1;
            keep
        });
    }
    Ok(rows
        .into_iter()
        .map(|r| {
            datafusion::common::TableReference::full(
                r.database,
                r.schema.unwrap_or_default(),
                r.name,
            )
        })
        .collect())
}

/// The rows of `DESCRIBE TABLE | VIEW`: one per column of `columns`, the
/// schema a read of the table returns under the role's policy.
pub(crate) fn describe(columns: &Schema) -> Result<RecordBatch> {
    let fields = columns.fields();
    let schema = Arc::new(Schema::new(vec![
        Field::new("name", DataType::Utf8, false),
        Field::new("data_type", DataType::Utf8, false),
        Field::new("is_nullable", DataType::Boolean, false),
        Field::new("comment", DataType::Utf8, true),
    ]));
    RecordBatch::try_new(
        schema,
        vec![
            Arc::new(StringArray::from_iter_values(
                fields.iter().map(|f| f.name().as_str()),
            )),
            Arc::new(StringArray::from_iter_values(
                fields.iter().map(|f| super::types::type_name(f)),
            )),
            Arc::new(BooleanArray::from(
                fields.iter().map(|f| f.is_nullable()).collect::<Vec<_>>(),
            )),
            Arc::new(StringArray::from(
                fields.iter().map(|f| doc(f)).collect::<Vec<_>>(),
            )),
        ],
    )
    .map_err(|e| super::engine_error(e.into()))
}

/// A property of an object kind its creator gives, and its default (`None`
/// when the default is NULL). Every other column of the kind's `SHOW` row is
/// reported with source `SYSTEM`.
pub(crate) type Given = (&'static str, Option<&'static str>);

/// The rows of `DESCRIBE <kind>` for an object other than a table or view:
/// one row per column of its `SHOW` row `object`, with columns `property`,
/// `value` (as text, NULL for NULL), `default` and `source`. `source` is
/// `DEFAULT` for a given property that holds its default, `USER` for one
/// that does not, and `SYSTEM` for a value LakeSpace keeps (state, offsets,
/// owner, times).
pub(crate) fn properties(object: &RecordBatch, given: &[Given]) -> Result<RecordBatch> {
    if object.num_rows() != 1 {
        return Err(LakeSpaceError::new(
            ErrorCode::Internal,
            format!("DESCRIBE expected one object, found {}", object.num_rows()),
        ));
    }
    let options = arrow::util::display::FormatOptions::default();
    let mut names = vec![];
    let mut values: Vec<Option<String>> = vec![];
    let mut defaults: Vec<Option<&str>> = vec![];
    let mut sources = vec![];
    let fields = object.schema();
    for (field, column) in fields.fields().iter().zip(object.columns()) {
        let value = if column.is_null(0) {
            None
        } else {
            let formatter = arrow::util::display::ArrayFormatter::try_new(column, &options)
                .map_err(|e| super::engine_error(e.into()))?;
            Some(formatter.value(0).to_string())
        };
        let (default, source) = match given.iter().find(|(n, _)| *n == field.name()) {
            Some((_, default)) => (
                *default,
                if value.as_deref() == *default {
                    "DEFAULT"
                } else {
                    "USER"
                },
            ),
            None => (None, "SYSTEM"),
        };
        names.push(field.name().as_str());
        values.push(value);
        defaults.push(default);
        sources.push(source);
    }
    let schema = Arc::new(Schema::new(vec![
        Field::new("property", DataType::Utf8, false),
        Field::new("value", DataType::Utf8, true),
        Field::new("default", DataType::Utf8, true),
        Field::new("source", DataType::Utf8, false),
    ]));
    RecordBatch::try_new(
        schema,
        vec![
            Arc::new(StringArray::from(names)),
            Arc::new(StringArray::from(values)),
            Arc::new(StringArray::from(defaults)),
            Arc::new(StringArray::from(sources)),
        ],
    )
    .map_err(|e| super::engine_error(e.into()))
}

/// The properties a database or schema is given: its comment.
const CONTAINER_GIVEN: &[Given] = &[("comment", None)];

/// `DESCRIBE DATABASE d` or `DESCRIBE SCHEMA [d.]s`: the properties of its
/// `SHOW` row. A database or schema the role reads no table of is
/// `LAKESPACE_OBJECT_NOT_FOUND`, as it is absent from `SHOW`.
pub(crate) fn describe_container(
    database: &str,
    schema: Option<&str>,
    tables: &[ListedTable],
) -> Result<RecordBatch> {
    let view = if schema.is_some() {
        View::Schemata
    } else {
        View::Databases
    };
    let found: Vec<Row> = rows(view, tables)
        .into_iter()
        .filter(|r| match schema {
            Some(s) => r.database == database && r.name == s,
            None => r.name == database,
        })
        .collect();
    if found.is_empty() {
        return Err(LakeSpaceError::new(
            ErrorCode::ObjectNotFound,
            match schema {
                Some(s) => format!("schema {database}.{s} does not exist"),
                None => format!("database {database} does not exist"),
            },
        ));
    }
    properties(&batch(view, &found)?, CONTAINER_GIVEN)
}
