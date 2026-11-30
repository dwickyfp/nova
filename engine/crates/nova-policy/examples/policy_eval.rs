//! Runs statements under the Nova policy engine for the D1.7 equivalence
//! run (ADR-003): the backend's Ranger equivalence test sends the same
//! statements to StarRocks with Ranger and compares.
//!
//! ```text
//! cargo run -p nova-policy --example policy_eval -- <input.json>
//! ```
//!
//! Input:
//! `{"script": "<governance SQL>", "tables": [{"name": "db.schema.t",
//! "parquet": "<path>"}], "cases": [{"id": "...", "user": "...",
//! "role": "...", "sql": "..."}]}`.
//!
//! Output, one JSON object per line and case: `{"id", "outcome"}` where
//! `outcome` is `rows` (with `rows`, every value as text or null),
//! `denied_role` (the user may not activate the role), `denied` (the
//! policy engine refused with `NOVA_PERMISSION_DENIED`; with `message`) or
//! `error` (with `code` and `message`). Tables are loaded into memory from
//! their Parquet files; the corpus is small. A script that does not load or compile fails the
//! run: there is no outcome to compare.

use std::sync::Arc;

use arrow::util::display::{ArrayFormatter, FormatOptions};
use datafusion::catalog::{
    CatalogProvider, MemoryCatalogProvider, MemorySchemaProvider, SchemaProvider,
};
use datafusion::datasource::MemTable;
use datafusion::prelude::ParquetReadOptions;
use nova_policy::{Governance, NovaPolicy};
use nova_sql::error::ErrorCode;
use nova_sql::plan::NovaSession;
use nova_sql::plan::policy::PolicyProvider;
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
struct Input {
    script: String,
    tables: Vec<Table>,
    cases: Vec<Case>,
}

#[derive(Deserialize)]
struct Table {
    name: String,
    parquet: String,
}

#[derive(Deserialize)]
struct Case {
    id: String,
    user: String,
    role: String,
    sql: String,
}

async fn session(tables: &[Table]) -> Result<NovaSession, String> {
    let session = NovaSession::new();
    let ctx = session.context();
    for table in tables {
        let [catalog, schema, name]: [&str; 3] = table
            .name
            .split('.')
            .collect::<Vec<_>>()
            .try_into()
            .map_err(|_| format!("{} is not database.schema.table", table.name))?;
        // A MemTable, not a view over the file: a view's plan scans an
        // anonymous table, which the policy hook would see instead.
        let frame = ctx
            .read_parquet(&table.parquet, ParquetReadOptions::default())
            .await
            .map_err(|e| format!("{}: {e}", table.name))?;
        let arrow_schema = Arc::new(frame.schema().as_arrow().clone());
        let batches = frame.collect().await.map_err(|e| e.to_string())?;
        let provider =
            Arc::new(MemTable::try_new(arrow_schema, vec![batches]).map_err(|e| e.to_string())?);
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

async fn run(input: Input) -> Result<(), String> {
    let governance = Governance::load(&input.script)
        .map_err(|e| format!("the governance script does not load: {}", e.message))?;
    let policy = Arc::new(
        NovaPolicy::compile(governance, &session(&input.tables).await?)
            .await
            .map_err(|e| format!("the policies do not compile: {}", e.message))?,
    );
    let options = FormatOptions::default();
    for case in &input.cases {
        let outcome = if !policy.may_activate(&case.user, &case.role).unwrap_or(false) {
            json!({"id": case.id, "outcome": "denied_role"})
        } else {
            let mut s = session(&input.tables).await?;
            s.set_policy_provider(policy.clone());
            s.set_user(&case.user);
            s.set_role(&case.role);
            s.fix_role();
            match s.collect(&case.sql).await {
                Ok(batches) => {
                    let mut rows: Vec<Value> = vec![];
                    for batch in &batches {
                        let columns: Vec<_> = batch
                            .columns()
                            .iter()
                            .map(|c| (c.clone(), ArrayFormatter::try_new(c.as_ref(), &options)))
                            .collect();
                        for row in 0..batch.num_rows() {
                            let mut values = vec![];
                            for (array, formatter) in &columns {
                                let formatter = formatter.as_ref().map_err(|e| e.to_string())?;
                                values.push(if array.is_null(row) {
                                    Value::Null
                                } else {
                                    Value::String(formatter.value(row).to_string())
                                });
                            }
                            rows.push(Value::Array(values));
                        }
                    }
                    json!({"id": case.id, "outcome": "rows", "rows": rows})
                }
                Err(e) if e.code == ErrorCode::PermissionDenied => {
                    json!({"id": case.id, "outcome": "denied", "message": e.message})
                }
                Err(e) => json!({
                    "id": case.id, "outcome": "error",
                    "code": e.code.as_str(), "message": e.message,
                }),
            }
        };
        println!("{outcome}");
    }
    Ok(())
}

fn main() {
    let path = std::env::args()
        .nth(1)
        .expect("usage: policy_eval <input.json>");
    let text = std::fs::read_to_string(&path).expect("the input file is readable");
    let input: Input = serde_json::from_str(&text).expect("the input is valid JSON");
    // Unoptimized DataFusion plans need more stack than the main thread has.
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
        eprintln!("policy_eval: {message}");
        std::process::exit(2);
    }
}
