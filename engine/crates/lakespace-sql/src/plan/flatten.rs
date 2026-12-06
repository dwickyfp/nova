//! `FLATTEN` (grammar/query.md §2.3): `, LATERAL FLATTEN(...)` and
//! `TABLE(FLATTEN(...))`.
//!
//! DataFusion 56 plans a lateral subquery but cannot execute one, so LakeSpace
//! plans `FLATTEN` in two steps:
//!
//! 1. [`lower`] replaces each call with a lateral marker subquery,
//!    `LATERAL (SELECT "lakespace$row"['seq'] AS "seq", ... FROM (SELECT
//!    lakespace$flatten_row(input, ...) AS "lakespace$row") AS "lakespace$flatten$N") AS f`.
//!    DataFusion binds the input against the relations to its left (as outer
//!    references) and gives `f` the six output columns.
//! 2. [`apply`] replaces the join with the marker by a projection of the left
//!    columns and `lakespace$flatten(input, ...)`, an unnest of that list, and the
//!    six fields under `f`'s qualifier. A marker with no outer reference (a
//!    constant input) becomes the same pipeline over one row.
//!
//! `seq` numbers the input rows of one call, starting at 1; it is unique
//! within the statement but not ordered. `key` is the object key, `index` the
//! array position, `path` the element's path from the input, `value` the
//! element and `this` the value that was expanded. A scalar has no elements.
//! With `OUTER => TRUE` an input without elements gives one row whose `key`,
//! `index`, `path` and `value` are `NULL`.

use std::ops::ControlFlow;
use std::sync::Arc;
use std::sync::atomic::{AtomicI64, Ordering};

use arrow::array::{Array, ArrayRef, Int64Builder, ListArray, StringBuilder, StructArray};
use arrow::buffer::OffsetBuffer;
use arrow::datatypes::{DataType, Field, FieldRef, Fields};
use datafusion::common::tree_node::{Transformed, TreeNode};
use datafusion::common::{Column, Result as DfResult, ScalarValue, TableReference};
use datafusion::logical_expr::expr::ScalarFunction;
use datafusion::logical_expr::{
    ColumnarValue, EmptyRelation, Expr, JoinType, LogicalPlan, LogicalPlanBuilder, ReturnFieldArgs,
    ScalarFunctionArgs, ScalarUDF, ScalarUDFImpl, Signature, Volatility,
};
use parquet_variant::Variant;
use parquet_variant_compute::{VariantArray, VariantArrayBuilder, cast_to_variant};
use sqlparser::ast::{
    Expr as SqlExpr, FunctionArg, FunctionArgExpr, FunctionArguments, Ident, ObjectNamePart, Query,
    TableAlias, TableFactor, Value, VisitMut, VisitorMut, visit_expressions_mut,
};
use sqlparser::parser::Parser;

use crate::dialect::LakeSpaceDialect;
use crate::error::{ErrorCode, LakeSpaceError, Result};

use super::semantics::lakespace;
use super::types::{is_variant, variant_field};

/// The internal alias a marker is found under.
const ALIAS: &str = "lakespace$flatten$";
/// The typing-only call inside a marker.
const ROW: &str = "lakespace$flatten_row";
/// The call that produces the rows.
const ROWS: &str = "lakespace$flatten";
/// The unnested column between the two projections.
const ROWS_COLUMN: &str = "lakespace$rows";
/// The output columns, in order.
const COLUMNS: [&str; 6] = ["seq", "key", "path", "index", "value", "this"];

/// Which containers `MODE` expands.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum Mode {
    Object,
    Array,
    Both,
}

impl Mode {
    fn parse(s: &str) -> Option<Mode> {
        match s.to_ascii_uppercase().as_str() {
            "OBJECT" => Some(Mode::Object),
            "ARRAY" => Some(Mode::Array),
            "BOTH" => Some(Mode::Both),
            _ => None,
        }
    }

    fn name(self) -> &'static str {
        match self {
            Mode::Object => "OBJECT",
            Mode::Array => "ARRAY",
            Mode::Both => "BOTH",
        }
    }

    fn expands(self, v: &Variant) -> bool {
        match v {
            Variant::Object(_) => self != Mode::Array,
            Variant::List(_) => self != Mode::Object,
            _ => false,
        }
    }
}

/// One step of a `PATH`.
#[derive(Debug, Clone, PartialEq)]
enum Step {
    Key(String),
    Index(usize),
}

fn bad_path() -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::InvalidProperty,
        "FLATTEN PATH is keys and [n] indexes",
    )
    .with_hint("write PATH => 'a.b[0]'")
}

/// Parses `a.b[0].c`.
fn parse_path(path: &str) -> std::result::Result<Vec<Step>, LakeSpaceError> {
    let mut steps = Vec::new();
    let mut rest = path;
    let mut first = true;
    while !rest.is_empty() {
        if let Some(r) = rest.strip_prefix('[') {
            let end = r.find(']').ok_or_else(bad_path)?;
            steps.push(Step::Index(r[..end].parse().map_err(|_| bad_path())?));
            rest = &r[end + 1..];
        } else {
            let r = if first {
                rest
            } else {
                rest.strip_prefix('.').ok_or_else(bad_path)?
            };
            let end = r.find(['.', '[']).unwrap_or(r.len());
            if end == 0 {
                return Err(bad_path());
            }
            steps.push(Step::Key(r[..end].to_owned()));
            rest = &r[end..];
        }
        first = false;
    }
    Ok(steps)
}

/// The arguments of one call, as written.
struct Call {
    input: SqlExpr,
    path: String,
    outer: bool,
    recursive: bool,
    mode: Mode,
}

fn syntax(message: impl Into<String>) -> LakeSpaceError {
    LakeSpaceError::new(ErrorCode::SyntaxError, message)
        .with_hint("write FLATTEN(INPUT => expr [, PATH => 'a.b'] [, OUTER => TRUE] [, RECURSIVE => TRUE] [, MODE => OBJECT | ARRAY | BOTH])")
}

fn call(args: &[FunctionArg]) -> Result<Call> {
    let mut input = None;
    let mut path = None;
    let mut outer = None;
    let mut recursive = None;
    let mut mode = None;
    for a in args {
        let FunctionArg::Named {
            name,
            arg: FunctionArgExpr::Expr(e),
            ..
        } = a
        else {
            return Err(syntax("FLATTEN arguments are named"));
        };
        let key = name.value.to_ascii_uppercase();
        let slot_taken = match key.as_str() {
            "INPUT" => input.replace(e.clone()).is_some(),
            "PATH" => match e {
                SqlExpr::Value(v) => match &v.value {
                    Value::SingleQuotedString(s) => {
                        parse_path(s)?;
                        path.replace(s.clone()).is_some()
                    }
                    _ => return Err(syntax("FLATTEN PATH is a string literal")),
                },
                _ => return Err(syntax("FLATTEN PATH is a string literal")),
            },
            "OUTER" | "RECURSIVE" => {
                let b = match e {
                    SqlExpr::Value(v) => match v.value {
                        Value::Boolean(b) => b,
                        _ => return Err(syntax(format!("FLATTEN {key} is TRUE or FALSE"))),
                    },
                    _ => return Err(syntax(format!("FLATTEN {key} is TRUE or FALSE"))),
                };
                let slot = if key == "OUTER" {
                    &mut outer
                } else {
                    &mut recursive
                };
                slot.replace(b).is_some()
            }
            "MODE" => {
                let word = match e {
                    SqlExpr::Identifier(id) => Some(id.value.as_str()),
                    SqlExpr::Value(v) => match &v.value {
                        Value::SingleQuotedString(s) => Some(s.as_str()),
                        _ => None,
                    },
                    _ => None,
                };
                let m = word
                    .and_then(Mode::parse)
                    .ok_or_else(|| syntax("FLATTEN MODE is OBJECT, ARRAY or BOTH"))?;
                mode.replace(m).is_some()
            }
            _ => {
                return Err(syntax(format!(
                    "FLATTEN has no argument {}",
                    name.value.to_lowercase()
                )));
            }
        };
        if slot_taken {
            return Err(syntax(format!(
                "FLATTEN argument {} is given twice",
                key.to_lowercase()
            )));
        }
    }
    let input = input.ok_or_else(|| syntax("FLATTEN needs INPUT => expr"))?;
    Ok(Call {
        input,
        path: path.unwrap_or_default(),
        outer: outer.unwrap_or(false),
        recursive: recursive.unwrap_or(false),
        mode: mode.unwrap_or(Mode::Both),
    })
}

fn is_flatten(name: &sqlparser::ast::ObjectName) -> bool {
    matches!(name.0.as_slice(), [ObjectNamePart::Identifier(id)]
        if id.quote_style.is_none() && id.value.eq_ignore_ascii_case("flatten"))
}

fn quote_string(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

/// The marker subquery for call `n`.
fn marker(n: usize, c: Call) -> Result<Query> {
    let columns = COLUMNS
        .iter()
        .map(|c| format!("\"lakespace$row\"['{c}'] AS \"{c}\""))
        .collect::<Vec<_>>()
        .join(", ");
    let sql = format!(
        "SELECT {columns} FROM (SELECT {ROW}(\"lakespace$input\", {}, {}, {}, '{}') AS \"lakespace$row\") AS \"{ALIAS}{n}\"",
        quote_string(&c.path),
        if c.outer { "TRUE" } else { "FALSE" },
        if c.recursive { "TRUE" } else { "FALSE" },
        c.mode.name(),
    );
    let internal = || LakeSpaceError::new(ErrorCode::Internal, "FLATTEN marker");
    let mut query = Parser::new(&LakeSpaceDialect::new())
        .try_with_sql(&sql)
        .and_then(|mut p| p.parse_query())
        .map_err(|_| internal())?;
    let mut input = Some(c.input);
    let _ = visit_expressions_mut(query.as_mut(), |e| {
        if let SqlExpr::Identifier(Ident { value, .. }) = e
            && value == "lakespace$input"
            && let Some(i) = input.take()
        {
            *e = i;
        }
        ControlFlow::<()>::Continue(())
    });
    if input.is_some() {
        return Err(internal());
    }
    Ok(*query)
}

fn not_lateral() -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::SyntaxError,
        "FLATTEN in FROM is written LATERAL FLATTEN(...) or TABLE(FLATTEN(...))",
    )
}

struct Lower {
    count: usize,
    error: Option<LakeSpaceError>,
}

impl Lower {
    fn replace(&mut self, t: &mut TableFactor) -> Result<()> {
        if let TableFactor::Table {
            name,
            args: Some(_),
            ..
        } = t
            && is_flatten(name)
        {
            return Err(not_lateral());
        }
        let (args, alias) = match t {
            TableFactor::Function {
                lateral,
                name,
                args,
                alias,
                ..
            } if is_flatten(name) => {
                if !*lateral {
                    return Err(not_lateral());
                }
                (args.clone(), alias.take())
            }
            TableFactor::TableFunction {
                expr: SqlExpr::Function(f),
                alias,
            } if is_flatten(&f.name) => {
                let FunctionArguments::List(list) = &f.args else {
                    return Err(syntax("FLATTEN needs INPUT => expr"));
                };
                (list.args.clone(), alias.take())
            }
            _ => return Ok(()),
        };
        let subquery = marker(self.count, call(&args)?)?;
        self.count += 1;
        *t = TableFactor::Derived {
            lateral: true,
            subquery: Box::new(subquery),
            alias: Some(alias.unwrap_or(TableAlias {
                explicit: true,
                at: None,
                name: Ident::new("flatten"),
                columns: vec![],
            })),
            sample: None,
        };
        Ok(())
    }
}

impl VisitorMut for Lower {
    type Break = ();

    fn pre_visit_table_factor(&mut self, t: &mut TableFactor) -> ControlFlow<()> {
        match self.replace(t) {
            Ok(()) => ControlFlow::Continue(()),
            Err(e) => {
                self.error = Some(e);
                ControlFlow::Break(())
            }
        }
    }
}

/// Replaces each `FLATTEN` in `FROM` with its marker subquery; returns how
/// many there were.
pub(crate) fn lower(query: &mut Query) -> Result<usize> {
    let mut v = Lower {
        count: 0,
        error: None,
    };
    let _ = query.visit(&mut v);
    match v.error {
        Some(e) => Err(e),
        None => Ok(v.count),
    }
}

/// A marker found in a plan.
struct Marker {
    /// The arguments of `lakespace$flatten_row`, outer references included.
    args: Vec<Expr>,
    /// The marker's output columns, with their qualifier.
    fields: Vec<(Option<TableReference>, FieldRef)>,
    correlated: bool,
}

fn find_marker(plan: &LogicalPlan) -> Option<Marker> {
    let LogicalPlan::SubqueryAlias(outer) = plan else {
        return None;
    };
    let mut inner = outer.input.as_ref();
    if let LogicalPlan::Subquery(s) = inner {
        inner = s.subquery.as_ref();
    }
    let LogicalPlan::Projection(columns) = inner else {
        return None;
    };
    let LogicalPlan::SubqueryAlias(alias) = columns.input.as_ref() else {
        return None;
    };
    if !alias.alias.table().starts_with(ALIAS) {
        return None;
    }
    let LogicalPlan::Projection(row) = alias.input.as_ref() else {
        return None;
    };
    let [e] = row.expr.as_slice() else {
        return None;
    };
    let Expr::ScalarFunction(f) = e.clone().unalias() else {
        return None;
    };
    if f.func.name() != ROW {
        return None;
    }
    let mut correlated = false;
    for a in &f.args {
        a.apply(|e| {
            if matches!(e, Expr::OuterReferenceColumn(..)) {
                correlated = true;
            }
            Ok(datafusion::common::tree_node::TreeNodeRecursion::Continue)
        })
        .ok()?;
    }
    let fields = plan
        .schema()
        .iter()
        .map(|(q, f)| (q.cloned(), f.clone()))
        .collect();
    Some(Marker {
        args: f.args,
        fields,
        correlated,
    })
}

/// `input` with the rows of `marker` for each of its rows.
fn expand(input: LogicalPlan, marker: Marker) -> DfResult<LogicalPlan> {
    let args = marker
        .args
        .into_iter()
        .map(|a| {
            a.transform(|e| match e {
                Expr::OuterReferenceColumn(_, c) => Ok(Transformed::yes(Expr::Column(c))),
                e => Ok(Transformed::no(e)),
            })
            .map(|t| t.data)
        })
        .collect::<DfResult<Vec<_>>>()?;
    let rows = Expr::ScalarFunction(ScalarFunction::new_udf(
        Arc::new(ScalarUDF::new_from_impl(Flatten::rows())),
        args,
    ))
    .alias(ROWS_COLUMN);
    let kept: Vec<Expr> = input
        .schema()
        .columns()
        .into_iter()
        .map(Expr::Column)
        .collect();
    let mut first = kept.clone();
    first.push(rows);
    let unnested = LogicalPlanBuilder::from(input)
        .project(first)?
        .unnest_column(Column::from_name(ROWS_COLUMN))?
        .build()?;
    let mut last = kept;
    for (i, (qualifier, field)) in marker.fields.iter().enumerate() {
        let get = datafusion::functions::core::expr_fn::get_field(
            Expr::Column(Column::from_name(ROWS_COLUMN)),
            COLUMNS[i],
        );
        last.push(get.alias_qualified(qualifier.clone(), field.name()));
    }
    LogicalPlanBuilder::from(unnested).project(last)?.build()
}

/// Replaces each marker [`lower`] left with the rows it stands for.
pub(crate) fn apply(plan: LogicalPlan, count: usize) -> DfResult<LogicalPlan> {
    if count == 0 {
        return Ok(plan);
    }
    plan.transform_up_with_subqueries(|node| {
        match &node {
            LogicalPlan::SubqueryAlias(_) => {
                if let Some(m) = find_marker(&node)
                    && !m.correlated
                {
                    let one_row = LogicalPlan::EmptyRelation(EmptyRelation {
                        produce_one_row: true,
                        schema: Arc::new(datafusion::common::DFSchema::empty()),
                    });
                    return Ok(Transformed::yes(expand(one_row, m)?));
                }
            }
            LogicalPlan::Join(j)
                if j.join_type == JoinType::Inner && j.on.is_empty() && j.filter.is_none() =>
            {
                if let Some(m) = find_marker(&j.right) {
                    return Ok(Transformed::yes(expand(j.left.as_ref().clone(), m)?));
                }
            }
            _ => {}
        }
        Ok(Transformed::no(node))
    })
    .map(|t| t.data)
}

/// The struct each output row is built from.
fn row_fields() -> Fields {
    Fields::from(vec![
        Field::new("seq", DataType::Int64, true),
        Field::new("key", DataType::Utf8, true),
        Field::new("path", DataType::Utf8, true),
        Field::new("index", DataType::Int64, true),
        variant_field("value"),
        variant_field("this"),
    ])
}

fn rows_type() -> DataType {
    DataType::List(Arc::new(Field::new(
        "item",
        DataType::Struct(row_fields()),
        true,
    )))
}

/// The registered UDFs: the typing-only marker call.
pub(crate) fn udfs() -> Vec<ScalarUDF> {
    vec![ScalarUDF::new_from_impl(Flatten::row())]
}

/// The functions a plan can carry besides [`udfs`]: the row expansion.
pub(crate) fn internal() -> Vec<ScalarUDF> {
    vec![ScalarUDF::new_from_impl(Flatten::rows())]
}

/// `lakespace$flatten_row` (the marker's struct, for typing only) and
/// `lakespace$flatten` (the list of rows).
#[derive(Debug)]
struct Flatten {
    rows: bool,
    signature: Signature,
    /// The next `seq`, shared by the batches of one call.
    seq: Arc<AtomicI64>,
}

impl PartialEq for Flatten {
    fn eq(&self, other: &Self) -> bool {
        self.rows == other.rows && Arc::ptr_eq(&self.seq, &other.seq)
    }
}

impl Eq for Flatten {}

impl std::hash::Hash for Flatten {
    fn hash<H: std::hash::Hasher>(&self, state: &mut H) {
        self.rows.hash(state);
        Arc::as_ptr(&self.seq).hash(state);
    }
}

impl Flatten {
    fn row() -> Self {
        Flatten {
            rows: false,
            signature: Signature::any(5, Volatility::Immutable),
            seq: Arc::new(AtomicI64::new(1)),
        }
    }

    fn rows() -> Self {
        Flatten {
            rows: true,
            signature: Signature::any(5, Volatility::Volatile),
            seq: Arc::new(AtomicI64::new(1)),
        }
    }
}

fn takes(t: &Field) -> bool {
    is_variant(t)
        || matches!(
            t.data_type(),
            DataType::Null
                | DataType::List(_)
                | DataType::LargeList(_)
                | DataType::FixedSizeList(..)
                | DataType::Map(..)
        )
}

fn literal(args: &ScalarFunctionArgs, i: usize) -> Option<ScalarValue> {
    match args.args.get(i) {
        Some(ColumnarValue::Scalar(s)) => Some(s.clone()),
        _ => None,
    }
}

impl ScalarUDFImpl for Flatten {
    fn name(&self) -> &str {
        if self.rows { ROWS } else { ROW }
    }

    fn signature(&self) -> &Signature {
        &self.signature
    }

    fn return_type(&self, _arg_types: &[DataType]) -> DfResult<DataType> {
        Ok(if self.rows {
            rows_type()
        } else {
            DataType::Struct(row_fields())
        })
    }

    fn return_field_from_args(&self, args: ReturnFieldArgs) -> DfResult<FieldRef> {
        if !takes(&args.arg_fields[0]) {
            return Err(lakespace(LakeSpaceError::new(
                ErrorCode::TypeMismatch,
                "flatten takes a VARIANT, ARRAY or MAP input",
            )));
        }
        Ok(Arc::new(Field::new(
            self.name(),
            self.return_type(&[])?,
            true,
        )))
    }

    fn invoke_with_args(&self, args: ScalarFunctionArgs) -> DfResult<ColumnarValue> {
        if !self.rows {
            return Err(lakespace(LakeSpaceError::new(
                ErrorCode::Internal,
                "a FLATTEN marker reached execution",
            )));
        }
        let n = args.number_rows;
        let input = args.args[0].to_array(n)?;
        let text = |i| match literal(&args, i) {
            Some(ScalarValue::Utf8(Some(s)) | ScalarValue::Utf8View(Some(s))) => Some(s),
            _ => None,
        };
        let flag = |i| matches!(literal(&args, i), Some(ScalarValue::Boolean(Some(true))));
        let path = parse_path(&text(1).unwrap_or_default()).map_err(lakespace)?;
        let options = Options {
            prefix: text(1).unwrap_or_default(),
            path,
            outer: flag(2),
            recursive: flag(3),
            mode: text(4)
                .as_deref()
                .and_then(Mode::parse)
                .unwrap_or(Mode::Both),
        };
        // Planning admits a variant, an array, a map or NULL; a struct can
        // only be a variant, even when its field has lost the variant tag on
        // the way to an executor.
        let variants = if is_variant(&args.arg_fields[0])
            || matches!(input.data_type(), DataType::Struct(_))
        {
            Some(VariantArray::try_new(input.as_ref())?)
        } else if input.data_type() == &DataType::Null {
            None
        } else {
            Some(cast_to_variant(input.as_ref())?)
        };
        let mut out = Rows::new(n);
        for r in 0..n {
            let seq = self.seq.fetch_add(1, Ordering::Relaxed);
            let value = variants
                .as_ref()
                .and_then(|v| (!v.is_null(r)).then(|| v.value(r)));
            out.row(seq, value, &options);
        }
        Ok(ColumnarValue::Array(out.finish()?))
    }
}

struct Options {
    prefix: String,
    path: Vec<Step>,
    outer: bool,
    recursive: bool,
    mode: Mode,
}

/// The rows of a batch, as the columns of the struct under the list.
struct Rows {
    offsets: Vec<i32>,
    seq: Int64Builder,
    key: StringBuilder,
    path: StringBuilder,
    index: Int64Builder,
    value: VariantArrayBuilder,
    this: VariantArrayBuilder,
}

fn is_simple(key: &str) -> bool {
    let mut chars = key.chars();
    chars
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn key_path(prefix: &str, key: &str) -> String {
    if !is_simple(key) {
        format!("{prefix}['{}']", key.replace('\'', "''"))
    } else if prefix.is_empty() {
        key.to_owned()
    } else {
        format!("{prefix}.{key}")
    }
}

impl Rows {
    fn new(n: usize) -> Self {
        let mut offsets = Vec::with_capacity(n + 1);
        offsets.push(0);
        Rows {
            offsets,
            seq: Int64Builder::new(),
            key: StringBuilder::new(),
            path: StringBuilder::new(),
            index: Int64Builder::new(),
            value: VariantArrayBuilder::new(n),
            this: VariantArrayBuilder::new(n),
        }
    }

    fn len(&self) -> i32 {
        self.seq.values_slice().len() as i32
    }

    fn push(
        &mut self,
        seq: i64,
        key: Option<&str>,
        path: Option<&str>,
        index: Option<i64>,
        value: Option<Variant>,
        this: Option<Variant>,
    ) {
        self.seq.append_value(seq);
        self.key.append_option(key);
        self.path.append_option(path);
        self.index.append_option(index);
        match value {
            Some(v) => self.value.append_variant(v),
            None => self.value.append_null(),
        }
        match this {
            Some(v) => self.this.append_variant(v),
            None => self.this.append_null(),
        }
    }

    /// The elements of `v`, and with `recursive` theirs.
    fn elements(&mut self, seq: i64, v: &Variant, prefix: &str, o: &Options) {
        match v {
            Variant::Object(obj) if o.mode.expands(v) => {
                for (k, e) in obj.iter() {
                    let p = key_path(prefix, k);
                    self.push(
                        seq,
                        Some(k),
                        Some(&p),
                        None,
                        Some(e.clone()),
                        Some(v.clone()),
                    );
                    if o.recursive {
                        self.elements(seq, &e, &p, o);
                    }
                }
            }
            Variant::List(list) if o.mode.expands(v) => {
                for (i, e) in list.iter().enumerate() {
                    let p = format!("{prefix}[{i}]");
                    self.push(
                        seq,
                        None,
                        Some(&p),
                        Some(i as i64),
                        Some(e.clone()),
                        Some(v.clone()),
                    );
                    if o.recursive {
                        self.elements(seq, &e, &p, o);
                    }
                }
            }
            _ => {}
        }
    }

    fn row(&mut self, seq: i64, input: Option<Variant>, o: &Options) {
        let target = input.and_then(|v| {
            o.path.iter().try_fold(v, |v, step| match (step, v) {
                (Step::Key(k), Variant::Object(obj)) => obj.get(k),
                (Step::Index(i), Variant::List(list)) => list.get(*i),
                _ => None,
            })
        });
        let before = self.len();
        if let Some(t) = &target {
            self.elements(seq, t, &o.prefix, o);
        }
        if self.len() == before && o.outer {
            self.push(seq, None, None, None, None, target);
        }
        self.offsets.push(self.len());
    }

    fn finish(mut self) -> DfResult<ArrayRef> {
        let columns: Vec<ArrayRef> = vec![
            Arc::new(self.seq.finish()),
            Arc::new(self.key.finish()),
            Arc::new(self.path.finish()),
            Arc::new(self.index.finish()),
            Arc::new(self.value.build().into_inner()),
            Arc::new(self.this.build().into_inner()),
        ];
        let rows = StructArray::try_new(row_fields(), columns, None)?;
        let DataType::List(item) = rows_type() else {
            unreachable!("rows_type is a list");
        };
        let list = ListArray::try_new(
            item,
            OffsetBuffer::new(self.offsets.into()),
            Arc::new(rows),
            None,
        )?;
        Ok(Arc::new(list))
    }
}

#[cfg(test)]
mod tests {
    use super::{Step, parse_path};

    #[test]
    fn paths_parse_to_steps() {
        assert_eq!(
            parse_path("a.b[2].c").unwrap(),
            [
                Step::Key("a".into()),
                Step::Key("b".into()),
                Step::Index(2),
                Step::Key("c".into())
            ]
        );
        assert_eq!(parse_path("[0]").unwrap(), [Step::Index(0)]);
        assert!(parse_path("").unwrap().is_empty());
        for bad in ["a..b", ".a", "a[x]", "a[1", "a.[0]"] {
            assert!(parse_path(bad).is_err(), "{bad}");
        }
    }
}
