//! How often a statement evaluated each user function (`DESCRIBE QUERY`'s
//! `function_calls`).
//!
//! A user function is a SQL UDF or a registered AI function: a session
//! registers it through [`user_function`], with its qualified name
//! (`database.function`). Built-in functions are never counted. Before a
//! query runs, [`count_calls`] wraps each user function in its plan with a
//! counter of its own ([`FunctionCalls`]); every evaluation adds the rows
//! it was evaluated for. A statement that is cancelled or fails keeps the
//! count it reached. A result served from the result cache evaluated
//! nothing. Only names and counts leave the plan, never an argument or a
//! result. The counter does not take the function's own simplification,
//! so a counted function is evaluated as written.

use std::collections::BTreeMap;
use std::hash::{Hash, Hasher};
use std::sync::{Arc, Mutex};

use arrow::datatypes::{DataType, FieldRef};
use datafusion::common::tree_node::Transformed;
use datafusion::common::{DFSchema, Result as DfResult};
use datafusion::logical_expr::expr::ScalarFunction;
use datafusion::logical_expr::{
    ColumnarValue, Documentation, Expr, LogicalPlan, ReturnFieldArgs, ScalarFunctionArgs,
    ScalarUDF, ScalarUDFImpl, Signature,
};

/// A user function: the function and the qualified name its calls are
/// counted under.
#[derive(Debug, PartialEq, Eq, Hash)]
struct UserFunction {
    qualified: String,
    inner: Arc<ScalarUDF>,
}

/// Registers `inner` as a user function, counted as `qualified`
/// (`database.function`). It plans and runs exactly as `inner`.
pub fn user_function(qualified: impl Into<String>, inner: ScalarUDF) -> ScalarUDF {
    ScalarUDF::new_from_impl(UserFunction {
        qualified: qualified.into(),
        inner: Arc::new(inner),
    })
}

/// The rows each user function of one statement was evaluated for, by
/// qualified name.
#[derive(Debug, Default)]
pub struct FunctionCalls(Mutex<BTreeMap<String, u64>>);

impl FunctionCalls {
    pub(crate) fn add(&self, name: &str, rows: usize) {
        if let Ok(mut calls) = self.0.lock() {
            let n = calls.entry(name.to_owned()).or_default();
            *n = n.saturating_add(rows as u64);
        }
    }

    /// The counts so far; empty when no user function ran.
    pub fn counts(&self) -> BTreeMap<String, u64> {
        self.0.lock().map(|c| c.clone()).unwrap_or_default()
    }
}

/// A user function in one statement's plan, counting its evaluations.
#[derive(Debug)]
struct Counted {
    function: Arc<UserFunction>,
    calls: Arc<FunctionCalls>,
}

impl PartialEq for Counted {
    fn eq(&self, other: &Self) -> bool {
        self.function == other.function && Arc::ptr_eq(&self.calls, &other.calls)
    }
}

impl Eq for Counted {}

impl Hash for Counted {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.function.hash(state);
        Arc::as_ptr(&self.calls).hash(state);
    }
}

/// The trait methods a wrapper takes from the function it wraps, through
/// its `wrapped()`.
macro_rules! delegate {
    () => {
        fn name(&self) -> &str {
            self.wrapped().name()
        }

        fn aliases(&self) -> &[String] {
            self.wrapped().aliases()
        }

        fn signature(&self) -> &Signature {
            self.wrapped().signature()
        }

        fn return_type(&self, arg_types: &[DataType]) -> DfResult<DataType> {
            self.wrapped().return_type(arg_types)
        }

        fn return_field_from_args(&self, args: ReturnFieldArgs) -> DfResult<FieldRef> {
            self.wrapped().return_field_from_args(args)
        }

        fn coerce_types(&self, arg_types: &[DataType]) -> DfResult<Vec<DataType>> {
            self.wrapped().coerce_types(arg_types)
        }

        fn short_circuits(&self) -> bool {
            self.wrapped().short_circuits()
        }

        fn schema_name(&self, args: &[Expr]) -> DfResult<String> {
            self.wrapped().schema_name(args)
        }

        fn is_strict(&self) -> bool {
            self.wrapped().is_strict()
        }

        fn documentation(&self) -> Option<&Documentation> {
            self.wrapped().documentation()
        }
    };
}

impl UserFunction {
    fn wrapped(&self) -> &dyn ScalarUDFImpl {
        self.inner.inner().as_ref()
    }
}

impl Counted {
    fn wrapped(&self) -> &dyn ScalarUDFImpl {
        self.function.wrapped()
    }
}

impl ScalarUDFImpl for UserFunction {
    delegate!();

    fn invoke_with_args(&self, args: ScalarFunctionArgs) -> DfResult<ColumnarValue> {
        self.inner.invoke_with_args(args)
    }
}

impl ScalarUDFImpl for Counted {
    delegate!();

    fn invoke_with_args(&self, args: ScalarFunctionArgs) -> DfResult<ColumnarValue> {
        self.calls.add(&self.function.qualified, args.number_rows);
        self.function.inner.invoke_with_args(args)
    }
}

/// Whether `udf` is a user function; see [`user_function`].
pub fn is_user_function(udf: &ScalarUDF) -> bool {
    as_user_function(udf).is_some()
}

fn as_user_function(udf: &ScalarUDF) -> Option<&UserFunction> {
    udf.inner().downcast_ref::<UserFunction>()
}

/// Wraps every user function in `plan` (subqueries included) with a
/// counter that adds to `calls`; built-in functions are left as they are.
pub fn count_calls(plan: LogicalPlan, calls: &Arc<FunctionCalls>) -> DfResult<LogicalPlan> {
    let wrap = |e: Expr, _: &DFSchema| -> DfResult<Transformed<Expr>> {
        let Expr::ScalarFunction(ScalarFunction { func, args }) = &e else {
            return Ok(Transformed::no(e));
        };
        let Some(user) = as_user_function(func) else {
            return Ok(Transformed::no(e));
        };
        let counted = ScalarUDF::new_from_impl(Counted {
            function: Arc::new(UserFunction {
                qualified: user.qualified.clone(),
                inner: user.inner.clone(),
            }),
            calls: calls.clone(),
        });
        Ok(Transformed::yes(Expr::ScalarFunction(ScalarFunction {
            func: Arc::new(counted),
            args: args.clone(),
        })))
    };
    super::semantics::rewrite_plan(plan, &wrap)
}
