//! SQL functions in the session (grammar/ddl.md §10; NSQL-DDL-022 to
//! NSQL-DDL-025): their definitions, the privileges that govern them, how
//! a call plans and runs the body under the caller, and how calls are
//! counted. The catalog is kept in memory here as the gateway's object
//! catalog keeps it: an ID per function and a revision.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use arrow::array::{Int64Array, RecordBatch};
use arrow::datatypes::{DataType, Field, Schema};
use arrow::util::display::{ArrayFormatter, FormatOptions};
use async_trait::async_trait;
use datafusion::common::TableReference;
use futures::TryStreamExt;
use lakespace_sql::ErrorCode;
use lakespace_sql::error::{LakeSpaceError, Result};
use lakespace_sql::parser::LakeSpaceParser;
use lakespace_sql::plan::ai_functions::{AiAnswer, AiLimits, AiProvider, AiRequest};
use lakespace_sql::plan::policy::{PolicyProvider, Privilege, Securable, TablePolicy};
use lakespace_sql::plan::progress::{StatementObserver, StatementPlan};
use lakespace_sql::plan::sql_functions::{
    FunctionCatalog, FunctionInfo, NewFunction, parse_type_text,
};
use lakespace_sql::plan::{LakeSpaceSession, Output};

/// `maker` may create functions in `lakespace.public`; `caller` holds `USAGE`
/// on `add_one`; `stranger` holds nothing.
#[derive(Debug)]
struct Grants;

impl PolicyProvider for Grants {
    fn table_policy(&self, _: &TableReference, _: &str) -> Result<TablePolicy> {
        Ok(TablePolicy::default())
    }

    fn may_activate(&self, _: &str, _: &str) -> Result<bool> {
        Ok(false)
    }

    fn revision(&self) -> Result<String> {
        Ok("r".into())
    }

    fn may(&self, role: &str, privilege: Privilege, object: &Securable) -> Result<bool> {
        Ok(match (role, privilege, object) {
            ("maker", Privilege::CreateFunction, Securable::Schema { database, schema }) => {
                database == "lakespace" && schema == "public"
            }
            ("caller", Privilege::Usage, Securable::Function(f)) => f.table() == "add_one",
            _ => false,
        })
    }
}

/// Keeps functions in memory, as the gateway's catalog does.
#[derive(Debug, Default)]
struct Store {
    rows: Mutex<BTreeMap<String, FunctionInfo>>,
    next: Mutex<u32>,
}

#[async_trait]
impl FunctionCatalog for Store {
    async fn create_function(
        &self,
        name: &TableReference,
        new: &NewFunction,
        replace: Option<&FunctionInfo>,
    ) -> Result<()> {
        let mut rows = self.rows.lock().unwrap();
        let key = name.to_string();
        match (rows.get(&key), replace) {
            (Some(live), Some(old)) if live.id == old.id && live.revision == old.revision => {}
            (Some(_), Some(_)) => {
                return Err(LakeSpaceError::new(ErrorCode::CatalogConflict, "moved"));
            }
            (Some(_), None) => {
                return Err(LakeSpaceError::new(ErrorCode::ObjectExists, "exists"));
            }
            (None, _) => {}
        }
        let mut next = self.next.lock().unwrap();
        *next += 1;
        rows.insert(
            key,
            FunctionInfo {
                name: name.clone(),
                id: format!("function-{next}"),
                revision: 1,
                params: new.params.clone(),
                returns: new.returns.clone(),
                body: new.body.clone(),
                owner_role: new.owner_role.clone(),
                comment: new.comment.clone(),
                created_at: None,
            },
        );
        Ok(())
    }

    async fn drop_function(&self, function: &FunctionInfo) -> Result<()> {
        let mut rows = self.rows.lock().unwrap();
        match rows.get(&function.name.to_string()) {
            Some(r) if r.id == function.id && r.revision == function.revision => {
                rows.remove(&function.name.to_string());
                Ok(())
            }
            _ => Err(LakeSpaceError::new(ErrorCode::ObjectNotFound, "gone")),
        }
    }

    async fn functions(
        &self,
        database: &str,
        name: Option<&TableReference>,
    ) -> Result<Vec<FunctionInfo>> {
        Ok(self
            .rows
            .lock()
            .unwrap()
            .values()
            .filter(|r| r.name.catalog() == Some(database))
            .filter(|r| name.is_none_or(|n| &r.name == n))
            .cloned()
            .collect())
    }
}

#[derive(Debug, Default)]
struct Plans(Mutex<Vec<StatementPlan>>);

impl StatementObserver for Plans {
    fn planned(&self, _query_id: &str, plan: StatementPlan) {
        self.0.lock().unwrap().push(plan);
    }
}

/// A session of `role` over `t(v)`, ten rows 0 to 9.
fn session(role: &str, store: &Arc<Store>) -> LakeSpaceSession {
    let mut s = LakeSpaceSession::new();
    s.set_policy_provider(Arc::new(Grants));
    s.set_role(role);
    s.set_functions(store.clone());
    let schema = Arc::new(Schema::new(vec![Field::new("v", DataType::Int64, false)]));
    let batch =
        RecordBatch::try_new(schema, vec![Arc::new(Int64Array::from_iter_values(0..10))]).unwrap();
    s.context().register_batch("t", batch).unwrap();
    s
}

fn text(batches: &[RecordBatch]) -> Vec<Vec<String>> {
    let options = FormatOptions::default().with_null("NULL");
    let mut out = vec![];
    for b in batches {
        let formatters: Vec<_> = b
            .columns()
            .iter()
            .map(|c| ArrayFormatter::try_new(c.as_ref(), &options).unwrap())
            .collect();
        for row in 0..b.num_rows() {
            out.push(
                formatters
                    .iter()
                    .map(|f| f.value(row).to_string())
                    .collect(),
            );
        }
    }
    out
}

async fn rows(s: &mut LakeSpaceSession, sql: &str) -> Result<Vec<Vec<String>>> {
    Ok(text(&s.execute(sql).await?))
}

async fn one(s: &mut LakeSpaceSession, sql: &str) -> String {
    let all = rows(s, sql).await.unwrap();
    assert_eq!(all.len(), 1, "{sql}: {all:?}");
    all[0][0].clone()
}

fn code(r: Result<Vec<Vec<String>>>) -> ErrorCode {
    match r {
        Ok(rows) => panic!("expected an error, got {rows:?}"),
        Err(e) => e.code,
    }
}

/// Runs `body` on a thread with enough stack for unoptimized DataFusion.
fn on_large_stack<F>(body: impl FnOnce() -> F + Send + 'static)
where
    F: std::future::Future<Output = ()>,
{
    std::thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(move || {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(body());
        })
        .unwrap()
        .join()
        .unwrap();
}

const ADD_ONE: &str =
    "create function add_one(x bigint) returns bigint comment = 'the next number' as 'x + 1'";

/// The statement reads back as it was written, in canonical form.
#[test]
fn create_function_parses_and_prints() {
    let parser = LakeSpaceParser::new();
    let stmt = parser
        .parse_one(
            "CREATE OR REPLACE FUNCTION s.f(a INT, b VARCHAR) RETURNS VARCHAR \
             LANGUAGE SQL COMMENT = 'join' AS $$b || a$$",
        )
        .unwrap();
    assert_eq!(
        stmt.statement.to_string(),
        "CREATE OR REPLACE FUNCTION s.f (a INT, b VARCHAR) RETURNS VARCHAR \
         COMMENT = 'join' AS 'b || a'"
    );
    let unsupported = |sql: &str| parser.parse_one(sql).unwrap_err().code;
    assert_eq!(
        unsupported("create function f() returns int language python as '1'"),
        ErrorCode::FeatureUnsupported
    );
    assert_eq!(
        unsupported("create function f() returns table (a int) as 'select 1'"),
        ErrorCode::FeatureUnsupported
    );
    assert_eq!(
        unsupported("create function f(a int, A int) returns int as 'a'"),
        ErrorCode::SyntaxError
    );
    assert_eq!(
        unsupported("create function f() returns int as 1"),
        ErrorCode::SyntaxError
    );
}

/// NSQL-DDL-022: a query calls a function by its name, qualified or not,
/// and gets the body's value cast to the return type; arguments of a row
/// are evaluated for that row.
#[test]
fn a_query_calls_a_function_by_name() {
    on_large_stack(calls);
}

async fn calls() {
    let store = Arc::new(Store::default());
    let mut s = session("maker", &store);
    s.execute(ADD_ONE).await.unwrap();
    assert_eq!(one(&mut s, "select add_one(41)").await, "42");
    assert_eq!(one(&mut s, "select lakespace.public.add_one(1)").await, "2");
    assert_eq!(one(&mut s, "select public.add_one(add_one(1))").await, "3");
    assert_eq!(
        one(&mut s, "select sum(add_one(v)) from t where v < 3").await,
        "6"
    );
    assert_eq!(one(&mut s, "select add_one(null)").await, "NULL");
    // No arguments, and a body that calls another function.
    s.execute("create function answer() returns bigint as '41 + 1'")
        .await
        .unwrap();
    assert_eq!(one(&mut s, "select answer()").await, "42");
    s.execute("create function twice(x bigint) returns bigint as $$add_one(x) + x - 1 + x$$")
        .await
        .unwrap();
    assert_eq!(one(&mut s, "select twice(5)").await, "15");
    // The result is cast to the return type.
    s.execute("create function half(x bigint) returns double as 'x * 0.5'")
        .await
        .unwrap();
    assert_eq!(one(&mut s, "select half(3)").await, "1.5");
    // A name that is no function stays unknown.
    assert_eq!(
        code(rows(&mut s, "select add_two(1)").await),
        ErrorCode::ObjectNotFound
    );
    // A built-in keeps its name: a function cannot shadow it.
    s.execute("create function abs(x bigint) returns bigint as 'x + 100'")
        .await
        .unwrap();
    assert_eq!(one(&mut s, "select abs(-1)").await, "1");
    assert_eq!(one(&mut s, "select public.abs(-1)").await, "99");
}

/// grammar/ddl.md §10: each argument is converted to its declared type when
/// it fits without loss, so a literal such as `0.11` is a `DECIMAL(4,2)`
/// argument and an integer column a `DECIMAL` one. A type that would lose
/// information on every value is refused when the call is planned, and a
/// value too large for its declared type fails when the call runs.
#[test]
fn arguments_convert_to_the_declared_types() {
    on_large_stack(conversions);
}

async fn conversions() {
    let store = Arc::new(Store::default());
    let mut s = session("maker", &store);
    s.execute(
        "create function net_price(price decimal(12,2), tax decimal(4,2)) \
         returns decimal(12,2) as 'price * (1 + tax)'",
    )
    .await
    .unwrap();
    assert_eq!(one(&mut s, "select net_price(100, 0.11)").await, "111.00");
    assert_eq!(one(&mut s, "select net_price(100.5, 0.1)").await, "110.55");
    assert_eq!(
        one(&mut s, "select net_price(v, 0.5) from t where v = 2").await,
        "3.00"
    );
    assert_eq!(one(&mut s, "select net_price(null, 0.11)").await, "NULL");
    // A scale that would be rounded away, a DOUBLE and text are refused.
    for call in [
        "select net_price(100, 0.111)",
        "select net_price(100, cast(0.5 as double))",
        "select net_price('100', 0.11)",
        "select net_price(100)",
    ] {
        assert_eq!(
            code(rows(&mut s, call).await),
            ErrorCode::TypeMismatch,
            "{call}"
        );
    }
    // A value whose digits before the point do not fit is an error.
    assert!(rows(&mut s, "select net_price(100, 123)").await.is_err());
    // Numbers widen into a DOUBLE argument; text stays text.
    s.execute("create function ratio(a double, b double) returns double as 'a / b'")
        .await
        .unwrap();
    assert_eq!(one(&mut s, "select ratio(3, 1.5)").await, "2.0");
    s.execute("create function tag(x varchar) returns varchar as $$'#' || x$$")
        .await
        .unwrap();
    assert_eq!(one(&mut s, "select tag('a')").await, "#a");
}

/// NSQL-DDL-023: a body is one expression of the arguments; anything else
/// is refused when the function is created, and nothing is recorded.
#[test]
fn a_body_is_one_expression_of_its_arguments() {
    on_large_stack(bodies);
}

async fn bodies() {
    let store = Arc::new(Store::default());
    let mut s = session("maker", &store);
    let refused = [
        // A subquery reads a table.
        "create function f(x bigint) returns bigint as 'x + (select max(v) from t)'",
        // A body that closes the expression and adds a clause of its own.
        "create function f(x bigint) returns bigint as '1) as bigint) from t --'",
        "create function f(x bigint) returns bigint as 'x, v'",
        // An aggregate or window function is not of one row.
        "create function f(x bigint) returns bigint as 'sum(x)'",
        "create function f(x bigint) returns bigint as 'row_number() over (order by x)'",
        // Two statements.
        "create function f(x bigint) returns bigint as 'x; select 1'",
    ];
    for sql in refused {
        let e = s.execute(sql).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::FeatureUnsupported, "{sql}: {e:?}");
    }
    // A name that is not an argument.
    assert!(
        s.execute("create function f(x bigint) returns bigint as 'y + 1'")
            .await
            .is_err()
    );
    assert!(store.rows.lock().unwrap().is_empty(), "nothing recorded");
    // A function never calls itself, directly or through another.
    s.execute("create function f(x bigint) returns bigint as 'x'")
        .await
        .unwrap();
    let e = s
        .execute("create or replace function f(x bigint) returns bigint as 'f(x) + 1'")
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::FeatureUnsupported, "{e:?}");
    assert!(e.message.contains("calls itself"), "{e:?}");
}

/// NSQL-DDL-024: creating needs `CREATE FUNCTION` on the schema; calling
/// and seeing a function need `USAGE` on it or its ownership; a role
/// without it is told the function does not exist; dropping needs the
/// ownership.
#[test]
fn functions_are_governed_by_usage_and_ownership() {
    on_large_stack(governed);
}

async fn governed() {
    let store = Arc::new(Store::default());
    let mut maker = session("maker", &store);
    maker.execute(ADD_ONE).await.unwrap();
    maker
        .execute("create function secret(x bigint) returns bigint as 'x * 7'")
        .await
        .unwrap();
    let mut stranger = session("stranger", &store);
    assert_eq!(
        code(rows(&mut stranger, "create function g() returns int as '1'").await),
        ErrorCode::PermissionDenied
    );
    assert_eq!(
        code(rows(&mut stranger, "select add_one(1)").await),
        ErrorCode::ObjectNotFound
    );
    let mut caller = session("caller", &store);
    assert_eq!(one(&mut caller, "select add_one(1)").await, "2");
    assert_eq!(
        code(rows(&mut caller, "select secret(1)").await),
        ErrorCode::ObjectNotFound
    );
    // SHOW USER FUNCTIONS lists what the role may call.
    let shown = rows(&mut caller, "show user functions").await.unwrap();
    assert_eq!(shown.len(), 1, "{shown:?}");
    assert_eq!(
        shown[0][..8],
        [
            "add_one",
            "lakespace",
            "public",
            "(x BIGINT)",
            "BIGINT",
            "SQL",
            "x + 1",
            "maker"
        ]
    );
    assert_eq!(shown[0][9], "the next number");
    assert_eq!(
        rows(&mut maker, "show user functions like 'SEC%'")
            .await
            .unwrap()
            .len(),
        1
    );
    assert!(
        rows(&mut stranger, "show user functions")
            .await
            .unwrap()
            .is_empty()
    );
    // Only the owner replaces or drops.
    assert_eq!(
        code(rows(&mut caller, "drop function add_one").await),
        ErrorCode::PermissionDenied
    );
    assert_eq!(
        code(
            rows(
                &mut caller,
                "create or replace function add_one(x bigint) returns bigint as 'x'"
            )
            .await
        ),
        ErrorCode::PermissionDenied
    );
    assert_eq!(
        code(rows(&mut stranger, "drop function add_one").await),
        ErrorCode::ObjectNotFound
    );
}

/// NSQL-DDL-025: a replaced function is used from the next statement on;
/// a dropped one fails the call; `IF EXISTS` and `IF NOT EXISTS` leave a
/// notice.
#[test]
fn replacing_and_dropping_take_effect_at_the_next_statement() {
    on_large_stack(replaced);
}

async fn replaced() {
    let store = Arc::new(Store::default());
    let mut s = session("maker", &store);
    s.execute(ADD_ONE).await.unwrap();
    assert_eq!(one(&mut s, "select add_one(1)").await, "2");
    s.execute("create function if not exists add_one(x bigint) returns bigint as 'x'")
        .await
        .unwrap();
    assert!(s.notice().is_some_and(|n| n.contains("already exists")));
    assert_eq!(one(&mut s, "select add_one(1)").await, "2");
    assert_eq!(code(rows(&mut s, ADD_ONE).await), ErrorCode::ObjectExists);
    s.execute("create or replace function add_one(x bigint) returns bigint as 'x + 10'")
        .await
        .unwrap();
    assert_eq!(one(&mut s, "select add_one(1)").await, "11");
    s.execute("drop function add_one").await.unwrap();
    assert_eq!(
        code(rows(&mut s, "select add_one(1)").await),
        ErrorCode::ObjectNotFound
    );
    s.execute("drop function if exists add_one").await.unwrap();
    assert!(s.notice().is_some_and(|n| n.contains("does not exist")));
    assert_eq!(
        code(rows(&mut s, "drop function add_one").await),
        ErrorCode::ObjectNotFound
    );
}

/// NSQL-SHOW-008: a SQL function's calls are counted under its qualified
/// name, `database.schema.function`, for every row it was evaluated for.
#[test]
fn a_sql_functions_calls_are_counted() {
    on_large_stack(counted);
}

async fn counted() {
    let store = Arc::new(Store::default());
    let mut s = session("maker", &store);
    s.execute(ADD_ONE).await.unwrap();
    let plans = Arc::new(Plans::default());
    s.set_statement_observer(plans.clone());
    let Output::Rows { stream, .. } = s
        .execute_stream("select add_one(v) from t where v < 4")
        .await
        .unwrap()
    else {
        panic!("a query has rows");
    };
    let batches: Vec<RecordBatch> = stream.try_collect().await.unwrap();
    assert_eq!(batches.iter().map(RecordBatch::num_rows).sum::<usize>(), 4);
    let calls = plans.0.lock().unwrap().last().unwrap().function_calls();
    assert_eq!(
        calls,
        Some(BTreeMap::from([("lakespace.public.add_one".to_owned(), 4)]))
    );
}

/// A catalog keeps types as their names; they read back as the same type.
#[test]
fn recorded_types_read_back() {
    for t in [
        "BIGINT",
        "DECIMAL(12,2)",
        "VARCHAR(10)",
        "TIMESTAMPTZ(9)",
        "ARRAY(INT)",
        "MAP(VARCHAR, ARRAY(DOUBLE))",
        "VARIANT",
    ] {
        assert_eq!(parse_type_text(t).unwrap().to_string(), t);
    }
    assert!(parse_type_text("BIGINT extra").is_err());
    assert!(parse_type_text("NUMBER").is_err());
}

/// Refuses every request: a function body never reaches the AI provider.
#[derive(Debug)]
struct NoAi;

#[async_trait]
impl AiProvider for NoAi {
    async fn invoke(&self, _: AiRequest) -> std::result::Result<AiAnswer, LakeSpaceError> {
        panic!("a SQL function's body called the AI provider");
    }
}

/// An AI function runs in batches under the statement's AI limits
/// (ai_functions.md), so a SQL function's body may not call one: refused
/// when the function is created, and nothing is recorded. The query itself
/// still calls AI functions.
#[test]
fn a_body_may_not_call_an_ai_function() {
    on_large_stack(ai_in_body);
}

async fn ai_in_body() {
    let store = Arc::new(Store::default());
    let mut s = session("maker", &store);
    s.set_user("alice");
    s.set_ai_functions(Arc::new(NoAi), AiLimits::default());
    let refused = s
        .execute("create function mood(x varchar) returns varchar as 'ai_sentiment(x)'")
        .await
        .unwrap_err();
    assert_eq!(refused.code, ErrorCode::FeatureUnsupported, "{refused:?}");
    assert!(
        refused.message.contains("AI function"),
        "{}",
        refused.message
    );
    assert_eq!(
        code(rows(&mut s, "select mood('fine')").await),
        ErrorCode::ObjectNotFound,
        "nothing was recorded"
    );
}
