//! `SAMPLE (n ROWS | p PERCENT) [SEED (s)]` (grammar/query.md §2.2).
//!
//! The lowering pass replaces `t SAMPLE (...) [AS a]` with
//! `(SELECT * FROM (SELECT * FROM t) AS "lakespace$sample$N") AS a`, recording the
//! sample. After planning, [`apply`] puts the sample operator under the
//! internal alias, where every column of `t` is known:
//!
//! - `n ROWS`: the `n` rows with the smallest sample key (all rows when the
//!   table has fewer);
//! - `p PERCENT`: each row independently, kept when its key is below `p/100`.
//!
//! The key is `RANDOM()` without a seed. With `SEED (s)` it is a hash of
//! `s` and the row's values (Arrow row encoding, FNV-1a, splitmix64 finish),
//! so the same seed on the same snapshot gives the same sample on any
//! machine.

use std::ops::ControlFlow;
use std::sync::Arc;

use arrow::array::{ArrayRef, Float64Array};
use arrow::datatypes::DataType;
use arrow::row::{RowConverter, SortField};
use datafusion::common::tree_node::Transformed;
use datafusion::common::{Result as DfResult, ScalarValue};
use datafusion::logical_expr::{
    ColumnarValue, Expr, LogicalPlan, LogicalPlanBuilder, ScalarFunctionArgs, ScalarUDF,
    ScalarUDFImpl, Signature, SubqueryAlias, Volatility, lit,
};
use sqlparser::ast::helpers::attached_token::AttachedToken;
use sqlparser::ast::{
    Ident, ObjectName, ObjectNamePart, Query, Select, SelectFlavor, SelectItem, SetExpr,
    TableAlias, TableFactor, TableSampleKind, TableSampleSeed, TableSampleUnit, TableWithJoins,
    Value, ValueWithSpan, VisitMut, VisitorMut, WildcardAdditionalOptions,
};

use crate::error::{ErrorCode, LakeSpaceError, Result};

/// The internal alias the planner finds a sample under.
const ALIAS: &str = "lakespace$sample$";

#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) enum Quantity {
    Rows(usize),
    Percent(f64),
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct Sample {
    quantity: Quantity,
    seed: Option<i64>,
}

fn number(v: &sqlparser::ast::Expr) -> Option<String> {
    match v {
        sqlparser::ast::Expr::Value(ValueWithSpan {
            value: Value::Number(n, _),
            ..
        }) => Some(n.clone()),
        _ => None,
    }
}

/// The sample a validated clause asks for.
fn spec(t: &sqlparser::ast::TableSample) -> Option<Sample> {
    let q = t.quantity.as_ref()?;
    let n = number(&q.value)?;
    let quantity = match q.unit? {
        TableSampleUnit::Rows => Quantity::Rows(n.parse().ok()?),
        TableSampleUnit::Percent => Quantity::Percent(n.parse().ok()?),
    };
    let seed = match &t.seed {
        None => None,
        Some(TableSampleSeed { value, .. }) => match &value.value {
            Value::Number(s, _) => Some(s.parse().ok()?),
            _ => return None,
        },
    };
    Some(Sample { quantity, seed })
}

fn select_star_from(relation: TableFactor) -> Query {
    let select = Select {
        select_token: AttachedToken::empty(),
        optimizer_hints: vec![],
        distinct: None,
        select_modifiers: None,
        top: None,
        top_before_distinct: false,
        projection: vec![SelectItem::Wildcard(WildcardAdditionalOptions::default())],
        exclude: None,
        into: None,
        from: vec![TableWithJoins {
            relation,
            joins: vec![],
        }],
        lateral_views: vec![],
        prewhere: None,
        selection: None,
        connect_by: vec![],
        group_by: sqlparser::ast::GroupByExpr::Expressions(vec![], vec![]),
        cluster_by: vec![],
        distribute_by: vec![],
        sort_by: vec![],
        having: None,
        named_window: vec![],
        qualify: None,
        window_before_qualify: false,
        value_table_mode: None,
        flavor: SelectFlavor::Standard,
    };
    Query {
        with: None,
        body: Box::new(SetExpr::Select(Box::new(select))),
        order_by: None,
        limit_clause: None,
        fetch: None,
        locks: vec![],
        for_clause: None,
        settings: None,
        format_clause: None,
        pipe_operators: vec![],
    }
}

fn derived(subquery: Query, alias: TableAlias) -> TableFactor {
    TableFactor::Derived {
        lateral: false,
        subquery: Box::new(subquery),
        alias: Some(alias),
        sample: None,
    }
}

fn alias(name: &str) -> TableAlias {
    TableAlias {
        explicit: true,
        at: None,
        name: Ident::with_quote('"', name),
        columns: vec![],
    }
}

struct Lower {
    samples: Vec<Sample>,
    error: Option<LakeSpaceError>,
}

impl VisitorMut for Lower {
    type Break = ();

    fn post_visit_table_factor(&mut self, t: &mut TableFactor) -> ControlFlow<()> {
        let TableFactor::Table {
            name,
            alias: user_alias,
            sample,
            args: None,
            ..
        } = t
        else {
            return ControlFlow::Continue(());
        };
        let Some(kind) = sample.take() else {
            return ControlFlow::Continue(());
        };
        let (TableSampleKind::BeforeTableAlias(s) | TableSampleKind::AfterTableAlias(s)) = &kind;
        let Some(spec) = spec(s) else {
            self.error = Some(LakeSpaceError::new(
                ErrorCode::SyntaxError,
                "this SAMPLE form is not LakeSpace SQL",
            ));
            return ControlFlow::Break(());
        };
        // The outer alias keeps the name the query uses for the table. The
        // table keeps it too, so nothing above its scan names the scan
        // itself: a per-statement table (time travel, information_schema)
        // gets its own name back after planning.
        let outer = match user_alias.clone() {
            Some(a) => a,
            None => {
                let last = match name.0.last() {
                    Some(ObjectNamePart::Identifier(id)) => id.clone(),
                    _ => Ident::new("t"),
                };
                TableAlias {
                    explicit: true,
                    at: None,
                    name: last,
                    columns: vec![],
                }
            }
        };
        *user_alias = Some(TableAlias {
            columns: vec![],
            ..outer.clone()
        });
        let n = self.samples.len();
        self.samples.push(spec);
        let table = std::mem::replace(
            t,
            TableFactor::Table {
                name: ObjectName(vec![]),
                alias: None,
                args: None,
                with_hints: vec![],
                version: None,
                with_ordinality: false,
                partitions: vec![],
                json_path: None,
                sample: None,
                index_hints: vec![],
            },
        );
        let inner = derived(select_star_from(table), alias(&format!("{ALIAS}{n}")));
        *t = derived(select_star_from(inner), outer);
        ControlFlow::Continue(())
    }
}

/// Replaces each sampled table with the internal derived form; returns the
/// samples in alias order.
pub(crate) fn lower(query: &mut Query) -> Result<Vec<Sample>> {
    let mut v = Lower {
        samples: vec![],
        error: None,
    };
    let _ = query.visit(&mut v);
    match v.error {
        Some(e) => Err(e),
        None => Ok(v.samples),
    }
}

/// Puts each recorded sample's operator under its internal alias.
pub(crate) fn apply(plan: LogicalPlan, samples: &[Sample]) -> DfResult<LogicalPlan> {
    if samples.is_empty() {
        return Ok(plan);
    }
    plan.transform_up_with_subqueries(|node| {
        let LogicalPlan::SubqueryAlias(SubqueryAlias { input, alias, .. }) = &node else {
            return Ok(Transformed::no(node));
        };
        let Some(n) = alias
            .table()
            .strip_prefix(ALIAS)
            .and_then(|n| n.parse::<usize>().ok())
        else {
            return Ok(Transformed::no(node));
        };
        let Some(sample) = samples.get(n) else {
            return Ok(Transformed::no(node));
        };
        let key = key(input.as_ref(), sample.seed)?;
        let builder = LogicalPlanBuilder::from(input.as_ref().clone());
        let sampled = match sample.quantity {
            Quantity::Rows(rows) => builder
                .sort(vec![key.sort(true, false)])?
                .limit(0, Some(rows))?
                .build()?,
            Quantity::Percent(p) => builder.filter(key.lt(lit(p / 100.0)))?.build()?,
        };
        Ok(Transformed::yes(LogicalPlan::SubqueryAlias(
            SubqueryAlias::try_new(Arc::new(sampled), alias.clone())?,
        )))
    })
    .map(|t| t.data)
}

/// The sample key of each row of `input`, in `[0, 1)`.
fn key(input: &LogicalPlan, seed: Option<i64>) -> DfResult<Expr> {
    let Some(seed) = seed else {
        return Ok(datafusion::functions::math::expr_fn::random());
    };
    let mut args = vec![lit(ScalarValue::Int64(Some(seed)))];
    args.extend(input.schema().columns().into_iter().map(Expr::Column));
    Ok(ScalarUDF::new_from_impl(SampleKey::default()).call(args))
}

/// The sample key function a plan can carry.
pub(crate) fn internal() -> Vec<ScalarUDF> {
    vec![ScalarUDF::new_from_impl(SampleKey::default())]
}

/// `lakespace$sample_key(seed, col, ...)`: a hash of the seed and the row's values
/// as a fraction in `[0, 1)`.
#[derive(Debug, PartialEq, Eq, Hash)]
struct SampleKey {
    signature: Signature,
}

impl Default for SampleKey {
    fn default() -> Self {
        SampleKey {
            signature: Signature::variadic_any(Volatility::Immutable),
        }
    }
}

const FNV_OFFSET: u64 = 0xcbf2_9ce4_8422_2325;
const FNV_PRIME: u64 = 0x0000_0100_0000_01b3;

fn fnv1a(mut h: u64, bytes: &[u8]) -> u64 {
    for b in bytes {
        h ^= u64::from(*b);
        h = h.wrapping_mul(FNV_PRIME);
    }
    h
}

fn splitmix64(mut z: u64) -> u64 {
    z = z.wrapping_add(0x9e37_79b9_7f4a_7c15);
    z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    z ^ (z >> 31)
}

/// A row's sample key: 53 bits of the finished hash as a fraction.
pub(crate) fn fraction(seed: i64, row: &[u8]) -> f64 {
    let h = splitmix64(fnv1a(fnv1a(FNV_OFFSET, &seed.to_le_bytes()), row));
    (h >> 11) as f64 / (1u64 << 53) as f64
}

impl ScalarUDFImpl for SampleKey {
    fn name(&self) -> &str {
        "lakespace$sample_key"
    }

    fn signature(&self) -> &Signature {
        &self.signature
    }

    fn return_type(&self, _arg_types: &[DataType]) -> DfResult<DataType> {
        Ok(DataType::Float64)
    }

    fn invoke_with_args(&self, args: ScalarFunctionArgs) -> DfResult<ColumnarValue> {
        let seed = match args.args.first() {
            Some(ColumnarValue::Scalar(ScalarValue::Int64(Some(s)))) => *s,
            _ => 0,
        };
        let columns: Vec<ArrayRef> = args.args[1..]
            .iter()
            .map(|a| a.to_array(args.number_rows))
            .collect::<DfResult<_>>()?;
        let fields = columns
            .iter()
            .map(|c| SortField::new(c.data_type().clone()))
            .collect();
        let rows = RowConverter::new(fields)?.convert_columns(&columns)?;
        let keys: Float64Array = (0..args.number_rows)
            .map(|i| Some(fraction(seed, rows.row(i).as_ref())))
            .collect();
        Ok(ColumnarValue::Array(Arc::new(keys)))
    }
}

#[cfg(test)]
mod tests {
    use super::fraction;

    #[test]
    fn keys_are_fractions_that_depend_on_seed_and_row() {
        let a = fraction(1, b"row");
        assert!((0.0..1.0).contains(&a));
        assert_eq!(a, fraction(1, b"row"));
        assert_ne!(a, fraction(2, b"row"));
        assert_ne!(a, fraction(1, b"rox"));
        // Roughly uniform: the mean of many keys is near one half.
        let mean = (0..10_000u32)
            .map(|i| fraction(7, &i.to_le_bytes()))
            .sum::<f64>()
            / 10_000.0;
        assert!((mean - 0.5).abs() < 0.02, "{mean}");
    }
}
