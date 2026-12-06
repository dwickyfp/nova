//! The LakeSpace policy engine's decisions for the D1.7 equivalence check
//! (ADR-003). The backend's check asks Ranger's policy engine the same
//! questions and compares (`backend/tests/policy_equivalence/`).
//!
//! ```text
//! cargo run -p lakespace-policy --example policy_decisions -- <input.json>
//! ```
//!
//! Input: `{"corpora": [{"name", "script": "<governance SQL>", "tables":
//! [{"name": "db.schema.t", "columns": [{"name", "type"}]}], "cases":
//! [{"id", "user", "role", "table": "db.schema.t"}]}]}`. A column `type` is
//! an Arrow type as Arrow writes it (`Int64`, `Utf8`, `Date32`,
//! `Decimal128(12, 2)`).
//!
//! Output, one JSON object per line and case: `corpus`, `id`, `activate`
//! (the user may activate the role), `table` (the role may read the table),
//! and, when it may, `row_filter` (the filter as SQL, or null for every row)
//! and `masks` (per masked column, the expression as SQL). Tables are empty:
//! decisions need their columns, not their rows. A script that does not load
//! or compile fails the run: there is no decision to compare.

use std::str::FromStr;
use std::sync::Arc;

use arrow::datatypes::{DataType, Field, Schema};
use datafusion::catalog::{
    CatalogProvider, MemoryCatalogProvider, MemorySchemaProvider, SchemaProvider,
};
use datafusion::common::TableReference;
use datafusion::datasource::MemTable;
use datafusion::logical_expr::Expr;
use datafusion::sql::unparser::expr_to_sql;
use lakespace_policy::{Governance, LakeSpacePolicy};
use lakespace_sql::error::ErrorCode;
use lakespace_sql::plan::LakeSpaceSession;
use lakespace_sql::plan::policy::PolicyProvider;
use serde::Deserialize;
use serde_json::{Map, Value, json};

#[derive(Deserialize)]
struct Input {
    corpora: Vec<Corpus>,
}

#[derive(Deserialize)]
struct Corpus {
    name: String,
    script: String,
    tables: Vec<Table>,
    cases: Vec<Case>,
}

#[derive(Deserialize)]
struct Table {
    name: String,
    parts: Option<[String; 3]>,
    columns: Vec<Column>,
}

#[derive(Deserialize)]
struct Column {
    name: String,
    r#type: String,
}

#[derive(Deserialize)]
struct Case {
    parts: Option<[String; 3]>,
    id: String,
    user: String,
    role: String,
    table: String,
}

fn session(tables: &[Table]) -> Result<LakeSpaceSession, String> {
    let session = LakeSpaceSession::new();
    let ctx = session.context();
    for table in tables {
        let [catalog, schema, name] = match &table.parts {
            Some(parts) => parts.each_ref().map(String::as_str),
            None => table
                .name
                .split('.')
                .collect::<Vec<_>>()
                .try_into()
                .map_err(|_| format!("{} is not database.schema.table", table.name))?,
        };
        let fields = table
            .columns
            .iter()
            .map(|c| {
                DataType::from_str(&c.r#type)
                    .map(|t| Field::new(&c.name, t, true))
                    .map_err(|e| format!("{}.{}: {e}", table.name, c.name))
            })
            .collect::<Result<Vec<_>, _>>()?;
        let provider = Arc::new(
            MemTable::try_new(Arc::new(Schema::new(fields)), vec![vec![]])
                .map_err(|e| e.to_string())?,
        );
        let c = ctx.catalog(catalog).unwrap_or_else(|| {
            let c: Arc<dyn CatalogProvider> = Arc::new(MemoryCatalogProvider::new());
            ctx.register_catalog(catalog, c.clone());
            c
        });
        let s = c.schema(schema).unwrap_or_else(|| {
            let s: Arc<dyn SchemaProvider> = Arc::new(MemorySchemaProvider::new());
            let _ = c.register_schema(schema, s.clone());
            s
        });
        s.register_table(name.to_owned(), provider)
            .map_err(|e| e.to_string())?;
    }
    Ok(session)
}

fn sql(expr: &Expr) -> Result<String, String> {
    expr_to_sql(expr)
        .map(|e| e.to_string())
        .map_err(|e| format!("{expr} has no SQL form: {e}"))
}

async fn decide(corpus: &Corpus) -> Result<(), String> {
    let governance = Governance::load(&corpus.script).map_err(|e| {
        format!(
            "{}: the governance script does not load: {}",
            corpus.name, e.message
        )
    })?;
    let policy = LakeSpacePolicy::compile(governance, &session(&corpus.tables)?)
        .await
        .map_err(|e| {
            format!(
                "{}: the policies do not compile: {}",
                corpus.name, e.message
            )
        })?;
    for case in &corpus.cases {
        let mut line = json!({
            "corpus": corpus.name,
            "id": case.id,
            "activate": policy.may_activate(&case.user, &case.role).unwrap_or(false),
        });
        let table = match &case.parts {
            Some([db, schema, name]) => {
                TableReference::full(db.as_str(), schema.as_str(), name.as_str())
            }
            None => TableReference::parse_str(&case.table),
        };
        match policy.table_policy(&table, &case.role) {
            Ok(found) => {
                line["table"] = Value::Bool(true);
                line["row_filter"] = match &found.row_filter {
                    Some(filter) => Value::String(sql(filter)?),
                    None => Value::Null,
                };
                let mut masks = Map::new();
                for (column, mask) in &found.column_masks {
                    masks.insert(column.clone(), Value::String(sql(mask)?));
                }
                line["masks"] = Value::Object(masks);
            }
            Err(e) if e.code == ErrorCode::PermissionDenied => {
                line["table"] = Value::Bool(false);
            }
            Err(e) => {
                return Err(format!(
                    "{} {}: {}: {}",
                    corpus.name,
                    case.id,
                    e.code.as_str(),
                    e.message
                ));
            }
        }
        println!("{line}");
    }
    Ok(())
}

async fn run(input: Input) -> Result<(), String> {
    for corpus in &input.corpora {
        decide(corpus).await?;
    }
    Ok(())
}

fn main() {
    let path = std::env::args()
        .nth(1)
        .expect("usage: policy_decisions <input.json>");
    let text = std::fs::read_to_string(&path).expect("the input file is readable");
    let input: Input = serde_json::from_str(&text).expect("the input is valid JSON");
    // Compiling policies plans DataFusion queries; give it a large stack.
    let result = std::thread::Builder::new()
        .stack_size(64 << 20)
        .spawn(move || {
            tokio::runtime::Builder::new_current_thread()
                .build()
                .expect("a runtime")
                .block_on(run(input))
        })
        .expect("a thread")
        .join()
        .expect("the run finished");
    if let Err(message) = result {
        eprintln!("policy_decisions: {message}");
        std::process::exit(2);
    }
}
