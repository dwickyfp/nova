//! Plans and verifies a migration, table by table, into one JSON report.
//!
//! A table's status is one of:
//!
//! - `exact` (plan only): every column maps exactly and nothing needs a
//!   decision, apart from accepted ones;
//! - `decision_needed`: a column or the table model needs an owner decision
//!   (the findings say which). The table is not verified, and the copy must
//!   not replace the source;
//! - `verified`: the export is complete, the target is an Iceberg v3 table
//!   with exactly the mapped columns, and both hold the same rows: equal row
//!   counts and equal content digests;
//! - `mismatch`: the export or the target differs (the findings say how);
//! - `error`: the table could not be read.
//!
//! The run is `VERIFIED` only when every export table is `verified`
//! (`EXACT` for a plan). Findings name tables, columns and codes, never a
//! stored value, and no report carries a credential. The tool reads only:
//! the source stays in place until its table is verified (ADR-003 D4).

use std::collections::{BTreeMap, BTreeSet};

use serde::Serialize;
use serde_json::{Value, json};

use crate::ddl::{self, SourceObject};
use crate::digest::{Digester, TableDigest};
use crate::export::{Export, ExportTable};
use crate::mapping::{self, ACCEPTABLE, Finding, Mapping};
use crate::target::{TargetTable, Targets, TargetsFile, column_finding};

/// The report format this tool writes.
pub const REPORT_FORMAT: &str = "nova-migration-report/1";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Exact,
    DecisionNeeded,
    Verified,
    Mismatch,
    Error,
}

#[derive(Debug, Serialize)]
pub struct TableReport {
    pub source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    pub status: Status,
    /// The Nova column list, for `CREATE TABLE`, when every column maps.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub columns_sql: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub decisions: Vec<Finding>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub accepted: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub mismatches: Vec<Finding>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub info: Vec<Finding>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_rows: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub export_rows: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_rows: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub snapshot_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_digest: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl TableReport {
    fn new(source: String, status: Status) -> Self {
        Self {
            source,
            target: None,
            status,
            columns_sql: None,
            decisions: vec![],
            accepted: vec![],
            mismatches: vec![],
            info: vec![],
            source_rows: None,
            export_rows: None,
            target_rows: None,
            snapshot_id: None,
            content_digest: None,
            error: None,
        }
    }

    fn error(source: String, e: String) -> Self {
        let mut r = Self::new(source, Status::Error);
        r.error = Some(e);
        r
    }
}

/// The run's result: `pass` when every table reached `want`.
fn report(kind: &str, tables: Vec<TableReport>, want: Status, pass: &str) -> (Value, bool) {
    let ok = tables.iter().all(|t| t.status == want);
    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    for t in &tables {
        let key = serde_json::to_value(t.status)
            .ok()
            .and_then(|v| v.as_str().map(str::to_owned))
            .unwrap_or_default();
        *counts.entry(key).or_default() += 1;
    }
    let result = if ok { pass } else { "NOT_VERIFIED" };
    (
        json!({
            "format": REPORT_FORMAT,
            "kind": kind,
            "result": result,
            "counts": counts,
            "tables": tables,
        }),
        ok,
    )
}

/// Reads the export's definition of `t` and maps it.
fn mapped(export: &Export, t: &ExportTable) -> Result<Result<Mapping, TableReport>, String> {
    let text = export.ddl(t)?;
    Ok(match ddl::parse(&text) {
        Ok(SourceObject::Table(table)) => Ok(mapping::map_table(&table)),
        Ok(SourceObject::View { .. }) => {
            let mut r = TableReport::new(t.source(), Status::DecisionNeeded);
            r.decisions.push(Finding {
                column: None,
                code: "not_a_table",
                detail: "a view or materialized view is SQL, not data; it is not migrated (ADR-001 consequence 7)".into(),
            });
            Err(r)
        }
        Err(e) => Err(TableReport::error(t.source(), format!("definition: {e}"))),
    })
}

/// Maps every table of the export. Returns the report and whether every
/// table maps exactly.
pub fn plan(export: &Export) -> (Value, bool) {
    let mut tables = vec![];
    for t in &export.manifest.tables {
        let m = match mapped(export, t) {
            Ok(Ok(m)) => m,
            Ok(Err(r)) => {
                tables.push(r);
                continue;
            }
            Err(e) => {
                tables.push(TableReport::error(t.source(), e));
                continue;
            }
        };
        let exact = m.is_exact(&BTreeSet::new());
        let mut r = TableReport::new(
            t.source(),
            if exact {
                Status::Exact
            } else {
                Status::DecisionNeeded
            },
        );
        r.source_rows = Some(t.rows);
        if m.decisions.iter().all(|d| d.column.is_none()) {
            r.columns_sql = Some(m.columns_sql());
        }
        r.decisions = m.decisions;
        r.info = m.info;
        tables.push(r);
    }
    report("plan", tables, Status::Exact, "EXACT")
}

/// Checks the targets file against the export before anything is read.
fn check_targets(export: &Export, file: &TargetsFile) -> Result<(), String> {
    let sources: BTreeSet<String> = export.manifest.tables.iter().map(|t| t.source()).collect();
    let mut seen = BTreeSet::new();
    for t in &file.tables {
        if !sources.contains(&t.source) {
            return Err(format!(
                "target {} names {}, which the export does not hold",
                t.table, t.source
            ));
        }
        if !seen.insert(t.source.clone()) {
            return Err(format!("{} has two targets", t.source));
        }
        for code in &t.accept {
            if !ACCEPTABLE.contains(&code.as_str()) {
                return Err(format!(
                    "{}: {code:?} cannot be accepted; acceptable decisions are {}",
                    t.source,
                    ACCEPTABLE.join(", ")
                ));
            }
        }
    }
    Ok(())
}

/// Verifies every table of the export against its target. A refusal of the
/// inputs (unknown table, unacceptable decision, unreachable catalog) is an
/// error for the whole run; a table that cannot be read is reported.
pub async fn verify(export: &Export, file: &TargetsFile) -> Result<(Value, bool), String> {
    check_targets(export, file)?;
    let targets = Targets::open(file).await?;
    let by_source: BTreeMap<&str, &TargetTable> =
        file.tables.iter().map(|t| (t.source.as_str(), t)).collect();
    let mut tables = vec![];
    for t in &export.manifest.tables {
        let report = match by_source.get(t.source().as_str()) {
            // A view or an unreadable definition says so; a table without a
            // target keeps its source.
            None => match mapped(export, t) {
                Ok(Err(r)) => r,
                Err(e) => TableReport::error(t.source(), e),
                Ok(Ok(_)) => {
                    let mut r = TableReport::new(t.source(), Status::Mismatch);
                    r.mismatches.push(Finding {
                        column: None,
                        code: "no_target",
                        detail: "no target is named for the table; the source must stay".into(),
                    });
                    r
                }
            },
            Some(target) => verify_table(export, t, target, &targets)
                .await
                .unwrap_or_else(|e| TableReport::error(t.source(), e)),
        };
        tables.push(report);
    }
    Ok(report("verify", tables, Status::Verified, "VERIFIED"))
}

async fn verify_table(
    export: &Export,
    t: &ExportTable,
    target: &TargetTable,
    targets: &Targets,
) -> Result<TableReport, String> {
    let m = match mapped(export, t)? {
        Ok(m) => m,
        Err(mut r) => {
            r.target = Some(target.table.clone());
            return Ok(r);
        }
    };
    let accepted: BTreeSet<String> = target.accept.iter().cloned().collect();
    let mut r = TableReport::new(t.source(), Status::Verified);
    r.target = Some(target.table.clone());
    r.source_rows = Some(t.rows);
    r.info = m.info.clone();
    let (pending, taken): (Vec<_>, Vec<_>) = m
        .decisions
        .iter()
        .cloned()
        .partition(|d| !accepted.contains(d.code));
    r.accepted = taken
        .iter()
        .map(|d| d.code.to_owned())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    if !pending.is_empty() {
        r.status = Status::DecisionNeeded;
        r.decisions = pending;
        return Ok(r);
    }
    let columns: Vec<_> = m.columns.iter().map(|c| c.column.clone()).collect();
    r.columns_sql = Some(m.columns_sql());

    let exported = digest_export(export, t, &m, &mut r.mismatches)?;
    if let Some(d) = &exported {
        r.export_rows = Some(d.rows);
        if d.rows != t.rows {
            r.mismatches.push(Finding {
                column: None,
                code: "export_incomplete",
                detail: format!(
                    "the export files hold {} rows, the source counted {}",
                    d.rows, t.rows
                ),
            });
        }
    }

    let read = targets.read(target, &columns).await?;
    r.snapshot_id = read.snapshot_id;
    r.mismatches.extend(read.mismatches);
    if let (Some(e), Some(g)) = (&exported, &read.digest) {
        r.target_rows = Some(g.rows);
        if e.rows != g.rows {
            r.mismatches.push(Finding {
                column: None,
                code: "row_count",
                detail: format!("the target holds {} rows, the export {}", g.rows, e.rows),
            });
        }
        if e.content != g.content {
            let differ: Vec<&str> = columns
                .iter()
                .zip(e.columns.iter().zip(&g.columns))
                .filter(|(_, (a, b))| a != b)
                .map(|(c, _)| c.name.as_str())
                .collect();
            r.mismatches.push(Finding {
                column: None,
                code: "content",
                detail: if differ.is_empty() {
                    "the rows differ although each column holds the same values".into()
                } else {
                    format!("the rows differ in columns {}", differ.join(", "))
                },
            });
        } else {
            r.content_digest = Some(g.content.hex());
        }
    }
    if !r.mismatches.is_empty() {
        r.status = Status::Mismatch;
        r.content_digest = None;
    }
    Ok(r)
}

/// Digests the export files of `t`, or records why a column cannot be
/// compared and returns `None`.
fn digest_export(
    export: &Export,
    t: &ExportTable,
    m: &Mapping,
    mismatches: &mut Vec<Finding>,
) -> Result<Option<TableDigest>, String> {
    let columns: Vec<_> = m.columns.iter().map(|c| c.column.clone()).collect();
    let mut digester = Digester::new(&columns)?;
    let mut failed = false;
    let mut reported = BTreeSet::new();
    export.for_each_batch(t, |file, batch| {
        if failed {
            return Ok(());
        }
        let schema = batch.schema();
        // Every column of the file must be a mapped column, by source name.
        let extra: Vec<String> = schema
            .fields()
            .iter()
            .map(|f| f.name().clone())
            .filter(|n| !m.columns.iter().any(|c| c.source.eq_ignore_ascii_case(n)))
            .collect();
        if !extra.is_empty() {
            mismatches.push(Finding {
                column: None,
                code: "export_schema",
                detail: format!(
                    "{file} has columns the definition does not: {}",
                    extra.join(", ")
                ),
            });
            failed = true;
            return Ok(());
        }
        let mut conformed = vec![];
        for (i, c) in m.columns.iter().enumerate() {
            let found: Vec<usize> = schema
                .fields()
                .iter()
                .enumerate()
                .filter(|(_, f)| f.name().eq_ignore_ascii_case(&c.source))
                .map(|(i, _)| i)
                .collect();
            let [at] = found.as_slice() else {
                mismatches.push(Finding {
                    column: Some(c.source.clone()),
                    code: "export_schema",
                    detail: format!("{file} does not hold the column exactly once"),
                });
                failed = true;
                return Ok(());
            };
            match digester.conform(i, batch.column(*at)) {
                Ok(a) => conformed.push(a),
                Err(e) => {
                    if reported.insert(i) {
                        mismatches.push(column_finding(&c.source, "export", &e));
                    }
                    failed = true;
                }
            }
        }
        if !failed {
            digester.update(&conformed)?;
        }
        Ok(())
    })?;
    Ok((!failed).then(|| digester.finish()))
}
