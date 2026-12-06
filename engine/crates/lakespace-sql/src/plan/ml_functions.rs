//! `FORECAST` and `PREDICT` (grammar/query.md §2.6): a trained model's
//! forecast, and its scores for a query's rows, as tables.
//!
//! **What.**
//! - `TABLE(FORECAST(MODEL => m, HORIZON => n [, SERIES => 's'] [, LEVEL => 95]))`
//!   returns the next `n` periods of a forecast model: `timestamp`,
//!   `series`, `prediction`, `lower` and `upper`.
//! - `TABLE(PREDICT(MODEL => m, INPUT => (query)))` returns the query's rows
//!   with a `prediction` column (`VARIANT`): the model's answer for each row.
//!
//! **Why.** Models are trained, stored and scored by the LakeSpace app
//! (`CREATE MODEL`, ddl.md §6). On StarRocks the app read its own ML syntax
//! (`ML_FORECAST`, `ML_PREDICT`) with its own grammar. Here the gateway owns
//! the syntax and plans the input query under the caller's role, so grants,
//! row filters and masks apply to the rows a model sees, and asks the app's
//! internal ML API ([`MlProvider`]) with the caller's user, active role,
//! current database and query ID. The app finds the model the caller owns
//! in that database, by alias or by name.
//!
//! **How.**
//! - Both forms are lowered before function resolution, so a SQL function
//!   cannot take their names. `FORECAST` becomes a call of the internal
//!   table function `lakespace$forecast`, whose scan asks the app when it
//!   runs: `EXPLAIN` asks nothing.
//! - `PREDICT` first becomes a marker subquery around its input. Once the
//!   rest of the statement is lowered, the input is planned to learn its
//!   columns, and the marker becomes `SELECT <columns>,
//!   PARSE_JSON(lakespace$predict('m', <columns>)) AS prediction FROM
//!   (input)`. `lakespace$predict` is an async function: rows go to the app
//!   in batches of [`MlLimits::batch_rows`], at most
//!   [`MlLimits::concurrency`] in flight, each answered within
//!   [`MlLimits::timeout`], and at most [`MlLimits::max_rows`] per
//!   statement, past which the statement fails with
//!   `LAKESPACE_RESOURCE_EXHAUSTED`. Each row goes as a JSON object of its
//!   columns; a `NULL` is left out.
//! - The functions are volatile, and counted in `function_calls` as
//!   `lakespace.forecast` and `lakespace.predict`.
//! - A session without the ML provider refuses both with
//!   `LAKESPACE_FEATURE_UNSUPPORTED`.

use std::fmt;
use std::hash::{Hash, Hasher};
use std::marker::PhantomData;
use std::ops::ControlFlow;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use arrow::array::{Array, ArrayRef, Float64Builder, RecordBatch, StringArray, StringBuilder};
use arrow::compute::{CastOptions, cast, cast_with_options};
use arrow::datatypes::{DataType, Field, Schema, SchemaRef, TimeUnit};
use async_trait::async_trait;
use datafusion::catalog::{Session, TableFunctionArgs, TableFunctionImpl, TableProvider};
use datafusion::common::tree_node::TreeNodeRecursion;
use datafusion::common::{DFSchemaRef, Result as DfResult, ScalarValue};
use datafusion::datasource::TableType;
use datafusion::error::DataFusionError;
use datafusion::execution::{SendableRecordBatchStream, TaskContext};
use datafusion::logical_expr::async_udf::{AsyncScalarUDF, AsyncScalarUDFImpl};
use datafusion::logical_expr::{
    ColumnarValue, Expr, ScalarFunctionArgs, ScalarUDF, ScalarUDFImpl, Signature, Volatility,
};
use datafusion::physical_expr::{EquivalenceProperties, PhysicalExpr};
use datafusion::physical_plan::execution_plan::{Boundedness, EmissionType};
use datafusion::physical_plan::stream::RecordBatchStreamAdapter;
use datafusion::physical_plan::{
    DisplayAs, DisplayFormatType, ExecutionPlan, Partitioning, PlanProperties,
};
use sqlparser::ast::{
    Expr as SqlExpr, FunctionArg, FunctionArgExpr, FunctionArguments, ObjectNamePart, Query,
    SetExpr, TableAlias, TableFactor, Value, VisitMut, VisitorMut,
};
use sqlparser::parser::Parser;

use super::function_calls::FunctionCalls;
use crate::dialect::LakeSpaceDialect;
use crate::error::{ErrorCode, LakeSpaceError, Result};

/// The internal table function `FORECAST` is lowered to.
pub const FORECAST_FUNCTION: &str = "lakespace$forecast";
/// The internal async function `PREDICT` scores rows with.
pub const PREDICT_FUNCTION: &str = "lakespace$predict";
/// The alias of a `PREDICT` marker subquery.
const MARKER: &str = "lakespace$predict$";
/// The alias of the input inside a lowered `PREDICT`.
const INPUT: &str = "lakespace$predict$in";

/// Who runs the statement, and where.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MlCaller {
    /// The signed-in user.
    pub user: String,
    /// The active role.
    pub role: String,
    /// The current database: models are owned per database.
    pub database: String,
    /// The statement's query ID.
    pub query_id: String,
}

/// One forecast: the next `horizon` periods of `model`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ForecastRequest {
    pub caller: MlCaller,
    pub model: String,
    pub horizon: u32,
    /// One series of a model trained with `SERIES`; `None` for all.
    pub series: Option<String>,
    /// The prediction interval, in percent.
    pub level: u32,
}

/// One forecast row. `timestamp` is ISO 8601 without a time zone.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ForecastRow {
    pub timestamp: Option<String>,
    pub series: Option<String>,
    pub prediction: Option<f64>,
    pub lower: Option<f64>,
    pub upper: Option<f64>,
}

/// One batch of rows to score.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PredictRequest {
    pub caller: MlCaller,
    pub model: String,
    /// The rows as a JSON array of objects, one per row; a `NULL` column is
    /// left out of its object.
    pub rows_json: String,
    /// How many rows `rows_json` holds.
    pub rows: usize,
}

/// The app's ML service. Errors carry a code and never the service's own
/// text, which can quote a row.
#[async_trait]
pub trait MlProvider: Send + Sync + fmt::Debug {
    async fn forecast(&self, request: ForecastRequest) -> Result<Vec<ForecastRow>>;
    /// One JSON value per row, in order: the prediction, or `None`.
    async fn predict(&self, request: PredictRequest) -> Result<Vec<Option<String>>>;
}

/// What one statement may send to the ML service.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MlLimits {
    /// Rows per request (1 to 10000).
    pub batch_rows: usize,
    /// Requests in flight per statement (1 to 64).
    pub concurrency: usize,
    /// How long one request may take.
    pub timeout: Duration,
    /// Rows a statement may score.
    pub max_rows: u64,
}

impl Default for MlLimits {
    fn default() -> Self {
        MlLimits {
            batch_rows: 1000,
            concurrency: 4,
            timeout: Duration::from_secs(120),
            max_rows: 1_000_000,
        }
    }
}

impl MlLimits {
    /// Refuses limits out of range, naming the field.
    pub fn check(&self) -> std::result::Result<(), String> {
        if !(1..=10_000).contains(&self.batch_rows) {
            return Err("batch_rows must be 1 to 10000".into());
        }
        if !(1..=64).contains(&self.concurrency) {
            return Err("concurrency must be 1 to 64".into());
        }
        if self.timeout.is_zero() || self.timeout > Duration::from_secs(600) {
            return Err("timeout must be 1 to 600 seconds".into());
        }
        if self.max_rows == 0 {
            return Err("max_rows must be positive".into());
        }
        Ok(())
    }
}

/// One statement's budget.
#[derive(Debug)]
struct MlStatement {
    /// `None` when the session has no user or no active role: a call then
    /// fails closed.
    caller: Option<MlCaller>,
    rows: AtomicU64,
    slots: Arc<tokio::sync::Semaphore>,
    calls: OnceLock<Arc<FunctionCalls>>,
}

/// A session's ML functions: the provider, the limits and the running
/// statement's caller and budget.
#[derive(Debug)]
pub(crate) struct MlSession {
    provider: Arc<dyn MlProvider>,
    limits: MlLimits,
    current: Mutex<Option<Arc<MlStatement>>>,
}

impl MlSession {
    pub(crate) fn new(provider: Arc<dyn MlProvider>, limits: MlLimits) -> Self {
        MlSession {
            provider,
            limits,
            current: Mutex::new(None),
        }
    }

    /// Starts a statement's budget, under the caller at its start.
    pub(crate) fn begin(
        &self,
        query_id: &str,
        user: Option<&str>,
        role: Option<&str>,
        database: &str,
    ) {
        let caller = match (user, role) {
            (Some(user), Some(role)) => Some(MlCaller {
                user: user.to_owned(),
                role: role.to_owned(),
                database: database.to_owned(),
                query_id: query_id.to_owned(),
            }),
            _ => None,
        };
        let statement = Arc::new(MlStatement {
            caller,
            rows: AtomicU64::new(0),
            slots: Arc::new(tokio::sync::Semaphore::new(self.limits.concurrency)),
            calls: OnceLock::new(),
        });
        if let Ok(mut current) = self.current.lock() {
            *current = Some(statement);
        }
    }

    /// Counts the running statement's calls in `calls`.
    pub(crate) fn count_in(&self, calls: &Arc<FunctionCalls>) {
        if let Some(statement) = self.statement() {
            let _ = statement.calls.set(calls.clone());
        }
    }

    fn statement(&self) -> Option<Arc<MlStatement>> {
        self.current.lock().ok().and_then(|c| c.clone())
    }

    fn caller(&self, function: &str) -> Result<(Arc<MlStatement>, MlCaller)> {
        let statement = self.statement().ok_or_else(|| not_here(function))?;
        let caller = statement.caller.clone().ok_or_else(|| {
            LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                format!("{function} needs a signed-in user with an active role"),
            )
        })?;
        Ok((statement, caller))
    }

    /// The scoring function, to register with the session.
    pub(crate) fn predict_udf(self: &Arc<Self>) -> ScalarUDF {
        AsyncScalarUDF::new(Arc::new(PredictUdf {
            signature: Signature::variadic_any(Volatility::Volatile),
            session: self.clone(),
        }))
        .into_scalar_udf()
    }

    /// The forecast table function, to register with the session.
    pub(crate) fn forecast_function(self: &Arc<Self>) -> Arc<dyn TableFunctionImpl> {
        Arc::new(ForecastFunction {
            session: self.clone(),
        })
    }
}

fn external(e: LakeSpaceError) -> DataFusionError {
    DataFusionError::External(Box::new(e))
}

fn not_here(function: &str) -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::FeatureUnsupported,
        format!("{function} cannot be evaluated here"),
    )
}

fn exhausted(message: String, hint: &str) -> LakeSpaceError {
    LakeSpaceError::new(ErrorCode::ResourceExhausted, message).with_hint(hint)
}

fn timed_out(function: &str, limits: &MlLimits) -> LakeSpaceError {
    exhausted(
        format!(
            "{function} took longer than {} seconds",
            limits.timeout.as_secs()
        ),
        "try again with fewer rows, or later",
    )
}

// ---------------------------------------------------------------------------
// FORECAST

/// The columns of a forecast.
pub fn forecast_schema() -> SchemaRef {
    Arc::new(Schema::new(vec![
        Field::new(
            "timestamp",
            DataType::Timestamp(TimeUnit::Microsecond, None),
            true,
        ),
        Field::new("series", DataType::Utf8, true),
        Field::new("prediction", DataType::Float64, true),
        Field::new("lower", DataType::Float64, true),
        Field::new("upper", DataType::Float64, true),
    ]))
}

/// What one `FORECAST` call asks for.
#[derive(Debug, Clone, PartialEq, Eq)]
struct ForecastCall {
    model: String,
    horizon: u32,
    series: Option<String>,
    level: u32,
}

#[derive(Debug)]
struct ForecastFunction {
    session: Arc<MlSession>,
}

impl TableFunctionImpl for ForecastFunction {
    fn call_with_args(&self, args: TableFunctionArgs) -> DfResult<Arc<dyn TableProvider>> {
        let literal = |i: usize| match args.exprs().get(i) {
            Some(Expr::Literal(v, _)) => Some(v.clone()),
            _ => None,
        };
        let text = |v: Option<ScalarValue>| match v {
            Some(ScalarValue::Utf8(Some(s)) | ScalarValue::LargeUtf8(Some(s))) => Some(s),
            _ => None,
        };
        let number = |v: Option<ScalarValue>| match v {
            Some(ScalarValue::Int64(Some(n))) => u32::try_from(n).ok(),
            _ => None,
        };
        let internal = || external(LakeSpaceError::new(ErrorCode::Internal, "FORECAST call"));
        let model = text(literal(0)).ok_or_else(internal)?;
        let horizon = number(literal(1)).ok_or_else(internal)?;
        let series = text(literal(2)).filter(|s| !s.is_empty());
        let level = number(literal(3)).ok_or_else(internal)?;
        Ok(Arc::new(ForecastTable {
            session: self.session.clone(),
            call: ForecastCall {
                model,
                horizon,
                series,
                level,
            },
        }))
    }
}

#[derive(Debug)]
struct ForecastTable {
    session: Arc<MlSession>,
    call: ForecastCall,
}

#[async_trait]
impl TableProvider for ForecastTable {
    fn schema(&self) -> SchemaRef {
        forecast_schema()
    }

    fn table_type(&self) -> TableType {
        TableType::Temporary
    }

    async fn scan(
        &self,
        _state: &dyn Session,
        projection: Option<&[usize]>,
        _filters: &[Expr],
        _limit: Option<usize>,
    ) -> DfResult<Arc<dyn ExecutionPlan>> {
        let full = forecast_schema();
        let schema = match projection {
            Some(p) => Arc::new(full.project(p)?),
            None => full,
        };
        let properties = PlanProperties::new(
            EquivalenceProperties::new(schema.clone()),
            Partitioning::UnknownPartitioning(1),
            EmissionType::Final,
            Boundedness::Bounded,
        );
        Ok(Arc::new(ForecastExec {
            session: self.session.clone(),
            call: self.call.clone(),
            projection: projection.map(<[usize]>::to_vec),
            schema,
            properties: Arc::new(properties),
        }))
    }
}

/// Asks the app for the forecast when it runs.
struct ForecastExec {
    session: Arc<MlSession>,
    call: ForecastCall,
    projection: Option<Vec<usize>>,
    schema: SchemaRef,
    properties: Arc<PlanProperties>,
}

impl fmt::Debug for ForecastExec {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ForecastExec")
            .field("horizon", &self.call.horizon)
            .finish_non_exhaustive()
    }
}

impl DisplayAs for ForecastExec {
    fn fmt_as(&self, _t: DisplayFormatType, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "ForecastExec: horizon={}", self.call.horizon)
    }
}

impl ExecutionPlan for ForecastExec {
    fn name(&self) -> &str {
        "ForecastExec"
    }

    fn properties(&self) -> &Arc<PlanProperties> {
        &self.properties
    }

    fn children(&self) -> Vec<&Arc<dyn ExecutionPlan>> {
        vec![]
    }

    fn apply_expressions(
        &self,
        _f: &mut dyn FnMut(&Arc<dyn PhysicalExpr>) -> DfResult<TreeNodeRecursion>,
    ) -> DfResult<TreeNodeRecursion> {
        Ok(TreeNodeRecursion::Continue)
    }

    fn with_new_children(
        self: Arc<Self>,
        children: Vec<Arc<dyn ExecutionPlan>>,
    ) -> DfResult<Arc<dyn ExecutionPlan>> {
        if !children.is_empty() {
            return Err(DataFusionError::Internal(
                "ForecastExec has no input".into(),
            ));
        }
        Ok(self)
    }

    fn execute(
        &self,
        _partition: usize,
        _context: Arc<TaskContext>,
    ) -> DfResult<SendableRecordBatchStream> {
        let session = self.session.clone();
        let call = self.call.clone();
        let projection = self.projection.clone();
        let schema = self.schema.clone();
        let rows = futures::stream::once(async move {
            let batch = forecast(&session, call).await.map_err(external)?;
            match &projection {
                Some(p) => Ok(batch.project(p)?),
                None => Ok(batch),
            }
        });
        Ok(Box::pin(RecordBatchStreamAdapter::new(schema, rows)))
    }
}

async fn forecast(session: &MlSession, call: ForecastCall) -> Result<RecordBatch> {
    let (statement, caller) = session.caller("FORECAST")?;
    let limits = session.limits;
    if let Some(calls) = statement.calls.get() {
        calls.add("lakespace.forecast", 1);
    }
    let _slot = statement
        .slots
        .clone()
        .acquire_owned()
        .await
        .map_err(|_| not_here("FORECAST"))?;
    let request = ForecastRequest {
        caller,
        model: call.model,
        horizon: call.horizon,
        series: call.series,
        level: call.level,
    };
    let rows = tokio::time::timeout(limits.timeout, session.provider.forecast(request))
        .await
        .map_err(|_| timed_out("FORECAST", &limits))??;
    forecast_batch(&rows)
}

/// The forecast rows as a batch of [`forecast_schema`].
pub fn forecast_batch(rows: &[ForecastRow]) -> Result<RecordBatch> {
    let mut timestamps = StringBuilder::new();
    let mut series = StringBuilder::new();
    let mut numbers = [
        Float64Builder::with_capacity(rows.len()),
        Float64Builder::with_capacity(rows.len()),
        Float64Builder::with_capacity(rows.len()),
    ];
    for row in rows {
        timestamps.append_option(row.timestamp.as_deref());
        series.append_option(row.series.as_deref());
        numbers[0].append_option(row.prediction);
        numbers[1].append_option(row.lower);
        numbers[2].append_option(row.upper);
    }
    let text: ArrayRef = Arc::new(timestamps.finish());
    let strict = CastOptions {
        safe: false,
        ..CastOptions::default()
    };
    let when = cast_with_options(
        &text,
        &DataType::Timestamp(TimeUnit::Microsecond, None),
        &strict,
    )
    .map_err(|_| {
        LakeSpaceError::new(
            ErrorCode::Internal,
            "the ML service answered a forecast time that is not a timestamp",
        )
    })?;
    let [prediction, lower, upper]: [ArrayRef; 3] = numbers.map(|mut b| {
        let a: ArrayRef = Arc::new(b.finish());
        a
    });
    RecordBatch::try_new(
        forecast_schema(),
        vec![when, Arc::new(series.finish()), prediction, lower, upper],
    )
    .map_err(|e| LakeSpaceError::new(ErrorCode::Internal, format!("forecast rows: {e}")))
}

// ---------------------------------------------------------------------------
// PREDICT

/// The scoring function of one session.
struct PredictUdf {
    signature: Signature,
    session: Arc<MlSession>,
}

impl fmt::Debug for PredictUdf {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PredictUdf").finish_non_exhaustive()
    }
}

impl PartialEq for PredictUdf {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.session, &other.session)
    }
}

impl Eq for PredictUdf {}

impl Hash for PredictUdf {
    fn hash<H: Hasher>(&self, state: &mut H) {
        Arc::as_ptr(&self.session).hash(state);
    }
}

impl ScalarUDFImpl for PredictUdf {
    fn name(&self) -> &str {
        PREDICT_FUNCTION
    }

    fn signature(&self) -> &Signature {
        &self.signature
    }

    fn return_type(&self, _: &[DataType]) -> DfResult<DataType> {
        Ok(DataType::Utf8)
    }

    fn invoke_with_args(&self, _: ScalarFunctionArgs) -> DfResult<ColumnarValue> {
        // The planner runs async functions in their own operator only.
        Err(external(not_here("PREDICT")))
    }
}

#[async_trait]
impl AsyncScalarUDFImpl for PredictUdf {
    fn ideal_batch_size(&self) -> Option<usize> {
        Some(self.session.limits.batch_rows)
    }

    async fn invoke_async_with_args(&self, args: ScalarFunctionArgs) -> DfResult<ColumnarValue> {
        let rows = args.number_rows;
        let Some((model, columns)) = args.args.split_first() else {
            return Err(external(not_here("PREDICT")));
        };
        let model = match model {
            ColumnarValue::Scalar(ScalarValue::Utf8(Some(m))) => Some(m.clone()),
            ColumnarValue::Array(a) if !a.is_empty() => {
                let text = cast(a, &DataType::Utf8)?;
                text.as_any()
                    .downcast_ref::<StringArray>()
                    .filter(|t| !t.is_null(0))
                    .map(|t| t.value(0).to_owned())
            }
            _ => None,
        }
        .ok_or_else(|| external(not_here("PREDICT")))?;
        let mut fields = Vec::with_capacity(columns.len());
        let mut arrays = Vec::with_capacity(columns.len());
        for (column, field) in columns.iter().zip(args.arg_fields.iter().skip(1)) {
            let array = column.to_array(rows)?;
            fields.push(Field::new(field.name(), array.data_type().clone(), true));
            arrays.push(array);
        }
        let batch = RecordBatch::try_new(Arc::new(Schema::new(fields)), arrays)?;
        let answers = self.answers(&model, &batch).await.map_err(external)?;
        let mut out = StringBuilder::with_capacity(rows, 0);
        for value in answers {
            out.append_option(value);
        }
        Ok(ColumnarValue::Array(Arc::new(out.finish())))
    }
}

impl PredictUdf {
    async fn answers(&self, model: &str, batch: &RecordBatch) -> Result<Vec<Option<String>>> {
        let session = &self.session;
        let (statement, caller) = session.caller("PREDICT")?;
        let limits = session.limits;
        let rows = batch.num_rows();
        if let Some(calls) = statement.calls.get() {
            calls.add("lakespace.predict", rows);
        }
        let mut values = Vec::with_capacity(rows);
        let mut start = 0;
        while start < rows {
            let length = limits.batch_rows.min(rows - start);
            let total = statement
                .rows
                .fetch_add(length as u64, Ordering::AcqRel)
                .saturating_add(length as u64);
            if total > limits.max_rows {
                return Err(exhausted(
                    format!("the statement scored more than {} rows", limits.max_rows),
                    "filter the rows before PREDICT, or ask an administrator to raise the gateway's ML row limit",
                ));
            }
            let chunk = batch.slice(start, length);
            let mut writer = arrow::json::ArrayWriter::new(Vec::new());
            writer
                .write_batches(&[&chunk])
                .and_then(|()| writer.finish())
                .map_err(|_| {
                    LakeSpaceError::new(
                        ErrorCode::TypeMismatch,
                        "PREDICT cannot send a column of this type to the model",
                    )
                    .with_hint("cast the column to a number or text in the INPUT query")
                })?;
            let rows_json = String::from_utf8(writer.into_inner())
                .map_err(|_| LakeSpaceError::new(ErrorCode::Internal, "PREDICT rows"))?;
            let _slot = statement
                .slots
                .clone()
                .acquire_owned()
                .await
                .map_err(|_| not_here("PREDICT"))?;
            let request = PredictRequest {
                caller: caller.clone(),
                model: model.to_owned(),
                rows_json: if rows_json.is_empty() {
                    "[]".into()
                } else {
                    rows_json
                },
                rows: length,
            };
            let answer = tokio::time::timeout(limits.timeout, session.provider.predict(request))
                .await
                .map_err(|_| timed_out("PREDICT", &limits))??;
            if answer.len() != length {
                return Err(LakeSpaceError::new(
                    ErrorCode::Internal,
                    "the ML service answered PREDICT the wrong number of rows",
                ));
            }
            values.extend(answer);
            start += length;
        }
        Ok(values)
    }
}

// ---------------------------------------------------------------------------
// Lowering

fn syntax(function: &str, message: impl Into<String>) -> LakeSpaceError {
    let hint = if function == "FORECAST" {
        "write TABLE(FORECAST(MODEL => m, HORIZON => n [, SERIES => 's'] [, LEVEL => 95]))"
    } else {
        "write TABLE(PREDICT(MODEL => m, INPUT => (SELECT ...)))"
    };
    LakeSpaceError::new(ErrorCode::SyntaxError, message).with_hint(hint)
}

fn unavailable(function: &str) -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::FeatureUnsupported,
        format!("{function} is not available on this gateway"),
    )
    .with_hint("ask an administrator to connect the gateway to the LakeSpace app's ML service")
}

fn named(name: &sqlparser::ast::ObjectName, function: &str) -> bool {
    matches!(name.0.as_slice(), [ObjectNamePart::Identifier(id)]
        if id.quote_style.is_none() && id.value.eq_ignore_ascii_case(function))
}

/// A model reference: a one-part name (folded unless quoted) or a string.
fn model_name(function: &str, e: &SqlExpr) -> Result<String> {
    match e {
        SqlExpr::Identifier(id) if id.quote_style.is_none() => Ok(id.value.to_lowercase()),
        SqlExpr::Identifier(id) => Ok(id.value.clone()),
        SqlExpr::Value(v) => match &v.value {
            Value::SingleQuotedString(s) if !s.is_empty() => Ok(s.clone()),
            _ => Err(syntax(
                function,
                format!("{function} MODEL is a model name"),
            )),
        },
        _ => Err(syntax(
            function,
            format!("{function} MODEL is a model name in the current database"),
        )),
    }
}

fn whole_number(function: &str, key: &str, e: &SqlExpr, range: (u32, u32)) -> Result<u32> {
    let n = match e {
        SqlExpr::Value(v) => match &v.value {
            Value::Number(n, _) => n.parse::<u32>().ok(),
            _ => None,
        },
        _ => None,
    };
    n.filter(|n| (range.0..=range.1).contains(n))
        .ok_or_else(|| {
            syntax(
                function,
                format!(
                    "{function} {key} is a whole number from {} to {}",
                    range.0, range.1
                ),
            )
        })
}

/// The named arguments of one call, upper-cased, each given once.
fn arguments<'a>(
    function: &str,
    args: &'a FunctionArguments,
    allowed: &[&str],
) -> Result<Vec<(String, &'a SqlExpr)>> {
    let FunctionArguments::List(list) = args else {
        return Err(syntax(function, format!("{function} needs MODEL => m")));
    };
    let mut out: Vec<(String, &SqlExpr)> = Vec::new();
    for a in &list.args {
        let FunctionArg::Named {
            name,
            arg: FunctionArgExpr::Expr(e),
            ..
        } = a
        else {
            return Err(syntax(function, format!("{function} arguments are named")));
        };
        let key = name.value.to_ascii_uppercase();
        if !allowed.contains(&key.as_str()) {
            return Err(syntax(
                function,
                format!("{function} has no argument {}", name.value.to_lowercase()),
            ));
        }
        if out.iter().any(|(k, _)| *k == key) {
            return Err(syntax(
                function,
                format!("{function} argument {} is given twice", key.to_lowercase()),
            ));
        }
        out.push((key, e));
    }
    Ok(out)
}

fn get<'a>(args: &[(String, &'a SqlExpr)], key: &str) -> Option<&'a SqlExpr> {
    args.iter().find(|(k, _)| k == key).map(|(_, e)| *e)
}

fn quote_string(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

fn quote_identifier(s: &str) -> String {
    format!("\"{}\"", s.replace('"', "\"\""))
}

/// Parses `SELECT * FROM <factor>` and returns the factor.
fn parse_factor(sql: &str) -> Result<TableFactor> {
    let internal = || LakeSpaceError::new(ErrorCode::Internal, "ML function lowering");
    let query = Parser::new(&LakeSpaceDialect::new())
        .try_with_sql(&format!("SELECT * FROM {sql}"))
        .and_then(|mut p| p.parse_query())
        .map_err(|_| internal())?;
    let SetExpr::Select(select) = *query.body else {
        return Err(internal());
    };
    select
        .from
        .into_iter()
        .next()
        .map(|t| t.relation)
        .ok_or_else(internal)
}

fn forecast_factor(f: &sqlparser::ast::Function, alias: Option<TableAlias>) -> Result<TableFactor> {
    const F: &str = "FORECAST";
    let args = arguments(F, &f.args, &["MODEL", "HORIZON", "SERIES", "LEVEL"])?;
    let model = model_name(
        F,
        get(&args, "MODEL").ok_or_else(|| syntax(F, "FORECAST needs MODEL => m"))?,
    )?;
    let horizon = whole_number(
        F,
        "HORIZON",
        get(&args, "HORIZON").ok_or_else(|| syntax(F, "FORECAST needs HORIZON => n"))?,
        (1, 10_000),
    )?;
    let series = match get(&args, "SERIES") {
        None => String::new(),
        Some(SqlExpr::Value(v)) => match &v.value {
            Value::SingleQuotedString(s) => s.clone(),
            _ => return Err(syntax(F, "FORECAST SERIES is a string")),
        },
        Some(_) => return Err(syntax(F, "FORECAST SERIES is a string")),
    };
    let level = match get(&args, "LEVEL") {
        None => 95,
        Some(e) => whole_number(F, "LEVEL", e, (1, 99))?,
    };
    let mut factor = parse_factor(&format!(
        "{FORECAST_FUNCTION}({}, {horizon}, {}, {level}) AS forecast",
        quote_string(&model),
        quote_string(&series),
    ))?;
    if let (Some(alias), TableFactor::Table { alias: slot, .. }) = (alias, &mut factor) {
        *slot = Some(alias);
    }
    Ok(factor)
}

/// A `PREDICT` waiting for its input's columns: the marker's alias, the
/// model and the alias the statement gave it.
#[derive(Debug, Clone)]
pub(crate) struct PredictJob {
    marker: String,
    model: String,
    alias: Option<TableAlias>,
}

fn predict_marker(
    f: &sqlparser::ast::Function,
    alias: Option<TableAlias>,
    n: usize,
) -> Result<(TableFactor, PredictJob)> {
    const F: &str = "PREDICT";
    let args = arguments(F, &f.args, &["MODEL", "INPUT"])?;
    let model = model_name(
        F,
        get(&args, "MODEL").ok_or_else(|| syntax(F, "PREDICT needs MODEL => m"))?,
    )?;
    let Some(SqlExpr::Subquery(input)) = get(&args, "INPUT") else {
        return Err(syntax(F, "PREDICT INPUT is a query in parentheses"));
    };
    let marker = format!("{MARKER}{n}");
    let mut factor = parse_factor(&format!("(SELECT 1) AS {}", quote_identifier(&marker)))?;
    if let TableFactor::Derived { subquery, .. } = &mut factor {
        *subquery = input.clone();
    }
    Ok((
        factor,
        PredictJob {
            marker,
            model,
            alias,
        },
    ))
}

struct Lower {
    available: bool,
    jobs: Vec<PredictJob>,
    error: Option<LakeSpaceError>,
}

impl Lower {
    fn replace(&mut self, t: &mut TableFactor) -> Result<()> {
        let (function, f, alias) = match t {
            TableFactor::TableFunction {
                expr: SqlExpr::Function(f),
                alias,
            } if named(&f.name, "FORECAST") => ("FORECAST", f.clone(), alias.take()),
            TableFactor::TableFunction {
                expr: SqlExpr::Function(f),
                alias,
            } if named(&f.name, "PREDICT") => ("PREDICT", f.clone(), alias.take()),
            _ => return Ok(()),
        };
        if !self.available {
            return Err(unavailable(function));
        }
        if function == "FORECAST" {
            *t = forecast_factor(&f, alias)?;
        } else {
            let (factor, job) = predict_marker(&f, alias, self.jobs.len())?;
            *t = factor;
            self.jobs.push(job);
        }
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

/// Lowers each `TABLE(FORECAST(...))` and marks each `TABLE(PREDICT(...))`;
/// returns the predictions [`input_of`] and [`apply_predict`] finish.
/// `available` is whether the session has the ML provider.
pub(crate) fn lower(query: &mut Query, available: bool) -> Result<Vec<PredictJob>> {
    let mut v = Lower {
        available,
        jobs: Vec::new(),
        error: None,
    };
    let _ = query.visit(&mut v);
    match v.error {
        Some(e) => Err(e),
        None => Ok(v.jobs),
    }
}

/// Runs `f` on the marker subquery of `job`.
fn with_marker<T>(
    query: &mut Query,
    job: &PredictJob,
    mut f: impl FnMut(&mut TableFactor) -> T,
) -> Option<T> {
    struct Find<'a, T, F> {
        marker: &'a str,
        f: &'a mut F,
        answer: PhantomData<T>,
    }
    impl<T, F: FnMut(&mut TableFactor) -> T> VisitorMut for Find<'_, T, F> {
        type Break = T;

        fn pre_visit_table_factor(&mut self, t: &mut TableFactor) -> ControlFlow<T> {
            if let TableFactor::Derived {
                alias: Some(alias), ..
            } = t
                && alias.name.value == self.marker
            {
                return ControlFlow::Break((self.f)(t));
            }
            ControlFlow::Continue(())
        }
    }
    match query.visit(&mut Find {
        marker: &job.marker,
        f: &mut f,
        answer: PhantomData,
    }) {
        ControlFlow::Break(t) => Some(t),
        ControlFlow::Continue(()) => None,
    }
}

/// The input query of `job`, to plan for its columns. It carries the
/// statement's `WITH`, so the input can read the statement's CTEs.
pub(crate) fn input_of(query: &mut Query, job: &PredictJob) -> Result<Query> {
    let with = query.with.clone();
    with_marker(query, job, |t| match t {
        TableFactor::Derived { subquery, .. } => {
            let mut input = (**subquery).clone();
            if input.with.is_none() {
                input.with = with.clone();
            }
            Some(input)
        }
        _ => None,
    })
    .flatten()
    .ok_or_else(|| LakeSpaceError::new(ErrorCode::Internal, "PREDICT marker"))
}

/// Replaces the marker of `job` with the scored query, given its input's
/// columns.
pub(crate) fn apply_predict(
    query: &mut Query,
    job: &PredictJob,
    input: &DFSchemaRef,
) -> Result<()> {
    let names: Vec<String> = input.fields().iter().map(|f| f.name().clone()).collect();
    if names.iter().any(|n| n.eq_ignore_ascii_case("prediction")) {
        return Err(LakeSpaceError::new(
            ErrorCode::ObjectExists,
            "the PREDICT INPUT already has a column named prediction",
        )
        .with_hint("rename that column in the INPUT query"));
    }
    if names.is_empty() {
        return Err(syntax("PREDICT", "PREDICT INPUT returns no columns"));
    }
    let columns = names
        .iter()
        .map(|n| format!("{}.{}", quote_identifier(INPUT), quote_identifier(n)))
        .collect::<Vec<_>>()
        .join(", ");
    let mut scored = parse_factor(&format!(
        "(SELECT {columns}, PARSE_JSON({PREDICT_FUNCTION}({}, {columns})) AS prediction \
         FROM (SELECT 1) AS {}) AS predict",
        quote_string(&job.model),
        quote_identifier(INPUT),
    ))?;
    let mut replaced = false;
    with_marker(query, job, |t| {
        let TableFactor::Derived {
            subquery: input, ..
        } = t
        else {
            return;
        };
        let TableFactor::Derived {
            subquery: outer,
            alias,
            ..
        } = &mut scored
        else {
            return;
        };
        let SetExpr::Select(select) = outer.body.as_mut() else {
            return;
        };
        let Some(TableFactor::Derived { subquery, .. }) =
            select.from.first_mut().map(|f| &mut f.relation)
        else {
            return;
        };
        *subquery = input.clone();
        if let Some(a) = job.alias.clone() {
            *alias = Some(a);
        }
        *t = scored.clone();
        replaced = true;
    });
    if replaced {
        Ok(())
    } else {
        Err(LakeSpaceError::new(ErrorCode::Internal, "PREDICT marker"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use arrow::array::{AsArray, Float64Array};
    use arrow::datatypes::TimestampMicrosecondType;

    fn parse(sql: &str) -> Query {
        *Parser::new(&LakeSpaceDialect::new())
            .try_with_sql(sql)
            .unwrap()
            .parse_query()
            .unwrap()
    }

    #[test]
    fn forecast_becomes_the_internal_table_function() {
        let mut q = parse(
            "SELECT * FROM TABLE(FORECAST(MODEL => Demand, HORIZON => 14, SERIES => 'north')) AS f",
        );
        assert!(lower(&mut q, true).unwrap().is_empty());
        let sql = q.to_string();
        assert!(
            sql.contains("lakespace$forecast('demand', 14, 'north', 95) AS f"),
            "{sql}"
        );
        let mut q = parse("SELECT * FROM TABLE(FORECAST(MODEL => 'Daily''s', HORIZON => 3))");
        lower(&mut q, true).unwrap();
        assert!(
            q.to_string()
                .contains("lakespace$forecast('Daily''s', 3, '', 95) AS forecast")
        );
    }

    #[test]
    fn forecast_arguments_are_checked() {
        for (sql, message) in [
            ("TABLE(FORECAST(MODEL => m))", "needs HORIZON"),
            ("TABLE(FORECAST(HORIZON => 3))", "needs MODEL"),
            (
                "TABLE(FORECAST(MODEL => m, HORIZON => 0))",
                "HORIZON is a whole number",
            ),
            (
                "TABLE(FORECAST(MODEL => m, HORIZON => 3, LEVEL => 100))",
                "LEVEL",
            ),
            (
                "TABLE(FORECAST(MODEL => m, HORIZON => 3, SERIES => north))",
                "SERIES is a string",
            ),
            ("TABLE(FORECAST(MODEL => a.b, HORIZON => 3))", "model name"),
            (
                "TABLE(FORECAST(MODEL => m, HORIZON => 3, STEPS => 2))",
                "no argument steps",
            ),
            (
                "TABLE(FORECAST(MODEL => m, HORIZON => 3, HORIZON => 4))",
                "given twice",
            ),
        ] {
            let mut q = parse(&format!("SELECT * FROM {sql}"));
            let e = lower(&mut q, true).unwrap_err();
            assert_eq!(e.code, ErrorCode::SyntaxError, "{sql}");
            assert!(e.message.contains(message), "{sql}: {}", e.message);
        }
    }

    #[test]
    fn without_the_ml_service_both_forms_are_refused() {
        for sql in [
            "SELECT * FROM TABLE(FORECAST(MODEL => m, HORIZON => 3))",
            "SELECT * FROM TABLE(PREDICT(MODEL => m, INPUT => (SELECT 1 AS a)))",
        ] {
            let e = lower(&mut parse(sql), false).unwrap_err();
            assert_eq!(e.code, ErrorCode::FeatureUnsupported, "{sql}");
        }
    }

    #[test]
    fn predict_scores_its_input_columns() {
        let mut q = parse(
            "WITH c AS (SELECT 1 AS visits) \
             SELECT * FROM TABLE(PREDICT(MODEL => churn, INPUT => (SELECT visits, spend FROM c))) AS p",
        );
        let jobs = lower(&mut q, true).unwrap();
        assert_eq!(jobs.len(), 1);
        let input = input_of(&mut q, &jobs[0]).unwrap();
        assert!(input.with.is_some(), "the input keeps the statement's CTEs");
        let schema = Arc::new(
            datafusion::common::DFSchema::try_from(Schema::new(vec![
                Field::new("visits", DataType::Int64, true),
                Field::new("spend", DataType::Float64, true),
            ]))
            .unwrap(),
        );
        apply_predict(&mut q, &jobs[0], &schema).unwrap();
        let sql = q.to_string();
        assert!(
            sql.contains(
                "PARSE_JSON(lakespace$predict('churn', \"lakespace$predict$in\".\"visits\", \
                 \"lakespace$predict$in\".\"spend\")) AS prediction"
            ),
            "{sql}"
        );
        assert!(sql.contains("(SELECT visits, spend FROM c) AS \"lakespace$predict$in\") AS p"));
    }

    #[test]
    fn predict_needs_a_query_and_a_free_prediction_column() {
        let mut q = parse("SELECT * FROM TABLE(PREDICT(MODEL => m, INPUT => t))");
        assert!(
            lower(&mut q, true)
                .unwrap_err()
                .message
                .contains("INPUT is a query")
        );
        let mut q =
            parse("SELECT * FROM TABLE(PREDICT(MODEL => m, INPUT => (SELECT 1 AS prediction)))");
        let jobs = lower(&mut q, true).unwrap();
        let schema = Arc::new(
            datafusion::common::DFSchema::try_from(Schema::new(vec![Field::new(
                "prediction",
                DataType::Int64,
                true,
            )]))
            .unwrap(),
        );
        let e = apply_predict(&mut q, &jobs[0], &schema).unwrap_err();
        assert!(e.message.contains("already has a column named prediction"));
    }

    #[test]
    fn forecast_rows_become_a_batch() {
        let batch = forecast_batch(&[
            ForecastRow {
                timestamp: Some("2026-01-02T00:00:00".into()),
                series: Some("north".into()),
                prediction: Some(1.5),
                lower: Some(1.0),
                upper: Some(2.0),
            },
            ForecastRow::default(),
        ])
        .unwrap();
        assert_eq!(batch.num_rows(), 2);
        let when = batch.column(0).as_primitive::<TimestampMicrosecondType>();
        assert_eq!(when.value(0), 1_767_312_000_000_000);
        assert!(when.is_null(1));
        let p = batch
            .column(2)
            .as_any()
            .downcast_ref::<Float64Array>()
            .unwrap();
        assert_eq!(p.value(0), 1.5);
        let bad = forecast_batch(&[ForecastRow {
            timestamp: Some("tomorrow".into()),
            ..ForecastRow::default()
        }]);
        assert_eq!(bad.unwrap_err().code, ErrorCode::Internal);
    }

    #[test]
    fn limits_are_checked() {
        assert!(MlLimits::default().check().is_ok());
        let l = MlLimits {
            batch_rows: 0,
            ..MlLimits::default()
        };
        assert!(l.check().is_err());
    }
}
