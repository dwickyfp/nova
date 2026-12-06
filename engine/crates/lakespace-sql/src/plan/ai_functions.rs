//! The registered AI functions: `AI_COMPLETE`, `AI_SENTIMENT`,
//! `AI_CLASSIFY`, `AI_SUMMARIZE`, `AI_EXTRACT`, `AI_TRANSLATE` and
//! `AI_FILTER` (grammar/ai_functions.md).
//!
//! **What.** Each is a scalar function of text arguments whose value comes
//! from the AI provider an administrator selected for it in LakeStudio.
//! `AI_FILTER` returns `BOOLEAN`; the others return `STRING`.
//!
//! **Why.** StarRocks ran them as global UDFs that called the provider
//! from the engine with a token in the function body, so the engine never
//! knew who ran the SQL and nothing bounded what one statement could spend.
//! Here the engine asks the app's AI service through an internal API
//! ([`AiProvider`]) with the caller's identity (user, active role and query
//! ID), so the service applies its provider configuration, keys and
//! metering per caller, and the engine bounds each statement.
//!
//! **How.**
//! - A function is a DataFusion async function: the planner gives it its
//!   own operator ([`datafusion::physical_plan::async_func`]), which
//!   evaluates it on batches of at most [`AiLimits::batch_rows`] rows. A row
//!   with a `NULL` argument is not sent and its value is `NULL`.
//! - Every statement gets a fresh budget when it begins
//!   ([`AiSession::begin`]): at most [`AiLimits::concurrency`] requests in
//!   flight, [`AiLimits::max_rows`] rows sent and [`AiLimits::max_tokens`]
//!   tokens spent (the cost cap). A request waits at most
//!   [`AiLimits::timeout`]. Past a limit the statement fails with
//!   `LAKESPACE_RESOURCE_EXHAUSTED`; a request already sent is paid, so the
//!   token cap can be passed by the last batch, never by a later one.
//! - The functions are volatile: a query that calls one is never served
//!   from the result cache, and every evaluation is a request.
//! - Calls are counted in `DESCRIBE QUERY`'s `function_calls` as
//!   `lakespace.ai_<name>`, by the rows evaluated (rows with a `NULL`
//!   argument included).
//! - The provider's key, endpoint and prompt stay in the app; the engine
//!   holds only the internal API's address and its service token.

use std::fmt;
use std::hash::{Hash, Hasher};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use arrow::array::{Array, ArrayRef, BooleanBuilder, StringArray, StringBuilder};
use arrow::compute::cast;
use arrow::datatypes::DataType;
use async_trait::async_trait;
use datafusion::common::Result as DfResult;
use datafusion::error::DataFusionError;
use datafusion::logical_expr::async_udf::{AsyncScalarUDF, AsyncScalarUDFImpl};
use datafusion::logical_expr::{
    ColumnarValue, ScalarFunctionArgs, ScalarUDF, ScalarUDFImpl, Signature, Volatility,
};

use super::function_calls::FunctionCalls;
use crate::error::{ErrorCode, LakeSpaceError, Result};

/// One of the registered AI functions.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AiFunction {
    /// `AI_COMPLETE(prompt)`: the model's answer to `prompt`.
    Complete,
    /// `AI_SENTIMENT(text)`: a JSON object with `sentiment` and `confidence`.
    Sentiment,
    /// `AI_CLASSIFY(text, categories)`: one of the comma-separated categories.
    Classify,
    /// `AI_SUMMARIZE(text)`: a summary in two or three sentences.
    Summarize,
    /// `AI_EXTRACT(text, json_schema)`: JSON matching the schema.
    Extract,
    /// `AI_TRANSLATE(text, language)`: the text in the language.
    Translate,
    /// `AI_FILTER(text, criteria)`: whether the text matches the criteria.
    Filter,
}

impl AiFunction {
    /// Every AI function.
    pub const ALL: [AiFunction; 7] = [
        AiFunction::Complete,
        AiFunction::Sentiment,
        AiFunction::Classify,
        AiFunction::Summarize,
        AiFunction::Extract,
        AiFunction::Translate,
        AiFunction::Filter,
    ];

    /// The function's SQL name, for example `AI_COMPLETE`.
    pub fn sql_name(self) -> &'static str {
        match self {
            AiFunction::Complete => "AI_COMPLETE",
            AiFunction::Sentiment => "AI_SENTIMENT",
            AiFunction::Classify => "AI_CLASSIFY",
            AiFunction::Summarize => "AI_SUMMARIZE",
            AiFunction::Extract => "AI_EXTRACT",
            AiFunction::Translate => "AI_TRANSLATE",
            AiFunction::Filter => "AI_FILTER",
        }
    }

    /// The function type the AI service configures it under, for example
    /// `complete`.
    pub fn kind(self) -> &'static str {
        match self {
            AiFunction::Complete => "complete",
            AiFunction::Sentiment => "sentiment",
            AiFunction::Classify => "classify",
            AiFunction::Summarize => "summarize",
            AiFunction::Extract => "extract",
            AiFunction::Translate => "translate",
            AiFunction::Filter => "filter",
        }
    }

    /// How many arguments it takes.
    pub fn arity(self) -> usize {
        match self {
            AiFunction::Complete | AiFunction::Sentiment | AiFunction::Summarize => 1,
            _ => 2,
        }
    }

    /// The name its calls are counted under in `function_calls`.
    pub fn counted_as(self) -> String {
        format!("lakespace.{}", self.sql_name().to_lowercase())
    }

    fn returns(self) -> DataType {
        match self {
            AiFunction::Filter => DataType::Boolean,
            _ => DataType::Utf8,
        }
    }
}

/// Who runs the statement that calls an AI function.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AiCaller {
    /// The signed-in user.
    pub user: String,
    /// The active role.
    pub role: String,
    /// The statement's query ID.
    pub query_id: String,
}

/// One request to the AI service: the rows of one batch, each the
/// function's arguments in order.
#[derive(Debug, Clone)]
pub struct AiRequest {
    pub function: AiFunction,
    pub caller: AiCaller,
    pub rows: Vec<Vec<String>>,
}

/// The AI service's answer: one value per row, in order, and the tokens
/// the request spent.
#[derive(Debug, Clone, Default)]
pub struct AiAnswer {
    pub results: Vec<Option<String>>,
    pub tokens: u64,
}

/// The AI service the functions call. The gateway's implementation calls
/// the app's internal API; errors carry a code and never the provider's
/// own message, which can quote the request.
#[async_trait]
pub trait AiProvider: Send + Sync + fmt::Debug {
    async fn invoke(&self, request: AiRequest) -> Result<AiAnswer>;
}

/// What one statement may spend on AI functions.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AiLimits {
    /// Rows per request (1 to 256).
    pub batch_rows: usize,
    /// Requests in flight per statement (1 to 64).
    pub concurrency: usize,
    /// How long one request may take.
    pub timeout: Duration,
    /// Rows a statement may send.
    pub max_rows: u64,
    /// Tokens a statement may spend: its cost cap.
    pub max_tokens: u64,
}

impl Default for AiLimits {
    fn default() -> Self {
        AiLimits {
            batch_rows: 16,
            concurrency: 4,
            timeout: Duration::from_secs(60),
            max_rows: 10_000,
            max_tokens: 1_000_000,
        }
    }
}

impl AiLimits {
    /// Refuses limits out of range, naming the field.
    pub fn check(&self) -> std::result::Result<(), String> {
        if !(1..=256).contains(&self.batch_rows) {
            return Err("batch_rows must be 1 to 256".into());
        }
        if !(1..=64).contains(&self.concurrency) {
            return Err("concurrency must be 1 to 64".into());
        }
        if self.timeout.is_zero() || self.timeout > Duration::from_secs(600) {
            return Err("timeout must be 1 to 600 seconds".into());
        }
        if self.max_rows == 0 || self.max_tokens == 0 {
            return Err("max_rows and max_tokens must be positive".into());
        }
        Ok(())
    }
}

/// One statement's budget.
#[derive(Debug)]
struct AiStatement {
    /// `None` when the session has no user or no active role: a call then
    /// fails closed.
    caller: Option<AiCaller>,
    rows: AtomicU64,
    tokens: AtomicU64,
    slots: Arc<tokio::sync::Semaphore>,
    calls: OnceLock<Arc<FunctionCalls>>,
}

/// A session's AI functions: the provider, the limits and the budget of
/// the statement running.
#[derive(Debug)]
pub(crate) struct AiSession {
    provider: Arc<dyn AiProvider>,
    limits: AiLimits,
    current: Mutex<Option<Arc<AiStatement>>>,
}

impl AiSession {
    pub(crate) fn new(provider: Arc<dyn AiProvider>, limits: AiLimits) -> Self {
        AiSession {
            provider,
            limits,
            current: Mutex::new(None),
        }
    }

    /// Starts a statement's budget, under the caller at its start.
    pub(crate) fn begin(&self, query_id: &str, user: Option<&str>, role: Option<&str>) {
        let caller = match (user, role) {
            (Some(user), Some(role)) => Some(AiCaller {
                user: user.to_owned(),
                role: role.to_owned(),
                query_id: query_id.to_owned(),
            }),
            _ => None,
        };
        let statement = Arc::new(AiStatement {
            caller,
            rows: AtomicU64::new(0),
            tokens: AtomicU64::new(0),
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

    fn statement(&self) -> Option<Arc<AiStatement>> {
        self.current.lock().ok().and_then(|c| c.clone())
    }

    /// The functions, to register with the session.
    pub(crate) fn udfs(self: &Arc<Self>) -> Vec<ScalarUDF> {
        AiFunction::ALL
            .into_iter()
            .map(|function| {
                AsyncScalarUDF::new(Arc::new(AiUdf {
                    function,
                    name: function.sql_name().to_lowercase(),
                    signature: Signature::string(function.arity(), Volatility::Volatile),
                    session: self.clone(),
                }))
                .into_scalar_udf()
            })
            .collect()
    }
}

/// One AI function of one session.
struct AiUdf {
    function: AiFunction,
    name: String,
    signature: Signature,
    session: Arc<AiSession>,
}

impl fmt::Debug for AiUdf {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AiUdf").field("name", &self.name).finish()
    }
}

impl PartialEq for AiUdf {
    fn eq(&self, other: &Self) -> bool {
        self.function == other.function && Arc::ptr_eq(&self.session, &other.session)
    }
}

impl Eq for AiUdf {}

impl Hash for AiUdf {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.function.hash(state);
        Arc::as_ptr(&self.session).hash(state);
    }
}

impl ScalarUDFImpl for AiUdf {
    fn name(&self) -> &str {
        &self.name
    }

    fn signature(&self) -> &Signature {
        &self.signature
    }

    fn return_type(&self, _: &[DataType]) -> DfResult<DataType> {
        Ok(self.function.returns())
    }

    fn invoke_with_args(&self, _: ScalarFunctionArgs) -> DfResult<ColumnarValue> {
        // The planner runs async functions in their own operator only.
        Err(external(not_here(self.function)))
    }
}

fn external(e: LakeSpaceError) -> DataFusionError {
    DataFusionError::External(Box::new(e))
}

fn not_here(function: AiFunction) -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::FeatureUnsupported,
        format!("{} cannot be evaluated here", function.sql_name()),
    )
    .with_hint("call AI functions in a query's select list, WHERE or GROUP BY")
}

fn exhausted(message: String, hint: &str) -> LakeSpaceError {
    LakeSpaceError::new(ErrorCode::ResourceExhausted, message).with_hint(hint)
}

#[async_trait]
impl AsyncScalarUDFImpl for AiUdf {
    fn ideal_batch_size(&self) -> Option<usize> {
        Some(self.session.limits.batch_rows)
    }

    async fn invoke_async_with_args(&self, args: ScalarFunctionArgs) -> DfResult<ColumnarValue> {
        let rows = args.number_rows;
        let mut columns: Vec<StringArray> = Vec::with_capacity(args.args.len());
        for arg in &args.args {
            let array: ArrayRef = cast(&arg.to_array(rows)?, &DataType::Utf8)?;
            let Some(strings) = array.as_any().downcast_ref::<StringArray>() else {
                return Err(external(LakeSpaceError::new(
                    ErrorCode::TypeMismatch,
                    format!("{} takes text arguments", self.function.sql_name()),
                )));
            };
            columns.push(strings.clone());
        }
        let answers = self.answers(&columns, rows).await.map_err(external)?;
        Ok(ColumnarValue::Array(self.array(answers)))
    }
}

impl AiUdf {
    /// The value of every row: `None` for a row with a `NULL` argument or
    /// without an answer.
    async fn answers(&self, columns: &[StringArray], rows: usize) -> Result<Vec<Option<String>>> {
        let function = self.function;
        let session = &self.session;
        let statement = session.statement().ok_or_else(|| not_here(function))?;
        if let Some(calls) = statement.calls.get() {
            calls.add(&function.counted_as(), rows);
        }
        let mut sent: Vec<usize> = Vec::new();
        let mut payload: Vec<Vec<String>> = Vec::new();
        for row in 0..rows {
            if columns.iter().any(|c| c.is_null(row)) {
                continue;
            }
            sent.push(row);
            payload.push(columns.iter().map(|c| c.value(row).to_owned()).collect());
        }
        let mut values = vec![None; rows];
        if payload.is_empty() {
            return Ok(values);
        }
        let caller = statement.caller.clone().ok_or_else(|| {
            LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                format!(
                    "{} needs a signed-in user with an active role",
                    function.sql_name()
                ),
            )
        })?;
        let limits = session.limits;
        let mut position = 0;
        for chunk in payload.chunks(limits.batch_rows) {
            let total = statement
                .rows
                .fetch_add(chunk.len() as u64, Ordering::AcqRel)
                .saturating_add(chunk.len() as u64);
            if total > limits.max_rows {
                return Err(exhausted(
                    format!(
                        "the statement sent more than {} rows to AI functions",
                        limits.max_rows
                    ),
                    "filter the rows before calling the function, or ask an administrator to raise the gateway's AI row limit",
                ));
            }
            if statement.tokens.load(Ordering::Acquire) >= limits.max_tokens {
                return Err(cost_cap(limits.max_tokens));
            }
            let _slot = statement
                .slots
                .clone()
                .acquire_owned()
                .await
                .map_err(|_| not_here(function))?;
            let request = AiRequest {
                function,
                caller: caller.clone(),
                rows: chunk.to_vec(),
            };
            let answer = tokio::time::timeout(limits.timeout, session.provider.invoke(request))
                .await
                .map_err(|_| {
                    exhausted(
                        format!(
                            "{} took longer than {} seconds",
                            function.sql_name(),
                            limits.timeout.as_secs()
                        ),
                        "try again with fewer rows, or later",
                    )
                })??;
            let spent = statement
                .tokens
                .fetch_add(answer.tokens, Ordering::AcqRel)
                .saturating_add(answer.tokens);
            if answer.results.len() != chunk.len() {
                return Err(LakeSpaceError::new(
                    ErrorCode::Internal,
                    format!(
                        "the AI service answered {} the wrong number of rows",
                        function.sql_name()
                    ),
                ));
            }
            for value in answer.results {
                values[sent[position]] = value;
                position += 1;
            }
            if spent > limits.max_tokens {
                return Err(cost_cap(limits.max_tokens));
            }
        }
        Ok(values)
    }

    fn array(&self, values: Vec<Option<String>>) -> ArrayRef {
        match self.function {
            AiFunction::Filter => {
                let mut b = BooleanBuilder::with_capacity(values.len());
                for v in values {
                    b.append_option(v.as_deref().and_then(verdict));
                }
                Arc::new(b.finish())
            }
            _ => {
                let mut b = StringBuilder::with_capacity(values.len(), 0);
                for v in values {
                    b.append_option(v);
                }
                Arc::new(b.finish())
            }
        }
    }
}

fn cost_cap(tokens: u64) -> LakeSpaceError {
    exhausted(
        format!("the statement spent more than {tokens} AI tokens"),
        "filter the rows before calling the function, or ask an administrator to raise the gateway's AI token cap",
    )
}

/// `AI_FILTER`'s answer as a boolean: `true` or `false`, ignoring case,
/// spaces, quotes and a final full stop. Anything else is `NULL`, which a
/// `WHERE` treats as not matching.
pub fn verdict(answer: &str) -> Option<bool> {
    let word = answer
        .trim()
        .trim_matches(|c: char| c == '"' || c == '\'' || c == '.' || c.is_whitespace())
        .to_ascii_lowercase();
    match word.as_str() {
        "true" => Some(true),
        "false" => Some(false),
        _ => None,
    }
}
