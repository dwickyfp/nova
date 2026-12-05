//! Maps a StarRocks table to the columns of a LakeSpace Iceberg v3 table, exactly
//! or not at all (ADR-003 D4). Every difference that changes what the data
//! means is a *decision* that blocks verification until it is resolved; a
//! difference that does not change any stored value is an *info* entry.
//! Nothing is approximated: a column without an exact LakeSpace type has no
//! mapping.
//!
//! Whether LakeSpace serves a type is not decided here: each mapped column goes
//! through the gateway's own `CREATE TABLE` schema builder
//! ([`lakespace_gateway::iceberg_source::iceberg_schema`]), so a type the gateway
//! does not create yet is reported, and stops being reported when it does.

use std::collections::BTreeSet;

use lakespace_sql::plan::ddl::NewColumn;
use lakespace_sql::types::{LakeSpaceType, StructField};
use serde::Serialize;

use crate::ddl::{KeyModel, SourceColumn, SourceTable, SourceType};

/// One reported difference. `column` is `None` for the whole table.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Finding {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub column: Option<String>,
    pub code: &'static str,
    pub detail: String,
}

impl Finding {
    fn table(code: &'static str, detail: impl Into<String>) -> Self {
        Self {
            column: None,
            code,
            detail: detail.into(),
        }
    }

    fn column(column: &str, code: &'static str, detail: impl Into<String>) -> Self {
        Self {
            column: Some(column.to_owned()),
            code,
            detail: detail.into(),
        }
    }
}

/// Decision codes an owner may accept for one table. Each leaves every
/// stored value unchanged and only drops a behavior of future writes, so
/// the copy can still be verified value for value. Type codes are never
/// acceptable: a type without an exact mapping has no mapping to verify.
/// A primary key and a column default are rules, not decisions (W5 T1):
/// they are dropped and noted as `primary_key_dropped` and
/// `column_default_dropped`.
pub const ACCEPTABLE: [&str; 4] = [
    "aggregate_key",
    "unique_key",
    "auto_increment",
    "generated_column",
];

/// Column decisions whose column is still mapped: the column list stays
/// complete while they are open.
const COLUMN_KEPT: [&str; 2] = ["auto_increment", "generated_column"];

/// A migrated column: its source name and its LakeSpace definition.
#[derive(Debug, Clone)]
pub struct MappedColumn {
    pub source: String,
    pub column: NewColumn,
}

/// The mapping of one table.
#[derive(Debug, Clone)]
pub struct Mapping {
    /// Every column that has an exact mapping, in source order.
    pub columns: Vec<MappedColumn>,
    /// Differences that need an owner decision before the table moves.
    pub decisions: Vec<Finding>,
    /// Differences that change no stored value.
    pub info: Vec<Finding>,
}

impl Mapping {
    /// Every column mapped and nothing left to decide, apart from `accepted`.
    pub fn is_exact(&self, accepted: &BTreeSet<String>) -> bool {
        self.decisions.iter().all(|d| accepted.contains(d.code))
    }

    /// Every source column is in `columns`: no column decision left one out.
    pub fn all_columns_mapped(&self) -> bool {
        self.decisions
            .iter()
            .all(|d| d.column.is_none() || COLUMN_KEPT.contains(&d.code))
    }

    /// The LakeSpace column list, as `CREATE TABLE` takes it.
    pub fn columns_sql(&self) -> String {
        self.columns
            .iter()
            .map(|c| {
                let null = if c.column.nullable { "" } else { " NOT NULL" };
                format!("{} {}{null}", c.column.name, c.column.data_type)
            })
            .collect::<Vec<_>>()
            .join(", ")
    }
}

/// Maps `table`.
pub fn map_table(table: &SourceTable) -> Mapping {
    let mut m = Mapping {
        columns: vec![],
        decisions: vec![],
        info: vec![],
    };
    if !table.engine.eq_ignore_ascii_case("OLAP") {
        m.decisions.push(Finding::table(
            "external_table",
            format!(
                "engine {} keeps its data outside StarRocks; migrate it from its own source",
                table.engine
            ),
        ));
    }
    match table.model {
        KeyModel::Duplicate => {}
        KeyModel::Aggregate => m.decisions.push(Finding::table(
            "aggregate_key",
            "an aggregate-key table merges rows on write; the copy keeps today's merged rows, and later writes are not merged",
        )),
        KeyModel::Unique => m.decisions.push(Finding::table(
            "unique_key",
            "a unique-key table replaces rows by key on write; LakeSpace does not enforce keys",
        )),
        // W5 T1: an informational key where CREATE TABLE takes one; until
        // then it is dropped. The rows are unchanged.
        KeyModel::Primary => m.info.push(Finding::table(
            "primary_key_dropped",
            "the primary key is not carried over: LakeSpace does not enforce keys, \
             and CREATE TABLE takes no informational key yet",
        )),
    }
    if table.columns.is_empty() {
        m.decisions.push(Finding::table(
            "no_columns",
            "the definition lists no column",
        ));
    }
    let mut names = BTreeSet::new();
    for c in &table.columns {
        let name = fold(&c.name, None, &mut m.info);
        if !names.insert(name.clone()) {
            m.decisions.push(Finding::column(
                &c.name,
                "name_collision",
                format!("two columns fold to the LakeSpace name {name}"),
            ));
            continue;
        }
        attributes(c, &mut m.decisions, &mut m.info);
        let mut path = vec![];
        let Some(data_type) = lakespace_type(&c.name, &c.data_type, &mut path, &mut m) else {
            continue;
        };
        let column = NewColumn {
            name,
            data_type,
            nullable: c.nullable,
            comment: None,
            default: None,
        };
        // A VARIANT column waits for the VARIANT write path (NSQL-TYPE-009,
        // Lane B): neither the gateway nor `load` writes one yet. The table
        // is held, never loaded or verified without it.
        if holds_variant(&column.data_type) {
            m.decisions.push(Finding::column(
                &c.name,
                VARIANT_WRITE_PENDING,
                format!(
                    "JSON maps to {}; the table waits for the VARIANT write path (NSQL-TYPE-009)",
                    column.data_type
                ),
            ));
            continue;
        }
        // The gateway decides what it creates.
        if let Err(e) =
            lakespace_gateway::iceberg_source::iceberg_schema(std::slice::from_ref(&column))
        {
            m.decisions.push(Finding::column(
                &c.name,
                "type_not_served",
                format!("{}: {}", column.data_type, e.message),
            ));
            continue;
        }
        m.columns.push(MappedColumn {
            source: c.name.clone(),
            column,
        });
    }
    m
}

/// LakeSpace folds names to lower case (ADR-002 §2).
fn fold(name: &str, within: Option<&str>, info: &mut Vec<Finding>) -> String {
    let folded = name.to_lowercase();
    if folded != name {
        let column = within.unwrap_or(name);
        info.push(Finding::column(
            column,
            "name_folded",
            format!("{name} is the LakeSpace name {folded}"),
        ));
    }
    folded
}

fn attributes(c: &SourceColumn, decisions: &mut Vec<Finding>, info: &mut Vec<Finding>) {
    // W5 T1: the Iceberg write-default once CREATE TABLE takes DEFAULT;
    // until then it is dropped. The stored values are unchanged.
    if c.has_default {
        info.push(Finding::column(
            &c.name,
            "column_default_dropped",
            "the default is not carried over; writes that omit the column store NULL",
        ));
    }
    if c.auto_increment {
        decisions.push(Finding::column(
            &c.name,
            "auto_increment",
            "LakeSpace does not generate values for the column",
        ));
    }
    if c.generated {
        decisions.push(Finding::column(
            &c.name,
            "generated_column",
            "the copy keeps the stored values; LakeSpace does not compute the column on write",
        ));
    }
}

/// ` (in a.b)` for a nested field, empty at the top level.
fn at(path: &[String]) -> String {
    if path.is_empty() {
        String::new()
    } else {
        format!(" (in {})", path.join("."))
    }
}

/// The code of a column whose mapping holds a VARIANT, until the VARIANT
/// write path exists. Not acceptable: the table stays until then.
pub const VARIANT_WRITE_PENDING: &str = "variant_write_pending";

fn holds_variant(t: &LakeSpaceType) -> bool {
    match t {
        LakeSpaceType::Variant => true,
        LakeSpaceType::Array(e) => holds_variant(e),
        LakeSpaceType::Map(k, v) => holds_variant(k) || holds_variant(v),
        LakeSpaceType::Struct(fields) => fields.iter().any(|f| holds_variant(&f.data_type)),
        _ => false,
    }
}

/// Records a decision for a type without an exact mapping.
fn decide(
    m: &mut Mapping,
    column: &str,
    path: &[String],
    code: &'static str,
    detail: String,
) -> Option<LakeSpaceType> {
    m.decisions.push(Finding::column(
        column,
        code,
        format!("{detail}{}", at(path)),
    ));
    None
}

/// The exact LakeSpace type of `t`, or a decision. `path` names nested fields in
/// findings.
fn lakespace_type(
    column: &str,
    t: &SourceType,
    path: &mut Vec<String>,
    m: &mut Mapping,
) -> Option<LakeSpaceType> {
    Some(match t {
        SourceType::Boolean => LakeSpaceType::Boolean,
        SourceType::TinyInt => {
            return decide(
                m,
                column,
                path,
                "no_exact_type",
                "TINYINT has no LakeSpace type; a wider integer accepts values TINYINT refuses"
                    .into(),
            );
        }
        SourceType::SmallInt => LakeSpaceType::SmallInt,
        SourceType::Int => LakeSpaceType::Int,
        SourceType::BigInt => LakeSpaceType::BigInt,
        SourceType::LargeInt => {
            return decide(
                m,
                column,
                path,
                "no_exact_type",
                "LARGEINT is a 128-bit integer; DECIMAL(38,0) cannot hold every value".into(),
            );
        }
        SourceType::Float => LakeSpaceType::Real,
        SourceType::Double => LakeSpaceType::Double,
        SourceType::Decimal { precision, scale } => {
            match (u8::try_from(*precision), u8::try_from(*scale)) {
                (Ok(p @ 1..=38), Ok(s)) if s <= p => LakeSpaceType::Decimal {
                    precision: p,
                    scale: s,
                },
                _ => {
                    return decide(
                        m,
                        column,
                        path,
                        "no_exact_type",
                        format!(
                            "DECIMAL({precision},{scale}) is beyond LakeSpace's DECIMAL (precision 1 to 38)"
                        ),
                    );
                }
            }
        }
        SourceType::Char(n) => {
            let n = n.map(|n| format!("({n})")).unwrap_or_default();
            return decide(
                m,
                column,
                path,
                "no_exact_type",
                format!("CHAR{n} is fixed length; LakeSpace has VARCHAR only"),
            );
        }
        SourceType::Varchar(n) => {
            if let Some(n) = n {
                m.info.push(Finding::column(
                    column,
                    "varchar_length",
                    format!(
                        "StarRocks counts VARCHAR({n}) in bytes, LakeSpace in characters; every stored value fits"
                    ),
                ));
            }
            LakeSpaceType::Varchar(*n)
        }
        SourceType::String => LakeSpaceType::Varchar(None),
        SourceType::Binary | SourceType::Varbinary(None) => LakeSpaceType::Binary,
        SourceType::Varbinary(Some(n)) => {
            m.info.push(Finding::column(
                column,
                "binary_length",
                format!(
                    "LakeSpace BINARY has no length; VARBINARY({n}) values are kept as they are"
                ),
            ));
            LakeSpaceType::Binary
        }
        SourceType::Date => LakeSpaceType::Date,
        SourceType::Datetime => LakeSpaceType::Timestamp { nanos: false },
        // Owner decision (2026-12-05): JSON moves to VARIANT.
        SourceType::Json => LakeSpaceType::Variant,
        SourceType::Hll | SourceType::Bitmap | SourceType::Percentile => {
            return decide(
                m,
                column,
                path,
                "aggregate_state_type",
                "an aggregate state has no portable value form".into(),
            );
        }
        SourceType::Other(word) => {
            return decide(
                m,
                column,
                path,
                "unknown_type",
                format!("type {word} is not known"),
            );
        }
        SourceType::Array(item) => {
            path.push("[]".into());
            let item = lakespace_type(column, item, path, m);
            path.pop();
            LakeSpaceType::Array(Box::new(item?))
        }
        SourceType::Map(k, v) => {
            path.push("key".into());
            let key = lakespace_type(column, k, path, m);
            path.pop();
            path.push("value".into());
            let value = lakespace_type(column, v, path, m);
            path.pop();
            LakeSpaceType::Map(Box::new(key?), Box::new(value?))
        }
        SourceType::Struct(fields) => {
            let mut out = vec![];
            let mut names = BTreeSet::new();
            let mut exact = true;
            for (name, t) in fields {
                let folded = fold(name, Some(column), &mut m.info);
                if !names.insert(folded.clone()) {
                    m.decisions.push(Finding::column(
                        column,
                        "name_collision",
                        format!("two fields fold to {folded}{}", at(path)),
                    ));
                    exact = false;
                    continue;
                }
                path.push(folded.clone());
                let t = lakespace_type(column, t, path, m);
                path.pop();
                match t {
                    Some(t) => out.push(StructField {
                        name: sqlparser::ast::Ident::new(folded),
                        data_type: t,
                    }),
                    None => exact = false,
                }
            }
            if !exact {
                return None;
            }
            LakeSpaceType::Struct(out)
        }
    })
}
