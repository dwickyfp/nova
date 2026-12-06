//! Describe a composable dataset SELECT on its caller's session. Values arrive later
//! as one Arrow row on a Flight SQL prepared statement, never in this request.
use std::collections::{BTreeMap, BTreeSet};
use std::ops::ControlFlow;

use datafusion::sql::sqlparser::ast::{
    Expr, LimitClause, Query, Select, SelectItem, TableFactor, Value, Visit, Visitor,
    visit_expressions,
};
use lakespace_sql::analyze::{Access, analyze_parsed};
use lakespace_sql::ast::Statement;
use lakespace_sql::error::Position;
use lakespace_sql::features::Phase;
use lakespace_sql::parser::{LakeSpaceParser, byte_offset};
use lakespace_sql::plan::{LakeSpaceSession, Parameters, types::type_name};
use lakespace_sql::validate::{ValidationContext, validate};
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use tonic::Status;

pub(crate) const ACTION: &str = "PrepareDatasetQuery";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    format: String,
    sql: String,
    parameters: Vec<Parameter>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Parameter {
    name: String,
    kind: String,
    precision: Option<u8>,
    scale: Option<u8>,
    // None is a scalar. A list of length one still requires IN (:name).
    list_length: Option<usize>,
}

impl Parameter {
    fn sql_type(&self) -> Option<String> {
        if self.kind == "decimal" {
            let (p, s) = (self.precision?, self.scale?);
            return (p > 0 && p <= 38 && s <= p).then(|| format!("DECIMAL({p},{s})"));
        }
        if self.precision.is_some() || self.scale.is_some() {
            return None;
        }
        Some(
            match self.kind.as_str() {
                "integer" => "BIGINT",
                "string" => "VARCHAR",
                "boolean" => "BOOLEAN",
                "date" => "DATE",
                "timestamp" => "TIMESTAMP",
                _ => return None,
            }
            .to_owned(),
        )
    }
}

fn refused() -> Status {
    Status::invalid_argument(
        "dataset requires a supported governed SELECT and matching typed parameters",
    )
}

fn placeholder(expr: &Expr) -> Option<(&str, datafusion::sql::sqlparser::tokenizer::Span)> {
    if let Expr::Value(v) = expr
        && let Value::Placeholder(p) = &v.value
    {
        return Some((p, v.span));
    }
    None
}

fn fixed(expr: &Expr) -> bool {
    matches!(expr, Expr::Value(v) if matches!(&v.value, Value::Number(n,false) if n.bytes().all(|b| b.is_ascii_digit())))
}

struct DatasetRead<'a> {
    sql: &'a str,
    declarations: BTreeMap<&'a str, &'a Parameter>,
    lists: BTreeSet<(u64, u64)>,
    slots: Vec<(usize, usize, &'a Parameter)>,
}

type Checked = ControlFlow<()>;

impl Visitor for DatasetRead<'_> {
    type Break = ();

    fn pre_visit_query(&mut self, q: &Query) -> Checked {
        if q.with.as_ref().is_some_and(|w| w.recursive)
            || !q.locks.is_empty()
            || q.fetch.is_some()
            || !q.pipe_operators.is_empty()
            || q.for_clause.is_some()
            || q.settings.is_some()
            || q.format_clause.is_some()
        {
            return ControlFlow::Break(());
        }
        match &q.limit_clause {
            None => ControlFlow::Continue(()),
            Some(LimitClause::LimitOffset {
                limit,
                offset,
                limit_by,
            }) if limit.as_ref().is_none_or(fixed)
                && offset.as_ref().is_none_or(|v| fixed(&v.value))
                && limit_by.is_empty() =>
            {
                ControlFlow::Continue(())
            }
            _ => ControlFlow::Break(()),
        }
    }

    fn pre_visit_select(&mut self, s: &Select) -> Checked {
        if s.into.is_some() || !s.optimizer_hints.is_empty() || s.top.is_some() {
            return ControlFlow::Break(());
        }
        for item in &s.projection {
            if let SelectItem::UnnamedExpr(expr) = item
                && visit_expressions(expr, |e| {
                    if placeholder(e).is_some() {
                        ControlFlow::Break(())
                    } else {
                        ControlFlow::Continue(())
                    }
                })
                .is_break()
            {
                return ControlFlow::Break(());
            }
        }
        ControlFlow::Continue(())
    }

    fn pre_visit_table_factor(&mut self, t: &TableFactor) -> Checked {
        match t {
            TableFactor::Table {
                args: None,
                version: None,
                sample: None,
                with_hints,
                partitions,
                json_path: None,
                ..
            } if with_hints.is_empty() && partitions.is_empty() => ControlFlow::Continue(()),
            TableFactor::Derived { sample: None, .. } | TableFactor::NestedJoin { .. } => {
                ControlFlow::Continue(())
            }
            _ => ControlFlow::Break(()),
        }
    }

    fn pre_visit_expr(&mut self, expr: &Expr) -> Checked {
        if let Expr::InList { list, .. } = expr
            && let [item] = list.as_slice()
            && let Some((_, span)) = placeholder(item)
        {
            self.lists.insert((span.start.line, span.start.column));
        }
        if let Expr::Function(f) = expr
            && !matches!(
                f.name.to_string().to_ascii_lowercase().as_str(),
                "abs"
                    | "ceil"
                    | "floor"
                    | "round"
                    | "coalesce"
                    | "ifnull"
                    | "nullif"
                    | "date_trunc"
                    | "date_format"
                    | "year"
                    | "month"
                    | "day"
                    | "hour"
                    | "lower"
                    | "upper"
                    | "length"
                    | "substring"
                    | "concat"
                    | "sum"
                    | "count"
                    | "avg"
                    | "min"
                    | "max"
                    | "date_add"
                    | "date_sub"
                    | "datediff"
                    | "convert_tz"
                    | "last_day"
                    | "dayofweek"
                    | "dayofyear"
                    | "week"
                    | "weekofyear"
                    | "monthname"
                    | "str_to_date"
                    | "trim"
                    | "ltrim"
                    | "rtrim"
                    | "concat_ws"
                    | "substr"
                    | "char_length"
                    | "replace"
                    | "split_part"
                    | "power"
                    | "sqrt"
                    | "ln"
                    | "log"
                    | "log10"
                    | "exp"
                    | "sign"
                    | "truncate"
                    | "greatest"
                    | "least"
            )
        {
            return ControlFlow::Break(());
        }
        if let Some((p, span)) = placeholder(expr) {
            let Some(spec) = p.strip_prefix(':').and_then(|n| self.declarations.get(n)) else {
                return ControlFlow::Break(());
            };
            let start = span.start;
            let end = span.end;
            if self.slots.len() >= 256
                || (spec.list_length.is_some() && !self.lists.contains(&(start.line, start.column)))
            {
                return ControlFlow::Break(());
            }
            let lo = byte_offset(self.sql, Position::new(start.line, start.column));
            let hi = byte_offset(self.sql, Position::new(end.line, end.column));
            if self.sql.get(lo..hi) != Some(p) {
                return ControlFlow::Break(());
            }
            self.slots.push((lo, hi, spec));
        }
        ControlFlow::Continue(())
    }
}

pub(crate) async fn prepare(
    session: &LakeSpaceSession,
    body: &[u8],
) -> Result<serde_json::Value, Status> {
    if body.len() > 1_048_576 {
        return Err(refused());
    }
    let req: Request = serde_json::from_slice(body).map_err(|_| refused())?;
    if req.format != "lakespace-dataset-query/1"
        || req.sql.len() > 200_000
        || req.parameters.len() > 32
    {
        return Err(refused());
    }
    let parser = LakeSpaceParser::new();
    let mut parsed = parser.parse_with_spans(&req.sql).map_err(|_| refused())?;
    if parsed.len() != 1 {
        return Err(refused());
    }
    let source = parsed.pop().ok_or_else(refused)?;
    let Statement::Query(query) = &source.statement.statement else {
        return Err(refused());
    };
    if !source.statement.stage_reads.is_empty() {
        return Err(refused());
    }
    let mut read = DatasetRead {
        sql: &req.sql,
        declarations: BTreeMap::new(),
        lists: BTreeSet::new(),
        slots: Vec::new(),
    };
    for p in &req.parameters {
        let mut chars = p.name.bytes();
        if p.name.len() > 64
            || !chars.next().is_some_and(|b| b.is_ascii_alphabetic())
            || !chars.all(|b| b.is_ascii_alphanumeric() || b == b'_')
            || p.sql_type().is_none()
            || p.list_length.is_some_and(|n| !(1..=500).contains(&n))
            || read.declarations.insert(&p.name, p).is_some()
        {
            return Err(refused());
        }
    }
    if query.visit(&mut read).is_break() {
        return Err(refused());
    }
    read.slots.sort_by_key(|slot| slot.0);
    let mut slots = vec![];
    let mut seen = BTreeSet::new();
    let mut sql = String::new();
    let mut cursor = source.bytes.start;
    for (lo, hi, spec) in read.slots {
        sql.push_str(req.sql.get(cursor..lo).ok_or_else(refused)?);
        let ty = spec.sql_type().ok_or_else(refused)?;
        seen.insert(&spec.name);
        for i in 0..spec.list_length.unwrap_or(1) {
            if slots.len() == 4096 {
                return Err(refused());
            }
            if i > 0 {
                sql.push_str(", ");
            }
            slots.push(json!([spec.name, i]));
            sql.push_str(&format!("CAST(${} AS {ty})", slots.len()));
        }
        cursor = hi;
    }
    if seen.len() != req.parameters.len() {
        return Err(refused());
    }
    sql.push_str(req.sql.get(cursor..source.bytes.end).ok_or_else(refused)?);
    let lowered = parser.parse_one(&sql).map_err(|_| refused())?;
    validate(
        &lowered,
        &ValidationContext {
            release: Phase::V1,
            in_transaction: session.in_transaction(),
        },
    )
    .map_err(|_| refused())?;
    let (database, schema) = session.current();
    let analysis = analyze_parsed(&lowered, &database, &schema);
    if !analysis.read_only()
        || analysis.objects.is_empty()
        || analysis
            .objects
            .iter()
            .any(|o| o.access != Access::Read || o.kind.is_some() || o.name.len() != 3)
    {
        return Err(refused());
    }
    let (output, _) = session
        .describe(&lowered, &Parameters::default())
        .await
        .map_err(|_| {
            Status::permission_denied("dataset query could not be bound under the active role")
        })?;
    let columns: Vec<_> = output
        .fields()
        .iter()
        .map(|f| json!({"name":f.name(),"type":type_name(f),"nullable":f.is_nullable()}))
        .collect();
    Ok(
        json!({"format":"lakespace-dataset-query/1","inner":&req.sql[source.bytes],"prepared":sql,
        "digest":format!("{:x}",Sha256::digest(source.statement.to_sql().as_bytes())),
        "slots":slots,"columns":columns,"relations":analysis.objects.iter().map(|o|&o.name).collect::<Vec<_>>() }),
    )
}
