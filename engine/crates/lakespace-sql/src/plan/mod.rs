//! Plans validated LakeSpace queries with DataFusion (ADR-002 §6.3).
//!
//! The frontend extends DataFusion through its hooks instead of a fork:
//!
//! - an AST lowering pass ([`lower`]) for forms DataFusion does not plan the
//!   LakeSpace way: complex types, variant colon paths, `* ILIKE` and `* RENAME`;
//! - a `TypePlanner` that maps every SQL type to its LakeSpace Arrow field
//!   ([`types`]);
//! - an `ExprPlanner` for dot and bracket paths on `VARIANT` values, an
//!   analyzer rule for casts from and to `VARIANT`, and the variant functions
//!   ([`variant`]).
//!
//! DataFusion plans `QUALIFY`, `GROUP BY ALL`, `* EXCLUDE`, `* REPLACE`,
//! `UNION [ALL] BY NAME`, `ROLLUP`, `CUBE`, `GROUPING SETS` and `TRY_CAST`
//! natively; its default null order (`ASC NULLS LAST`, `DESC NULLS FIRST`) is
//! LakeSpace's. The conformance tests in `tests/it/planner.rs` check the results.

pub mod ai_functions;
mod asof;
pub mod cluster;
pub mod connections;
mod context;
pub mod copy;
mod ctas;
mod data_policies;
mod datetime;
pub mod ddl;
pub mod discovery;
pub mod distributed;
pub mod dml;
pub mod dynamic;
mod effective_access;
mod explain;
pub mod feature_view;
mod flatten;
pub mod function_calls;
mod functions;
mod grants;
pub mod internal;
mod joined_change;
mod keyed_rows;
pub mod linked;
mod listing;
pub mod loads;
mod lower;
pub mod maintenance;
pub mod materialized;
pub mod merge;
pub mod ml_functions;
mod object;
mod params;
pub mod pipes;
mod pivot;
pub mod policy;
pub mod progress;
pub mod queries;
pub mod references;
pub mod result_cache;
pub mod row_change;
mod sample;
mod sandbox;
pub mod schedule;
pub mod schemas;
mod semantic_verification;
mod semantics;
pub mod sql_functions;
mod stage_reads;
pub mod stages;
pub mod streams;
pub mod tasks;
pub mod transactions;
pub mod travel;
pub mod txn_changes;
pub mod types;
mod unload;
mod variant;
pub mod views;

use std::collections::BTreeMap;
use std::pin::Pin;
use std::sync::Arc;

use arrow::datatypes::SchemaRef;
use arrow::error::ArrowError;
use arrow::record_batch::RecordBatch;
use datafusion::common::{DataFusionError, SchemaError};
use datafusion::execution::{SessionState, SessionStateBuilder, SessionStateDefaults};
use datafusion::logical_expr::LogicalPlan;
use datafusion::logical_expr::planner::ExprPlanner;
use datafusion::optimizer::{Analyzer, AnalyzerRule};
use datafusion::prelude::{DataFrame, SessionConfig, SessionContext};
use datafusion::sql::parser::Statement as DfStatement;
use futures::{Stream, StreamExt, TryStreamExt};
use sqlparser::ast::{Ident, ObjectName, ObjectNamePart, Query};

pub use listing::ListedTable;
pub use params::Parameters;

use crate::ast::{Describe, ParsedStatement, PropertyChange, PropertyValue, Statement, Use};
use crate::error::{ErrorCode, LakeSpaceError, Position, Result};
use crate::features::Phase;
use crate::parser::LakeSpaceParser;
use crate::validate::{ValidationContext, validate};

/// The type name the lowering pass writes for a resolved complex type; its
/// one modifier is the canonical LakeSpace type text.
pub(crate) const RESOLVED_TYPE: &str = "lakespace$resolved_type";

/// An engine fault with no catalog code. The engine's text goes to the
/// trace, not to the message (ADR-002 §5).
pub(crate) fn internal(trace: impl Into<String>) -> DataFusionError {
    DataFusionError::Internal(trace.into())
}

/// A query's rows as they are produced.
pub type RowStream = Pin<Box<dyn Stream<Item = Result<RecordBatch>> + Send>>;

/// What a statement returns.
pub enum Output {
    /// A statement without rows: `USE`, `ALTER SESSION`.
    Done,
    /// A query: its schema, and its rows as they are read.
    Rows {
        schema: SchemaRef,
        stream: RowStream,
    },
}

/// A DataFusion session with the LakeSpace planner hooks.
pub struct LakeSpaceSession {
    result_cache: Option<(Arc<result_cache::ResultCache>, String)>,
    access_epoch: Arc<std::sync::atomic::AtomicU64>,
    ctx: SessionContext,
    user: Option<String>,
    service_purpose: Option<String>,
    role: Option<String>,
    /// The store revision `USE ROLE` checked the active role against.
    role_revision: Option<String>,
    /// Whether the role was fixed by the identity that opened the session,
    /// so `USE ROLE` is refused.
    role_fixed: bool,
    sandbox_database: Option<String>,
    /// A task's stream trigger check: only `SHOW STREAMS` runs
    /// ([`LakeSpaceSession::confine_stream_trigger_check`]).
    stream_trigger_check: bool,
    /// The Feature View a scheduled build session is bound to, as its table key.
    feature_view: Option<String>,
    policy: Option<Arc<dyn policy::PolicyProvider>>,
    /// Session parameters set by `ALTER SESSION SET`, by upper-case key.
    parameters: BTreeMap<String, PropertyValue>,
    /// Account and user defaults, below the session's own values.
    account_parameters: BTreeMap<String, PropertyValue>,
    user_parameters: BTreeMap<String, PropertyValue>,
    /// The ID of the latest statement.
    query_id: std::sync::Mutex<Option<String>>,
    /// The ID the next statement takes, when its caller chose it.
    next_query_id: std::sync::Mutex<Option<String>>,
    /// The pipe or task run the session's statements run in, for the loads
    /// they record ([`loads::LoadRun`]).
    task_run: std::sync::Mutex<Option<loads::LoadRun>>,
    /// The open transaction, if any: whether a statement in it failed,
    /// which aborts it (dml.md §5). Its rows streams set it too.
    transaction: Option<transactions::Transaction>,
    /// Reads tables at a point in their history (`AT`, `BEFORE`).
    query_history: Option<Arc<dyn travel::QueryHistory>>,
    /// Runs eligible reads on a distributed cluster ([`cluster`]).
    cluster: Option<Arc<dyn cluster::Cluster>>,
    /// Receives each query's plan, for its progress and statistics.
    statement_observer: Option<Arc<dyn progress::StatementObserver>>,
    /// Names (folded) of the user functions registered with
    /// [`LakeSpaceSession::register_user_function`].
    user_functions: std::collections::BTreeSet<String>,
    /// The registered AI functions' provider, limits and statement budget
    /// ([`ai_functions`]).
    ai: Option<Arc<ai_functions::AiSession>>,
    /// The ML functions' provider, limits and statement caller
    /// ([`ml_functions`]).
    ml: Option<Arc<ml_functions::MlSession>>,
    time_travel: Option<Arc<dyn travel::TimeTravel>>,
    /// The most rows `SHOW` returns.
    show_limit: usize,
    /// Carries out table DDL.
    table_ddl: Option<Arc<dyn ddl::TableDdl>>,
    table_write: Option<Arc<dyn dml::TableWrite>>,
    table_maintenance: Option<Arc<dyn maintenance::TableMaintenance>>,
    /// Keeps the account's connections.
    connections: Option<Arc<dyn connections::ConnectionCatalog>>,
    linked_catalog: Option<Arc<dyn linked::LinkedCatalog>>,
    /// Makes and serves the deployment catalog's databases.
    internal_databases: Option<Arc<dyn internal::InternalDatabases>>,
    reader_session: Option<(String, u64)>,
    /// Keeps the databases' stages, and reads their files.
    stages: Option<Arc<dyn stages::StageCatalog>>,
    /// The largest file `GET @stage/path` returns, and `PUT` accepts, in
    /// bytes.
    stage_get_max_bytes: u64,
    /// The file the client sent with the statement being run, for `PUT`
    /// ([`LakeSpaceSession::set_upload`]); taken by the `PUT` that writes it.
    upload: std::sync::Mutex<Option<Vec<u8>>>,
    stage_storage: Option<Arc<dyn stages::StageStorage>>,
    /// Keeps the databases' SQL functions.
    functions: Option<Arc<dyn sql_functions::FunctionCatalog>>,
    /// The SQL functions being planned, outermost first, so a function
    /// that calls itself is refused ([`sql_functions`]).
    function_stack: std::sync::Mutex<Vec<String>>,
    queries: Option<Arc<dyn queries::QueryInspector>>,
    /// The latest statement's notice, if it left one.
    notice: std::sync::Mutex<Option<String>>,
}

impl Default for LakeSpaceSession {
    fn default() -> Self {
        Self::new()
    }
}

impl LakeSpaceSession {
    /// A session whose unqualified names resolve in `lakespace.public`.
    pub fn new() -> Self {
        // A numeric literal with a decimal point is an exact DECIMAL.
        let config = SessionConfig::new()
            .with_default_catalog_and_schema("lakespace", "public")
            .set_bool("datafusion.sql_parser.parse_float_as_decimal", true);
        let mut expr_planners: Vec<Arc<dyn ExprPlanner>> =
            vec![Arc::new(variant::LakeSpaceExprPlanner)];
        expr_planners.extend(SessionStateDefaults::default_expr_planners());
        // LakeSpace rules that see the written types run before type coercion;
        // checked arithmetic runs after it, on the coerced operands.
        let mut analyzer_rules: Vec<Arc<dyn AnalyzerRule + Send + Sync>> = vec![
            Arc::new(variant::LakeSpaceVariantCasts),
            Arc::new(semantics::LakeSpaceStrictTypes),
        ];
        analyzer_rules.extend(Analyzer::new().rules);
        analyzer_rules.push(Arc::new(semantics::LakeSpaceCheckedArithmetic));
        analyzer_rules.push(Arc::new(datetime::LakeSpaceSessionZone));
        let state = SessionStateBuilder::new()
            .with_config(config)
            .with_default_features()
            .with_query_planner(Arc::new(asof::LocalPlanner))
            .with_expr_planners(expr_planners)
            .with_type_planner(Arc::new(types::LakeSpaceTypePlanner))
            .with_analyzer_rules(analyzer_rules)
            .build();
        let ctx = SessionContext::new_with_state(state);
        for f in variant::udfs()
            .into_iter()
            .chain(datetime::udfs())
            .chain(object::udfs())
            .chain(flatten::udfs())
        {
            ctx.register_udf(f);
        }
        for name in ["greatest", "least"] {
            if let Some(f) = ctx.state().scalar_functions().get(name).cloned() {
                ctx.register_udf(semantics::null_strict(f));
            }
        }
        for f in [
            context::current_role(None),
            context::current_user(None),
            context::current_database("lakespace"),
            context::current_schema("public"),
            context::uuid_random(),
            context::current_query_id(None),
        ] {
            ctx.register_udf(f);
        }
        LakeSpaceSession {
            ctx,
            user: None,
            service_purpose: None,
            role: None,
            role_revision: None,
            result_cache: None,
            access_epoch: Default::default(),
            role_fixed: false,
            sandbox_database: None,
            stream_trigger_check: false,
            feature_view: None,
            policy: None,
            parameters: BTreeMap::new(),
            account_parameters: BTreeMap::new(),
            user_parameters: BTreeMap::new(),
            query_id: std::sync::Mutex::new(None),
            next_query_id: std::sync::Mutex::new(None),
            task_run: std::sync::Mutex::new(None),
            transaction: None,
            query_history: None,
            cluster: None,
            statement_observer: None,
            user_functions: std::collections::BTreeSet::new(),
            ai: None,
            ml: None,
            time_travel: None,
            show_limit: discovery::SERVER_LIMIT,
            table_ddl: None,
            table_write: None,
            table_maintenance: None,
            connections: None,
            linked_catalog: None,
            internal_databases: None,
            reader_session: None,
            stages: None,
            stage_storage: None,
            stage_get_max_bytes: stages::STAGE_GET_MAX_BYTES,
            upload: std::sync::Mutex::new(None),
            functions: None,
            function_stack: std::sync::Mutex::new(Vec::new()),
            queries: None,
            notice: std::sync::Mutex::new(None),
        }
    }

    /// Sets the active role: `CURRENT_ROLE()` and the policies follow it.
    pub fn set_role(&mut self, role: impl Into<String>) {
        self.access_epoch
            .fetch_add(1, std::sync::atomic::Ordering::Release);
        let role = role.into();
        self.ctx
            .register_udf(context::current_role(Some(role.clone())));
        self.role = Some(role);
        self.role_revision = None;
    }

    /// Fixes the active role: `USE ROLE` is refused from now on. For
    /// sessions opened by an identity assertion, whose role is bound to the
    /// caller's security context version; a role switch opens a new session
    /// (IDENTITY_ASSERTION.md).
    pub fn fix_role(&mut self) {
        self.role_fixed = true;
    }

    /// Attaches the purpose verified by the gateway for a service principal.
    pub fn set_service_purpose(&mut self, purpose: String) {
        self.service_purpose = Some(purpose);
    }

    /// Sets the signed-in user that `CURRENT_USER()` returns.
    pub fn set_user(&mut self, user: impl Into<String>) {
        self.access_epoch
            .fetch_add(1, std::sync::atomic::Ordering::Release);
        let user = user.into();
        self.ctx
            .register_udf(context::current_user(Some(user.clone())));
        self.user = Some(user);
    }

    /// Uses the gateway's query records for query-ID time travel.
    pub fn set_query_history(&mut self, history: Arc<dyn travel::QueryHistory>) {
        self.query_history = Some(history);
    }

    /// Gives `observer` each query's plan before its rows run
    /// ([`progress`]).
    pub fn set_statement_observer(&mut self, observer: Arc<dyn progress::StatementObserver>) {
        self.statement_observer = Some(observer);
    }

    /// Registers `inner` as a user function (a SQL UDF or an AI function)
    /// whose calls are counted as `qualified` (`database.function`;
    /// [`function_calls`]). Queries call it by its own name; a canonical
    /// function of the same name still wins.
    pub fn register_user_function(
        &mut self,
        qualified: impl Into<String>,
        inner: datafusion::logical_expr::ScalarUDF,
    ) {
        let udf = function_calls::user_function(qualified, inner);
        self.user_functions.insert(udf.name().to_lowercase());
        self.ctx.register_udf(udf);
    }

    /// Registers the AI functions (`AI_COMPLETE` and the others;
    /// [`ai_functions`]), answered by `provider` within `limits` per
    /// statement. Without it, a call is an unknown function.
    pub fn set_ai_functions(
        &mut self,
        provider: Arc<dyn ai_functions::AiProvider>,
        limits: ai_functions::AiLimits,
    ) {
        let ai = Arc::new(ai_functions::AiSession::new(provider, limits));
        for udf in ai.udfs() {
            self.user_functions.insert(udf.name().to_lowercase());
            self.ctx.register_udf(udf);
        }
        self.ai = Some(ai);
    }

    /// Registers `FORECAST` and `PREDICT` ([`ml_functions`]), answered by
    /// `provider` within `limits` per statement. Without it, both are
    /// refused with `LAKESPACE_FEATURE_UNSUPPORTED`.
    pub fn set_ml_functions(
        &mut self,
        provider: Arc<dyn ml_functions::MlProvider>,
        limits: ml_functions::MlLimits,
    ) {
        let ml = Arc::new(ml_functions::MlSession::new(provider, limits));
        self.ctx.register_udf(ml.predict_udf());
        self.ctx
            .register_udtf(ml_functions::FORECAST_FUNCTION, ml.forecast_function());
        self.ml = Some(ml);
    }

    /// Runs a query's frame. With an observer, the query runs on its own
    /// view of the session's memory pool, counts its user functions'
    /// evaluations ([`function_calls`]) and the observer gets its plan.
    async fn observed_stream(
        &self,
        frame: datafusion::dataframe::DataFrame,
    ) -> datafusion::error::Result<datafusion::physical_plan::SendableRecordBatchStream> {
        let (Some(observer), Some(query_id)) = (&self.statement_observer, self.query_id()) else {
            return frame.execute_stream().await;
        };
        let calls = Arc::new(function_calls::FunctionCalls::default());
        if let Some(ai) = &self.ai {
            ai.count_in(&calls);
        }
        if let Some(ml) = &self.ml {
            ml.count_in(&calls);
        }
        let (state, logical) = frame.into_parts();
        let frame = datafusion::dataframe::DataFrame::new(
            state,
            function_calls::count_calls(logical, &calls)?,
        );
        let task = frame.task_ctx();
        let plan = frame.create_physical_plan().await?;
        let memory = Arc::new(progress::TrackedMemory::new(
            task.runtime_env().memory_pool.clone(),
        ));
        let runtime = datafusion::execution::runtime_env::RuntimeEnvBuilder::from_runtime_env(
            &task.runtime_env(),
        )
        .with_memory_pool(memory.clone())
        .build_arc()?;
        observer.planned(
            &query_id,
            progress::StatementPlan::new(plan.clone(), memory).with_calls(calls),
        );
        datafusion::physical_plan::execute_stream(plan, Arc::new(task.with_runtime(runtime)))
    }

    /// Serves `AT` and `BEFORE`. Without it, time travel is
    /// `LAKESPACE_FEATURE_UNSUPPORTED`.
    pub fn set_time_travel(&mut self, time_travel: Arc<dyn travel::TimeTravel>) {
        self.time_travel = Some(time_travel);
    }

    /// Serves `CREATE`, `ALTER` and `DROP TABLE`. Without it, table DDL is
    /// `LAKESPACE_FEATURE_UNSUPPORTED`.
    pub fn set_table_ddl(&mut self, ddl: Arc<dyn ddl::TableDdl>) {
        self.table_ddl = Some(ddl);
    }

    /// Serves `INSERT` (grammar/dml.md §1); without it a session refuses
    /// writes.
    pub fn set_table_write(&mut self, write: Arc<dyn dml::TableWrite>) {
        self.table_write = Some(write);
    }

    /// Serves table maintenance (`ALTER TABLE t OPTIMIZE` and the other
    /// maintenance actions) and `SHOW TABLE HEALTH`. Without it, they are
    /// `LAKESPACE_FEATURE_UNSUPPORTED`.
    pub fn set_table_maintenance(&mut self, m: Arc<dyn maintenance::TableMaintenance>) {
        self.table_maintenance = Some(m);
    }

    /// Serves `CREATE`, `ALTER`, `DROP`, `SHOW` and `DESCRIBE CONNECTION`.
    /// Without it, they are `LAKESPACE_FEATURE_UNSUPPORTED`.
    pub fn set_connections(&mut self, catalog: Arc<dyn connections::ConnectionCatalog>) {
        self.connections = Some(catalog);
    }

    /// Serves `CREATE`, `ALTER`, `DROP`, `SHOW` and `DESCRIBE STAGE`, and
    /// resolves `@stage` references. Without it, they are
    /// `LAKESPACE_FEATURE_UNSUPPORTED`.
    pub fn set_stages(&mut self, catalog: Arc<dyn stages::StageCatalog>) {
        self.stages = Some(catalog);
    }

    /// Serves `LIST` and `REMOVE` and the files of a resolved stage.
    /// Without it, they are `LAKESPACE_FEATURE_UNSUPPORTED`.
    /// Keeps SQL functions in `catalog` (`CREATE FUNCTION`; [`sql_functions`]).
    pub fn set_functions(&mut self, catalog: Arc<dyn sql_functions::FunctionCatalog>) {
        self.functions = Some(catalog);
    }

    pub fn set_stage_storage(&mut self, storage: Arc<dyn stages::StageStorage>) {
        self.stage_storage = Some(storage);
    }

    /// The largest file `GET @stage/path` returns, in bytes
    /// ([`stages::STAGE_GET_MAX_BYTES`] unless set).
    pub fn set_stage_get_max_bytes(&mut self, bytes: u64) {
        self.stage_get_max_bytes = bytes;
    }

    /// The file the client sends with the next statement, a `PUT`, which
    /// writes it to a stage. The protocol layer sets it before running the
    /// statement and clears it after ([`clear_upload`](Self::clear_upload)),
    /// so a file never reaches another statement.
    pub fn set_upload(&self, content: Vec<u8>) {
        *self.upload.lock().unwrap_or_else(|e| e.into_inner()) = Some(content);
    }

    /// Drops a file sent with a statement that did not take it.
    pub fn clear_upload(&self) {
        self.upload.lock().unwrap_or_else(|e| e.into_inner()).take();
    }

    /// The file sent with this statement, taken once.
    pub(crate) fn take_upload(&self) -> Option<Vec<u8>> {
        self.upload.lock().unwrap_or_else(|e| e.into_inner()).take()
    }

    /// `GET @stage/path` is served: the session reads stage files, and
    /// returns them up to this many bytes.
    pub fn stage_get(&self) -> Option<u64> {
        self.stage_storage
            .as_ref()
            .map(|_| self.stage_get_max_bytes)
    }

    /// Serves `SHOW QUERIES`, `DESCRIBE QUERY` and `CANCEL QUERY`. Without
    /// it, they are `LAKESPACE_FEATURE_UNSUPPORTED`.
    pub fn set_query_inspector(&mut self, inspector: Arc<dyn queries::QueryInspector>) {
        self.queries = Some(inspector);
    }

    /// The notice the latest statement left, for example that `CREATE
    /// TABLE IF NOT EXISTS` found the table and did nothing. Clients get it
    /// in the result metadata, as a warning.
    pub fn notice(&self) -> Option<String> {
        self.notice.lock().ok().and_then(|n| n.clone())
    }

    /// Sets the most rows `SHOW` returns (the server limit); a result it
    /// cuts carries a [`discovery::WARNING`].
    pub fn set_show_limit(&mut self, rows: usize) {
        self.show_limit = rows;
    }

    /// The active role, if one is set.
    pub fn role(&self) -> Option<&str> {
        self.role.as_deref()
    }

    /// Applies row filters and column masks from `provider` to every query.
    /// With a provider set, a query without an active role fails closed.
    pub fn set_policy_provider(&mut self, provider: Arc<dyn policy::PolicyProvider>) {
        self.access_epoch
            .fetch_add(1, std::sync::atomic::Ordering::Release);
        self.policy = Some(provider);
    }

    /// Rebuilds the session's state with `f`: for example, to run its plans
    /// on a distributed runtime with the [`distributed`] codecs. The
    /// session's catalogs and functions win over any `f` installs under the
    /// same name (a rebuilt state re-creates its default catalog, and
    /// Ballista resets the registry to DataFusion's defaults).
    pub fn with_state(
        &mut self,
        f: impl FnOnce(SessionState) -> datafusion::common::Result<SessionState>,
    ) -> Result<()> {
        let old = self.ctx.state();
        let list = old.catalog_list();
        let catalogs: Vec<_> = list
            .catalog_names()
            .into_iter()
            .filter_map(|name| list.catalog(&name).map(|c| (name, c)))
            .collect();
        let ctx = SessionContext::new_with_state(f(old.clone()).map_err(engine_error)?);
        for (name, catalog) in catalogs {
            ctx.register_catalog(name, catalog);
        }
        for udf in old.scalar_functions().values() {
            ctx.register_udf(udf.as_ref().clone());
        }
        for udaf in old.aggregate_functions().values() {
            ctx.register_udaf(udaf.as_ref().clone());
        }
        for udwf in old.window_functions().values() {
            ctx.register_udwf(udwf.as_ref().clone());
        }
        self.ctx = ctx;
        Ok(())
    }

    /// The underlying context, to register tables and catalogs.
    pub fn context(&self) -> &SessionContext {
        &self.ctx
    }

    /// A durable refresh records this context at planning and validates it again
    /// before publication. An anonymous or revoked role cannot publish data.
    pub fn refresh_context(&self) -> Result<(String, String, String)> {
        let denied = || {
            LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                "a refresh requires a current principal and role",
            )
        };
        let actor = self.user.as_deref().ok_or_else(denied)?;
        let role = self.role.as_deref().ok_or_else(denied)?;
        let provider = self.policy.as_ref().ok_or_else(denied)?;
        if !provider.may_activate(actor, role)? {
            return Err(denied());
        }
        Ok((actor.to_owned(), role.to_owned(), provider.revision()?))
    }

    /// Plans a validated query.
    pub async fn plan(&self, stmt: &ParsedStatement) -> Result<LogicalPlan> {
        self.plan_with(stmt, &Parameters::default()).await
    }

    /// Plans a validated query and binds its parameters.
    pub async fn plan_with(
        &self,
        stmt: &ParsedStatement,
        params: &Parameters,
    ) -> Result<LogicalPlan> {
        let plan = self.plan_unbound(stmt, params).await?;
        params::bind_values(plan, params).map_err(|e| e.at_if_unset(Some(stmt.position)))
    }

    /// The output schema and parameter types of a validated query, without
    /// running it: `None` for a parameter whose type the query leaves open.
    pub async fn describe(
        &self,
        stmt: &ParsedStatement,
        params: &Parameters,
    ) -> Result<(SchemaRef, Vec<Option<arrow::datatypes::DataType>>)> {
        let plan = self.plan_unbound(stmt, params).await?;
        let fields = plan.get_parameter_fields().map_err(engine_error)?;
        let types = (1..=fields.len())
            .map(|i| {
                fields
                    .get(&format!("${i}"))
                    .and_then(|f| f.as_ref().map(|f| f.data_type().clone()))
            })
            .collect();
        Ok((Arc::new(plan.schema().as_arrow().clone()), types))
    }

    /// Plans a validated query with `IDENTIFIER(:name)` bound and its value
    /// parameters still open.
    async fn plan_unbound(
        &self,
        stmt: &ParsedStatement,
        params: &Parameters,
    ) -> Result<LogicalPlan> {
        Ok(self.prepare_read(stmt, params).await?.0)
    }

    async fn prepare_read(
        &self,
        stmt: &ParsedStatement,
        params: &Parameters,
    ) -> Result<(LogicalPlan, Option<result_cache::Access>)> {
        self.admit_transaction_read()?;
        let plan = self.plan_ungoverned(stmt, params).await?;
        self.guard_materialized_plan(plan).await
    }

    async fn guard_materialized_plan(
        &self,
        plan: LogicalPlan,
    ) -> Result<(LogicalPlan, Option<result_cache::Access>)> {
        self.check_sandbox_plan(&plan)?;
        let access = materialized::contains_published(&plan)?
            .then(|| self.materialized_access())
            .transpose()?;
        let (plan, _) = self.govern(plan).await?;
        if let Some(check) = &access {
            check.check()?;
        }
        Ok((self.in_session_zone(plan)?, access))
    }

    /// The query's plan before the role's policies apply. Never run: only
    /// `EXPLAIN` shows it, after [`Self::govern`] has authorized it.
    async fn plan_ungoverned(
        &self,
        stmt: &ParsedStatement,
        params: &Parameters,
    ) -> Result<LogicalPlan> {
        Ok(self.plan_reading(stmt, params).await?.0)
    }

    /// Plans a validated query like [`Self::plan_with`], and returns the
    /// range it reads of each stream: the source of a consuming `INSERT`.
    async fn plan_consuming(
        &self,
        stmt: &ParsedStatement,
        params: &Parameters,
    ) -> Result<(
        LogicalPlan,
        Vec<streams::ConsumedStream>,
        Option<result_cache::Access>,
    )> {
        let (plan, read) = self.plan_reading(stmt, params).await?;
        let (plan, access) = self.guard_materialized_plan(plan).await?;
        let plan =
            params::bind_values(plan, params).map_err(|e| e.at_if_unset(Some(stmt.position)))?;
        Ok((plan, read, access))
    }

    /// [`Self::plan_ungoverned`], with the range read of each stream.
    async fn plan_reading(
        &self,
        stmt: &ParsedStatement,
        params: &Parameters,
    ) -> Result<(LogicalPlan, Vec<streams::ConsumedStream>)> {
        self.check_sandbox_statement(stmt)?;
        let Statement::Query(query) = &stmt.statement else {
            return Err(LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                format!(
                    "the planner does not run {} statements yet",
                    stmt.statement.kind_name()
                ),
            )
            .at(stmt.position));
        };
        let mut query = query.as_ref().clone();
        // Before parameters bind: `$n` of a query over a stage is a column.
        if let Err(e) = self.lower_stage_reads(&mut query, &stmt.stage_reads).await {
            stage_reads::clear(&self.ctx);
            return Err(e.at_if_unset(Some(stmt.position)));
        }
        let planned = self.plan_staged(stmt, query, params).await;
        stage_reads::clear(&self.ctx);
        planned
    }

    /// [`Self::plan_reading`] once the stages it reads are registered.
    async fn plan_staged(
        &self,
        stmt: &ParsedStatement,
        mut query: Query,
        params: &Parameters,
    ) -> Result<(LogicalPlan, Vec<streams::ConsumedStream>)> {
        params::bind_text(&mut query, params).map_err(|e| e.at_if_unset(Some(stmt.position)))?;
        self.expand_views(&mut query)
            .await
            .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
        if self.sandbox_database.is_some() {
            let expanded = ParsedStatement {
                statement: Statement::Query(Box::new(query.clone())),
                ..stmt.clone()
            };
            self.check_sandbox_statement(&expanded)?;
        }
        let (sources, read) = match self.lower_streams(&mut query).await {
            Ok(s) => s,
            Err(e) => {
                streams::clear(&self.ctx);
                return Err(e.at_if_unset(Some(stmt.position)));
            }
        };
        let planned = self.plan_without_streams(stmt, query, params).await;
        streams::clear(&self.ctx);
        Ok((self.restore_stream_scans(planned, &sources)?, read))
    }

    /// Plans a query whose views are expanded and streams registered.
    async fn plan_without_streams(
        &self,
        stmt: &ParsedStatement,
        mut query: Query,
        params: &Parameters,
    ) -> Result<LogicalPlan> {
        let infos = discovery::lower(&mut query, &self.current().0)
            .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
        if infos.is_empty() {
            return self.plan_traveling(stmt, query, params).await;
        }
        let registered = match self.listed_objects(&infos).await {
            Ok(listed) => match self.readable_tables().await {
                Ok(tables) => match self.info_schemas(&infos).await {
                    Ok(schemas) => discovery::register(
                        &self.ctx,
                        &infos,
                        &tables,
                        listed,
                        &schemas,
                        &self.internal_database_owners(),
                    ),
                    Err(e) => Err(e),
                },
                Err(e) => Err(e),
            },
            Err(e) => Err(e),
        };
        let planned = match registered {
            Ok(()) => self.plan_traveling(stmt, query, params).await,
            Err(e) => Err(e.at_if_unset(Some(stmt.position))),
        };
        // The statement's views never outlive its planning.
        discovery::clear(&self.ctx);
        let names: Vec<_> = infos.into_iter().map(|i| i.name).collect();
        travel::rename_scans(planned?, discovery::CATALOG, 'i', &names)
    }

    /// The rows of each `information_schema` view of objects a statement
    /// reads, listed as `SHOW <kind> IN DATABASE <db>` lists them; `None`
    /// for a view of tables.
    async fn listed_objects(
        &self,
        infos: &[discovery::InfoRef],
    ) -> Result<Vec<Option<RecordBatch>>> {
        use discovery::{InfoView, ObjectView};
        let mut out = Vec::with_capacity(infos.len());
        for info in infos {
            out.push(match info.view {
                InfoView::Tables(_) => None,
                InfoView::Objects(view) => {
                    let show = view.show(&info.database);
                    Some(match view {
                        ObjectView::Streams => self.list_streams(&show).await?,
                        ObjectView::Tasks => self.list_tasks(&show, tasks::TaskKind::Task).await?,
                        ObjectView::TaskRuns => self.list_task_runs(&show, self.show_limit).await?,
                        ObjectView::Loads => self.list_loads(&show, self.show_limit).await?,
                        ObjectView::DynamicTables => self.dynamic_rows(Some(&show), None).await?,
                    })
                }
            });
        }
        Ok(out)
    }

    /// Plans a query whose `information_schema` views are registered.
    async fn plan_traveling(
        &self,
        stmt: &ParsedStatement,
        mut query: Query,
        params: &Parameters,
    ) -> Result<LogicalPlan> {
        let travels = travel::lower(&mut query).map_err(|e| e.at_if_unset(Some(stmt.position)))?;
        if travels.is_empty() {
            return self.plan_lowered(stmt, query).await;
        }
        let names = self
            .register_travels(&travels, params)
            .await
            .map_err(|e| e.at_if_unset(Some(stmt.position)));
        let planned = match names {
            Ok(names) => match self.plan_lowered(stmt, query).await {
                Ok(plan) => travel::restore(plan, &names),
                Err(e) => Err(e),
            },
            Err(e) => Err(e),
        };
        // The statement's time-travel tables never outlive its planning.
        let schema = travel::schema(&self.ctx);
        for name in schema.table_names() {
            let _ = schema.deregister_table(&name);
        }
        planned
    }

    /// Registers each time-travel table of a statement as `t<N>` of the
    /// time-travel schema; returns their full names.
    async fn register_travels(
        &self,
        travels: &[travel::Travel],
        params: &Parameters,
    ) -> Result<Vec<datafusion::common::TableReference>> {
        let schema = travel::schema(&self.ctx);
        let started = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        let mut names = vec![];
        for (n, t) in travels.iter().enumerate() {
            let reference = self.full_name(&t.name)?;
            let provider = self.table_of(&reference).await?;
            // A role that cannot read the table learns nothing of its
            // history: the grant is checked before the history is read.
            if let Some(policy) = &self.policy {
                let role = self.role.as_deref().ok_or_else(|| {
                    LakeSpaceError::new(
                        ErrorCode::PermissionDenied,
                        "the session has no active role",
                    )
                    .with_hint("USE ROLE <role> first")
                })?;
                if let Some(published) = provider.downcast_ref::<materialized::PublishedTable>() {
                    policy.dynamic_table_policy(&reference, role)?;
                    published.check_sources(
                        policy.as_ref(),
                        role,
                        self.time_zone().as_deref().unwrap_or("UTC"),
                    )?;
                    return Err(LakeSpaceError::new(
                        ErrorCode::FeatureUnsupported,
                        "time travel on a published dynamic table is not supported",
                    ));
                }
                policy::read_policy(policy.as_ref(), &reference, role).await?;
            } else if matches!(t.point, crate::ast::Point::Query(_)) {
                return Err(LakeSpaceError::new(
                    ErrorCode::PermissionDenied,
                    "query-ID time travel requires a table policy provider",
                ));
            }
            if t.changes.is_some() && matches!(t.point, crate::ast::Point::Query(_)) {
                return Err(LakeSpaceError::new(
                    ErrorCode::FeatureUnsupported,
                    "CHANGES from a query ID is not served yet",
                )
                .with_hint("use AT (SNAPSHOT => n), AT (TIMESTAMP => ...) or AT (OFFSET => ...)"));
            }
            let at = if let crate::ast::Point::Query(id) = &t.point {
                let (user, _) = self.inspector_caller()?;
                let admin = self.role.as_deref() == Some(queries::ACCOUNTADMIN);
                let whose = if admin {
                    queries::Whose::Everyone
                } else {
                    queries::Whose::User(user)
                };
                let id = uuid::Uuid::parse_str(id).map_err(|_| queries::not_found())?;
                let history = self
                    .query_history
                    .as_ref()
                    .ok_or_else(|| queries::unsupported("query-ID time travel"))?;
                if let Some(inspector) = &self.queries {
                    self.visible_query(inspector.as_ref(), &id.to_string())
                        .await?;
                }
                history
                    .at_query(&reference, provider, id, whose, t.before)
                    .await?
            } else {
                let Some(time_travel) = &self.time_travel else {
                    return Err(LakeSpaceError::new(
                        ErrorCode::FeatureUnsupported,
                        format!("table {reference} has no history to travel in"),
                    ));
                };
                let point = self.travel_point_at(&t.point, params, started).await?;
                match &t.changes {
                    Some(range) => {
                        let end = match &range.end {
                            Some(end) => Some(self.travel_point_at(end, params, started).await?),
                            None => None,
                        };
                        time_travel
                            .changes(&reference, provider, point, end, range.append_only)
                            .await?
                    }
                    None => {
                        time_travel
                            .at(&reference, provider, point, t.before)
                            .await?
                    }
                }
            };
            schema
                .register_table(format!("t{n}"), at)
                .map_err(engine_error)?;
            names.push(reference);
        }
        Ok(names)
    }

    /// The point in a table's history `point` names, for a statement that
    /// started now.
    pub(crate) async fn travel_point(
        &self,
        point: &crate::ast::Point,
        params: &Parameters,
    ) -> Result<travel::TravelPoint> {
        let started = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        self.travel_point_at(point, params, started).await
    }

    /// The point in a table's history `point` names, for a statement that
    /// started at `started` (UTC milliseconds).
    async fn travel_point_at(
        &self,
        point: &crate::ast::Point,
        params: &Parameters,
        started: i64,
    ) -> Result<travel::TravelPoint> {
        Ok(match point {
            crate::ast::Point::Snapshot(id) => {
                travel::TravelPoint::Snapshot(i64::try_from(*id).map_err(|_| {
                    LakeSpaceError::new(ErrorCode::SnapshotExpired, "no such snapshot")
                })?)
            }
            crate::ast::Point::Offset(d) => {
                let unit = match d.unit {
                    crate::ast::DurationUnit::Second => 1_000,
                    crate::ast::DurationUnit::Minute => 60_000,
                    crate::ast::DurationUnit::Hour => 3_600_000,
                    crate::ast::DurationUnit::Day => 86_400_000,
                };
                let ms = (d.amount as i64).saturating_mul(unit);
                travel::TravelPoint::Instant(if d.negative {
                    started.saturating_sub(ms)
                } else {
                    started.saturating_add(ms)
                })
            }
            crate::ast::Point::Timestamp(e) => {
                travel::TravelPoint::Instant(Box::pin(self.instant(e, params)).await?)
            }
            crate::ast::Point::Query(_) => {
                return Err(LakeSpaceError::new(
                    ErrorCode::FeatureUnsupported,
                    "time travel to a query ID is not served yet",
                ));
            }
        })
    }

    /// The instant a `TIMESTAMP` point names, in UTC milliseconds. It must
    /// be a `TIMESTAMPTZ`: a wall-clock time names no instant.
    async fn instant(&self, e: &sqlparser::ast::Expr, params: &Parameters) -> Result<i64> {
        let mismatch = || {
            LakeSpaceError::new(
                ErrorCode::TypeMismatch,
                "a time-travel TIMESTAMP must be a TIMESTAMPTZ",
            )
            .with_hint("write TIMESTAMPTZ '... +07:00'")
        };
        let stmt = LakeSpaceParser::new().parse_one(&format!("select {e}"))?;
        let plan = self.plan_unbound(&stmt, params).await?;
        let plan = params::bind_values(plan, params)?;
        let field = plan.schema().field(0).clone();
        if !matches!(
            field.data_type(),
            arrow::datatypes::DataType::Timestamp(_, Some(_))
        ) {
            return Err(mismatch());
        }
        let batches = self
            .ctx
            .execute_logical_plan(self.pin_read_inputs(plan)?)
            .await
            .map_err(engine_error)?
            .collect()
            .await
            .map_err(engine_error)?;
        let column = batches
            .first()
            .filter(|b| b.num_rows() == 1)
            .map(|b| b.column(0).clone())
            .ok_or_else(mismatch)?;
        let ms = arrow::compute::cast(
            &column,
            &arrow::datatypes::DataType::Timestamp(arrow::datatypes::TimeUnit::Millisecond, None),
        )
        .map_err(|e| engine_error(e.into()))?;
        let ms = ms
            .as_any()
            .downcast_ref::<arrow::array::TimestampMillisecondArray>()
            .filter(|a| !arrow::array::Array::is_null(*a, 0))
            .map(|a| a.value(0))
            .ok_or_else(mismatch)?;
        Ok(ms)
    }

    /// Plans a query whose time travel is already lowered.
    async fn plan_lowered(&self, stmt: &ParsedStatement, mut query: Query) -> Result<LogicalPlan> {
        let samples = sample::lower(&mut query).map_err(|e| e.at_if_unset(Some(stmt.position)))?;
        let flattens =
            flatten::lower(&mut query).map_err(|e| e.at_if_unset(Some(stmt.position)))?;
        // Before function resolution, so a SQL function cannot take the names.
        let predictions = ml_functions::lower(&mut query, self.ml.is_some())
            .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
        let resolved = self
            .resolve_functions(&mut query)
            .await
            .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
        let callable = if resolved.is_empty() {
            std::borrow::Cow::Borrowed(&self.user_functions)
        } else {
            let mut all = self.user_functions.clone();
            all.extend(resolved);
            std::borrow::Cow::Owned(all)
        };
        lower::lower_expressions(&mut query, &stmt.type_refs, &callable)
            .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
        if pivot::find(&query).is_some() {
            // Boxed: most queries have no pivot and keep a small future.
            query = Box::pin(self.lower_pivots(stmt, query)).await?;
        }
        while let Some(probe) = lower::find_expansion(&query) {
            let columns = self.plan_query(probe).await?;
            lower::apply_expansion(&mut query, columns.schema())
                .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
        }
        for job in &predictions {
            let input = ml_functions::input_of(&mut query, job)
                .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
            let columns = self.plan_query(input).await?;
            ml_functions::apply_predict(&mut query, job, columns.schema())
                .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
        }
        let plan = self.own_writes(self.plan_query(query).await?)?;
        let plan = sample::apply(plan, &samples).map_err(engine_error)?;
        flatten::apply(plan, flattens).map_err(engine_error)
    }

    /// Lowers every `PIVOT` and `UNPIVOT`, innermost first ([`pivot`]).
    async fn lower_pivots(&self, stmt: &ParsedStatement, mut query: Query) -> Result<Query> {
        while let Some(job) = pivot::find(&query) {
            let job = job.map_err(|e| e.at_if_unset(Some(stmt.position)))?;
            let input = self.plan_query(job.probe).await?;
            let values = match job.values {
                Some(q) => Some(self.pivot_values(q, job.ordered).await?),
                None => None,
            };
            pivot::apply(&mut query, input.schema(), values)
                .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
        }
        Ok(query)
    }

    /// The values `PIVOT ... IN (ANY ...)` or a subquery gives: the first
    /// column of `query`, run under the role's policies, without NULLs or
    /// duplicates, in the query's order or else ascending.
    async fn pivot_values(
        &self,
        query: Query,
        ordered: bool,
    ) -> Result<Vec<datafusion::common::ScalarValue>> {
        use datafusion::common::ScalarValue;
        let plan = self.own_writes(self.plan_query(query).await?)?;
        if !plan
            .get_parameter_fields()
            .map_err(engine_error)?
            .is_empty()
        {
            return Err(LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                "PIVOT values from a query with parameters are not served yet",
            )
            .with_hint("list the values: PIVOT (... IN (v1, v2, ...))"));
        }
        if plan.schema().fields().len() != 1 {
            return Err(LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                "a PIVOT values subquery returns one column",
            ));
        }
        let (plan, access) = self.guard_materialized_plan(plan).await?;
        let batches = self
            .ctx
            .execute_logical_plan(self.pin_read_inputs(plan)?)
            .await
            .map_err(engine_error)?
            .collect()
            .await
            .map_err(engine_error)?;
        if let Some(access) = access {
            access.check()?;
        }
        let mut seen = std::collections::HashSet::new();
        let mut values: Vec<ScalarValue> = vec![];
        for batch in &batches {
            for row in 0..batch.num_rows() {
                let v = ScalarValue::try_from_array(batch.column(0), row).map_err(engine_error)?;
                if v.is_null() || !seen.insert(v.clone()) {
                    continue;
                }
                values.push(v);
                if values.len() > pivot::MAX_VALUES {
                    return Err(LakeSpaceError::new(
                        ErrorCode::FeatureUnsupported,
                        format!(
                            "PIVOT takes at most {} values; the input has more",
                            pivot::MAX_VALUES
                        ),
                    )
                    .with_hint("list the values, or filter the input first"));
                }
            }
        }
        if !ordered {
            values.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        }
        Ok(values)
    }

    /// Applies the active role's policies; returns the plan and the tables
    /// whose policy is not empty. A table the role is not granted but owns
    /// in the policy store is read as its owner ([`policy::owned_reads`]).
    /// Without an active role it fails closed.
    async fn govern(&self, plan: LogicalPlan) -> Result<(LogicalPlan, Vec<String>)> {
        let Some(provider) = &self.policy else {
            return Ok((plan, vec![]));
        };
        let Some(role) = &self.role else {
            return Err(LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                "the session has no active role",
            )
            .with_hint("USE ROLE <role> first"));
        };
        let (database, schema) = self.current();
        let provider =
            policy::owned_reads(&plan, provider.as_ref(), role, (&database, &schema)).await?;
        let mut governed = vec![];
        let plan = policy::apply_noting(
            plan,
            &provider,
            role,
            (&database, &schema),
            self.time_zone().as_deref().unwrap_or("UTC"),
            &mut governed,
        )?;
        Ok((plan, governed))
    }

    fn in_session_zone(&self, plan: LogicalPlan) -> Result<LogicalPlan> {
        match self.time_zone() {
            None => Ok(plan),
            Some(zone) => in_zone(plan, &zone).map_err(engine_error),
        }
    }

    async fn plan_query(&self, query: Query) -> Result<LogicalPlan> {
        let foreign = self.linked_providers(&query).await?;
        let statement =
            DfStatement::Statement(Box::new(sqlparser::ast::Statement::Query(Box::new(query))));
        let mut state = self.ctx.state();
        if !foreign.is_empty() {
            use datafusion::catalog::{CatalogProviderList, MemoryCatalogProviderList};
            let catalogs = MemoryCatalogProviderList::new();
            for name in state.catalog_list().catalog_names() {
                if let Some(provider) = state.catalog_list().catalog(&name) {
                    catalogs.register_catalog(name, provider);
                }
            }
            for (name, provider) in foreign {
                catalogs.register_catalog(name, provider);
            }
            state.register_catalog_list(Arc::new(catalogs));
        }
        let plan = state
            .statement_to_plan(statement)
            .await
            .map_err(engine_error)?;
        asof::bind(plan, &state).map_err(engine_error)
    }

    /// Parses, validates for the v1 release outside a transaction, and plans
    /// one query.
    pub async fn sql(&self, sql: &str) -> Result<DataFrame> {
        let stmt = LakeSpaceParser::new().parse_one(sql)?;
        validate(
            &stmt,
            &ValidationContext {
                release: Phase::V1,
                in_transaction: false,
            },
        )?;
        let params = Parameters::default();
        let (plan, access) = self.prepare_read(&stmt, &params).await?;
        let plan =
            params::bind_values(plan, &params).map_err(|e| e.at_if_unset(Some(stmt.position)))?;
        let frame = self
            .ctx
            .execute_logical_plan(self.pin_read_inputs(plan)?)
            .await
            .map_err(engine_error)?;
        if access.is_some() || self.in_transaction() {
            materialized::guarded_frame(self, frame, access, self.transaction_read()).await
        } else {
            Ok(frame)
        }
    }

    /// Runs one query and collects its batches.
    pub async fn collect(&self, sql: &str) -> Result<Vec<RecordBatch>> {
        let id = self.begin_statement();
        let run = async {
            let df = self.sql(sql).await?;
            df.collect()
                .await
                .map_err(|e| engine_error(e).at_if_unset(Some(Position::new(1, 1))))
        };
        run.await.map_err(|e| tagged(e, &id))
    }

    /// Sets the query ID of the next statement this session starts, so its
    /// caller can record the statement under that ID before it runs. Used
    /// once; without it a statement gets a new time-ordered ID.
    pub fn set_next_query_id(&self, id: uuid::Uuid) {
        if let Ok(mut n) = self.next_query_id.lock() {
            *n = Some(id.to_string());
        }
    }

    /// The ID of the latest statement this session started, if any.
    pub fn query_id(&self) -> Option<String> {
        self.query_id.lock().ok().and_then(|q| q.clone())
    }

    /// Starts a statement: a new time-ordered query ID, which
    /// `CURRENT_QUERY_ID()` returns while it runs and its errors carry.
    fn begin_statement(&self) -> String {
        let chosen = self.next_query_id.lock().ok().and_then(|mut n| n.take());
        let id = chosen.unwrap_or_else(|| uuid::Uuid::now_v7().to_string());
        self.ctx
            .register_udf(context::current_query_id(Some(id.clone())));
        if let Ok(mut q) = self.query_id.lock() {
            *q = Some(id.clone());
        }
        if let Some(ai) = &self.ai {
            ai.begin(&id, self.user.as_deref(), self.role.as_deref());
        }
        if let Some(ml) = &self.ml {
            let (database, _) = self.current();
            ml.begin(&id, self.user.as_deref(), self.role.as_deref(), &database);
        }
        if let Ok(mut n) = self.notice.lock() {
            *n = None;
        }
        self.attach_internal_databases();
        id
    }

    /// Runs one statement: `USE DATABASE` and `USE SCHEMA` change where
    /// unqualified names resolve; a query returns its batches, at least one,
    /// so an empty result still has its schema. Every error carries the
    /// statement's query ID and a position.
    pub async fn execute(&mut self, sql: &str) -> Result<Vec<RecordBatch>> {
        self.execute_with(sql, &Parameters::default()).await
    }

    /// Runs one statement like [`execute`](Self::execute), with values for
    /// its parameters.
    pub async fn execute_with(
        &mut self,
        sql: &str,
        params: &Parameters,
    ) -> Result<Vec<RecordBatch>> {
        match self.execute_stream_with(sql, params).await? {
            Output::Done => Ok(vec![]),
            Output::Rows { schema, stream } => {
                let batches: Vec<RecordBatch> = stream.try_collect().await?;
                if batches.is_empty() {
                    Ok(vec![RecordBatch::new_empty(schema)])
                } else {
                    Ok(batches)
                }
            }
        }
    }

    /// Runs one statement like [`execute`](Self::execute), but a query's
    /// rows are produced as the stream is read, so a client can read a large
    /// result without the engine holding all of it. Planning errors return
    /// here; execution errors arrive in the stream. Both carry the
    /// statement's query ID and a position.
    pub async fn execute_stream(&mut self, sql: &str) -> Result<Output> {
        self.execute_stream_with(sql, &Parameters::default()).await
    }

    /// Runs one statement like [`execute_stream`](Self::execute_stream),
    /// with values for its `?` or `$n` parameters and names for its
    /// `IDENTIFIER(:name)` parameters.
    pub async fn execute_stream_with(&mut self, sql: &str, params: &Parameters) -> Result<Output> {
        self.execute_source(Source::Text(sql), params).await
    }

    /// Runs one statement that a client protocol built as a typed tree
    /// (Spark Connect), like [`execute_stream`](Self::execute_stream) but
    /// without text: no SQL is written or parsed. The statement passes the
    /// same admission validator, transaction rules, policies and query ID
    /// as a parsed one, so no protocol is a side door. Its `$n` values are
    /// bound into the plan like a prepared statement's.
    pub async fn execute_statement_stream(
        &mut self,
        stmt: ParsedStatement,
        params: &Parameters,
    ) -> Result<Output> {
        self.execute_source(Source::Statement(Box::new(stmt)), params)
            .await
    }

    async fn execute_source(&mut self, source: Source<'_>, params: &Parameters) -> Result<Output> {
        let id = self.begin_statement();
        match self.run_in_transaction(source, params).await {
            Ok(Output::Rows { schema, stream }) => Ok(Output::Rows {
                schema,
                stream: Box::pin(stream.map(move |r| r.map_err(|e| tagged(e, &id)))),
            }),
            Ok(Output::Done) => Ok(Output::Done),
            Err(e) => Err(tagged(e, &id)),
        }
    }

    /// Runs a statement under the transaction rules of dml.md §5: in an
    /// aborted transaction only `ROLLBACK` runs, and `COMMIT` rolls back
    /// and says so; any failure inside a transaction aborts it.
    async fn run_in_transaction(
        &mut self,
        source: Source<'_>,
        params: &Parameters,
    ) -> Result<Output> {
        if let Err(aborted) = self.admit_transaction_read() {
            let stmt = source.parse()?;
            return match stmt.statement {
                Statement::Rollback => {
                    self.transaction = None;
                    Ok(Output::Done)
                }
                Statement::Commit => {
                    self.transaction = None;
                    Err(LakeSpaceError::new(
                        ErrorCode::TransactionAborted,
                        "the transaction was aborted, so COMMIT rolled it back",
                    )
                    .with_hint("run the transaction again"))
                }
                _ => Err(aborted),
            };
        }
        let Some(mut active) = self.active_statement() else {
            return self.run_statement(source, params).await;
        };
        let read = self.transaction_read().expect("active transaction");
        match self.run_statement(source, params).await? {
            Output::Rows { schema, stream } => Ok(Output::Rows {
                schema,
                stream: active.rows(Box::pin(
                    read.guard(stream, transactions::TransactionRead::error),
                )),
            }),
            Output::Done => {
                active.finish();
                Ok(Output::Done)
            }
        }
    }

    /// Discards private writes when the owning transport closes.
    pub fn rollback_on_disconnect(&mut self) {
        self.transaction = None;
    }

    /// Whether a transaction is open on the session.
    pub fn in_transaction(&self) -> bool {
        self.transaction.is_some()
    }

    async fn run_statement(&mut self, source: Source<'_>, params: &Parameters) -> Result<Output> {
        let stmt = source.parse()?;
        self.check_sandbox_statement(&stmt)?;
        validate(
            &stmt,
            &ValidationContext {
                release: Phase::V1,
                in_transaction: self.transaction.is_some(),
            },
        )?;
        self.check_linked_target(&stmt).await?;
        let position = stmt.position;
        // The statement dispatch is one large state machine: keep it on the
        // heap, so a caller's stack does not grow with each statement kind.
        Box::pin(self.run_parsed(&stmt, params))
            .await
            .map_err(|e| e.at_if_unset(Some(position)))
    }

    /// Runs a validated statement.
    async fn run_parsed(&mut self, stmt: &ParsedStatement, params: &Parameters) -> Result<Output> {
        if !stmt.stage_reads.is_empty()
            && !stage_reads::served_in(&stmt.statement)
            && stage_reads::reads_stage(&stmt.statement)
        {
            return Err(LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                format!(
                    "reading a stage in {} is not served yet",
                    stmt.statement.kind_name()
                ),
            )
            .at(stmt.position));
        }
        match &stmt.statement {
            Statement::Use(Use::Database(name)) => {
                let parts = parts(name);
                let [database] = parts.as_slice() else {
                    return Err(LakeSpaceError::new(
                        ErrorCode::SyntaxError,
                        "USE DATABASE takes a one-part name",
                    )
                    .at(stmt.position));
                };
                self.use_schema(database, "public")
                    .map_err(|e| e.at(stmt.position))?;
                Ok(Output::Done)
            }
            Statement::Use(Use::Schema(name)) => {
                let parts = parts(name);
                let (database, schema) = match parts.as_slice() {
                    [schema] => (self.current().0, schema.clone()),
                    [database, schema] => (database.clone(), schema.clone()),
                    _ => {
                        return Err(LakeSpaceError::new(
                            ErrorCode::SyntaxError,
                            "USE SCHEMA takes a schema or database.schema name",
                        )
                        .at(stmt.position));
                    }
                };
                self.use_schema(&database, &schema)
                    .map_err(|e| e.at(stmt.position))?;
                Ok(Output::Done)
            }
            Statement::Use(Use::Role(role)) => {
                self.use_role(role).map_err(|e| e.at(stmt.position))?;
                Ok(Output::Done)
            }
            Statement::Describe(Describe::Session) => {
                let batch = self.describe_session().map_err(|e| e.at(stmt.position))?;
                Ok(Output::Rows {
                    schema: batch.schema(),
                    stream: Box::pin(futures::stream::iter([Ok(batch)])),
                })
            }
            statement if account_or_stage(statement) => {
                Box::pin(self.run_account_or_stage(statement))
                    .await
                    .map_err(|e| e.at_if_unset(Some(stmt.position)))
            }
            Statement::Show(show) if show.kind == ["STREAMS"] => {
                let batch = self
                    .show_streams(show)
                    .await
                    .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
                Ok(rows_of(batch))
            }
            Statement::Describe(Describe::Object(crate::ast::ObjectKind::Stream, name)) => {
                let batch = self
                    .describe_stream(name)
                    .await
                    .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
                Ok(rows_of(batch))
            }
            Statement::Show(show) if show.kind == ["DYNAMIC", "TABLES"] => {
                let listed = self.dynamic_rows(Some(show), None).await?;
                Ok(rows_of(discovery::limited(
                    listed,
                    show.limit,
                    self.show_limit,
                )?))
            }
            Statement::Describe(Describe::Object(crate::ast::ObjectKind::DynamicTable, name)) => {
                let described = self.dynamic_rows(None, Some(name)).await?;
                Ok(rows_of(discovery::properties(&described, dynamic::GIVEN)?))
            }
            Statement::Alter(a) if a.kind == crate::ast::ObjectKind::DynamicTable => {
                let change = match &a.action {
                    crate::ast::AlterAction::Refresh(None) => dynamic::DynamicChange::Refresh,
                    crate::ast::AlterAction::Suspend => dynamic::DynamicChange::Suspend(true),
                    crate::ast::AlterAction::Resume => dynamic::DynamicChange::Suspend(false),
                    _ => return Err(ddl::unsupported("this ALTER DYNAMIC TABLE action")),
                };
                self.change_dynamic(&a.name, change, a.if_exists).await?;
                Ok(Output::Done)
            }
            Statement::Drop(d) if d.kind == crate::ast::ObjectKind::DynamicTable => {
                if matches!(d.behavior, Some(crate::ast::DropBehavior::Cascade)) {
                    return Err(ddl::unsupported("DROP DYNAMIC TABLE CASCADE"));
                }
                self.change_dynamic(&d.name, dynamic::DynamicChange::Drop, d.if_exists)
                    .await?;
                Ok(Output::Done)
            }
            Statement::Show(show) if show.kind == ["LOADS"] => {
                let batch = self
                    .show_loads(show)
                    .await
                    .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
                Ok(rows_of(batch))
            }
            Statement::Show(show) if show.kind == ["TASK", "RUNS"] => {
                let batch = self
                    .show_task_runs(show)
                    .await
                    .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
                Ok(rows_of(batch))
            }
            Statement::Show(show) if show.kind == ["TASKS"] || show.kind == ["PIPES"] => {
                let kind = if show.kind == ["PIPES"] {
                    tasks::TaskKind::Pipe
                } else {
                    tasks::TaskKind::Task
                };
                let batch = self
                    .show_tasks(show, kind)
                    .await
                    .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
                Ok(rows_of(batch))
            }
            Statement::Describe(Describe::Object(kind, name))
                if tasks::TaskKind::of(*kind).is_some() =>
            {
                let batch = self
                    .describe_task(name, tasks::TaskKind::of(*kind).unwrap_or_default())
                    .await
                    .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
                Ok(rows_of(batch))
            }
            Statement::Show(show) if show.kind == ["ROLES"] => {
                let batch = self
                    .show_roles(show)
                    .await
                    .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
                Ok(rows_of(batch))
            }
            Statement::Show(show) if show.kind == ["QUERIES"] => {
                let batch = self
                    .show_queries(show)
                    .await
                    .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
                Ok(rows_of(batch))
            }
            Statement::Describe(Describe::Query(id)) => {
                let batch = self
                    .describe_query(id)
                    .await
                    .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
                Ok(rows_of(batch))
            }
            Statement::CancelQuery(id) => {
                let batch = self
                    .cancel_query(id)
                    .await
                    .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
                Ok(rows_of(batch))
            }
            Statement::Show(show) if show.kind == ["TABLE", "HEALTH"] => {
                let batch = self
                    .show_table_health(show)
                    .await
                    .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
                Ok(rows_of(batch))
            }
            Statement::Show(show) => {
                let tables = self.readable_tables().await?;
                let usable = if show.kind == ["DATABASES"] {
                    self.usable_databases().await?
                } else {
                    vec![]
                };
                let schemas = if show.kind == ["SCHEMAS"] {
                    self.usable_schemas(show.scope.as_ref()).await?
                } else {
                    vec![]
                };
                let owners = if show.kind == ["DATABASES"] {
                    self.internal_database_owners()
                } else {
                    vec![]
                };
                let (database, schema) = self.current();
                let batch = discovery::show(
                    show,
                    (&database, &schema),
                    &tables,
                    &usable,
                    &schemas,
                    &owners,
                    self.show_limit,
                )
                .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
                Ok(rows_of(batch))
            }
            Statement::Describe(Describe::Object(kind, name)) => {
                let batch = self
                    .describe_object(*kind, name)
                    .await
                    .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
                Ok(rows_of(batch))
            }
            Statement::Create(c)
                if matches!(
                    c.body,
                    crate::ast::CreateBody::Schema { .. } | crate::ast::CreateBody::Database { .. }
                ) =>
            {
                self.create_schema(c)
                    .await
                    .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
                Ok(Output::Done)
            }
            Statement::Drop(d)
                if matches!(
                    d.kind,
                    crate::ast::ObjectKind::Schema | crate::ast::ObjectKind::Database
                ) =>
            {
                self.drop_schema(d)
                    .await
                    .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
                Ok(Output::Done)
            }
            Statement::Create(c) if matches!(c.body, crate::ast::CreateBody::Stream { .. }) => {
                self.create_stream(c, params)
                    .await
                    .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
                Ok(Output::Done)
            }
            Statement::Drop(d) if d.kind == crate::ast::ObjectKind::Stream => {
                self.drop_stream(d)
                    .await
                    .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
                Ok(Output::Done)
            }
            Statement::Alter(a) if a.kind == crate::ast::ObjectKind::Stream => {
                self.alter_stream(a)
                    .await
                    .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
                Ok(Output::Done)
            }
            Statement::Create(c) if matches!(c.body, crate::ast::CreateBody::DynamicTable(_)) => {
                self.create_dynamic(c)
                    .await
                    .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
                Ok(Output::Done)
            }
            Statement::Create(c) if matches!(c.body, crate::ast::CreateBody::Task(_)) => {
                self.create_task(c)
                    .await
                    .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
                Ok(Output::Done)
            }
            Statement::Create(c) if matches!(c.body, crate::ast::CreateBody::Pipe { .. }) => {
                self.create_pipe(c)
                    .await
                    .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
                Ok(Output::Done)
            }
            Statement::Drop(d) if tasks::TaskKind::of(d.kind).is_some() => {
                self.drop_task(d)
                    .await
                    .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
                Ok(Output::Done)
            }
            Statement::Alter(a) if tasks::TaskKind::of(a.kind).is_some() => {
                self.alter_task(a)
                    .await
                    .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
                Ok(Output::Done)
            }
            Statement::Grant(crate::ast::Grant::Ownership {
                target,
                role,
                current_grants,
            }) => {
                self.grant_ownership(target, role, *current_grants)
                    .await
                    .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
                Ok(Output::Done)
            }
            Statement::Create(c) if matches!(c.body, crate::ast::CreateBody::Role { .. }) => {
                self.create_role(c)
                    .await
                    .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
                Ok(Output::Done)
            }
            Statement::Drop(d) if d.kind == crate::ast::ObjectKind::Role => {
                self.drop_role(d)
                    .await
                    .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
                Ok(Output::Done)
            }
            Statement::Grant(crate::ast::Grant::Role { role, to }) => {
                self.change_role(true, role, to)
                    .await
                    .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
                Ok(Output::Done)
            }
            Statement::Revoke(crate::ast::Revoke::Role { role, from }) => {
                self.change_role(false, role, from)
                    .await
                    .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
                Ok(Output::Done)
            }
            Statement::Grant(crate::ast::Grant::Privileges {
                privileges,
                target,
                role,
                with_grant_option,
            }) => {
                self.change_privileges(true, *with_grant_option, privileges, target, role)
                    .await
                    .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
                Ok(Output::Done)
            }
            Statement::ShowGrants(crate::ast::ShowGrants::Effective { role, table }) => {
                let batch = Box::pin(self.show_effective_access(role, table))
                    .await
                    .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
                Ok(rows_of(batch))
            }
            Statement::ShowGrants(crate::ast::ShowGrants::ToRole(role)) => {
                let batch = self
                    .show_grants_to(role)
                    .await
                    .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
                Ok(rows_of(batch))
            }
            Statement::Revoke(crate::ast::Revoke::Privileges {
                grant_option_for,
                privileges,
                target,
                role,
            }) => {
                self.change_privileges(false, *grant_option_for, privileges, target, role)
                    .await
                    .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
                Ok(Output::Done)
            }
            Statement::Copy(c) => {
                // Boxed: their futures would make every statement's larger.
                let batch = match c.as_ref() {
                    crate::ast::Copy::Unload { .. } => Box::pin(self.unload(stmt, c, params)).await,
                    crate::ast::Copy::Load { .. } => Box::pin(self.run_copy(c)).await,
                }
                .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
                Ok(rows_of(batch))
            }
            Statement::ExecuteTask(name) => {
                let batch = self
                    .execute_task(name)
                    .await
                    .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
                Ok(rows_of(batch))
            }
            Statement::Create(c)
                if matches!(
                    c.body,
                    crate::ast::CreateBody::RowAccessPolicy(_)
                        | crate::ast::CreateBody::MaskingPolicy(_)
                ) =>
            {
                self.create_data_policy(c)
                    .await
                    .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
                Ok(Output::Done)
            }
            Statement::Drop(d) if data_policies::policy_kind(d.kind).is_some() => {
                self.drop_data_policy(d)
                    .await
                    .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
                Ok(Output::Done)
            }
            Statement::Alter(a) if data_policies::is_policy_attachment(a) => {
                self.attach_data_policy(a)
                    .await
                    .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
                Ok(Output::Done)
            }
            Statement::Create(c) if matches!(c.body, crate::ast::CreateBody::View { .. }) => {
                self.create_view(c)
                    .await
                    .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
                Ok(Output::Done)
            }
            Statement::Create(c) => {
                // Boxed: its future would make every statement's larger.
                Box::pin(self.run_create(stmt, c, params)).await?;
                Ok(Output::Done)
            }
            Statement::Alter(a) if maintenance_of(a).is_some() => {
                match self
                    .maintain_table(a)
                    .await
                    .map_err(|e| e.at_if_unset(Some(stmt.position)))?
                {
                    Some(batch) => Ok(rows_of(batch)),
                    None => Ok(Output::Done),
                }
            }
            Statement::Alter(a) if a.kind == crate::ast::ObjectKind::Table => {
                self.alter_table(a)
                    .await
                    .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
                Ok(Output::Done)
            }
            Statement::Drop(d) => {
                let planned = ddl::plan_drop(d).map_err(|e| e.at(stmt.position))?;
                self.run_table_ddl(&d.name, planned)
                    .await
                    .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
                Ok(Output::Done)
            }
            Statement::Undrop(u) => {
                self.undrop(u)
                    .await
                    .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
                Ok(Output::Done)
            }
            Statement::AlterSession(change) => {
                self.alter_session(change)
                    .map_err(|e| e.at(stmt.position))?;
                Ok(Output::Done)
            }
            Statement::Query(query) => {
                let before = if self.result_cache.is_some() && !self.in_transaction() {
                    self.policy.as_ref().map(|p| p.revision()).transpose()?
                } else {
                    None
                };
                let (plan, access) = self.prepare_read(stmt, params).await?;
                let plan = params::bind_values(plan, params)
                    .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
                let plan = self.pin_read_inputs(plan)?;
                let candidate = if before.is_some() {
                    self.candidate(&plan, before.as_deref(), &query.to_string())?
                } else {
                    None
                };
                let hit = candidate.as_ref().and_then(|c| c.hit());
                if let (Some(candidate), Some((schema, stream))) = (&candidate, hit) {
                    // Keep the access guard with the rows until Flight fetches them.
                    let stream = candidate.rows(stream, schema.clone(), true);
                    let stream = match access {
                        Some(a) => a.guard(stream),
                        None => stream,
                    };
                    return Ok(Output::Rows { schema, stream });
                }
                let plan = candidate.as_ref().map_or(plan, |q| q.plan.clone());
                let position = stmt.position;
                let stream = match self.on_cluster(&plan).await {
                    Some(stream) => stream,
                    None => {
                        let frame = self
                            .ctx
                            .execute_logical_plan(plan)
                            .await
                            .map_err(engine_error)?;
                        self.observed_stream(frame)
                            .await
                            .map_err(|e| engine_error(e).at_if_unset(Some(position)))?
                    }
                };
                let schema = stream.schema();
                let stream: RowStream = Box::pin(
                    stream.map(move |r| r.map_err(|e| engine_error(e).at_if_unset(Some(position)))),
                );
                let stream = match candidate {
                    Some(c) => c.rows(stream, schema.clone(), false),
                    None => stream,
                };
                let stream = match access {
                    Some(a) => a.guard(stream),
                    None => stream,
                };
                Ok(Output::Rows { schema, stream })
            }
            Statement::Begin => {
                self.transaction = Some(transactions::Transaction::new());
                Ok(Output::Done)
            }
            Statement::Commit => {
                self.commit_staged().await?;
                Ok(Output::Done)
            }
            Statement::Rollback => {
                self.transaction = None;
                Ok(Output::Done)
            }
            Statement::InsertByName { .. } | Statement::Dml(_) => {
                let batch = self
                    .run_dml(stmt, params)
                    .await
                    .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
                Ok(Output::Rows {
                    schema: batch.schema(),
                    stream: Box::pin(futures::stream::iter([Ok(batch)])),
                })
            }
            Statement::Explain(explain) => {
                let batch = self
                    .explain(stmt, explain, params)
                    .await
                    .map_err(|e| e.at_if_unset(Some(stmt.position)))?;
                Ok(Output::Rows {
                    schema: batch.schema(),
                    stream: Box::pin(futures::stream::iter([Ok(batch)])),
                })
            }
            // The LakeSpace app answers system procedures: its statement
            // path reads the analysis's `procedure` detail and runs it as
            // the caller (ddl.md §12).
            Statement::Call(c) => Err(LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                format!("{} on this connection", c.procedure.sql_name()),
            )
            .with_hint(
                "run CALL in a LakeStudio worksheet or over the MySQL connection, \
                 where LakeSpace answers system procedures",
            )
            .at(stmt.position)),
            other => Err(LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                format!(
                    "the session does not run {} statements yet",
                    other.kind_name()
                ),
            )
            .at(stmt.position)),
        }
    }

    /// A parameter's value, by upper-case key: the session's own
    /// (`ALTER SESSION SET`), else the user's default, else the account's.
    /// Output formats and the statement timeout are applied where results
    /// leave the engine; `TIMEZONE` is applied here.
    pub fn parameter(&self, key: &str) -> Option<&PropertyValue> {
        self.parameters
            .get(key)
            .or_else(|| self.user_parameters.get(key))
            .or_else(|| self.account_parameters.get(key))
    }

    /// Sets the account and user parameter defaults the session starts from
    /// (read from the control store at sign-in), by upper-case key. Every
    /// value is checked first; an invalid one fails and changes nothing.
    pub fn set_parameter_levels(
        &mut self,
        account: BTreeMap<String, PropertyValue>,
        user: BTreeMap<String, PropertyValue>,
    ) -> Result<()> {
        for level in [&account, &user] {
            if let Some(zone) = level.get("TIMEZONE") {
                session_zone(zone)?;
            }
        }
        self.account_parameters = account;
        self.user_parameters = user;
        self.apply_time_zone();
        Ok(())
    }

    /// Applies the `TIMEZONE` the levels resolve to; UTC when none sets it.
    /// Values were checked when they were set.
    fn apply_time_zone(&mut self) {
        let zone = self
            .parameter("TIMEZONE")
            .and_then(|z| session_zone(z).ok());
        self.set_time_zone(zone);
    }

    /// Applies `ALTER SESSION SET|UNSET`. Every value is checked before any
    /// is applied, so a failed statement leaves the session unchanged.
    fn alter_session(&mut self, change: &PropertyChange) -> Result<()> {
        match change {
            PropertyChange::Set(properties) => {
                for p in properties {
                    if p.key == "TIMEZONE" {
                        session_zone(&p.value)?;
                    }
                }
                for p in properties {
                    self.parameters.insert(p.key.clone(), p.value.clone());
                }
            }
            // The user's or the account's value applies again.
            PropertyChange::Unset(keys) => {
                for key in keys {
                    self.parameters.remove(key);
                }
            }
        }
        self.apply_time_zone();
        Ok(())
    }

    /// The zone `CURRENT_DATE` and `CURRENT_TIMESTAMP` read the clock in and
    /// TIMESTAMPTZ results are shown in; UTC when `None`.
    fn set_time_zone(&mut self, zone: Option<String>) {
        let state = self.ctx.state_ref();
        let mut state = state.write();
        state.config_mut().options_mut().execution.time_zone = zone.and_then(|z| z.parse().ok());
    }

    /// The IANA zone `TIMESTAMPTZ` values are shown in: the session's
    /// `TIMEZONE`, else UTC.
    pub fn display_time_zone(&self) -> String {
        self.time_zone().unwrap_or_else(|| "UTC".to_owned())
    }

    /// The session's display zone, when one is set.
    fn time_zone(&self) -> Option<String> {
        self.ctx
            .state()
            .config_options()
            .execution
            .time_zone
            .as_ref()
            .map(|z| z.as_str().to_owned())
    }

    /// `USE ROLE`: activates `role` when the policy store grants it to the
    /// signed-in user. Fails closed, leaving the session unchanged, without a
    /// store, without a user, or when the role is not granted; the refusal
    /// does not say whether the role exists.
    fn use_role(&mut self, role: &Ident) -> Result<()> {
        if self.role_fixed {
            return Err(LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                "the session's role cannot change",
            )
            .with_hint("switch roles in LakeSpace; the new role opens a new session"));
        }
        let name = match role.quote_style {
            None => role.value.to_lowercase(),
            Some(_) => role.value.clone(),
        };
        let refused = || {
            LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                format!("the user cannot use role {name}"),
            )
            .with_hint("use a role granted to you")
        };
        let (Some(provider), Some(user)) = (&self.policy, &self.user) else {
            return Err(refused());
        };
        let revision = provider.revision()?;
        if !provider.may_activate(user, &name)? {
            return Err(refused());
        }
        self.set_role(name);
        self.role_revision = Some(revision);
        Ok(())
    }

    /// `DESCRIBE SESSION`: one row per property, with exactly one active
    /// role (`NULL` when none is set) and the policy store revision.
    fn describe_session(&self) -> Result<RecordBatch> {
        let (database, schema) = self.current();
        let revision = match (&self.role_revision, &self.policy) {
            (Some(r), _) => Some(r.clone()),
            (None, Some(provider)) => Some(provider.revision()?),
            (None, None) => None,
        };
        let mut rows: Vec<(String, Option<String>)> = vec![
            ("USER".into(), self.user.clone()),
            ("ROLE".into(), self.role.clone()),
            ("DATABASE".into(), Some(database)),
            ("SCHEMA".into(), Some(schema)),
            (
                "TIMEZONE".into(),
                Some(self.time_zone().unwrap_or_else(|| "UTC".into())),
            ),
            ("POLICY_REVISION".into(), revision),
        ];
        let keys: std::collections::BTreeSet<&String> = self
            .parameters
            .keys()
            .chain(self.user_parameters.keys())
            .chain(self.account_parameters.keys())
            .collect();
        for key in keys {
            if key != "TIMEZONE" {
                rows.push((key.clone(), self.parameter(key).map(|v| v.to_string())));
            }
        }
        let schema = Arc::new(arrow::datatypes::Schema::new(vec![
            arrow::datatypes::Field::new("property", arrow::datatypes::DataType::Utf8, false),
            arrow::datatypes::Field::new("value", arrow::datatypes::DataType::Utf8, true),
        ]));
        RecordBatch::try_new(
            schema,
            vec![
                Arc::new(arrow::array::StringArray::from(
                    rows.iter().map(|r| r.0.as_str()).collect::<Vec<_>>(),
                )),
                Arc::new(arrow::array::StringArray::from(
                    rows.iter().map(|r| r.1.as_deref()).collect::<Vec<_>>(),
                )),
            ],
        )
        .map_err(|e| engine_error(e.into()))
    }

    /// The full name of a table name as written: unqualified parts resolve
    /// in the current database and schema.
    fn full_name(&self, name: &ObjectName) -> Result<datafusion::common::TableReference> {
        use datafusion::common::TableReference;
        let (database, current) = self.current();
        Ok(match parts(name).as_slice() {
            [t] => TableReference::full(database.as_str(), current.as_str(), t.as_str()),
            [s, t] => TableReference::full(database.as_str(), s.as_str(), t.as_str()),
            [d, s, t] => TableReference::full(d.as_str(), s.as_str(), t.as_str()),
            _ => {
                return Err(LakeSpaceError::new(
                    ErrorCode::SyntaxError,
                    "a table name has at most three parts",
                ));
            }
        })
    }

    /// Whether the active role holds `privilege` (or `OWNERSHIP`) on
    /// `object`: granted by the provider or in its
    /// [`grants`](policy::PolicyProvider::grants), or as the object's owner
    /// in its [`owners`](policy::PolicyProvider::owners); `LAKESPACE_PERMISSION_DENIED`
    /// otherwise. A session without a policy provider is not governed.
    async fn authorize(
        &self,
        privilege: policy::Privilege,
        object: &policy::Securable,
    ) -> Result<()> {
        let Some(provider) = &self.policy else {
            return Ok(());
        };
        let role = self.role.as_deref().ok_or_else(|| {
            LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                "the session has no active role",
            )
            .with_hint("USE ROLE <role> first")
        })?;
        if policy::holds(provider.as_ref(), role, privilege, object).await? {
            return Ok(());
        }
        Err(LakeSpaceError::new(
            ErrorCode::PermissionDenied,
            format!(
                "role {role} does not hold {} on {object}",
                privilege.as_str()
            ),
        )
        .with_hint("use a role that is granted the privilege"))
    }

    /// `privilege` on `object` for a `DROP`. With `IF EXISTS`, a refusal on
    /// an object that does not exist (`exists` answers `false`) is no
    /// refusal for a role with `USAGE` on the object's database and schema:
    /// `Ok(false)`, and nothing is dropped. An object that exists still
    /// needs `privilege`, and a role without that `USAGE` keeps the refusal,
    /// so it learns nothing of what the schema holds.
    async fn authorize_drop(
        &self,
        privilege: policy::Privilege,
        object: &policy::Securable,
        if_exists: bool,
        exists: impl std::future::Future<Output = Result<bool>>,
    ) -> Result<bool> {
        let refused = match self.authorize(privilege, object).await {
            Ok(()) => return Ok(true),
            Err(e) if if_exists && e.code == ErrorCode::PermissionDenied => e,
            Err(e) => return Err(e),
        };
        if exists.await? || !self.uses_parent(object).await? {
            return Err(refused);
        }
        Ok(false)
    }

    /// Whether the active role holds `USAGE` on `object`'s database (or may
    /// create schemas in it) and, for an object in a schema, `USAGE` on the
    /// schema (an owned schema counts).
    async fn uses_parent(&self, object: &policy::Securable) -> Result<bool> {
        let (Some(provider), Some(role)) = (&self.policy, self.role.as_deref()) else {
            return Ok(false);
        };
        let parents = match object {
            policy::Securable::Schema { database, .. } => {
                vec![policy::Securable::Database(database.clone())]
            }
            policy::Securable::Table(t)
            | policy::Securable::Task(t)
            | policy::Securable::Pipe(t)
            | policy::Securable::DynamicTable(t)
            | policy::Securable::Stage(t)
            | policy::Securable::Function(t) => match (t.catalog(), t.schema()) {
                (Some(database), Some(schema)) => vec![
                    policy::Securable::Database(database.to_owned()),
                    policy::Securable::Schema {
                        database: database.to_owned(),
                        schema: schema.to_owned(),
                    },
                ],
                _ => return Ok(false),
            },
            _ => return Ok(false),
        };
        for parent in &parents {
            let usable = policy::holds(provider.as_ref(), role, policy::Privilege::Usage, parent).await?
                    // A role that may create schemas in a database uses it.
                    || (matches!(parent, policy::Securable::Database(_))
                        && policy::holds(provider.as_ref(), role, policy::Privilege::Create, parent)
                            .await?);
            if !usable {
                return Ok(false);
            }
        }
        Ok(true)
    }

    /// Whether `database` records `kind` `name` in `schema`, or (for a
    /// table or view) the session resolves a table of that name: a table
    /// that has no record yet still exists.
    async fn object_exists(
        &self,
        kind: ddl::RecordKind,
        reference: &datafusion::common::TableReference,
    ) -> Result<bool> {
        let (Some(database), Some(schema)) = (reference.catalog(), reference.schema()) else {
            return Ok(false);
        };
        let resolved = match kind {
            // A catalog may serve a schema provider for any name; its listed
            // schemas are the ones that exist.
            ddl::RecordKind::Schema => self
                .ctx
                .catalog(database)
                .is_some_and(|c| c.schema_names().iter().any(|s| s == schema)),
            ddl::RecordKind::Table | ddl::RecordKind::View => {
                self.ctx.table_provider(reference.clone()).await.is_ok()
            }
            _ => false,
        };
        if resolved {
            return Ok(true);
        }
        let Some(hook) = &self.table_ddl else {
            return Ok(false);
        };
        Ok(hook.objects(database).await?.iter().any(|o| {
            o.kind == kind
                && match kind {
                    // A schema's record names the schema itself.
                    ddl::RecordKind::Schema => o.name == schema,
                    _ => o.schema == schema && o.name == reference.table(),
                }
        }))
    }

    /// The served databases the active role holds `USAGE` on, granted or
    /// through ownership, in name order. A session without a policy
    /// provider lists none here: `SHOW DATABASES` then shows the databases
    /// of the tables it reads.
    async fn usable_databases(&self) -> Result<Vec<String>> {
        let (Some(provider), Some(role)) = (&self.policy, self.role.as_deref()) else {
            return Ok(vec![]);
        };
        self.attach_internal_databases();
        let mut names = self.ctx.catalog_names();
        names.retain(|d| !d.starts_with("lakespace$"));
        names.sort();
        let mut usable = vec![];
        for name in names {
            let database = policy::Securable::Database(name.clone());
            if policy::holds(provider.as_ref(), role, policy::Privilege::Usage, &database).await? {
                usable.push(name);
            }
        }
        Ok(usable)
    }

    /// The recorded schemas of the databases `SHOW SCHEMAS` reads (`scope`)
    /// that the active role holds `USAGE` on or owns, by database: a new,
    /// empty schema is listed to the role that may use it. A database that
    /// takes no DDL records none.
    async fn usable_schemas(
        &self,
        scope: Option<&crate::ast::Scope>,
    ) -> Result<Vec<(String, ddl::ObjectInfo)>> {
        let databases = match scope {
            None => vec![self.current().0],
            Some(crate::ast::Scope::Database(name)) => match parts(name).as_slice() {
                [d] => vec![d.clone()],
                _ => return Ok(vec![]),
            },
            Some(crate::ast::Scope::Account) => self.usable_databases().await?,
            Some(_) => return Ok(vec![]),
        };
        self.recorded_schemas(databases).await
    }

    /// The recorded schemas the role owns or uses of the databases whose
    /// `information_schema.schemata` a statement reads (see
    /// [`usable_schemas`](Self::usable_schemas)).
    async fn info_schemas(
        &self,
        infos: &[discovery::InfoRef],
    ) -> Result<Vec<(String, ddl::ObjectInfo)>> {
        let mut databases: Vec<String> = infos
            .iter()
            .filter(|i| {
                matches!(
                    i.view,
                    discovery::InfoView::Tables(discovery::View::Schemata)
                )
            })
            .map(|i| i.database.clone())
            .collect();
        databases.sort();
        databases.dedup();
        self.recorded_schemas(databases).await
    }

    /// The recorded schemas of `databases` the active role owns or holds
    /// `USAGE` on, by database.
    async fn recorded_schemas(
        &self,
        databases: Vec<String>,
    ) -> Result<Vec<(String, ddl::ObjectInfo)>> {
        let (Some(provider), Some(role), Some(hook)) =
            (&self.policy, self.role.as_deref(), &self.table_ddl)
        else {
            return Ok(vec![]);
        };
        let mut usable = vec![];
        for database in databases {
            if self.ctx.catalog(&database).is_none() {
                continue;
            }
            let Ok(objects) = hook.objects(&database).await else {
                continue;
            };
            for o in objects
                .into_iter()
                .filter(|o| o.kind == ddl::RecordKind::Schema)
            {
                let securable = policy::Securable::Schema {
                    database: database.clone(),
                    schema: o.name.clone(),
                };
                if o.owner_role.as_deref() == Some(role)
                    || policy::holds(
                        provider.as_ref(),
                        role,
                        policy::Privilege::Usage,
                        &securable,
                    )
                    .await?
                {
                    usable.push((database.clone(), o));
                }
            }
        }
        Ok(usable)
    }

    /// Whether the active role may create an ML model in the current schema:
    /// `CREATE MODEL` on it, granted or through its ownership. Models are
    /// trained and stored by the LakeSpace app, which asks here before training;
    /// the answer is the schema checked, or `LAKESPACE_PERMISSION_DENIED`.
    pub async fn authorize_create_model(&self) -> Result<(String, String)> {
        let (database, schema) = self.current();
        self.authorize(
            policy::Privilege::CreateModel,
            &policy::Securable::Schema {
                database: database.clone(),
                schema: schema.clone(),
            },
        )
        .await?;
        Ok((database, schema))
    }

    /// Whether the active role may create a semantic view in the current
    /// schema: `CREATE SEMANTIC VIEW` on it, granted or through its
    /// ownership. Semantic views are kept by the LakeSpace app, which asks
    /// here before it stores one (`SYSTEM$CREATE_SEMANTIC_VIEW_FROM_OSSIE_YAML`);
    /// the answer is the schema checked, or `LAKESPACE_PERMISSION_DENIED`.
    pub async fn authorize_create_semantic_view(&self) -> Result<(String, String)> {
        let (database, schema) = self.current();
        self.authorize(
            policy::Privilege::CreateSemanticView,
            &policy::Securable::Schema {
                database: database.clone(),
                schema: schema.clone(),
            },
        )
        .await?;
        Ok((database, schema))
    }

    /// `ALTER TABLE`: authorized first, then checked against the table's
    /// current column types.
    async fn alter_table(&self, a: &crate::ast::Alter) -> Result<()> {
        let reference = self.full_name(&a.name)?;
        self.authorize(
            policy::Privilege::Alter,
            &policy::Securable::Table(reference.clone()),
        )
        .await?;
        self.refuse_moving_a_policy(&reference, &a.action)?;
        let current = match &a.action {
            crate::ast::AlterAction::Table(crate::ast::TableAction::AlterColumn {
                name,
                change: crate::ast::ColumnChange::SetDataType(_),
            }) => match self.table_of(&reference).await {
                Ok(table) => {
                    let column = ddl::column_name(name);
                    let schema = table.schema();
                    let field = schema.field_with_name(&column).map_err(|_| {
                        LakeSpaceError::new(
                            ErrorCode::ColumnNotFound,
                            format!("table {reference} has no column {column}"),
                        )
                    })?;
                    types::lakespace_type(field)
                }
                Err(e) if e.code == ErrorCode::ObjectNotFound && a.if_exists => {
                    self.leave_notice(format!(
                        "table {reference} does not exist; nothing was altered"
                    ));
                    return Ok(());
                }
                Err(e) => return Err(e),
            },
            _ => None,
        };
        let mut planned = ddl::plan_alter(a, current.as_ref())?;
        if let (
            crate::ast::AlterAction::Table(crate::ast::TableAction::AddColumn { column, .. }),
            ddl::Planned::Alter {
                change: ddl::TableChange::AddColumn(added),
                ..
            },
        ) = (&a.action, &mut planned)
            && let Some(default) = &column.default
        {
            added.default = self.constant_default(default, &column.data_type).await?;
        }
        self.run_table_ddl(&a.name, planned).await
    }

    /// The value of the `DEFAULT` expression `e` of a column of type `ty`:
    /// a constant, cast to the column's type. A `DEFAULT` that reads a
    /// table, takes a parameter or calls a function whose result can change
    /// (`random()`, `now()`) is `LAKESPACE_FEATURE_UNSUPPORTED`: every row written
    /// before the column existed reads this one value. `DEFAULT NULL` is no
    /// default.
    async fn constant_default(
        &self,
        e: &sqlparser::ast::Expr,
        ty: &crate::types::LakeSpaceType,
    ) -> Result<Option<datafusion::common::ScalarValue>> {
        use datafusion::common::tree_node::{TreeNode, TreeNodeRecursion};
        use datafusion::logical_expr::{Expr, Volatility};
        let not_constant = || {
            LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                format!("DEFAULT {e} is not a constant"),
            )
            .with_hint("use a literal or an expression of literals")
        };
        let sql = format!("select cast(({e}) as {ty})");
        let stmt = crate::parser::parse(&sql)
            .ok()
            .and_then(|mut s| (s.len() == 1).then(|| s.remove(0)))
            .ok_or_else(not_constant)?;
        validate(
            &stmt,
            &ValidationContext {
                release: Phase::V1,
                in_transaction: false,
            },
        )
        .map_err(|_| not_constant())?;
        // A column or table the expression names does not exist here.
        let plan = self.plan(&stmt).await.map_err(|e| {
            if matches!(
                e.code,
                ErrorCode::ColumnNotFound | ErrorCode::ObjectNotFound
            ) {
                not_constant()
            } else {
                e
            }
        })?;
        let mut constant = true;
        plan.apply_with_subqueries(|node| {
            if !matches!(
                node,
                LogicalPlan::Projection(_) | LogicalPlan::EmptyRelation(_)
            ) {
                constant = false;
                return Ok(TreeNodeRecursion::Stop);
            }
            for expr in node.expressions() {
                expr.apply(|x| {
                    let fixed = match x {
                        Expr::ScalarFunction(f) => {
                            f.func.signature().volatility == Volatility::Immutable
                        }
                        Expr::Placeholder(_)
                        | Expr::Column(_)
                        | Expr::ScalarSubquery(_)
                        | Expr::Exists(_)
                        | Expr::InSubquery(_)
                        | Expr::AggregateFunction(_)
                        | Expr::WindowFunction(_) => false,
                        _ => true,
                    };
                    if fixed {
                        Ok(TreeNodeRecursion::Continue)
                    } else {
                        constant = false;
                        Ok(TreeNodeRecursion::Stop)
                    }
                })?;
            }
            Ok(TreeNodeRecursion::Continue)
        })
        .map_err(engine_error)?;
        if !constant {
            return Err(not_constant());
        }
        let batches = self
            .ctx
            .execute_logical_plan(plan)
            .await
            .map_err(engine_error)?
            .collect()
            .await
            .map_err(engine_error)?;
        let column = match batches.as_slice() {
            [b] if b.num_rows() == 1 && b.num_columns() == 1 => b.column(0).clone(),
            _ => return Err(not_constant()),
        };
        let value =
            datafusion::common::ScalarValue::try_from_array(&column, 0).map_err(engine_error)?;
        Ok((!value.is_null()).then_some(value))
    }

    /// Refuses renaming, dropping or retyping a column a row access or
    /// masking policy reads: policies bind columns by name, so the policy
    /// would stop applying to the column's data (or move onto a later
    /// column of that name). The policy is unset first. Other column
    /// changes (`NOT NULL`, `DEFAULT`, `COMMENT`, the masking policy itself)
    /// leave the column where it is.
    fn refuse_moving_a_policy(
        &self,
        table: &datafusion::common::TableReference,
        action: &crate::ast::AlterAction,
    ) -> Result<()> {
        use crate::ast::{AlterAction, ColumnChange, TableAction};
        let column = match action {
            AlterAction::Table(
                TableAction::RenameColumn { from: name, .. }
                | TableAction::DropColumn { name, .. }
                | TableAction::AlterColumn {
                    name,
                    change: ColumnChange::SetDataType(_),
                },
            ) => ddl::column_name(name),
            _ => return Ok(()),
        };
        let Some(provider) = &self.policy else {
            return Ok(());
        };
        if provider.bound_columns(table)?.contains(&column) {
            return Err(LakeSpaceError::new(
                ErrorCode::DependentObjects,
                format!(
                    "column {column} of table {table} is read by a row access or masking policy"
                ),
            )
            .with_hint("unset the policy on the column first"));
        }
        Ok(())
    }

    /// A maintenance action on a table: its privilege first (`OPERATE` when
    /// destructive, else `ALTER`), then the checked action through the hook.
    /// `None` when `IF EXISTS` met no table.
    async fn maintain_table(&self, a: &crate::ast::Alter) -> Result<Option<RecordBatch>> {
        let Some(m) = maintenance_of(a) else {
            return Err(LakeSpaceError::new(
                ErrorCode::Internal,
                "not a maintenance statement",
            ));
        };
        let reference = self.full_name(&a.name)?;
        self.authorize(
            maintenance::privilege(m),
            &policy::Securable::Table(reference.clone()),
        )
        .await?;
        let Some(hook) = &self.table_maintenance else {
            return Err(LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                format!("the database of table {reference} does not take maintenance"),
            ));
        };
        let checked = match maintenance::filter_columns(m) {
            Some(read) => match hook.partition_columns(&reference).await {
                Ok(partitions) => Err(maintenance::refuse_filter(&reference, &read, &partitions)),
                Err(e) => Err(e),
            },
            None => maintenance::plan(m),
        };
        let result = match checked {
            Ok((action, dry_run)) => hook.maintain(&reference, &action, dry_run).await,
            Err(e) => Err(e),
        };
        match result {
            Ok(outcome) => maintenance::outcome_batch(&outcome).map(Some),
            Err(e) if e.code == ErrorCode::ObjectNotFound && a.if_exists => {
                self.leave_notice(format!(
                    "table {reference} does not exist; nothing was maintained"
                ));
                Ok(None)
            }
            Err(e) => Err(e),
        }
    }

    /// `SHOW TABLE HEALTH`: the readable tables in scope that the hook
    /// maintains.
    /// The signed-in user and whether the active role sees and stops every
    /// statement.
    fn inspector_caller(&self) -> Result<(&str, bool)> {
        let user = self.user.as_deref().ok_or_else(|| {
            LakeSpaceError::new(
                ErrorCode::PermissionDenied,
                "the session has no signed-in user",
            )
        })?;
        let admin = matches!(
            self.role.as_deref(),
            Some(queries::ACCOUNTADMIN | queries::OPS_ADMIN)
        );
        Ok((user, admin))
    }

    /// `SHOW QUERIES [IN USER u | IN ACCOUNT] [LIMIT n]`: newest first. Without
    /// `IN`, the user's own statements, or every statement under
    /// `accountadmin`.
    async fn show_queries(&self, show: &crate::ast::Show) -> Result<RecordBatch> {
        let hook = self
            .queries
            .as_ref()
            .ok_or_else(|| queries::unsupported("SHOW QUERIES"))?;
        if show.like.is_some() {
            return Err(LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                "SHOW QUERIES has no LIKE",
            )
            .with_hint("narrow it with IN USER <name> or LIMIT"));
        }
        let (me, admin) = self.inspector_caller()?;
        let whose = match &show.scope {
            None if admin => queries::Whose::Everyone,
            None => queries::Whose::User(me),
            Some(crate::ast::Scope::Account) if admin => queries::Whose::Everyone,
            Some(crate::ast::Scope::User(u)) if admin || u.value == me => {
                queries::Whose::User(&u.value)
            }
            Some(crate::ast::Scope::Account) | Some(crate::ast::Scope::User(_)) => {
                return Err(LakeSpaceError::new(
                    ErrorCode::PermissionDenied,
                    "cross-user query inspection requires accountadmin or ops_admin",
                ));
            }
            Some(_) => {
                return Err(LakeSpaceError::new(
                    ErrorCode::FeatureUnsupported,
                    "SHOW QUERIES is IN USER <name> or IN ACCOUNT",
                ));
            }
        };
        let limit = show.limit.map_or(self.show_limit, |l| {
            usize::try_from(l).map_or(self.show_limit, |l| l.min(self.show_limit))
        });
        // One more than the limit tells a cut result from a full one.
        let mut rows = hook.queries(whose, limit.saturating_add(1)).await?;
        if let queries::Whose::User(u) = whose {
            rows.retain(|r| r.user == u);
        }
        discovery::limited(queries::batch(rows)?, show.limit, self.show_limit)
    }

    /// `DESCRIBE QUERY '<id>'`: the statement's one row.
    async fn describe_query(&self, id: &str) -> Result<RecordBatch> {
        let hook = self
            .queries
            .as_ref()
            .ok_or_else(|| queries::unsupported("DESCRIBE QUERY"))?;
        let id = queries::query_id(id)?;
        queries::described(self.visible_query(hook.as_ref(), &id).await?)
    }

    async fn visible_query(
        &self,
        hook: &dyn queries::QueryInspector,
        id: &str,
    ) -> Result<queries::QueryRow> {
        let (me, admin) = self.inspector_caller()?;
        match hook.query(id).await? {
            Some(row) if admin || row.user == me => match &self.table_write {
                Some(tables) if row.state == "interrupted" => {
                    hook.resolve_interrupted(row, tables.as_ref()).await
                }
                _ => Ok(row),
            },
            _ => Err(queries::not_found()),
        }
    }

    /// `CANCEL QUERY '<id>'`: stops a running statement of the user, or any
    /// under `accountadmin`. Returns one row, `status` = `cancelled`.
    async fn cancel_query(&self, id: &str) -> Result<RecordBatch> {
        let hook = self
            .queries
            .as_ref()
            .ok_or_else(|| queries::unsupported("CANCEL QUERY"))?;
        let id = queries::query_id(id)?;
        let (me, admin) = self.inspector_caller()?;
        let whose = if admin {
            queries::Whose::Everyone
        } else {
            queries::Whose::User(me)
        };
        if !hook.cancel(&id, whose, me, self.role.as_deref()).await? {
            return Err(queries::not_found());
        }
        let schema = Arc::new(arrow::datatypes::Schema::new(vec![
            arrow::datatypes::Field::new("status", arrow::datatypes::DataType::Utf8, false),
        ]));
        RecordBatch::try_new(
            schema,
            vec![Arc::new(arrow::array::StringArray::from(vec!["cancelled"]))],
        )
        .map_err(|e| engine_error(e.into()))
    }

    async fn show_table_health(&self, show: &crate::ast::Show) -> Result<RecordBatch> {
        let Some(hook) = &self.table_maintenance else {
            return Err(LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                "SHOW TABLE HEALTH needs a database that takes maintenance",
            ));
        };
        let tables = self.readable_tables().await?;
        let (database, schema) = self.current();
        let in_scope = discovery::tables_in_scope(show, (&database, &schema), &tables)?;
        let mut rows = if in_scope.is_empty() {
            vec![]
        } else {
            hook.table_health(&in_scope).await?
        };
        // Only what was asked for, whatever the hook returned.
        rows.retain(|r| in_scope.contains(&r.table));
        discovery::limited(
            maintenance::health_batch(rows)?,
            show.limit,
            self.show_limit,
        )
    }

    /// Runs a checked table DDL statement through the hook, after the
    /// privilege check.
    async fn run_table_ddl(&self, name: &ObjectName, planned: ddl::Planned) -> Result<()> {
        let reference = self.full_name(name)?;
        match &planned {
            ddl::Planned::Create { .. } => {
                self.authorize(
                    policy::Privilege::Create,
                    &policy::Securable::Schema {
                        database: reference.catalog().unwrap_or_default().to_owned(),
                        schema: reference.schema().unwrap_or_default().to_owned(),
                    },
                )
                .await?
            }
            ddl::Planned::Alter { .. } => {
                self.authorize(
                    policy::Privilege::Alter,
                    &policy::Securable::Table(reference.clone()),
                )
                .await?
            }
            ddl::Planned::Drop {
                if_exists, view, ..
            } => {
                let (kind, noun) = if *view {
                    (ddl::RecordKind::View, "view")
                } else {
                    (ddl::RecordKind::Table, "table")
                };
                if !self
                    .authorize_drop(
                        policy::Privilege::Drop,
                        &policy::Securable::Table(reference.clone()),
                        *if_exists,
                        self.object_exists(kind, &reference),
                    )
                    .await?
                {
                    self.leave_notice(format!(
                        "{noun} {reference} does not exist; nothing was dropped"
                    ));
                    return Ok(());
                }
            }
        }
        let Some(hook) = &self.table_ddl else {
            return Err(LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                format!("the database of table {reference} does not take DDL"),
            ));
        };
        // OR REPLACE of an existing table needs OWNERSHIP of it, and is
        // refused while a row access or masking policy reads its columns:
        // the policy would point at a dropped table's fields.
        if let ddl::Planned::Create {
            or_replace: true,
            definition,
            ..
        } = &planned
            && self.ctx.table_provider(reference.clone()).await.is_ok()
        {
            self.authorize(
                policy::Privilege::Ownership,
                &policy::Securable::Table(reference.clone()),
            )
            .await?;
            if let Some(provider) = &self.policy
                && !provider.bound_columns(&reference)?.is_empty()
            {
                return Err(LakeSpaceError::new(
                    ErrorCode::DependentObjects,
                    format!(
                        "table {reference} cannot be replaced: a row access or masking policy reads it"
                    ),
                )
                .with_hint("unset the policy first"));
            }
            let created = hook
                .replace_table(
                    &reference,
                    &ddl::NewTable {
                        owner_role: self.role.clone(),
                        ..definition.clone()
                    },
                )
                .await?;
            self.leave_created(created);
            return Ok(());
        }
        let (result, tolerated, notice) = match &planned {
            ddl::Planned::Create {
                if_not_exists,
                definition,
                ..
            } => (
                hook.create_table(
                    &reference,
                    &ddl::NewTable {
                        owner_role: self.role.clone(),
                        ..definition.clone()
                    },
                )
                .await
                .map(|created| self.leave_created(created)),
                if_not_exists.then_some(ErrorCode::ObjectExists),
                format!("table {reference} already exists; nothing was created"),
            ),
            ddl::Planned::Alter { if_exists, change } => (
                hook.alter_table(&reference, change).await,
                if_exists.then_some(ErrorCode::ObjectNotFound),
                format!("table {reference} does not exist; nothing was altered"),
            ),
            ddl::Planned::Drop {
                if_exists,
                cascade,
                view: false,
            } => (
                hook.drop_table(&reference, *cascade).await,
                if_exists.then_some(ErrorCode::ObjectNotFound),
                format!("table {reference} does not exist; nothing was dropped"),
            ),
            ddl::Planned::Drop {
                if_exists,
                cascade,
                view: true,
            } => (
                hook.drop_view(&reference, *cascade).await,
                if_exists.then_some(ErrorCode::ObjectNotFound),
                format!("view {reference} does not exist; nothing was dropped"),
            ),
        };
        match result {
            Err(e) if Some(e.code) == tolerated => {
                self.leave_notice(notice);
                Ok(())
            }
            other => other,
        }
    }

    /// `UNDROP TABLE t [RENAME TO u]`, after a `CREATE` privilege check on
    /// the schema it restores into.
    async fn undrop(&self, u: &crate::ast::Undrop) -> Result<()> {
        if u.kind != crate::ast::ObjectKind::Table {
            return Err(LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                format!("UNDROP {} is not served yet", u.kind),
            ));
        }
        let table = self.full_name(&u.name)?;
        let target = match &u.rename_to {
            Some(n) => self.full_name(n)?,
            None => table.clone(),
        };
        if (target.catalog(), target.schema()) != (table.catalog(), table.schema()) {
            return Err(LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                "UNDROP ... RENAME TO another schema is not served yet",
            )
            .with_hint("restore it in its own schema"));
        }
        self.authorize(
            policy::Privilege::Create,
            &policy::Securable::Schema {
                database: target.catalog().unwrap_or_default().to_owned(),
                schema: target.schema().unwrap_or_default().to_owned(),
            },
        )
        .await?;
        let Some(hook) = &self.table_ddl else {
            return Err(LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                format!("the database of table {table} does not take DDL"),
            ));
        };
        hook.undrop_table(&table, &target).await
    }

    /// Leaves the warning a `CREATE` returned, if any, as the notice.
    fn leave_created(&self, created: ddl::Created) {
        if let Some(warning) = created.warning {
            self.leave_notice(warning);
        }
    }

    fn leave_notice(&self, notice: String) {
        if let Ok(mut n) = self.notice.lock() {
            *n = Some(notice);
        }
    }

    /// The table a full name names; `LAKESPACE_OBJECT_NOT_FOUND` when its
    /// database, schema or table does not exist.
    async fn table_of(
        &self,
        reference: &datafusion::common::TableReference,
    ) -> Result<Arc<dyn datafusion::catalog::TableProvider>> {
        let found = match (reference.catalog(), reference.schema()) {
            (Some(d), Some(s)) => match self.ctx.catalog(d).and_then(|c| c.schema(s)) {
                Some(schema) => schema
                    .table(reference.table())
                    .await
                    .map_err(engine_error)?,
                None => None,
            },
            _ => None,
        };
        found.ok_or_else(|| {
            LakeSpaceError::new(
                ErrorCode::ObjectNotFound,
                format!("table {reference} does not exist"),
            )
        })
    }

    /// `DESCRIBE TABLE | VIEW`: one row per column a read of the object
    /// returns under the role's policy. The grant is checked before the
    /// kind, so a role without one learns nothing of the object.
    async fn describe_object(
        &self,
        kind: crate::ast::ObjectKind,
        name: &ObjectName,
    ) -> Result<RecordBatch> {
        use crate::ast::ObjectKind;
        use datafusion::logical_expr::TableType;
        if matches!(kind, ObjectKind::Database | ObjectKind::Schema) {
            let parts = parts(name);
            let (database, schema) = match (kind, parts.as_slice()) {
                (ObjectKind::Database, [d]) => (d.clone(), None),
                (ObjectKind::Schema, [s]) => (self.current().0, Some(s.clone())),
                (ObjectKind::Schema, [d, s]) => (d.clone(), Some(s.clone())),
                _ => {
                    return Err(LakeSpaceError::new(
                        ErrorCode::SyntaxError,
                        format!(
                            "DESCRIBE {} takes a {} name",
                            kind.keywords().join(" "),
                            if kind == ObjectKind::Database {
                                "database"
                            } else {
                                "schema or database.schema"
                            }
                        ),
                    ));
                }
            };
            let tables = self.readable_tables().await?;
            return discovery::describe_container(&database, schema.as_deref(), &tables);
        }
        if !matches!(kind, ObjectKind::Table | ObjectKind::View) {
            return Err(LakeSpaceError::new(
                ErrorCode::FeatureUnsupported,
                format!("DESCRIBE {} is not served yet", kind.keywords().join(" ")),
            ));
        }
        let reference = self.full_name(name)?;
        // A recorded view: the columns a read of it returns, or why it is
        // invalid.
        if let Some(hook) = &self.table_ddl
            && let Some(view) = hook.view(&reference).await?
        {
            if kind == ObjectKind::Table {
                return Err(LakeSpaceError::new(
                    ErrorCode::ObjectNotFound,
                    format!("{reference} is a view"),
                )
                .with_hint("use DESCRIBE VIEW"));
            }
            let columns = self.view_columns(&reference, &view).await?;
            return discovery::describe(&columns);
        }
        let provider = self.table_of(&reference).await?;
        let is_view = provider.table_type() == TableType::View;
        let plan = datafusion::logical_expr::LogicalPlanBuilder::scan(
            reference.clone(),
            datafusion::datasource::provider_as_source(provider),
            None,
        )
        .and_then(|b| b.build())
        .map_err(engine_error)?;
        let (plan, _) = self.govern(plan).await?;
        let written = if is_view { "a view" } else { "a table" };
        match (kind, is_view) {
            (ObjectKind::Table, true) | (ObjectKind::View, false) => Err(LakeSpaceError::new(
                ErrorCode::ObjectNotFound,
                format!("{reference} is {written}"),
            )
            .with_hint(if is_view {
                "use DESCRIBE VIEW"
            } else {
                "use DESCRIBE TABLE"
            })),
            _ => discovery::describe(plan.schema().as_arrow()),
        }
    }

    /// The database and schema unqualified names resolve in.
    pub fn current(&self) -> (String, String) {
        let state = self.ctx.state();
        let c = &state.config_options().catalog;
        (c.default_catalog.clone(), c.default_schema.clone())
    }

    /// Resolves unqualified names in `database.schema`, which must exist.
    fn use_schema(&mut self, database: &str, schema: &str) -> Result<()> {
        let Some(catalog) = self.ctx.catalog(database) else {
            return Err(LakeSpaceError::new(
                ErrorCode::ObjectNotFound,
                format!("database {database} does not exist"),
            ));
        };
        if catalog.schema(schema).is_none() {
            return Err(LakeSpaceError::new(
                ErrorCode::ObjectNotFound,
                format!("schema {database}.{schema} does not exist"),
            ));
        }
        {
            let state = self.ctx.state_ref();
            let mut state = state.write();
            let options = state.config_mut().options_mut();
            options.catalog.default_catalog = database.to_owned();
            options.catalog.default_schema = schema.to_owned();
        }
        self.ctx.register_udf(context::current_database(database));
        self.ctx.register_udf(context::current_schema(schema));
        Ok(())
    }
}

/// The zone a `TIMEZONE` value names; IANA names only, as `CONVERT_TIMEZONE`
/// takes.
fn session_zone(value: &PropertyValue) -> Result<String> {
    let invalid = || {
        LakeSpaceError::new(
            ErrorCode::InvalidProperty,
            "TIMEZONE needs a time zone name",
        )
        .with_hint("use an IANA zone such as 'Europe/Berlin' or 'UTC'")
    };
    let PropertyValue::String(name) = value else {
        return Err(invalid());
    };
    let zone: chrono_tz::Tz = name.parse().map_err(|_| invalid())?;
    Ok(zone.name().to_owned())
}

/// Shows each TIMESTAMPTZ output column in `zone`. Only the Arrow time zone
/// changes; the stored instants do not.
fn in_zone(plan: LogicalPlan, zone: &str) -> datafusion::common::Result<LogicalPlan> {
    use datafusion::arrow::datatypes::DataType;
    use datafusion::logical_expr::{Expr, LogicalPlanBuilder, cast};
    let schema = plan.schema().clone();
    let shifted = schema
        .fields()
        .iter()
        .any(|f| matches!(f.data_type(), DataType::Timestamp(_, Some(_))));
    if !shifted {
        return Ok(plan);
    }
    let columns = schema
        .iter()
        .map(|(qualifier, field)| {
            let column = Expr::Column((qualifier, field).into());
            match field.data_type() {
                DataType::Timestamp(unit, Some(_)) => {
                    let to = DataType::Timestamp(*unit, Some(zone.into()));
                    Ok(cast(column, to).alias_qualified(qualifier.cloned(), field.name()))
                }
                _ => Ok(column),
            }
        })
        .collect::<datafusion::common::Result<Vec<_>>>()?;
    LogicalPlanBuilder::from(plan).project(columns)?.build()
}

/// `e` with the statement's query ID, unless it has one.
fn tagged(e: LakeSpaceError, id: &str) -> LakeSpaceError {
    if e.query_id.is_some() {
        e
    } else {
        e.with_query_id(id)
    }
}

/// The parts of a name as stored: unquoted parts fold to lower case.
fn parts(name: &ObjectName) -> Vec<String> {
    name.0
        .iter()
        .map(|p| match p {
            ObjectNamePart::Identifier(id) => crate::ast::folded(id),
            other => other.to_string(),
        })
        .collect()
}

/// A one-batch result.
/// The maintenance action of an `ALTER TABLE`, if it is one.
fn maintenance_of(a: &crate::ast::Alter) -> Option<&crate::ast::Maintenance> {
    match (&a.kind, &a.action) {
        (crate::ast::ObjectKind::Table, crate::ast::AlterAction::Maintenance(m)) => Some(m),
        _ => None,
    }
}

/// Connection and stage statements, which [`LakeSpaceSession::run_account_or_stage`]
/// runs outside the main dispatch to keep its stack frame small.
fn account_or_stage(statement: &Statement) -> bool {
    use crate::ast::{CreateBody, ObjectKind};
    match statement {
        Statement::Show(show) => {
            show.kind == ["CONNECTIONS"]
                || show.kind == ["STAGES"]
                || show.kind == ["USER", "FUNCTIONS"]
        }
        Statement::Describe(Describe::Object(kind, _)) => {
            matches!(kind, ObjectKind::Connection | ObjectKind::Stage)
        }
        Statement::Create(c) => {
            matches!(
                c.body,
                CreateBody::Connection { .. } | CreateBody::Stage { .. } | CreateBody::Function(_)
            )
        }
        Statement::Drop(d) => matches!(
            d.kind,
            ObjectKind::Connection | ObjectKind::Stage | ObjectKind::Function
        ),
        Statement::Alter(a) => matches!(a.kind, ObjectKind::Connection | ObjectKind::Stage),
        Statement::List(_) | Statement::Remove(_) | Statement::Get(_) | Statement::Put(_) => true,
        _ => false,
    }
}

impl LakeSpaceSession {
    /// Runs a statement [`account_or_stage`] selects.
    async fn run_account_or_stage(&self, statement: &Statement) -> Result<Output> {
        use crate::ast::{CreateBody, ObjectKind};
        Ok(match statement {
            Statement::Show(show) if show.kind == ["CONNECTIONS"] => {
                rows_of(self.show_connections(show).await?)
            }
            Statement::Show(show) if show.kind == ["USER", "FUNCTIONS"] => {
                rows_of(self.show_user_functions(show).await?)
            }
            Statement::Show(show) => rows_of(self.show_stages(show).await?),
            Statement::Describe(Describe::Object(ObjectKind::Connection, name)) => {
                rows_of(self.describe_connection(name).await?)
            }
            Statement::Describe(Describe::Object(_, name)) => {
                rows_of(self.describe_stage(name).await?)
            }
            Statement::Create(c) if matches!(c.body, CreateBody::Connection { .. }) => {
                self.create_connection(c).await?;
                Output::Done
            }
            Statement::Create(c) if matches!(c.body, CreateBody::Function(_)) => {
                self.create_function(c).await?;
                Output::Done
            }
            Statement::Create(c) => {
                self.create_stage(c).await?;
                Output::Done
            }
            Statement::Drop(d) if d.kind == ObjectKind::Connection => {
                self.drop_connection(d).await?;
                Output::Done
            }
            Statement::Drop(d) if d.kind == ObjectKind::Function => {
                self.drop_function(d).await?;
                Output::Done
            }
            Statement::Drop(d) => {
                self.drop_stage(d).await?;
                Output::Done
            }
            Statement::Alter(a) if a.kind == ObjectKind::Connection => {
                self.alter_connection(a).await?;
                Output::Done
            }
            Statement::Alter(a) => {
                self.alter_stage(a).await?;
                Output::Done
            }
            Statement::List(files) => rows_of(self.list_stage(files).await?),
            Statement::Remove(files) => rows_of(self.remove_stage_files(files).await?),
            Statement::Get(stage) => rows_of(self.get_stage_file(stage).await?),
            Statement::Put(put) => rows_of(self.put_stage_file(put).await?),
            _ => {
                return Err(LakeSpaceError::new(
                    ErrorCode::Internal,
                    "not a connection or stage statement",
                ));
            }
        })
    }
}

fn rows_of(batch: RecordBatch) -> Output {
    Output::Rows {
        schema: batch.schema(),
        stream: Box::pin(futures::stream::iter([Ok(batch)])),
    }
}

/// Maps an engine error to the LakeSpace catalog. Messages name the failing
/// operation, never data values or engine components.
/// Where a statement comes from: SQL text, or a tree a client protocol
/// built without text.
enum Source<'a> {
    Text(&'a str),
    Statement(Box<ParsedStatement>),
}

impl Source<'_> {
    /// The statement, parsed when it is text. A parse failure is the
    /// statement's failure, after the transaction rules took it.
    fn parse(self) -> Result<ParsedStatement> {
        match self {
            Source::Text(sql) => LakeSpaceParser::new().parse_one(sql),
            Source::Statement(stmt) => Ok(*stmt),
        }
    }
}

pub fn engine_error(e: DataFusionError) -> LakeSpaceError {
    let root = e.find_root();
    if let DataFusionError::Execution(m) = root
        && let Some(n) = remote_error(m)
    {
        return n;
    }
    match root {
        DataFusionError::SchemaError(s, _) => match s.as_ref() {
            SchemaError::FieldNotFound {
                field,
                valid_fields,
            } => {
                let e = LakeSpaceError::new(
                    ErrorCode::ColumnNotFound,
                    format!("column {} does not exist", field.name),
                );
                match closest(&field.name, valid_fields.iter().map(|c| c.name.as_str())) {
                    Some(name) => e.with_hint(format!("did you mean {name}?")),
                    None => e,
                }
            }
            SchemaError::AmbiguousReference { field } => LakeSpaceError::new(
                ErrorCode::AmbiguousName,
                format!("column {} is ambiguous", field.name),
            )
            .with_hint("qualify it with a table name or alias"),
            SchemaError::DuplicateQualifiedField { name, .. }
            | SchemaError::DuplicateUnqualifiedField { name } => LakeSpaceError::new(
                ErrorCode::AmbiguousName,
                format!("column {name} appears more than once"),
            )
            .with_hint("give each column a distinct alias"),
        },
        DataFusionError::ArrowError(a, _) => arrow_error(a),
        DataFusionError::IoError(io) if spill_limit(io) => out_of_spill_space(),
        // A table's files cannot be read: missing, unreachable or refused by
        // the store. Never quotes paths or store details.
        DataFusionError::ObjectStore(_) | DataFusionError::IoError(_) => storage_unavailable(),
        DataFusionError::ParquetError(p) if parquet_storage_error(p) => storage_unavailable(),
        DataFusionError::External(x) => {
            if let Some(n) = x.downcast_ref::<LakeSpaceError>() {
                n.clone()
            } else if let Some(a) = x.downcast_ref::<ArrowError>() {
                arrow_error(a)
            } else {
                LakeSpaceError::new(ErrorCode::Internal, "internal error")
            }
        }
        DataFusionError::NotImplemented(_) => LakeSpaceError::new(
            ErrorCode::FeatureUnsupported,
            "this form is not supported yet",
        ),
        DataFusionError::Plan(m) if m.starts_with("table '") && m.ends_with("' not found") => {
            LakeSpaceError::new(
                ErrorCode::ObjectNotFound,
                format!("table {} does not exist", &m[7..m.len() - 11]),
            )
        }
        DataFusionError::Plan(m)
            if m.contains("Cannot infer common argument type")
                || m.contains("No function matches")
                || m.contains("cannot be cast")
                || m.contains("Cannot coerce") =>
        {
            LakeSpaceError::new(ErrorCode::TypeMismatch, "operand types do not fit")
                .with_hint("cast an operand explicitly, for example CAST(x AS INT)")
        }
        DataFusionError::Plan(m)
            if m.starts_with("Projections require unique expression names") =>
        {
            LakeSpaceError::new(
                ErrorCode::AmbiguousName,
                "two select items have the same name",
            )
            .with_hint("give each select item a distinct alias")
        }
        DataFusionError::ResourcesExhausted(_) => {
            LakeSpaceError::new(ErrorCode::ResourceExhausted, "the query ran out of memory")
        }
        // A SQL function call whose arguments do not convert to the declared
        // types (`sql_functions::converts_without_loss`); DataFusion reports
        // the refusal of `coerce_types` as an execution error.
        DataFusionError::Execution(m) if m.contains("user-defined coercion failed") => {
            LakeSpaceError::new(
                ErrorCode::TypeMismatch,
                "the arguments of a function call do not fit the types it declares",
            )
            .with_hint(
                "cast the argument to the declared type, for example CAST(x AS DECIMAL(10,2))",
            )
        }
        _ => LakeSpaceError::new(ErrorCode::Internal, "internal error"),
    }
}

/// How the Parquet reader words a store failure it reports as text, such as
/// a footer it could not fetch.
const OBJECT_STORE_TEXT: &str = "Object Store error";

/// Whether a Parquet error is the store failing rather than the file's
/// contents: an external store error, or a fetch the reader reports as text.
fn parquet_storage_error(p: &datafusion::parquet::errors::ParquetError) -> bool {
    use datafusion::parquet::errors::ParquetError;
    match p {
        ParquetError::External(_) => true,
        ParquetError::General(m) => m.contains(OBJECT_STORE_TEXT),
        _ => false,
    }
}

/// A failure a distributed runtime reports as text: Ballista sends a failed
/// task's error in its debug form. Recovers the LakeSpace error, or the class of
/// the Arrow error; the data values the text may hold are dropped.
fn remote_error(m: &str) -> Option<LakeSpaceError> {
    if !(m.starts_with("Job ") && m.contains(" failed")) {
        return None;
    }
    // The text after `marker`, up to the closing quote of a debug string.
    let quoted = |marker: &str| -> Option<String> {
        let rest = &m[m.find(marker)? + marker.len()..];
        let mut out = String::new();
        let mut chars = rest.chars();
        while let Some(c) = chars.next() {
            match c {
                '\\' => out.push(chars.next()?),
                '"' => return Some(out),
                c => out.push(c),
            }
        }
        None
    };
    if let Some(at) = m.find("LakeSpaceError { code: ") {
        let rest = &m[at + "LakeSpaceError { code: ".len()..];
        let code = ErrorCode::ALL
            .iter()
            .copied()
            .find(|c| rest.starts_with(&format!("{c:?},")))?;
        let message = quoted("message: \"").unwrap_or_else(|| "the statement failed".into());
        return Some(LakeSpaceError::new(code, message));
    }
    if m.contains("ObjectStore(")
        || m.contains("IoError(")
        || m.contains("ParquetError(External(")
        || m.contains(OBJECT_STORE_TEXT)
    {
        return Some(storage_unavailable());
    }
    let arrow = if m.contains("ArithmeticOverflow(") {
        ArrowError::ArithmeticOverflow(String::new())
    } else if m.contains("DivideByZero") {
        ArrowError::DivideByZero
    } else if let Some(c) = quoted("CastError(\"") {
        ArrowError::CastError(c)
    } else if m.contains("ParseError(") {
        ArrowError::ParseError(String::new())
    } else if let Some(c) = quoted("ComputeError(\"") {
        ArrowError::ComputeError(c)
    } else if let Some(c) = quoted("InvalidArgumentError(\"") {
        ArrowError::InvalidArgumentError(c)
    } else {
        return None;
    };
    Some(arrow_error(&arrow))
}

fn storage_unavailable() -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::StorageUnavailable,
        "the table's storage cannot be read",
    )
    .with_hint("try again; if it keeps failing, the table's files are missing or unreachable")
}

/// Whether an I/O error is DataFusion's spill files reaching the runtime's
/// `max_temp_directory_size`, which it reports as a failed write.
fn spill_limit(e: &std::io::Error) -> bool {
    e.kind() == std::io::ErrorKind::Other
        && e.to_string()
            .contains("used disk space during the spilling process has exceeded")
}

fn out_of_spill_space() -> LakeSpaceError {
    LakeSpaceError::new(
        ErrorCode::ResourceExhausted,
        "the query ran out of spill space",
    )
}

fn arrow_error(a: &ArrowError) -> LakeSpaceError {
    match a {
        ArrowError::IoError(_, io) if spill_limit(io) => out_of_spill_space(),
        ArrowError::IoError(..) => storage_unavailable(),
        // A numeric value that does not fit its target type: Arrow reports
        // it as a cast error with this wording.
        ArrowError::CastError(m) if m.starts_with("Can't cast value") || m.contains("verflow") => {
            LakeSpaceError::new(
                ErrorCode::NumericOutOfRange,
                "a value is out of range for its type",
            )
        }
        // A decimal with more digits than its precision.
        ArrowError::InvalidArgumentError(m) if m.contains("too large to store in a Decimal") => {
            LakeSpaceError::new(
                ErrorCode::NumericOutOfRange,
                "a value is out of range for its type",
            )
        }
        ArrowError::CastError(_) | ArrowError::ParseError(_) => LakeSpaceError::new(
            ErrorCode::InvalidCast,
            "a value cannot be converted to the target type",
        )
        .with_hint("use TRY_CAST to return NULL instead"),
        ArrowError::DivideByZero => {
            LakeSpaceError::new(ErrorCode::DivisionByZero, "division by zero")
        }
        ArrowError::ComputeError(m) if m.contains("overflow") => LakeSpaceError::new(
            ErrorCode::NumericOutOfRange,
            "a value is out of range for its type",
        ),
        ArrowError::ArithmeticOverflow(_) => LakeSpaceError::new(
            ErrorCode::NumericOutOfRange,
            "a value is out of range for its type",
        ),
        ArrowError::InvalidArgumentError(m) if m.contains("JSON") || m.contains("json") => {
            LakeSpaceError::new(ErrorCode::InvalidCast, "a value is not valid JSON")
        }
        _ => LakeSpaceError::new(ErrorCode::Internal, "internal error"),
    }
}

/// The candidate closest to a misspelled name, if any is close enough to be
/// the likely intent: at most one edit per three characters, at least one.
pub(crate) fn closest<'a>(
    name: &str,
    candidates: impl Iterator<Item = &'a str>,
) -> Option<&'a str> {
    let limit = (name.chars().count() / 3).max(1);
    let mut best: Option<(usize, &str)> = None;
    for c in candidates {
        let d = edit_distance(&name.to_lowercase(), &c.to_lowercase());
        if d <= limit && best.is_none_or(|(bd, bc)| d < bd || (d == bd && c < bc)) {
            best = Some((d, c));
        }
    }
    best.map(|(_, c)| c)
}

/// Edit distance over characters where a swap of two adjacent characters
/// counts as one edit (optimal string alignment).
fn edit_distance(a: &str, b: &str) -> usize {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    let mut d = vec![vec![0usize; b.len() + 1]; a.len() + 1];
    for (i, row) in d.iter_mut().enumerate() {
        row[0] = i;
    }
    for (j, cell) in d[0].iter_mut().enumerate() {
        *cell = j;
    }
    for i in 1..=a.len() {
        for j in 1..=b.len() {
            let cost = usize::from(a[i - 1] != b[j - 1]);
            let mut v = (d[i - 1][j] + 1)
                .min(d[i][j - 1] + 1)
                .min(d[i - 1][j - 1] + cost);
            if i > 1 && j > 1 && a[i - 1] == b[j - 2] && a[i - 2] == b[j - 1] {
                v = v.min(d[i - 2][j - 2] + 1);
            }
            d[i][j] = v;
        }
    }
    d[a.len()][b.len()]
}

#[cfg(test)]
mod tests {
    use super::{closest, edit_distance};

    /// A statement a protocol builds without text passes the same admission
    /// validator as a parsed one: a clause LakeSpace refuses in text is refused
    /// in a typed statement, before it is planned, and the session goes on.
    #[test]
    fn typed_statements_pass_the_same_validator() {
        use crate::LakeSpaceParser;
        use crate::ast::Statement;
        use crate::error::ErrorCode;
        use crate::plan::{LakeSpaceSession, Output, Parameters};
        use sqlparser::ast::{Distinct, SetExpr};

        let run = || async {
            let mut s = LakeSpaceSession::new();
            let mut stmt = LakeSpaceParser::new().parse_one("select 1 as x").unwrap();
            let Statement::Query(q) = &mut stmt.statement else {
                panic!("a query")
            };
            let SetExpr::Select(select) = q.body.as_mut() else {
                panic!("a select")
            };
            select.distinct = Some(Distinct::On(vec![]));
            let e = s
                .execute_statement_stream(stmt, &Parameters::default())
                .await
                .err()
                .expect("refused");
            assert_eq!(e.code, ErrorCode::SyntaxError, "{e}");
            let ok = LakeSpaceParser::new().parse_one("select 1 as x").unwrap();
            assert!(matches!(
                s.execute_statement_stream(ok, &Parameters::default()).await,
                Ok(Output::Rows { .. })
            ));
        };
        std::thread::Builder::new()
            .stack_size(16 << 20)
            .spawn(move || {
                tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .unwrap()
                    .block_on(run())
            })
            .unwrap()
            .join()
            .unwrap();
    }

    #[test]
    fn suggestions_pick_the_nearest_name() {
        assert_eq!(edit_distance("salry", "salary"), 1);
        let cols = ["dept", "name", "salary"];
        assert_eq!(closest("salry", cols.into_iter()), Some("salary"));
        assert_eq!(closest("NAEM", cols.into_iter()), Some("name"));
        assert_eq!(closest("zzz", cols.into_iter()), None);
    }

    /// Spill files reaching their cap are the query running out of a
    /// resource, not storage being unavailable; other I/O stays storage.
    #[test]
    fn the_spill_cap_is_resource_exhaustion() {
        use crate::error::ErrorCode;
        use arrow::error::ArrowError;
        use datafusion::error::DataFusionError;
        let cap = || {
            std::io::Error::other(
                "The used disk space during the spilling process has exceeded the allowable \
                 limit of 64.0 KB. Please try increasing the config",
            )
        };
        for e in [
            DataFusionError::IoError(cap()),
            DataFusionError::ArrowError(Box::new(ArrowError::IoError("w".into(), cap())), None),
            DataFusionError::Context("spill".into(), Box::new(DataFusionError::IoError(cap()))),
        ] {
            let n = super::engine_error(e);
            assert_eq!(n.code, ErrorCode::ResourceExhausted, "{n}");
            assert!(n.message.contains("spill space"), "{n}");
        }
        let other = DataFusionError::IoError(std::io::Error::other("connection reset"));
        assert_eq!(
            super::engine_error(other).code,
            ErrorCode::StorageUnavailable
        );
    }
}
