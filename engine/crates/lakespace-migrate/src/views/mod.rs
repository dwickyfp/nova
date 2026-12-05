//! Recreates StarRocks views and materialized views in LakeSpace SQL (ADR-001
//! consequence 7, ADR-002).
//!
//! The export directory holds `views.json` next to `manifest.json`:
//!
//! ```json
//! {
//!   "format": "lakespace-starrocks-views/1",
//!   "objects": [
//!     { "database": "sales", "name": "big_orders", "kind": "view",
//!       "ddl": "sales/big_orders.view.sql" },
//!     { "database": "sales", "name": "daily", "kind": "materialized_view",
//!       "ddl": "sales/daily.mv.sql" }
//!   ]
//! }
//! ```
//!
//! `ddl` is the text of `SHOW CREATE VIEW` or `SHOW CREATE MATERIALIZED
//! VIEW`. `kind` is `view`, `materialized_view` (asynchronous) or
//! `synchronous_materialized_view` (a rollup of one table, listed with
//! `refresh_type = ROLLUP` in `information_schema.materialized_views`).
//!
//! A names file says where each StarRocks database lives in LakeSpace:
//!
//! ```json
//! {
//!   "databases": { "sales": "lake.sales" },
//!   "objects": { "sales.daily": "lake.reporting.daily" }
//! }
//! ```
//!
//! `databases` maps a StarRocks database to a LakeSpace `database.schema`.
//! `objects` renames one table, view or materialized view, `database.name`
//! to a LakeSpace `database.schema.name`; everything else keeps its name.
//!
//! [`translate`] turns each definition into one LakeSpace statement, a view into
//! `CREATE VIEW` and an asynchronous materialized view into `CREATE DYNAMIC
//! TABLE`, or reports why it cannot as manual items. Nothing is dropped
//! silently: a clause without a LakeSpace meaning is an info entry, a difference
//! in meaning a manual item. [`apply`] creates the translated objects through
//! the gateway as the signed-in owner.

pub mod apply;
pub mod translate;

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::export::Export;
use crate::mapping::Finding;

/// The `views.json` format this tool reads.
pub const FORMAT: &str = "lakespace-starrocks-views/1";

/// The report format of `plan-views` and `apply-views`.
pub const REPORT_FORMAT: &str = "lakespace-migrate-views-report/1";

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ViewsFile {
    pub format: String,
    pub objects: Vec<ExportView>,
}

/// What a StarRocks object is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ViewKind {
    View,
    MaterializedView,
    SynchronousMaterializedView,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExportView {
    pub database: String,
    pub name: String,
    pub kind: ViewKind,
    pub ddl: String,
}

impl ExportView {
    /// `database.name`.
    pub fn source(&self) -> String {
        format!("{}.{}", self.database, self.name)
    }
}

/// Where StarRocks names go in LakeSpace.
#[derive(Debug, Default, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Names {
    pub databases: BTreeMap<String, String>,
    #[serde(default)]
    pub objects: BTreeMap<String, String>,
}

/// A LakeSpace object name, `database.schema.name`.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct TargetName {
    pub database: String,
    pub schema: String,
    pub name: String,
}

impl std::fmt::Display for TargetName {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}.{}.{}", self.database, self.schema, self.name)
    }
}

fn split(text: &str, parts: usize) -> Option<Vec<String>> {
    let v: Vec<String> = text.split('.').map(str::to_owned).collect();
    (v.len() == parts && v.iter().all(|p| !p.is_empty())).then_some(v)
}

impl Names {
    /// Checks every entry's shape: `database.schema` and
    /// `database.schema.name`.
    pub fn check(&self) -> Result<(), String> {
        for (db, to) in &self.databases {
            if split(to, 2).is_none() {
                return Err(format!(
                    "names file: database {db} must map to database.schema, not {to:?}"
                ));
            }
        }
        for (from, to) in &self.objects {
            if split(from, 2).is_none() || split(to, 3).is_none() {
                return Err(format!(
                    "names file: object {from:?} must be database.name and map to database.schema.name"
                ));
            }
        }
        Ok(())
    }

    /// The LakeSpace name of StarRocks object `database.name`, or `None` when its
    /// database is not mapped.
    pub fn resolve(&self, database: &str, name: &str) -> Option<TargetName> {
        let to = match self.objects.get(&format!("{database}.{name}")) {
            Some(to) => to.clone(),
            None => format!("{}.{name}", self.databases.get(database)?),
        };
        let p = split(&to, 3)?;
        Some(TargetName {
            database: p[0].clone(),
            schema: p[1].clone(),
            name: p[2].clone(),
        })
    }
}

/// Reads `views.json` of the export. Refuses another format, an object
/// listed twice and any path that leaves the directory.
pub fn open(export: &Export) -> Result<ViewsFile, String> {
    let path = export.path("views.json")?;
    let text = std::fs::read_to_string(&path).map_err(|e| format!("views.json: {e}"))?;
    let file: ViewsFile = serde_json::from_str(&text).map_err(|e| format!("views.json: {e}"))?;
    if file.format != FORMAT {
        return Err(format!(
            "views.json format {:?} is not {FORMAT:?}",
            file.format
        ));
    }
    let mut seen = BTreeSet::new();
    for v in &file.objects {
        if !seen.insert(v.source()) {
            return Err(format!("object {} is listed twice", v.source()));
        }
        export.path(&v.ddl)?;
    }
    Ok(file)
}

/// Reads a names file. Only the position of a syntax error is reported.
pub fn read_names(path: &std::path::Path) -> Result<Names, String> {
    let text =
        std::fs::read_to_string(path).map_err(|e| format!("names file {}: {e}", path.display()))?;
    let names: Names = serde_json::from_str(&text).map_err(|e| {
        format!(
            "names file is not valid at line {} column {}: {}",
            e.line(),
            e.column(),
            match e.classify() {
                serde_json::error::Category::Data => "unexpected field or value",
                _ => "not JSON",
            }
        )
    })?;
    names.check()?;
    Ok(names)
}

/// The state of one object in a report.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ViewStatus {
    /// `plan-views`: the statement is ready.
    Translated,
    /// It needs an owner's work: see `manual`.
    Manual,
    /// It reads an object that is manual, blocked or failed.
    Blocked,
    /// `apply-views`: created now.
    Created,
    /// `apply-views`: an object of that name already existed; it was not
    /// replaced or compared.
    Exists,
    /// `apply-views`: the gateway refused the statement.
    Failed,
    /// `apply-views`: the connection ended before the outcome was known.
    /// Run again: a created object then reports `exists`.
    Unknown,
    /// `apply-views`: not attempted because the run stopped.
    NotRun,
}

/// One object of a report.
#[derive(Debug, Clone, Serialize)]
pub struct ViewReport {
    pub source: String,
    pub kind: ViewKind,
    pub status: ViewStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub statement: Option<String>,
    /// Exported objects it reads, as `database.name`.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub reads: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub manual: Vec<Finding>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub info: Vec<Finding>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Translates every object, in an order where each object comes after the
/// exported objects it reads. An object reading a manual or blocked object
/// is blocked.
pub fn plan_objects(export: &Export, file: &ViewsFile, names: &Names) -> Vec<ViewReport> {
    let exported: BTreeSet<String> = file.objects.iter().map(ExportView::source).collect();
    let mut reports: BTreeMap<String, ViewReport> = BTreeMap::new();
    for v in &file.objects {
        let r = match export.path(&v.ddl).and_then(|p| {
            std::fs::read_to_string(&p).map_err(|e| format!("definition {}: {e}", v.ddl))
        }) {
            Ok(text) => translate::translate(v, &text, names, &exported),
            Err(e) => ViewReport {
                source: v.source(),
                kind: v.kind,
                status: ViewStatus::Manual,
                target: None,
                statement: None,
                reads: vec![],
                manual: vec![],
                info: vec![],
                error: Some(e),
            },
        };
        reports.insert(v.source(), r);
    }
    order(reports)
}

/// Orders by dependency and blocks objects that read an object that is not
/// translated. Objects without dependencies keep the export's name order.
fn order(mut reports: BTreeMap<String, ViewReport>) -> Vec<ViewReport> {
    let mut out = vec![];
    let mut done: BTreeMap<String, ViewStatus> = BTreeMap::new();
    while !reports.is_empty() {
        let ready: Vec<String> = reports
            .iter()
            .filter(|(_, r)| r.reads.iter().all(|d| done.contains_key(d)))
            .map(|(k, _)| k.clone())
            .collect();
        if ready.is_empty() {
            // A cycle cannot be created in StarRocks; report it rather than
            // loop.
            for (_, mut r) in std::mem::take(&mut reports) {
                r.status = ViewStatus::Manual;
                r.manual.push(Finding {
                    column: None,
                    code: "dependency_cycle",
                    detail: "the exported objects read each other in a cycle".into(),
                });
                r.statement = None;
                out.push(r);
            }
            break;
        }
        for k in ready {
            let Some(mut r) = reports.remove(&k) else {
                continue;
            };
            let blocked: Vec<&String> = r
                .reads
                .iter()
                .filter(|d| done.get(*d) != Some(&ViewStatus::Translated))
                .collect();
            if r.status == ViewStatus::Translated && !blocked.is_empty() {
                r.status = ViewStatus::Blocked;
                r.error = Some(format!(
                    "reads {} that cannot be created yet",
                    blocked
                        .iter()
                        .map(|s| s.as_str())
                        .collect::<Vec<_>>()
                        .join(", ")
                ));
            }
            done.insert(k, r.status);
            out.push(r);
        }
    }
    out
}

/// The JSON report and whether every object reached `want`.
pub fn report(
    kind: &str,
    objects: &[ViewReport],
    want: &[ViewStatus],
    pass: &str,
) -> (Value, bool) {
    let ok = objects.iter().all(|o| want.contains(&o.status));
    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    for o in objects {
        let key = serde_json::to_value(o.status)
            .ok()
            .and_then(|v| v.as_str().map(str::to_owned))
            .unwrap_or_default();
        *counts.entry(key).or_default() += 1;
    }
    (
        json!({
            "format": REPORT_FORMAT,
            "kind": kind,
            "result": if ok { pass } else { "NOT_COMPLETE" },
            "counts": counts,
            "objects": objects,
        }),
        ok,
    )
}

/// `plan-views`: the statements and the manual items, nothing written.
pub fn plan(export: &Export, names: &Names) -> Result<(Value, bool), String> {
    let file = open(export)?;
    let objects = plan_objects(export, &file, names);
    Ok(report(
        "plan-views",
        &objects,
        &[ViewStatus::Translated],
        "TRANSLATED",
    ))
}
