//! The LakeSpace statement AST (ADR-002 §6.2).
//!
//! Queries and DML keep the upstream `sqlparser` AST; every other statement
//! has a LakeSpace node. `Display` prints canonical LakeSpace SQL that parses back to
//! the same AST (NSQL-PARSE-003).

use std::fmt;

use sqlparser::ast::{Expr, Ident, ObjectName, Query};

use crate::error::Position;
use crate::types::LakeSpaceType;

/// The name an identifier written in SQL resolves to.
pub(crate) fn folded(id: &Ident) -> String {
    if id.quote_style.is_some() {
        id.value.clone()
    } else {
        id.value.to_lowercase()
    }
}

/// One parsed statement of a script.
#[derive(Debug, Clone, PartialEq)]
pub struct ParsedStatement {
    pub statement: Statement,
    /// Zero-based position in the script.
    pub index: usize,
    /// Position of the first token.
    pub position: Position,
    /// Phase-tagged forms the parser recognized, with their positions.
    pub features: Vec<(&'static str, Position)>,
    /// Complex types written inside casts, referenced from the upstream AST
    /// as `lakespace$type$<n>` (see [`crate::parser`]).
    pub type_refs: Vec<LakeSpaceType>,
    /// Stages read as tables (`FROM @stage/path`), referenced from the
    /// upstream AST as the table `lakespace$stage$<n>` (see [`crate::parser`]).
    pub stage_reads: Vec<StageRead>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Statement {
    /// `SELECT ...`, `WITH ...`, `(query)`.
    Query(Box<Query>),
    /// `INSERT`, `UPDATE`, `DELETE` or `MERGE` in the upstream AST.
    Dml(Box<sqlparser::ast::Statement>),
    /// `INSERT [OVERWRITE] INTO t BY NAME query`.
    InsertByName {
        overwrite: bool,
        table: ObjectName,
        source: Box<Query>,
    },
    Create(Box<Create>),
    Alter(Box<Alter>),
    Drop(Drop),
    Undrop(Undrop),
    Show(Show),
    ShowGrants(ShowGrants),
    Describe(Describe),
    Use(Use),
    /// `ALTER SESSION SET|UNSET`.
    AlterSession(PropertyChange),
    /// `ALTER ACCOUNT SET|UNSET`.
    AlterAccount(PropertyChange),
    Explain(Box<Explain>),
    Begin,
    Commit,
    Rollback,
    Grant(Grant),
    Revoke(Revoke),
    ExecuteTask(ObjectName),
    Copy(Box<Copy>),
    List(StageFiles),
    Remove(StageFiles),
    /// `GET @stage/path`: one file's bytes, read with `READ` on the stage.
    Get(StageRef),
    /// `PUT 'file://<name>' @stage[/path] [OVERWRITE = TRUE|FALSE]`: one
    /// file the client sends with the statement, written with `WRITE` on an
    /// internal stage.
    Put(StagePut),
    /// `CANCEL QUERY '<query id>'`.
    CancelQuery(String),
    /// `CALL SYSTEM$<procedure>(<arguments>)` (ddl.md §12): a system
    /// procedure the LakeSpace app answers as the caller.
    Call(Call),
}

/// The system procedures `CALL` names (ddl.md §12).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SystemProcedure {
    /// `SYSTEM$CREATE_SEMANTIC_VIEW_FROM_OSSIE_YAML('<db>.<schema>',
    /// '<yaml>' [, <validate_only>])`.
    CreateSemanticViewFromOssieYaml,
    /// `SYSTEM$READ_OSSIE_YAML_FROM_SEMANTIC_VIEW('<db>.<schema>.<view>')`.
    ReadOssieYamlFromSemanticView,
}

impl SystemProcedure {
    pub const ALL: [SystemProcedure; 2] = [
        SystemProcedure::CreateSemanticViewFromOssieYaml,
        SystemProcedure::ReadOssieYamlFromSemanticView,
    ];

    /// The name as written, upper case.
    pub fn sql_name(self) -> &'static str {
        match self {
            SystemProcedure::CreateSemanticViewFromOssieYaml => {
                "SYSTEM$CREATE_SEMANTIC_VIEW_FROM_OSSIE_YAML"
            }
            SystemProcedure::ReadOssieYamlFromSemanticView => {
                "SYSTEM$READ_OSSIE_YAML_FROM_SEMANTIC_VIEW"
            }
        }
    }

    /// The procedure of a name, in any case.
    pub fn of(name: &str) -> Option<SystemProcedure> {
        SystemProcedure::ALL
            .into_iter()
            .find(|p| p.sql_name().eq_ignore_ascii_case(name))
    }
}

/// One argument of a `CALL`: a string or a boolean literal.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CallArgument {
    String(String),
    Boolean(bool),
}

/// `CALL <procedure>(<arguments>)`, its arguments checked against the
/// procedure's signature.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Call {
    pub procedure: SystemProcedure,
    pub arguments: Vec<CallArgument>,
}

impl Call {
    /// Whether the call only checks and changes nothing: a create whose
    /// `validate_only` argument is `TRUE`, or a read.
    pub fn changes_nothing(&self) -> bool {
        match self.procedure {
            SystemProcedure::CreateSemanticViewFromOssieYaml => {
                matches!(self.arguments.get(2), Some(CallArgument::Boolean(true)))
            }
            SystemProcedure::ReadOssieYamlFromSemanticView => true,
        }
    }
}

impl fmt::Display for Call {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "CALL {}(", self.procedure.sql_name())?;
        for (i, a) in self.arguments.iter().enumerate() {
            if i > 0 {
                f.write_str(", ")?;
            }
            match a {
                CallArgument::String(s) => f.write_str(&quote_string(s))?,
                CallArgument::Boolean(b) => f.write_str(if *b { "TRUE" } else { "FALSE" })?,
            }
        }
        f.write_str(")")
    }
}

impl Statement {
    /// Whether the statement may run between `BEGIN` and `COMMIT` (ADR-002
    /// Q4): queries and DML only.
    pub fn allowed_in_transaction(&self) -> bool {
        matches!(
            self,
            Statement::Query(_)
                | Statement::Dml(_)
                | Statement::InsertByName { .. }
                | Statement::Commit
                | Statement::Rollback
        )
    }

    /// Short name for messages: "create table", "select".
    pub fn kind_name(&self) -> String {
        match self {
            Statement::Query(_) => "query".into(),
            Statement::Dml(s) => match s.as_ref() {
                sqlparser::ast::Statement::Insert(_) => "insert".into(),
                sqlparser::ast::Statement::Update(_) => "update".into(),
                sqlparser::ast::Statement::Delete(_) => "delete".into(),
                sqlparser::ast::Statement::Merge(_) => "merge".into(),
                _ => "statement".into(),
            },
            Statement::InsertByName { .. } => "insert".into(),
            Statement::Create(c) => format!("create {}", c.kind().to_string().to_lowercase()),
            Statement::Alter(a) => format!("alter {}", a.kind.to_string().to_lowercase()),
            Statement::Drop(d) => format!("drop {}", d.kind.to_string().to_lowercase()),
            Statement::Undrop(u) => format!("undrop {}", u.kind.to_string().to_lowercase()),
            Statement::Show(_) | Statement::ShowGrants(_) => "show".into(),
            Statement::Describe(_) => "describe".into(),
            Statement::Use(_) => "use".into(),
            Statement::AlterSession(_) => "alter session".into(),
            Statement::AlterAccount(_) => "alter account".into(),
            Statement::Explain(_) => "explain".into(),
            Statement::Begin => "begin".into(),
            Statement::Commit => "commit".into(),
            Statement::Rollback => "rollback".into(),
            Statement::Grant(_) => "grant".into(),
            Statement::Revoke(_) => "revoke".into(),
            Statement::ExecuteTask(_) => "execute task".into(),
            Statement::Copy(_) => "copy into".into(),
            Statement::List(_) => "list".into(),
            Statement::Remove(_) => "remove".into(),
            Statement::Get(_) => "get".into(),
            Statement::Put(_) => "put".into(),
            Statement::CancelQuery(_) => "cancel query".into(),
            Statement::Call(_) => "call".into(),
        }
    }
}

/// Object kinds of the common forms (ddl.md §1).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ObjectKind {
    Database,
    Schema,
    Table,
    View,
    DynamicTable,
    Stream,
    Task,
    Stage,
    /// A SQL user-defined function (ddl.md §10).
    Function,
    Pipe,
    Connection,
    Role,
    User,
    Model,
    SemanticView,
    RowAccessPolicy,
    MaskingPolicy,
    Tag,
    SecureView,
}

impl ObjectKind {
    pub const ALL: &'static [ObjectKind] = &[
        ObjectKind::Database,
        ObjectKind::Schema,
        ObjectKind::Table,
        ObjectKind::View,
        ObjectKind::DynamicTable,
        ObjectKind::Stream,
        ObjectKind::Task,
        ObjectKind::Stage,
        ObjectKind::Function,
        ObjectKind::Pipe,
        ObjectKind::Connection,
        ObjectKind::Role,
        ObjectKind::User,
        ObjectKind::Model,
        ObjectKind::SemanticView,
        ObjectKind::RowAccessPolicy,
        ObjectKind::MaskingPolicy,
        ObjectKind::Tag,
        ObjectKind::SecureView,
    ];

    /// The keywords of the kind, in order.
    pub fn keywords(self) -> &'static [&'static str] {
        match self {
            ObjectKind::Database => &["DATABASE"],
            ObjectKind::Schema => &["SCHEMA"],
            ObjectKind::Table => &["TABLE"],
            ObjectKind::View => &["VIEW"],
            ObjectKind::DynamicTable => &["DYNAMIC", "TABLE"],
            ObjectKind::Stream => &["STREAM"],
            ObjectKind::Task => &["TASK"],
            ObjectKind::Stage => &["STAGE"],
            ObjectKind::Function => &["FUNCTION"],
            ObjectKind::Pipe => &["PIPE"],
            ObjectKind::Connection => &["CONNECTION"],
            ObjectKind::Role => &["ROLE"],
            ObjectKind::User => &["USER"],
            ObjectKind::Model => &["MODEL"],
            ObjectKind::SemanticView => &["SEMANTIC", "VIEW"],
            ObjectKind::RowAccessPolicy => &["ROW", "ACCESS", "POLICY"],
            ObjectKind::MaskingPolicy => &["MASKING", "POLICY"],
            ObjectKind::Tag => &["TAG"],
            ObjectKind::SecureView => &["SECURE", "VIEW"],
        }
    }

    /// The feature that gates the kind, if it is not v1.
    pub fn feature(self) -> Option<&'static str> {
        match self {
            ObjectKind::DynamicTable => Some("pipeline.dynamic_table"),
            ObjectKind::Stream => Some("pipeline.stream"),
            ObjectKind::Task => Some("pipeline.task"),
            ObjectKind::Pipe => Some("pipeline.pipe"),
            ObjectKind::Connection => Some("ddl.connection"),
            ObjectKind::Model => Some("ddl.model"),
            ObjectKind::SemanticView => Some("ddl.semantic_view"),
            ObjectKind::RowAccessPolicy => Some("gov.row_access_policy"),
            ObjectKind::MaskingPolicy => Some("gov.masking_policy"),
            ObjectKind::Tag => Some("gov.tag"),
            ObjectKind::SecureView => Some("ddl.secure_view"),
            ObjectKind::Database
            | ObjectKind::Schema
            | ObjectKind::Table
            | ObjectKind::View
            | ObjectKind::Stage
            | ObjectKind::Function
            | ObjectKind::Role
            | ObjectKind::User => None,
        }
    }
}

impl fmt::Display for ObjectKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.keywords().join(" "))
    }
}

/// A duration unit (README "Common value forms").
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum DurationUnit {
    Second,
    Minute,
    Hour,
    Day,
}

/// `5 MINUTES`, `1 DAY`, `-1 HOUR`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Duration {
    pub negative: bool,
    pub amount: u64,
    pub unit: DurationUnit,
}

impl fmt::Display for Duration {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let unit = match self.unit {
            DurationUnit::Second => "SECOND",
            DurationUnit::Minute => "MINUTE",
            DurationUnit::Hour => "HOUR",
            DurationUnit::Day => "DAY",
        };
        let sign = if self.negative { "-" } else { "" };
        let plural = if self.amount == 1 { "" } else { "S" };
        write!(f, "{sign}{} {unit}{plural}", self.amount)
    }
}

/// `KEY = value`.
#[derive(Debug, Clone, PartialEq)]
pub struct Property {
    /// Upper-case key as written, for example `RETENTION`.
    pub key: String,
    pub value: PropertyValue,
}

#[derive(Debug, Clone, PartialEq)]
pub enum PropertyValue {
    String(String),
    Number(String),
    Boolean(bool),
    Null,
    /// An enum keyword or an object name.
    Name(ObjectName),
    Duration(Duration),
    List(Vec<PropertyValue>),
    Nested(Vec<Property>),
    /// `SCHEDULE = EVERY 5 MINUTES`.
    Every(Duration),
    /// `SCHEDULE = CRON '0 * * * *' [TIMEZONE 'Asia/Jakarta']`.
    Cron {
        expression: String,
        timezone: Option<String>,
    },
}

fn quote_string(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

impl fmt::Display for PropertyValue {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            PropertyValue::String(s) => f.write_str(&quote_string(s)),
            PropertyValue::Number(n) => f.write_str(n),
            PropertyValue::Boolean(b) => f.write_str(if *b { "TRUE" } else { "FALSE" }),
            PropertyValue::Null => f.write_str("NULL"),
            PropertyValue::Name(n) => write!(f, "{n}"),
            PropertyValue::Duration(d) => write!(f, "{d}"),
            PropertyValue::List(items) => write!(f, "({})", comma(items)),
            PropertyValue::Nested(props) => write!(f, "({})", space(props)),
            PropertyValue::Every(d) => write!(f, "EVERY {d}"),
            PropertyValue::Cron {
                expression,
                timezone,
            } => {
                write!(f, "CRON {}", quote_string(expression))?;
                if let Some(tz) = timezone {
                    write!(f, " TIMEZONE {}", quote_string(tz))?;
                }
                Ok(())
            }
        }
    }
}

impl fmt::Display for Property {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{} = {}", self.key, self.value)
    }
}

pub(crate) fn comma<T: fmt::Display>(items: &[T]) -> String {
    items
        .iter()
        .map(ToString::to_string)
        .collect::<Vec<_>>()
        .join(", ")
}

pub(crate) fn space<T: fmt::Display>(items: &[T]) -> String {
    items
        .iter()
        .map(ToString::to_string)
        .collect::<Vec<_>>()
        .join(" ")
}

fn props(f: &mut fmt::Formatter<'_>, properties: &[Property]) -> fmt::Result {
    for p in properties {
        write!(f, " {p}")?;
    }
    Ok(())
}

/// `CREATE [OR REPLACE] <kind> [IF NOT EXISTS] name ...`.
#[derive(Debug, Clone, PartialEq)]
pub struct Create {
    pub or_replace: bool,
    pub if_not_exists: bool,
    pub name: ObjectName,
    pub body: CreateBody,
}

impl Create {
    pub fn kind(&self) -> ObjectKind {
        match &self.body {
            CreateBody::Database { .. } => ObjectKind::Database,
            CreateBody::Schema { .. } => ObjectKind::Schema,
            CreateBody::Table(_) => ObjectKind::Table,
            CreateBody::View { secure: false, .. } => ObjectKind::View,
            CreateBody::View { secure: true, .. } => ObjectKind::SecureView,
            CreateBody::DynamicTable(_) => ObjectKind::DynamicTable,
            CreateBody::Stream { .. } => ObjectKind::Stream,
            CreateBody::Task(_) => ObjectKind::Task,
            CreateBody::Stage { .. } => ObjectKind::Stage,
            CreateBody::Function(_) => ObjectKind::Function,
            CreateBody::Pipe { .. } => ObjectKind::Pipe,
            CreateBody::Connection { .. } => ObjectKind::Connection,
            CreateBody::Role { .. } => ObjectKind::Role,
            CreateBody::User { .. } => ObjectKind::User,
            CreateBody::Model { .. } => ObjectKind::Model,
            CreateBody::RowAccessPolicy(_) => ObjectKind::RowAccessPolicy,
            CreateBody::MaskingPolicy(_) => ObjectKind::MaskingPolicy,
            CreateBody::Tag { .. } => ObjectKind::Tag,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum CreateBody {
    Database {
        from_connection: Option<ObjectName>,
        properties: Vec<Property>,
    },
    Schema {
        clone: Option<ObjectName>,
        properties: Vec<Property>,
    },
    Table(CreateTable),
    View {
        secure: bool,
        columns: Vec<ViewColumn>,
        properties: Vec<Property>,
        query: Box<Query>,
    },
    DynamicTable(CreateDynamicTable),
    Stream {
        on_table: ObjectName,
        at: Option<Point>,
        properties: Vec<Property>,
    },
    Task(CreateTask),
    Stage {
        properties: Vec<Property>,
    },
    Function(CreateFunction),
    Pipe {
        properties: Vec<Property>,
        copy: Box<Copy>,
    },
    Connection {
        properties: Vec<Property>,
    },
    Role {
        properties: Vec<Property>,
    },
    User {
        properties: Vec<Property>,
    },
    Model {
        properties: Vec<Property>,
        query: Box<Query>,
    },
    RowAccessPolicy(CreatePolicy),
    MaskingPolicy(CreatePolicy),
    Tag {
        properties: Vec<Property>,
    },
}

/// `CREATE FUNCTION f(x type, ...) RETURNS type [COMMENT = '...'] AS
/// '<expression>'` (ddl.md §10). The body is kept as written: it is
/// parsed and planned when the function is created and again when it is
/// called.
#[derive(Debug, Clone, PartialEq)]
pub struct CreateFunction {
    pub params: Vec<(Ident, LakeSpaceType)>,
    pub returns: LakeSpaceType,
    pub properties: Vec<Property>,
    pub body: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ColumnDef {
    pub name: Ident,
    pub data_type: LakeSpaceType,
    pub not_null: bool,
    pub default: Option<Box<Expr>>,
    pub comment: Option<String>,
    pub masking_policy: Option<ObjectName>,
}

impl fmt::Display for ColumnDef {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{} {}", self.name, self.data_type)?;
        if self.not_null {
            f.write_str(" NOT NULL")?;
        }
        if let Some(d) = &self.default {
            write!(f, " DEFAULT {d}")?;
        }
        if let Some(c) = &self.comment {
            write!(f, " COMMENT = {}", quote_string(c))?;
        }
        if let Some(p) = &self.masking_policy {
            write!(f, " WITH MASKING POLICY {p}")?;
        }
        Ok(())
    }
}

/// An Iceberg partition transform.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PartitionTransform {
    Identity(Ident),
    Year(Ident),
    Month(Ident),
    Day(Ident),
    Hour(Ident),
    Bucket(u64, Ident),
    Truncate(u64, Ident),
}

impl fmt::Display for PartitionTransform {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            PartitionTransform::Identity(c) => write!(f, "{c}"),
            PartitionTransform::Year(c) => write!(f, "YEAR({c})"),
            PartitionTransform::Month(c) => write!(f, "MONTH({c})"),
            PartitionTransform::Day(c) => write!(f, "DAY({c})"),
            PartitionTransform::Hour(c) => write!(f, "HOUR({c})"),
            PartitionTransform::Bucket(n, c) => write!(f, "BUCKET({n}, {c})"),
            PartitionTransform::Truncate(n, c) => write!(f, "TRUNCATE({n}, {c})"),
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct CreateTable {
    pub columns: Vec<ColumnDef>,
    pub primary_key: Option<(Option<Ident>, Vec<Ident>)>,
    pub partition_by: Vec<PartitionTransform>,
    pub cluster_by: Vec<Ident>,
    pub properties: Vec<Property>,
    pub as_query: Option<Box<Query>>,
    /// `CLONE source [AT (...)]`: phase 2, rejected by the validator.
    pub clone: Option<(ObjectName, Option<Point>)>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ViewColumn {
    pub name: Ident,
    pub comment: Option<String>,
}

impl fmt::Display for ViewColumn {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.name)?;
        if let Some(c) = &self.comment {
            write!(f, " COMMENT = {}", quote_string(c))?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct CreateDynamicTable {
    pub columns: Vec<ViewColumn>,
    pub partition_by: Vec<PartitionTransform>,
    pub cluster_by: Vec<Ident>,
    pub properties: Vec<Property>,
    pub query: Box<Query>,
}

/// A time travel point (query.md §2.1).
#[derive(Debug, Clone, PartialEq)]
pub enum Point {
    Snapshot(u64),
    Timestamp(Box<Expr>),
    Offset(Duration),
    Query(String),
}

impl fmt::Display for Point {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Point::Snapshot(n) => write!(f, "SNAPSHOT => {n}"),
            Point::Timestamp(e) => write!(f, "TIMESTAMP => {e}"),
            Point::Offset(d) => write!(f, "OFFSET => {d}"),
            Point::Query(q) => write!(f, "QUERY => {}", quote_string(q)),
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct CreateTask {
    pub after: Vec<ObjectName>,
    /// `WHEN STREAM a HAS DATA [AND|OR STREAM b HAS DATA ...]`: the first
    /// stream and the following (connective, stream) pairs.
    pub when: Option<(ObjectName, Vec<(Connective, ObjectName)>)>,
    pub properties: Vec<Property>,
    pub body: TaskBody,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Connective {
    And,
    Or,
}

#[derive(Debug, Clone, PartialEq)]
pub enum TaskBody {
    Statement(Box<Statement>),
    Block(Vec<Statement>),
    /// `$$ ... $$` for `LANGUAGE = PYTHON`.
    Code(String),
}

/// A row access or masking policy (governance.md §3, §4).
#[derive(Debug, Clone, PartialEq)]
pub struct CreatePolicy {
    pub params: Vec<(Ident, LakeSpaceType)>,
    pub properties: Vec<Property>,
    pub branches: Vec<RoleBranch>,
    pub otherwise: Expr,
}

/// `WHEN CURRENT_ROLE() IN (a, b) THEN expr`.
#[derive(Debug, Clone, PartialEq)]
pub struct RoleBranch {
    pub roles: Vec<Ident>,
    /// Written as `= role` rather than `IN (...)`.
    pub single: bool,
    pub result: Expr,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Alter {
    pub kind: ObjectKind,
    pub if_exists: bool,
    pub name: ObjectName,
    pub action: AlterAction,
}

#[derive(Debug, Clone, PartialEq)]
pub enum AlterAction {
    Set(Vec<Property>),
    Unset(Vec<String>),
    RenameTo(ObjectName),
    /// `SET TAGS = (...)`: phase 2.
    SetTags(Vec<(ObjectName, String)>),
    /// `UNSET TAGS (...)`: phase 2.
    UnsetTags(Vec<ObjectName>),
    Table(TableAction),
    Resume,
    /// `ALTER TASK t RESUME AFTER '<instant>'`: the first scheduled run is
    /// the first schedule time strictly after the instant (W5 R7).
    ResumeAfter(String),
    Suspend,
    Refresh(Option<Ident>),
    AddAfter(Vec<ObjectName>),
    RemoveAfter(Vec<ObjectName>),
    ResetPassword,
    SetSecure,
    UnsetSecure,
    Maintenance(Maintenance),
}

#[derive(Debug, Clone, PartialEq)]
pub enum TableAction {
    AddColumn {
        if_not_exists: bool,
        column: ColumnDef,
    },
    DropColumn {
        if_exists: bool,
        name: Ident,
    },
    RenameColumn {
        from: Ident,
        to: Ident,
    },
    AlterColumn {
        name: Ident,
        change: ColumnChange,
    },
    PartitionBy(Vec<PartitionTransform>),
    ClusterBy(Vec<Ident>),
    DropClusterBy,
    AddRowAccessPolicy {
        policy: ObjectName,
        columns: Vec<Ident>,
    },
    DropRowAccessPolicy(ObjectName),
    SwapWith(ObjectName),
}

#[derive(Debug, Clone, PartialEq)]
pub enum ColumnChange {
    SetDataType(LakeSpaceType),
    SetNotNull,
    DropNotNull,
    SetDefault(Box<Expr>),
    DropDefault,
    SetComment(String),
    UnsetComment,
    SetMaskingPolicy(ObjectName),
    UnsetMaskingPolicy,
}

/// Table maintenance (maintenance.md).
#[derive(Debug, Clone, PartialEq)]
pub enum Maintenance {
    Optimize {
        filter: Option<Box<Expr>>,
        options: Vec<Property>,
    },
    ExpireSnapshots {
        keep: ExpireKeep,
        dry_run: bool,
    },
    RemoveOrphanFiles {
        older_than: Option<Duration>,
        dry_run: bool,
    },
    RewriteManifests,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExpireKeep {
    OlderThan(Duration),
    RetainLast(u64),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DropBehavior {
    Cascade,
    Restrict,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Drop {
    pub kind: ObjectKind,
    pub if_exists: bool,
    pub name: ObjectName,
    pub behavior: Option<DropBehavior>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Undrop {
    pub kind: ObjectKind,
    pub name: ObjectName,
    pub rename_to: Option<ObjectName>,
}

/// `SHOW <kinds> [LIKE 'p'] [IN scope] [LIMIT n]`.
#[derive(Debug, Clone, PartialEq)]
pub struct Show {
    /// Upper-case plural keywords, for example `["DYNAMIC", "TABLES"]`.
    pub kind: Vec<&'static str>,
    pub like: Option<String>,
    pub scope: Option<Scope>,
    pub limit: Option<u64>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Scope {
    Account,
    Session,
    Database(ObjectName),
    Schema(ObjectName),
    Table(ObjectName),
    Role(Ident),
    User(Ident),
}

#[derive(Debug, Clone, PartialEq)]
pub enum ShowGrants {
    On(GrantTarget),
    ToRole(Ident),
    ToUser(Ident),
    OfRole(Ident),
    /// `SHOW EFFECTIVE ACCESS TO ROLE role ON TABLE table`: what the role
    /// may do with the table, through every grant, ownership and policy.
    Effective {
        role: Ident,
        table: ObjectName,
    },
}

#[derive(Debug, Clone, PartialEq)]
pub enum Describe {
    Object(ObjectKind, ObjectName),
    Session,
    Query(String),
}

#[derive(Debug, Clone, PartialEq)]
pub enum Use {
    Database(ObjectName),
    Schema(ObjectName),
    Role(Ident),
}

#[derive(Debug, Clone, PartialEq)]
pub enum PropertyChange {
    Set(Vec<Property>),
    Unset(Vec<String>),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExplainMode {
    Logical,
    Physical,
    Distributed,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Explain {
    pub mode: Option<ExplainMode>,
    pub analyze: bool,
    pub statement: Statement,
}

/// What a privilege applies to (governance.md §2).
#[derive(Debug, Clone, PartialEq)]
pub enum GrantTarget {
    Object(ObjectKind, ObjectName),
    /// `ALL TABLES IN SCHEMA s` (`future = false`) or `FUTURE TABLES IN ...`.
    InScope {
        future: bool,
        kind: Vec<&'static str>,
        scope: Scope,
    },
    Account,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Privilege {
    /// `SELECT`, `INSERT`, `USAGE`, ...
    Named(&'static str),
    /// `CREATE <kind>`.
    Create(ObjectKind),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Grantee {
    Role(Ident),
    User(Ident),
}

#[derive(Debug, Clone, PartialEq)]
pub enum Grant {
    Privileges {
        privileges: Option<Vec<Privilege>>,
        target: GrantTarget,
        role: Ident,
        with_grant_option: bool,
    },
    Role {
        role: Ident,
        to: Grantee,
    },
    Ownership {
        target: GrantTarget,
        role: Ident,
        current_grants: Option<bool>,
    },
}

#[derive(Debug, Clone, PartialEq)]
pub enum Revoke {
    Privileges {
        grant_option_for: bool,
        privileges: Option<Vec<Privilege>>,
        target: GrantTarget,
        role: Ident,
    },
    Role {
        role: Ident,
        from: Grantee,
    },
}

/// `@stage[/path]`.
#[derive(Debug, Clone, PartialEq)]
pub struct StageRef {
    pub stage: ObjectName,
    pub path: Option<String>,
}

/// `@stage[/path] [(FORMAT => (...))]` read as a table in a query.
#[derive(Debug, Clone, PartialEq)]
pub struct StageRead {
    pub stage: StageRef,
    /// The `FORMAT` given in the query, else the stage's applies.
    pub format: Option<Vec<Property>>,
}

impl fmt::Display for StageRead {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.stage)?;
        if let Some(format) = &self.format {
            write!(f, " (FORMAT => ({}))", space(format))?;
        }
        Ok(())
    }
}

/// `PUT 'file://<name>' @stage[/path] [OVERWRITE = TRUE|FALSE]`.
#[derive(Debug, Clone, PartialEq)]
pub struct StagePut {
    /// The file's name, after `file://`: one name, never a folder.
    pub file: String,
    /// The stage, and the folder within it the file is written to.
    pub stage: StageRef,
    /// Replace a file of the same name; without it such a file is refused.
    pub overwrite: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct StageFiles {
    pub stage: StageRef,
    pub like: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Copy {
    /// `COPY INTO t [(cols)] FROM (@stage | (SELECT ... FROM @stage)) props`.
    Load {
        table: ObjectName,
        columns: Vec<Ident>,
        from: CopySource,
        properties: Vec<Property>,
    },
    /// `COPY INTO @stage FROM (t | (query)) props`.
    Unload {
        stage: StageRef,
        from: UnloadSource,
        properties: Vec<Property>,
    },
}

#[derive(Debug, Clone, PartialEq)]
pub enum CopySource {
    Stage(StageRef),
    Query(Box<Query>),
}

#[derive(Debug, Clone, PartialEq)]
pub enum UnloadSource {
    Table(ObjectName),
    Query(Box<Query>),
}

// ---------------------------------------------------------------------------
// Display: canonical LakeSpace SQL.

impl fmt::Display for StageRef {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "@{}", self.stage)?;
        if let Some(p) = &self.path {
            write!(f, "/{p}")?;
        }
        Ok(())
    }
}

impl fmt::Display for Scope {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Scope::Account => f.write_str("ACCOUNT"),
            Scope::Session => f.write_str("SESSION"),
            Scope::Database(n) => write!(f, "DATABASE {n}"),
            Scope::Schema(n) => write!(f, "SCHEMA {n}"),
            Scope::Table(n) => write!(f, "TABLE {n}"),
            Scope::Role(n) => write!(f, "ROLE {n}"),
            Scope::User(n) => write!(f, "USER {n}"),
        }
    }
}

impl fmt::Display for GrantTarget {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            GrantTarget::Object(k, n) => write!(f, "{k} {n}"),
            GrantTarget::InScope {
                future,
                kind,
                scope,
            } => {
                write!(
                    f,
                    "{} {} IN {scope}",
                    if *future { "FUTURE" } else { "ALL" },
                    kind.join(" ")
                )
            }
            GrantTarget::Account => f.write_str("ACCOUNT"),
        }
    }
}

impl fmt::Display for Privilege {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Privilege::Named(p) => f.write_str(p),
            Privilege::Create(k) => write!(f, "CREATE {k}"),
        }
    }
}

impl fmt::Display for Grantee {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Grantee::Role(r) => write!(f, "ROLE {r}"),
            Grantee::User(u) => write!(f, "USER {u}"),
        }
    }
}

fn privileges(p: &Option<Vec<Privilege>>) -> String {
    match p {
        None => "ALL".into(),
        Some(list) => comma(list),
    }
}

impl fmt::Display for Maintenance {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Maintenance::Optimize { filter, options } => {
                f.write_str("OPTIMIZE")?;
                if let Some(e) = filter {
                    write!(f, " WHERE {e}")?;
                }
                props(f, options)
            }
            Maintenance::ExpireSnapshots { keep, dry_run } => {
                f.write_str("EXPIRE SNAPSHOTS")?;
                match keep {
                    ExpireKeep::OlderThan(d) => write!(f, " OLDER THAN {d}")?,
                    ExpireKeep::RetainLast(n) => write!(f, " RETAIN LAST {n}")?,
                }
                if *dry_run {
                    f.write_str(" DRY RUN")?;
                }
                Ok(())
            }
            Maintenance::RemoveOrphanFiles {
                older_than,
                dry_run,
            } => {
                f.write_str("REMOVE ORPHAN FILES")?;
                if let Some(d) = older_than {
                    write!(f, " OLDER THAN {d}")?;
                }
                if *dry_run {
                    f.write_str(" DRY RUN")?;
                }
                Ok(())
            }
            Maintenance::RewriteManifests => f.write_str("REWRITE MANIFESTS"),
        }
    }
}

impl fmt::Display for ColumnChange {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ColumnChange::SetDataType(t) => write!(f, "SET DATA TYPE {t}"),
            ColumnChange::SetNotNull => f.write_str("SET NOT NULL"),
            ColumnChange::DropNotNull => f.write_str("DROP NOT NULL"),
            ColumnChange::SetDefault(e) => write!(f, "SET DEFAULT {e}"),
            ColumnChange::DropDefault => f.write_str("DROP DEFAULT"),
            ColumnChange::SetComment(c) => write!(f, "SET COMMENT = {}", quote_string(c)),
            ColumnChange::UnsetComment => f.write_str("UNSET COMMENT"),
            ColumnChange::SetMaskingPolicy(p) => write!(f, "SET MASKING POLICY {p}"),
            ColumnChange::UnsetMaskingPolicy => f.write_str("UNSET MASKING POLICY"),
        }
    }
}

impl fmt::Display for TableAction {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            TableAction::AddColumn {
                if_not_exists,
                column,
            } => {
                write!(
                    f,
                    "ADD COLUMN {}{column}",
                    if *if_not_exists { "IF NOT EXISTS " } else { "" }
                )
            }
            TableAction::DropColumn { if_exists, name } => {
                write!(
                    f,
                    "DROP COLUMN {}{name}",
                    if *if_exists { "IF EXISTS " } else { "" }
                )
            }
            TableAction::RenameColumn { from, to } => write!(f, "RENAME COLUMN {from} TO {to}"),
            TableAction::AlterColumn { name, change } => write!(f, "ALTER COLUMN {name} {change}"),
            TableAction::PartitionBy(t) => write!(f, "PARTITION BY ({})", comma(t)),
            TableAction::ClusterBy(c) => write!(f, "CLUSTER BY ({})", comma(c)),
            TableAction::DropClusterBy => f.write_str("DROP CLUSTER BY"),
            TableAction::AddRowAccessPolicy { policy, columns } => {
                write!(f, "ADD ROW ACCESS POLICY {policy} ON ({})", comma(columns))
            }
            TableAction::DropRowAccessPolicy(p) => write!(f, "DROP ROW ACCESS POLICY {p}"),
            TableAction::SwapWith(n) => write!(f, "SWAP WITH {n}"),
        }
    }
}

impl fmt::Display for AlterAction {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            AlterAction::Set(p) => write!(f, "SET {}", space(p)),
            AlterAction::Unset(k) => write!(f, "UNSET {}", k.join(", ")),
            AlterAction::RenameTo(n) => write!(f, "RENAME TO {n}"),
            AlterAction::SetTags(tags) => {
                let items: Vec<String> = tags
                    .iter()
                    .map(|(n, v)| format!("{n} = {}", quote_string(v)))
                    .collect();
                write!(f, "SET TAGS = ({})", items.join(", "))
            }
            AlterAction::UnsetTags(tags) => write!(f, "UNSET TAGS ({})", comma(tags)),
            AlterAction::Table(a) => write!(f, "{a}"),
            AlterAction::Resume => f.write_str("RESUME"),
            AlterAction::ResumeAfter(t) => write!(f, "RESUME AFTER {}", quote_string(t)),
            AlterAction::Suspend => f.write_str("SUSPEND"),
            AlterAction::Refresh(None) => f.write_str("REFRESH"),
            AlterAction::Refresh(Some(s)) => write!(f, "REFRESH SCHEMA {s}"),
            AlterAction::AddAfter(t) => write!(f, "ADD AFTER {}", comma(t)),
            AlterAction::RemoveAfter(t) => write!(f, "REMOVE AFTER {}", comma(t)),
            AlterAction::ResetPassword => f.write_str("RESET PASSWORD"),
            AlterAction::SetSecure => f.write_str("SET SECURE"),
            AlterAction::UnsetSecure => f.write_str("UNSET SECURE"),
            AlterAction::Maintenance(m) => write!(f, "{m}"),
        }
    }
}

fn role_case(f: &mut fmt::Formatter<'_>, p: &CreatePolicy) -> fmt::Result {
    f.write_str("CASE")?;
    for b in &p.branches {
        if b.single {
            write!(f, " WHEN CURRENT_ROLE() = {} THEN {}", b.roles[0], b.result)?;
        } else {
            write!(
                f,
                " WHEN CURRENT_ROLE() IN ({}) THEN {}",
                comma(&b.roles),
                b.result
            )?;
        }
    }
    write!(f, " ELSE {} END", p.otherwise)
}

impl fmt::Display for Statement {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Statement::Query(q) => write!(f, "{q}"),
            Statement::Dml(s) => write!(f, "{s}"),
            Statement::InsertByName {
                overwrite,
                table,
                source,
            } => {
                write!(
                    f,
                    "INSERT {}INTO {table} BY NAME {source}",
                    if *overwrite { "OVERWRITE " } else { "" }
                )
            }
            Statement::Create(c) => write!(f, "{c}"),
            Statement::Alter(a) => {
                write!(
                    f,
                    "ALTER {} {}{} {}",
                    a.kind,
                    if a.if_exists { "IF EXISTS " } else { "" },
                    a.name,
                    a.action
                )
            }
            Statement::Drop(d) => {
                write!(
                    f,
                    "DROP {} {}{}",
                    d.kind,
                    if d.if_exists { "IF EXISTS " } else { "" },
                    d.name
                )?;
                match d.behavior {
                    Some(DropBehavior::Cascade) => f.write_str(" CASCADE"),
                    Some(DropBehavior::Restrict) => f.write_str(" RESTRICT"),
                    None => Ok(()),
                }
            }
            Statement::Undrop(u) => {
                write!(f, "UNDROP {} {}", u.kind, u.name)?;
                if let Some(n) = &u.rename_to {
                    write!(f, " RENAME TO {n}")?;
                }
                Ok(())
            }
            Statement::Show(s) => {
                write!(f, "SHOW {}", s.kind.join(" "))?;
                if let Some(l) = &s.like {
                    write!(f, " LIKE {}", quote_string(l))?;
                }
                if let Some(sc) = &s.scope {
                    write!(f, " IN {sc}")?;
                }
                if let Some(n) = s.limit {
                    write!(f, " LIMIT {n}")?;
                }
                Ok(())
            }
            Statement::ShowGrants(g) => match g {
                ShowGrants::On(t) => write!(f, "SHOW GRANTS ON {t}"),
                ShowGrants::ToRole(r) => write!(f, "SHOW GRANTS TO ROLE {r}"),
                ShowGrants::ToUser(u) => write!(f, "SHOW GRANTS TO USER {u}"),
                ShowGrants::OfRole(r) => write!(f, "SHOW GRANTS OF ROLE {r}"),
                ShowGrants::Effective { role, table } => {
                    write!(f, "SHOW EFFECTIVE ACCESS TO ROLE {role} ON TABLE {table}")
                }
            },
            Statement::Describe(d) => match d {
                Describe::Object(k, n) => write!(f, "DESCRIBE {k} {n}"),
                Describe::Session => f.write_str("DESCRIBE SESSION"),
                Describe::Query(q) => write!(f, "DESCRIBE QUERY {}", quote_string(q)),
            },
            Statement::Use(u) => match u {
                Use::Database(n) => write!(f, "USE DATABASE {n}"),
                Use::Schema(n) => write!(f, "USE SCHEMA {n}"),
                Use::Role(r) => write!(f, "USE ROLE {r}"),
            },
            Statement::AlterSession(c) | Statement::AlterAccount(c) => {
                let target = if matches!(self, Statement::AlterSession(_)) {
                    "SESSION"
                } else {
                    "ACCOUNT"
                };
                match c {
                    PropertyChange::Set(p) => write!(f, "ALTER {target} SET {}", space(p)),
                    PropertyChange::Unset(k) => write!(f, "ALTER {target} UNSET {}", k.join(", ")),
                }
            }
            Statement::Explain(e) => {
                f.write_str("EXPLAIN ")?;
                match e.mode {
                    Some(ExplainMode::Logical) => f.write_str("LOGICAL ")?,
                    Some(ExplainMode::Physical) => f.write_str("PHYSICAL ")?,
                    Some(ExplainMode::Distributed) => f.write_str("DISTRIBUTED ")?,
                    None => {}
                }
                if e.analyze {
                    f.write_str("ANALYZE ")?;
                }
                write!(f, "{}", e.statement)
            }
            Statement::Begin => f.write_str("BEGIN"),
            Statement::Commit => f.write_str("COMMIT"),
            Statement::Rollback => f.write_str("ROLLBACK"),
            Statement::Grant(g) => match g {
                Grant::Privileges {
                    privileges: p,
                    target,
                    role,
                    with_grant_option,
                } => {
                    write!(f, "GRANT {} ON {target} TO ROLE {role}", privileges(p))?;
                    if *with_grant_option {
                        f.write_str(" WITH GRANT OPTION")?;
                    }
                    Ok(())
                }
                Grant::Role { role, to } => write!(f, "GRANT ROLE {role} TO {to}"),
                Grant::Ownership {
                    target,
                    role,
                    current_grants,
                } => {
                    write!(f, "GRANT OWNERSHIP ON {target} TO ROLE {role}")?;
                    match current_grants {
                        Some(true) => f.write_str(" KEEP CURRENT GRANTS"),
                        Some(false) => f.write_str(" DROP CURRENT GRANTS"),
                        None => Ok(()),
                    }
                }
            },
            Statement::Revoke(r) => match r {
                Revoke::Privileges {
                    grant_option_for,
                    privileges: p,
                    target,
                    role,
                } => write!(
                    f,
                    "REVOKE {}{} ON {target} FROM ROLE {role}",
                    if *grant_option_for {
                        "GRANT OPTION FOR "
                    } else {
                        ""
                    },
                    privileges(p)
                ),
                Revoke::Role { role, from } => write!(f, "REVOKE ROLE {role} FROM {from}"),
            },
            Statement::ExecuteTask(n) => write!(f, "EXECUTE TASK {n}"),
            Statement::Copy(c) => write!(f, "{c}"),
            Statement::List(s) | Statement::Remove(s) => {
                let verb = if matches!(self, Statement::List(_)) {
                    "LIST"
                } else {
                    "REMOVE"
                };
                write!(f, "{verb} {}", s.stage)?;
                if let Some(l) = &s.like {
                    write!(f, " LIKE {}", quote_string(l))?;
                }
                Ok(())
            }
            Statement::Get(stage) => write!(f, "GET {stage}"),
            Statement::Put(put) => write!(
                f,
                "PUT {} {} OVERWRITE = {}",
                quote_string(&format!("file://{}", put.file)),
                put.stage,
                if put.overwrite { "TRUE" } else { "FALSE" }
            ),
            Statement::CancelQuery(id) => write!(f, "CANCEL QUERY {}", quote_string(id)),
            Statement::Call(c) => write!(f, "{c}"),
        }
    }
}

impl fmt::Display for Copy {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Copy::Load {
                table,
                columns,
                from,
                properties,
            } => {
                write!(f, "COPY INTO {table}")?;
                if !columns.is_empty() {
                    write!(f, " ({})", comma(columns))?;
                }
                match from {
                    CopySource::Stage(s) => write!(f, " FROM {s}")?,
                    CopySource::Query(q) => write!(f, " FROM ({q})")?,
                }
                props(f, properties)
            }
            Copy::Unload {
                stage,
                from,
                properties,
            } => {
                write!(f, "COPY INTO {stage}")?;
                match from {
                    UnloadSource::Table(t) => write!(f, " FROM {t}")?,
                    UnloadSource::Query(q) => write!(f, " FROM ({q})")?,
                }
                props(f, properties)
            }
        }
    }
}

impl fmt::Display for Create {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "CREATE {}{} {}{}",
            if self.or_replace { "OR REPLACE " } else { "" },
            self.kind(),
            if self.if_not_exists {
                "IF NOT EXISTS "
            } else {
                ""
            },
            self.name
        )?;
        match &self.body {
            CreateBody::Database {
                from_connection,
                properties,
            } => {
                if let Some(c) = from_connection {
                    write!(f, " FROM CONNECTION {c}")?;
                }
                props(f, properties)
            }
            CreateBody::Schema { clone, properties } => {
                if let Some(c) = clone {
                    write!(f, " CLONE {c}")?;
                }
                props(f, properties)
            }
            CreateBody::Table(t) => {
                if let Some((source, point)) = &t.clone {
                    write!(f, " CLONE {source}")?;
                    if let Some(p) = point {
                        write!(f, " AT ({p})")?;
                    }
                    return props(f, &t.properties);
                }
                if !t.columns.is_empty() || t.primary_key.is_some() {
                    let mut elems: Vec<String> =
                        t.columns.iter().map(ToString::to_string).collect();
                    if let Some((name, cols)) = &t.primary_key {
                        let c = name
                            .as_ref()
                            .map(|n| format!("CONSTRAINT {n} "))
                            .unwrap_or_default();
                        elems.push(format!("{c}PRIMARY KEY ({})", comma(cols)));
                    }
                    write!(f, " ({})", elems.join(", "))?;
                }
                if !t.partition_by.is_empty() {
                    write!(f, " PARTITION BY ({})", comma(&t.partition_by))?;
                }
                if !t.cluster_by.is_empty() {
                    write!(f, " CLUSTER BY ({})", comma(&t.cluster_by))?;
                }
                props(f, &t.properties)?;
                if let Some(q) = &t.as_query {
                    write!(f, " AS {q}")?;
                }
                Ok(())
            }
            CreateBody::View {
                columns,
                properties,
                query,
                ..
            } => {
                if !columns.is_empty() {
                    write!(f, " ({})", comma(columns))?;
                }
                props(f, properties)?;
                write!(f, " AS {query}")
            }
            CreateBody::DynamicTable(d) => {
                if !d.columns.is_empty() {
                    write!(f, " ({})", comma(&d.columns))?;
                }
                if !d.partition_by.is_empty() {
                    write!(f, " PARTITION BY ({})", comma(&d.partition_by))?;
                }
                if !d.cluster_by.is_empty() {
                    write!(f, " CLUSTER BY ({})", comma(&d.cluster_by))?;
                }
                props(f, &d.properties)?;
                write!(f, " AS {}", d.query)
            }
            CreateBody::Stream {
                on_table,
                at,
                properties,
            } => {
                write!(f, " ON TABLE {on_table}")?;
                if let Some(p) = at {
                    write!(f, " AT ({p})")?;
                }
                props(f, properties)
            }
            CreateBody::Task(t) => {
                if !t.after.is_empty() {
                    write!(f, " AFTER {}", comma(&t.after))?;
                }
                if let Some((first, rest)) = &t.when {
                    write!(f, " WHEN STREAM {first} HAS DATA")?;
                    for (c, s) in rest {
                        let c = if *c == Connective::And { "AND" } else { "OR" };
                        write!(f, " {c} STREAM {s} HAS DATA")?;
                    }
                }
                props(f, &t.properties)?;
                match &t.body {
                    TaskBody::Statement(s) => write!(f, " AS {s}"),
                    TaskBody::Block(stmts) => {
                        f.write_str(" AS BEGIN")?;
                        for s in stmts {
                            write!(f, " {s};")?;
                        }
                        f.write_str(" END")
                    }
                    TaskBody::Code(code) => write!(f, " AS $${code}$$"),
                }
            }
            CreateBody::Stage { properties }
            | CreateBody::Connection { properties }
            | CreateBody::Role { properties }
            | CreateBody::User { properties }
            | CreateBody::Tag { properties } => props(f, properties),
            CreateBody::Function(func) => {
                let params: Vec<String> = func
                    .params
                    .iter()
                    .map(|(n, t)| format!("{n} {t}"))
                    .collect();
                write!(f, " ({}) RETURNS {}", params.join(", "), func.returns)?;
                props(f, &func.properties)?;
                write!(f, " AS {}", quote_string(&func.body))
            }
            CreateBody::Pipe { properties, copy } => {
                props(f, properties)?;
                write!(f, " AS {copy}")
            }
            CreateBody::Model { properties, query } => {
                props(f, properties)?;
                write!(f, " AS {query}")
            }
            CreateBody::RowAccessPolicy(p) | CreateBody::MaskingPolicy(p) => {
                let params: Vec<String> =
                    p.params.iter().map(|(n, t)| format!("{n} {t}")).collect();
                write!(f, " ON ({})", params.join(", "))?;
                props(f, &p.properties)?;
                f.write_str(" AS ")?;
                role_case(f, p)
            }
        }
    }
}
