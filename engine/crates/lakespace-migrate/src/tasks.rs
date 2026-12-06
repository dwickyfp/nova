//! Translates the bodies of the app's SQL tasks to LakeSpace SQL for the W5
//! task transfer (W5_CUTOVER_PLAN R7). The app exports each task that moves
//! to the gateway, with its body as StarRocks SQL, one statement per
//! element:
//!
//! ```json
//! {
//!   "format": "lakespace-app-tasks/1",
//!   "tasks": [
//!     { "id": "4f…", "database": "sales", "name": "daily_rollup",
//!       "statements": ["INSERT INTO daily SELECT d, count(*) FROM orders GROUP BY d"] }
//!   ]
//! }
//! ```
//!
//! With the names file of `plan-views` (where each StarRocks database lives
//! in LakeSpace), `plan-tasks` rewrites each statement by the rules views
//! use: names to `database.schema.name`, functions and operators. A task is
//! `translated` only when every statement is; otherwise every manual item
//! is reported and the task stays on the app's scheduler until decided.
//! The app parses no SQL (R11): the transfer tool reads this report.
//!
//! A task with a stream condition carries the app's condition tree
//! (`condition`: `and`, `or` and `not` over `has_data` of `database.name`
//! streams), never SQL. It becomes the gateway's `WHEN STREAM s HAS DATA
//! [AND | OR ...]`, where `AND` binds tighter than `OR`: the tree is written
//! as an `OR` of `AND` groups, each stream named by the names file as a table
//! is. `NOT` has no gateway form and is a manual item (`condition_not`).

use std::collections::BTreeMap;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::mapping::Finding;
use crate::views::Names;
use crate::views::translate::translate_statement;

/// The tasks file this tool reads.
pub const FORMAT: &str = "lakespace-app-tasks/1";

/// The report format of `plan-tasks`.
pub const REPORT_FORMAT: &str = "lakespace-migrate-tasks-report/1";

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TasksFile {
    pub format: String,
    pub tasks: Vec<ExportTask>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExportTask {
    /// The app's task ID, kept as the transfer's identity.
    pub id: String,
    /// The StarRocks database the body runs in.
    pub database: String,
    pub name: String,
    pub statements: Vec<String>,
    /// The app's stream condition tree, when the task has one.
    #[serde(default)]
    pub condition: Option<Value>,
}

/// One task's translation.
#[derive(Debug, Clone, Serialize)]
pub struct TaskReport {
    pub id: String,
    pub source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    pub status: TaskStatus,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub statements: Vec<String>,
    /// The gateway condition after `WHEN`, when the task has one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub when: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub manual: Vec<Finding>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskStatus {
    Translated,
    Manual,
}

/// Reads and checks a tasks file. A parse error names only its position:
/// the bodies are the operator's SQL.
pub fn read_tasks(path: &Path) -> Result<TasksFile, String> {
    let text =
        std::fs::read_to_string(path).map_err(|e| format!("tasks file {}: {e}", path.display()))?;
    let file: TasksFile = serde_json::from_str(&text).map_err(|e| {
        format!(
            "tasks file is not valid at line {} column {}",
            e.line(),
            e.column()
        )
    })?;
    if file.format != FORMAT {
        return Err(format!(
            "tasks file format {:?} is not {FORMAT}",
            file.format
        ));
    }
    let mut seen = BTreeMap::new();
    for t in &file.tasks {
        if seen.insert(t.id.clone(), ()).is_some() {
            return Err(format!("tasks file lists task {} twice", t.id));
        }
    }
    Ok(file)
}

/// Translates one task.
pub fn translate_task(task: &ExportTask, names: &Names) -> TaskReport {
    let mut r = TaskReport {
        id: task.id.clone(),
        source: format!("{}.{}", task.database, task.name),
        target: None,
        status: TaskStatus::Manual,
        statements: vec![],
        when: None,
        manual: vec![],
    };
    let Some(target) = names.resolve(&task.database, &task.name) else {
        r.manual.push(Finding {
            column: None,
            code: "unmapped_database",
            detail: format!(
                "database {} has no LakeSpace database.schema in the names file",
                task.database
            ),
        });
        return r;
    };
    r.target = Some(target.to_string());
    if task.statements.is_empty() {
        r.manual.push(Finding {
            column: None,
            code: "empty_body",
            detail: "the task has no statement".into(),
        });
        return r;
    }
    let mut out = Vec::with_capacity(task.statements.len());
    for (i, text) in task.statements.iter().enumerate() {
        match translate_statement(text, &task.database, &target, names) {
            Ok(sql) => out.push(sql),
            Err(found) => r.manual.extend(found.into_iter().map(|mut f| {
                f.detail = format!("statement {}: {}", i + 1, f.detail);
                f
            })),
        }
    }
    let when = match &task.condition {
        Some(tree) => match condition(tree, names) {
            Ok(when) => Some(when),
            Err(f) => {
                r.manual.push(f);
                None
            }
        },
        None => None,
    };
    if r.manual.is_empty() {
        r.status = TaskStatus::Translated;
        r.statements = out;
        r.when = when;
    }
    r
}

/// The most `AND` groups a condition becomes; a larger one is a manual item.
pub const MAX_CONDITION_GROUPS: usize = 16;

fn condition_finding(code: &'static str, detail: impl Into<String>) -> Finding {
    Finding {
        column: None,
        code,
        detail: detail.into(),
    }
}

/// The app's condition tree as an `OR` of `AND` groups of streams.
fn groups(tree: &Value) -> Result<Vec<Vec<String>>, Finding> {
    let shape = || {
        condition_finding(
            "condition_shape",
            "the stream condition is not a known tree",
        )
    };
    let op = tree.get("op").and_then(Value::as_str).ok_or_else(shape)?;
    let args = || -> Result<Vec<Vec<Vec<String>>>, Finding> {
        let args = tree
            .get("args")
            .and_then(Value::as_array)
            .ok_or_else(shape)?;
        if args.is_empty() {
            return Err(shape());
        }
        args.iter().map(groups).collect()
    };
    let out: Vec<Vec<String>> = match op {
        "has_data" => {
            let stream = tree
                .get("stream")
                .and_then(Value::as_str)
                .ok_or_else(shape)?;
            vec![vec![stream.to_owned()]]
        }
        "or" => args()?.into_iter().flatten().collect(),
        "and" => args()?.into_iter().try_fold(
            vec![Vec::<String>::new()],
            |left: Vec<Vec<String>>, right: Vec<Vec<String>>| {
                let mut product: Vec<Vec<String>> = Vec::new();
                for l in &left {
                    for r in &right {
                        let mut group: Vec<String> = l.to_vec();
                        for s in r {
                            if !group.contains(s) {
                                group.push(s.clone());
                            }
                        }
                        product.push(group);
                    }
                }
                if product.len() > MAX_CONDITION_GROUPS {
                    Err(condition_finding(
                        "condition_too_large",
                        format!(
                            "the stream condition needs more than {MAX_CONDITION_GROUPS} AND groups"
                        ),
                    ))
                } else {
                    Ok(product)
                }
            },
        )?,
        "not" => {
            return Err(condition_finding(
                "condition_not",
                "the gateway's WHEN has no NOT; a condition that negates a stream needs a decision",
            ));
        }
        _ => return Err(shape()),
    };
    if out.len() > MAX_CONDITION_GROUPS {
        return Err(condition_finding(
            "condition_too_large",
            format!("the stream condition needs more than {MAX_CONDITION_GROUPS} AND groups"),
        ));
    }
    Ok(out)
}

/// The gateway `WHEN` condition of an app condition tree.
pub fn condition(tree: &Value, names: &Names) -> Result<String, Finding> {
    let mut out = Vec::new();
    for group in groups(tree)? {
        let mut terms = Vec::new();
        for stream in group {
            let target = stream
                .split_once('.')
                .and_then(|(database, name)| names.resolve(database, name))
                .ok_or_else(|| {
                    condition_finding(
                        "unmapped_stream",
                        format!("stream {stream} has no LakeSpace name in the names file"),
                    )
                })?;
            terms.push(format!("STREAM {target} HAS DATA"));
        }
        out.push(terms.join(" AND "));
    }
    Ok(out.join(" OR "))
}

/// `plan-tasks`: every task's statements or manual items, nothing written.
pub fn plan(file: &TasksFile, names: &Names) -> (Value, bool) {
    let tasks: Vec<TaskReport> = file
        .tasks
        .iter()
        .map(|t| translate_task(t, names))
        .collect();
    let translated = tasks
        .iter()
        .filter(|t| t.status == TaskStatus::Translated)
        .count();
    let ok = translated == tasks.len();
    (
        json!({
            "format": REPORT_FORMAT,
            "kind": "plan-tasks",
            "result": if ok { "TRANSLATED" } else { "NOT_COMPLETE" },
            "counts": { "translated": translated, "manual": tasks.len() - translated },
            "tasks": tasks,
        }),
        ok,
    )
}
