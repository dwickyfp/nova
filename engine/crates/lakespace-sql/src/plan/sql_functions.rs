//! SQL functions (grammar/ddl.md §10): `CREATE FUNCTION`, `DROP FUNCTION`,
//! `SHOW USER FUNCTIONS`, and the calls that queries make to them.
//!
//! **What.** A SQL function names one scalar expression of its arguments:
//! `CREATE FUNCTION sales.public.net(price DECIMAL(12,2), tax DECIMAL(4,2))
//! RETURNS DECIMAL(12,2) AS 'price * (1 + tax)'`. A query calls it like a
//! built-in function, `SELECT net(price, tax) FROM orders`, and gets the
//! result cast to the declared return type.
//!
//! **Why.** A rule written once (a net price, a fiscal quarter, a cleaned-up
//! code) is called everywhere by name instead of copied into every query,
//! and changing the function changes every caller. It is a schema object
//! with an owner and `USAGE`, so who may call it is governed like the rest
//! of the schema.
//!
//! **How it behaves.**
//!
//! - **A schema object.** A function has a `database.schema.name` name in
//!   the same name space as the schema's tables, views and stages, an owner
//!   (the creating role), a comment and a revision. Creating one needs
//!   `CREATE FUNCTION` on its schema; calling or seeing it needs `USAGE` on
//!   it; replacing or dropping it needs its ownership. A role without
//!   `USAGE` is told the function does not exist.
//! - **One expression of its arguments.** The body reads only the
//!   arguments: no table, subquery, aggregate or window function. Reading
//!   tables is what a view is for. It may call built-in functions and other
//!   SQL functions, at most [`MAX_DEPTH`] deep and never itself.
//! - **Planned at every call, under the caller.** The definition is kept as
//!   written. Each statement that calls a function plans its body again
//!   under the caller's active role, so a function never carries its
//!   creator's rights, a replaced function is used from the next statement
//!   on, and a dropped one fails the call.
//! - **Counted.** Each function is registered as a user function
//!   ([`super::function_calls`]): `DESCRIBE QUERY` reports the rows it was
//!   evaluated for under its qualified name, `database.schema.function`.
//!   Its results are never served from the result cache.
//! - **Not served.** Overloading (two functions of one name), table
//!   functions (`RETURNS TABLE`), `SECURE` functions and languages other
//!   than SQL. A query that runs on the distributed runtime does not take
//!   SQL functions.

use std::collections::{BTreeMap, BTreeSet};
use std::hash::{Hash, Hasher};
use std::ops::ControlFlow;
use std::sync::Arc;
use std::time::SystemTime;

use arrow::array::{ArrayRef, StringArray, TimestampMicrosecondArray};
use arrow::datatypes::{DataType, Field, FieldRef, Schema, SchemaRef, TimeUnit};
use arrow::record_batch::{RecordBatch, RecordBatchOptions};
use async_trait::async_trait;
use datafusion::common::tree_node::TreeNode;
use datafusion::common::{DFSchema, Result as DfResult, TableReference};
use datafusion::logical_expr::physical_planning_context::PhysicalPlanningContext;
use datafusion::logical_expr::{
    ColumnarValue, LogicalPlan, ReturnFieldArgs, ScalarFunctionArgs, ScalarUDF, ScalarUDFImpl,
    Signature, Volatility,
};
use datafusion::physical_expr::PhysicalExpr;
use sqlparser::ast::{
    Expr, Ident, ObjectName, ObjectNamePart, Query, SelectItem, SetExpr, visit_expressions,
    visit_expressions_mut,
};
use sqlparser::parser::Parser;

use crate::ast::{Create, CreateBody, Drop, PropertyValue, Show, Statement};
use crate::dialect::LakeSpaceDialect;
use crate::error::{ErrorCode, LakeSpaceError, Result};
use crate::parser::{INTERNAL_PREFIX, LakeSpaceParser};
use crate::types::{LakeSpaceType, parse_type};
use crate::validate::{ValidationContext, validate};

use super::discovery::Within;
use super::{LakeSpaceSession, engine_error, policy};

/// The deepest chain of SQL functions calling SQL functions.
pub const MAX_DEPTH: usize = 8;

/// The alias of the one-row relation of a function's arguments while its
/// body is planned.
const ARGS: &str = "lakespace_args";

/// One argument: its folded name and type.
#[derive(Debug, Clone, PartialEq)]
pub struct FunctionParam {
    pub name: String,
    pub data_type: LakeSpaceType,
}

/// A function to record.
#[derive(Debug, Clone, PartialEq)]
pub struct NewFunction {
    pub params: Vec<FunctionParam>,
    pub returns: LakeSpaceType,
    /// The body as written: one SQL expression of the arguments.
    pub body: String,
    pub owner_role: Option<String>,
    pub comment: Option<String>,
}

/// A function as the catalog records it.
#[derive(Debug, Clone, PartialEq)]
pub struct FunctionInfo {
    pub name: TableReference,
    /// The opaque, stable object ID.
    pub id: String,
    /// Changes with every `OR REPLACE`.
    pub revision: i64,
    pub params: Vec<FunctionParam>,
    pub returns: LakeSpaceType,
    pub body: String,
    pub owner_role: Option<String>,
    pub comment: Option<String>,
    pub created_at: Option<SystemTime>,
}

/// Keeps a database's SQL functions.
#[async_trait]
pub trait FunctionCatalog: Send + Sync {
    /// Records `new` as `name`, or replaces the live function `replace`
    /// with a new object of the same name. A live object of that name
    /// otherwise is `LAKESPACE_OBJECT_EXISTS`; a schema that does not exist
    /// is `LAKESPACE_OBJECT_NOT_FOUND`; `replace` no longer at its revision is
    /// `LAKESPACE_CATALOG_CONFLICT`.
    async fn create_function(
        &self,
        name: &TableReference,
        new: &NewFunction,
        replace: Option<&FunctionInfo>,
    ) -> Result<()>;
    /// Drops the live function `function`, a compare-and-swap on its
    /// revision.
    async fn drop_function(&self, function: &FunctionInfo) -> Result<()>;
    /// The live functions of `database`, or the one named `name`.
    async fn functions(
        &self,
        database: &str,
        name: Option<&TableReference>,
    ) -> Result<Vec<FunctionInfo>>;
}

/// A LakeSpace type from its name as [`LakeSpaceType`]'s display writes
/// it, for a catalog that keeps types as text.
pub fn parse_type_text(text: &str) -> Result<LakeSpaceType> {
    let dialect = LakeSpaceDialect::new();
    let bad = || {
        LakeSpaceError::new(
            ErrorCode::Internal,
            "a recorded function type could not be read",
        )
    };
    let mut parser = Parser::new(&dialect)
        .try_with_sql(text)
        .map_err(|_| bad())?;
    let t = parse_type(&mut parser).map_err(|_| bad())?;
    if parser.peek_token().token != sqlparser::tokenizer::Token::EOF {
        return Err(bad());
    }
    Ok(t)
}

fn unsupported(what: &str) -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::FeatureUnsupported,
        format!("{what} is not served yet"),
    )
}

fn not_found(name: &TableReference) -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::ObjectNotFound,
        format!("function {name} does not exist"),
    )
}

fn invalid_body(why: impl std::fmt::Display) -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::FeatureUnsupported,
        format!("a function body is one expression of its arguments: {why}"),
    )
    .with_hint("read tables in a view, and call the function on its columns")
}

/// A double-quoted identifier, as the dialect reads it back.
fn quoted(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

/// The name a planned SQL function is registered and counted under.
fn qualified(name: &TableReference) -> String {
    format!(
        "{}.{}.{}",
        name.catalog().unwrap_or_default(),
        name.schema().unwrap_or_default(),
        name.table()
    )
}

/// A SQL function planned for one statement: its body as a physical
/// expression over the one-row relation of its arguments.
#[derive(Debug)]
struct SqlFunction {
    /// The qualified name (`database.schema.function`), which calls are
    /// rewritten to.
    name: String,
    id: String,
    revision: i64,
    signature: Signature,
    /// The arguments, in order.
    input: SchemaRef,
    body: Arc<dyn PhysicalExpr>,
    returns: FieldRef,
}

impl PartialEq for SqlFunction {
    fn eq(&self, other: &Self) -> bool {
        self.name == other.name && self.id == other.id && self.revision == other.revision
    }
}

impl Eq for SqlFunction {}

impl Hash for SqlFunction {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.name.hash(state);
        self.id.hash(state);
        self.revision.hash(state);
    }
}

impl ScalarUDFImpl for SqlFunction {
    fn name(&self) -> &str {
        &self.name
    }

    fn signature(&self) -> &Signature {
        &self.signature
    }

    fn return_type(&self, _arg_types: &[DataType]) -> DfResult<DataType> {
        Ok(self.returns.data_type().clone())
    }

    /// Each argument is converted to its declared type when it fits without
    /// loss (grammar/ddl.md §10): `0.11` (`DECIMAL(2,2)`) is a
    /// `DECIMAL(4,2)` argument, `50` a `DECIMAL(10,2)` one. A value that
    /// does not fit at run time (an integer too large for its `DECIMAL`) is
    /// an error, never a wrapped or rounded value; a type that can lose
    /// information on every value (a `DOUBLE` for a `DECIMAL`, a scale that
    /// would be rounded away, text for a number) is refused when the call is
    /// planned.
    fn coerce_types(&self, arg_types: &[DataType]) -> DfResult<Vec<DataType>> {
        let declared: Vec<&DataType> = self.input.fields().iter().map(|f| f.data_type()).collect();
        if arg_types.len() == declared.len()
            && arg_types
                .iter()
                .zip(&declared)
                .all(|(given, want)| converts_without_loss(given, want))
        {
            return Ok(declared.into_iter().cloned().collect());
        }
        datafusion::common::plan_err!(
            "the arguments of {} do not fit the types it declares",
            self.name
        )
    }

    fn return_field_from_args(&self, _args: ReturnFieldArgs) -> DfResult<FieldRef> {
        Ok(self.returns.clone())
    }

    fn invoke_with_args(&self, args: ScalarFunctionArgs) -> DfResult<ColumnarValue> {
        let rows = args.number_rows;
        let columns = args
            .args
            .iter()
            .map(|a| a.to_array(rows))
            .collect::<DfResult<Vec<ArrayRef>>>()?;
        let batch = RecordBatch::try_new_with_options(
            self.input.clone(),
            columns,
            &RecordBatchOptions::new().with_row_count(Some(rows)),
        )?;
        let out = self.body.evaluate(&batch)?.into_array(rows)?;
        Ok(ColumnarValue::Array(out))
    }
}

/// Whether a value of type `given` becomes a `want` argument without losing
/// information. Numbers widen within their kind; an exact number (an
/// integer or a `DECIMAL`) becomes a `DECIMAL` whose scale keeps every
/// digit after the point; any number becomes a `DOUBLE`; text stays text;
/// a `DATE` becomes a `TIMESTAMP`; `NULL` becomes anything. Whether the
/// digits before the point fit is checked per value when the call runs.
pub(crate) fn converts_without_loss(given: &DataType, want: &DataType) -> bool {
    use DataType as D;
    let integer = |t: &DataType| t.is_integer();
    let text = |t: &DataType| matches!(t, D::Utf8 | D::LargeUtf8 | D::Utf8View);
    if given == want || matches!(given, D::Null) {
        return true;
    }
    match (given, want) {
        (g, w) if integer(g) && integer(w) => true,
        (g, D::Decimal128(_, _) | D::Decimal256(_, _)) if integer(g) => true,
        (
            D::Decimal32(_, from)
            | D::Decimal64(_, from)
            | D::Decimal128(_, from)
            | D::Decimal256(_, from),
            D::Decimal128(_, to) | D::Decimal256(_, to),
        ) => from <= to,
        (g, D::Float64) => g.is_numeric(),
        (g, D::Float32) => matches!(g, D::Float16 | D::Int8 | D::Int16 | D::UInt8 | D::UInt16),
        (g, w) if text(g) && text(w) => true,
        (D::Date32 | D::Date64, D::Timestamp(_, _)) => true,
        _ => false,
    }
}

/// The function calls of `query` that may name a SQL function: every call
/// that is not a built-in, internal or registered user function, by its
/// written name.
fn candidate_calls(
    query: &Query,
    user_functions: &BTreeSet<String>,
) -> BTreeMap<String, ObjectName> {
    let mut calls = BTreeMap::new();
    let _ = visit_expressions(query, |e| {
        if let Expr::Function(f) = e
            && f.name
                .0
                .iter()
                .all(|p| matches!(p, ObjectNamePart::Identifier(_)))
        {
            let skip = match f.name.0.as_slice() {
                [ObjectNamePart::Identifier(id)] if id.quote_style.is_none() => {
                    let folded = id.value.to_lowercase();
                    folded.starts_with(INTERNAL_PREFIX)
                        || crate::functions::lookup(&id.value).is_some()
                        || crate::functions::synonym(&id.value).is_some()
                        || user_functions.contains(&folded)
                }
                [ObjectNamePart::Identifier(_)] => false,
                [_, _] | [_, _, _] => false,
                _ => true,
            };
            if !skip {
                calls.insert(f.name.to_string(), f.name.clone());
            }
        }
        ControlFlow::<()>::Continue(())
    });
    calls
}

/// Whether `expr` holds a subquery.
fn has_subquery(expr: &Expr) -> bool {
    visit_expressions(expr, |e| match e {
        Expr::Subquery(_) | Expr::Exists { .. } | Expr::InSubquery { .. } => ControlFlow::Break(()),
        _ => ControlFlow::Continue(()),
    })
    .is_break()
}

/// Keeps the rows whose name matches the SQL `LIKE` `pattern` (case
/// insensitive), as `SHOW ... LIKE` does.
fn like(rows: &mut Vec<FunctionInfo>, pattern: &str) -> Result<()> {
    let names = StringArray::from(
        rows.iter()
            .map(|r| r.name.table().to_owned())
            .collect::<Vec<_>>(),
    );
    let matched =
        arrow::compute::kernels::comparison::ilike(&names, &StringArray::new_scalar(pattern))
            .map_err(|e| engine_error(e.into()))?;
    let mut i = 0;
    rows.retain(|_| {
        let keep = arrow::array::Array::is_valid(&matched, i) && matched.value(i);
        i += 1;
        keep
    });
    Ok(())
}

/// `(x INT, y VARCHAR)`.
fn arguments(params: &[FunctionParam]) -> String {
    let list: Vec<String> = params
        .iter()
        .map(|p| format!("{} {}", p.name, p.data_type))
        .collect();
    format!("({})", list.join(", "))
}

/// `SHOW USER FUNCTIONS` columns.
fn batch(rows: &[FunctionInfo]) -> Result<RecordBatch> {
    let text = |name: &str, nullable: bool| Field::new(name, DataType::Utf8, nullable);
    let schema = Arc::new(Schema::new(vec![
        text("name", false),
        text("database_name", false),
        text("schema_name", false),
        text("arguments", false),
        text("return_type", false),
        text("language", false),
        text("body", false),
        text("owner_role", true),
        Field::new(
            "created_at",
            DataType::Timestamp(TimeUnit::Microsecond, Some("UTC".into())),
            true,
        ),
        text("comment", true),
    ]));
    let column = |f: &dyn Fn(&FunctionInfo) -> Option<String>| -> ArrayRef {
        Arc::new(StringArray::from(rows.iter().map(f).collect::<Vec<_>>()))
    };
    let micros = |t: Option<SystemTime>| {
        t.and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
            .map(|d| i64::try_from(d.as_micros()).unwrap_or(i64::MAX))
    };
    let columns: Vec<ArrayRef> = vec![
        column(&|r| Some(r.name.table().to_owned())),
        column(&|r| r.name.catalog().map(str::to_owned)),
        column(&|r| r.name.schema().map(str::to_owned)),
        column(&|r| Some(arguments(&r.params))),
        column(&|r| Some(r.returns.to_string())),
        column(&|_| Some("SQL".to_owned())),
        column(&|r| Some(r.body.clone())),
        column(&|r| r.owner_role.clone()),
        Arc::new(
            TimestampMicrosecondArray::from(
                rows.iter()
                    .map(|r| micros(r.created_at))
                    .collect::<Vec<_>>(),
            )
            .with_timezone("UTC"),
        ),
        column(&|r| r.comment.clone()),
    ];
    RecordBatch::try_new(schema, columns).map_err(|e| engine_error(e.into()))
}

/// A function's planning, boxed (see [`LakeSpaceSession::resolve_functions`]).
type Planned<'a> =
    std::pin::Pin<Box<dyn std::future::Future<Output = Result<ScalarUDF>> + Send + 'a>>;

/// Takes the name of the function being planned off the session's stack
/// when its planning ends, however it ends.
struct Planning<'a>(&'a std::sync::Mutex<Vec<String>>);

impl std::ops::Drop for Planning<'_> {
    fn drop(&mut self) {
        if let Ok(mut stack) = self.0.lock() {
            stack.pop();
        }
    }
}

impl LakeSpaceSession {
    fn function_catalog(&self) -> Result<Arc<dyn FunctionCatalog>> {
        self.functions
            .clone()
            .ok_or_else(|| unsupported("FUNCTION on this gateway"))
    }

    /// The live function `name`, if any.
    async fn find_function(&self, name: &TableReference) -> Result<Option<FunctionInfo>> {
        let catalog = self.function_catalog()?;
        let database = name.catalog().unwrap_or_default();
        Ok(catalog
            .functions(database, Some(name))
            .await?
            .into_iter()
            .find(|f| &f.name == name))
    }

    /// Whether the active role holds `privilege` on `function`, or owns it.
    async fn authorize_function(
        &self,
        privilege: policy::Privilege,
        function: &FunctionInfo,
    ) -> Result<()> {
        if self.policy.as_ref().and_then(|p| p.owners()).is_none()
            && self.role.is_some()
            && function.owner_role == self.role
        {
            return Ok(());
        }
        self.authorize(
            privilege,
            &policy::Securable::Function(function.name.clone()),
        )
        .await
    }

    /// Whether the active role may see and call `function`: `USAGE` on
    /// it, or its ownership.
    async fn may_use_function(&self, function: &FunctionInfo) -> Result<bool> {
        match self
            .authorize_function(policy::Privilege::Usage, function)
            .await
        {
            Ok(()) => Ok(true),
            Err(e) if e.code == ErrorCode::PermissionDenied => Ok(false),
            Err(e) => Err(e),
        }
    }

    /// The function `name` for a change that needs `privilege` on it. A
    /// function the role may not see is reported as missing.
    async fn function_for(
        &self,
        name: &TableReference,
        privilege: policy::Privilege,
    ) -> Result<Option<FunctionInfo>> {
        let Some(function) = self.find_function(name).await? else {
            return Ok(None);
        };
        if !self.may_use_function(&function).await? {
            return Ok(None);
        }
        self.authorize_function(privilege, &function).await?;
        Ok(Some(function))
    }

    /// `CREATE [OR REPLACE] FUNCTION [IF NOT EXISTS] f(x type, ...) RETURNS
    /// type [COMMENT = '...'] AS '<expression>'`. The body is planned once
    /// here, under the creating role, so a body that does not plan is
    /// refused before anything is recorded.
    pub(crate) async fn create_function(&self, c: &Create) -> Result<()> {
        let CreateBody::Function(f) = &c.body else {
            return Err(LakeSpaceError::new(ErrorCode::Internal, "not a function"));
        };
        let name = self.full_name(&c.name)?;
        self.authorize(
            policy::Privilege::CreateFunction,
            &policy::Securable::Schema {
                database: name.catalog().unwrap_or_default().to_owned(),
                schema: name.schema().unwrap_or_default().to_owned(),
            },
        )
        .await?;
        let mut comment = None;
        for p in &f.properties {
            match (p.key.as_str(), &p.value) {
                ("COMMENT", PropertyValue::String(s)) => comment = Some(s.clone()),
                ("COMMENT", PropertyValue::Null) => comment = None,
                (key, _) => {
                    return Err(LakeSpaceError::new(
                        ErrorCode::InvalidProperty,
                        format!("{key} is not a function property"),
                    ));
                }
            }
        }
        let new = NewFunction {
            params: f
                .params
                .iter()
                .map(|(n, t)| FunctionParam {
                    name: crate::ast::folded(n),
                    data_type: t.clone(),
                })
                .collect(),
            returns: f.returns.clone(),
            body: f.body.clone(),
            owner_role: self.role.clone(),
            comment,
        };
        let catalog = self.function_catalog()?;
        let replace = if c.or_replace {
            self.function_for(&name, policy::Privilege::Ownership)
                .await?
        } else {
            None
        };
        // Planned as the function it will be, before it is recorded.
        let draft = FunctionInfo {
            name: name.clone(),
            id: String::new(),
            revision: 0,
            params: new.params.clone(),
            returns: new.returns.clone(),
            body: new.body.clone(),
            owner_role: new.owner_role.clone(),
            comment: new.comment.clone(),
            created_at: None,
        };
        Box::pin(self.plan_function(&draft)).await?;
        match catalog.create_function(&name, &new, replace.as_ref()).await {
            Err(e) if e.code == ErrorCode::ObjectExists && c.if_not_exists => {
                self.leave_notice(format!(
                    "function {name} already exists; nothing was created"
                ));
                Ok(())
            }
            other => other,
        }
    }

    /// `DROP FUNCTION [IF EXISTS] f`, with the function's ownership.
    pub(crate) async fn drop_function(&self, d: &Drop) -> Result<()> {
        let name = self.full_name(&d.name)?;
        let Some(function) = self.function_for(&name, policy::Privilege::Drop).await? else {
            if d.if_exists {
                self.leave_notice(format!(
                    "function {name} does not exist; nothing was dropped"
                ));
                return Ok(());
            }
            return Err(not_found(&name));
        };
        self.function_catalog()?.drop_function(&function).await
    }

    /// `SHOW USER FUNCTIONS [LIKE '...'] [IN ACCOUNT | DATABASE d | SCHEMA
    /// s]`: the functions the role may call.
    pub(crate) async fn show_user_functions(&self, show: &Show) -> Result<RecordBatch> {
        let (database, schema) = self.current();
        let within = super::discovery::object_scope(show, (&database, &schema))?;
        let catalog = self.function_catalog()?;
        let databases: Vec<String> = match &within {
            Within::Account => {
                let mut d = self.ctx.catalog_names();
                d.retain(|d| !d.starts_with(INTERNAL_PREFIX));
                d.sort();
                d
            }
            Within::Database(d) | Within::Schema(d, _) | Within::Table(d, _, _) => vec![d.clone()],
        };
        let mut rows = vec![];
        for database in databases {
            for f in catalog.functions(&database, None).await? {
                if let Within::Schema(_, schema) = &within
                    && f.name.schema() != Some(schema.as_str())
                {
                    continue;
                }
                if self.may_use_function(&f).await? {
                    rows.push(f);
                }
            }
        }
        if let Some(pattern) = &show.like {
            like(&mut rows, pattern)?;
        }
        super::discovery::limited(batch(&rows)?, show.limit, self.show_limit)
    }

    /// Resolves the SQL functions `query` calls: each call whose name is
    /// a live function the role may use is planned
    /// ([`Self::plan_function`]), registered as a user function and
    /// rewritten to its qualified name. Returns the qualified names, which
    /// the statement may call; a call that names no usable function is left
    /// as written and fails as an unknown function.
    pub(crate) async fn resolve_functions(&self, query: &mut Query) -> Result<BTreeSet<String>> {
        let mut resolved = BTreeSet::new();
        if self.functions.is_none() {
            return Ok(resolved);
        }
        let mut renames: BTreeMap<String, String> = BTreeMap::new();
        for (written, name) in candidate_calls(query, &self.user_functions) {
            let full = self.full_name(&name)?;
            let Some(function) = self.find_function(&full).await? else {
                continue;
            };
            if !self.may_use_function(&function).await? {
                continue;
            }
            let udf = self.plan_function(&function).await?;
            let registered = qualified(&function.name);
            self.ctx.register_udf(super::function_calls::user_function(
                registered.clone(),
                udf,
            ));
            renames.insert(written, registered.clone());
            resolved.insert(registered);
        }
        if renames.is_empty() {
            return Ok(resolved);
        }
        let _ = visit_expressions_mut(query, |e| {
            if let Expr::Function(f) = e
                && let Some(to) = renames.get(&f.name.to_string())
            {
                f.name = ObjectName(vec![ObjectNamePart::Identifier(Ident::with_quote(
                    '"',
                    to.clone(),
                ))]);
            }
            ControlFlow::<()>::Continue(())
        });
        Ok(resolved)
    }

    /// Plans `function`'s body under the active role: one expression of
    /// its arguments, cast to its return type.
    fn plan_function<'a>(&'a self, function: &'a FunctionInfo) -> Planned<'a> {
        // Boxed as a trait object with a declared `Send`: planning a body
        // resolves the functions it calls, so the future is recursive.
        Box::pin(async move {
            let registered = qualified(&function.name);
            {
                let mut stack = self.function_stack.lock().map_err(|_| {
                    LakeSpaceError::new(ErrorCode::Internal, "the function planner is unavailable")
                })?;
                if stack.contains(&registered) {
                    return Err(LakeSpaceError::new(
                        ErrorCode::FeatureUnsupported,
                        format!("function {} calls itself", function.name),
                    )
                    .with_hint("a function may not call itself, directly or through another"));
                }
                if stack.len() >= MAX_DEPTH {
                    return Err(LakeSpaceError::new(
                        ErrorCode::FeatureUnsupported,
                        format!("functions call each other more than {MAX_DEPTH} deep"),
                    ));
                }
                stack.push(registered.clone());
            }
            let _planning = Planning(&self.function_stack);
            let args: Vec<String> = function
                .params
                .iter()
                .map(|p| format!("CAST(NULL AS {}) AS {}", p.data_type, quoted(&p.name)))
                .collect();
            let args = if args.is_empty() {
                "SELECT 1 AS lakespace_none".to_owned()
            } else {
                format!("SELECT {}", args.join(", "))
            };
            let returns = &function.returns;
            let parser = LakeSpaceParser::new();
            let written = format!(
                "SELECT CAST((\n{}\n) AS {returns}) FROM ({args}) AS {ARGS}",
                function.body
            );
            let mut stmt = parser
                .parse_one(&written)
                .map_err(|e| invalid_body(e.message))?;
            let template = parser.parse_one(&format!(
                "SELECT CAST((NULL) AS {returns}) FROM ({args}) AS {ARGS}"
            ))?;
            // Everything but the body must be the template: a body that closes
            // the expression and adds a clause of its own is refused.
            let body = {
                let Statement::Query(query) = &mut stmt.statement else {
                    return Err(invalid_body("it is not an expression"));
                };
                let SetExpr::Select(select) = query.body.as_mut() else {
                    return Err(invalid_body("it is not an expression"));
                };
                let [SelectItem::UnnamedExpr(Expr::Cast { expr, .. })] =
                    select.projection.as_mut_slice()
                else {
                    return Err(invalid_body("it is more than one expression"));
                };
                let Expr::Nested(inner) = expr.as_mut() else {
                    return Err(invalid_body("it is not an expression"));
                };
                std::mem::replace(inner.as_mut(), Expr::value(sqlparser::ast::Value::Null))
            };
            if stmt.to_sql() != template.to_sql() {
                return Err(invalid_body("it reads more than its arguments"));
            }
            if has_subquery(&body) {
                return Err(invalid_body("it has a subquery"));
            }
            // Put the body back and plan it as a query of the arguments.
            if let Statement::Query(query) = &mut stmt.statement
                && let SetExpr::Select(select) = query.body.as_mut()
                && let [SelectItem::UnnamedExpr(Expr::Cast { expr, .. })] =
                    select.projection.as_mut_slice()
                && let Expr::Nested(inner) = expr.as_mut()
            {
                *inner.as_mut() = body;
            }
            validate(&stmt, &ValidationContext::default()).map_err(|e| invalid_body(e.message))?;
            let Statement::Query(query) = &stmt.statement else {
                return Err(invalid_body("it is not an expression"));
            };
            let plan = self.plan_lowered(&stmt, query.as_ref().clone()).await?;
            let state = self.ctx.state();
            let plan = state
                .analyzer()
                .execute_and_check(plan, state.config_options(), |_, _| {})
                .map_err(engine_error)?;
            let LogicalPlan::Projection(projection) = &plan else {
                return Err(invalid_body("it is not an expression"));
            };
            let (Some(expr), true) = (
                projection.expr.first(),
                projection.expr.len() == 1
                    && matches!(projection.input.as_ref(), LogicalPlan::SubqueryAlias(_)),
            ) else {
                return Err(invalid_body(
                    "it aggregates or reads more than its arguments",
                ));
            };
            // An AI function runs in batches through the statement's AI budget
            // (ai_functions.md), which a function body evaluated row by row
            // cannot join: refused when the function is created or called.
            let calls_ai = expr
                .exists(|e| {
                    Ok(matches!(
                        e,
                        datafusion::logical_expr::Expr::ScalarFunction(f)
                            if f.func.as_async().is_some()
                    ))
                })
                .map_err(engine_error)?;
            if calls_ai {
                return Err(LakeSpaceError::new(
                    ErrorCode::FeatureUnsupported,
                    format!("function {} calls an AI function", function.name),
                )
                .with_hint("call AI functions in the query, not in a SQL function's body"));
            }
            // The body reads the arguments by position; with none, it reads
            // nothing of the one-row relation it was planned over.
            let input: SchemaRef = if function.params.is_empty() {
                Arc::new(Schema::empty())
            } else {
                Arc::new(projection.input.schema().as_arrow().clone())
            };
            let over = if function.params.is_empty() {
                DFSchema::empty()
            } else {
                projection.input.schema().as_ref().clone()
            };
            let body = datafusion::physical_expr::create_physical_expr(
                &expr.clone().unalias(),
                &over,
                state.execution_props(),
                &PhysicalPlanningContext::default(),
            )
            .map_err(engine_error)?;
            let returns = Arc::new(
                plan.schema().fields()[0]
                    .as_ref()
                    .clone()
                    .with_name(registered.clone()),
            );
            // A call's arguments are converted to the input's types by
            // `coerce_types`.
            let signature = if input.fields().is_empty() {
                Signature::nullary(Volatility::Volatile)
            } else {
                Signature::user_defined(Volatility::Volatile)
            };
            Ok(ScalarUDF::new_from_impl(SqlFunction {
                name: registered,
                id: function.id.clone(),
                revision: function.revision,
                signature,
                input,
                body,
                returns,
            }))
        })
    }
}
