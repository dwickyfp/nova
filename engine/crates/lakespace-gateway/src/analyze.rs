//! The `AnalyzeStatements` Flight action (R11, ADR-002): a script parsed,
//! validated and classified by the engine's own SQL frontend, so the LakeSpace
//! app's guards, MySQL proxy, Dataviz and lineage read one grammar.
//!
//! Request body (JSON, `lakespace-analyze-request/1`):
//!
//! ```json
//! {"format": "lakespace-analyze-request/1", "sql": "...", "bind": false,
//!  "references": false, "parameters": {"names": {"t": "sales.orders"}}}
//! ```
//!
//! With `bind` and `references`, a query that binds also carries
//! `references`: per table it reads (full name), the columns of it the query
//! uses in any clause, resolved by the planner as the active role
//! ([`LakeSpaceSession::column_references`]). When they cannot be reported
//! (a view, a stage, or a refusal) the statement carries `references_error`
//! instead, and never a partial list. The same query then carries
//! `functions`, every function the plan calls in any clause or subquery by
//! its canonical name, or `functions_error` when they cannot all be told (a
//! table function in `FROM`, or a step the engine adds, such as an `ASOF
//! JOIN`'s).
//!
//! One result holds the analysis (JSON, `lakespace-analysis/1`): per
//! statement its byte span in `sql`, kind, effects (the backend's
//! `PlanEffects` fields), the objects it names as written and as resolved
//! in the session's current database and schema, its parameters and, with
//! `bind`, a query's output columns from the session's catalog and policies.
//! Nothing runs and nothing is read. Names resolve against the session as it
//! is: a `USE` earlier in the script is reported, not applied.
//!
//! A statement that does not pass validation or binding carries its error;
//! the others are still analysed. A parse error ends the script (the parser
//! cannot find the next statement) and is the analysis's `error`. A binding
//! refusal reads the same whether the object is missing or the role may not
//! use it (NSQL-VAL-008). The statement text is never echoed: the caller
//! slices its own text by span. The audit records the text's SHA-256 and the
//! statement count, never the text.

use std::collections::BTreeMap;

use lakespace_sql::analyze::{StatementAnalysis, analyze_parsed};
use lakespace_sql::ast::{
    AlterAction, Connective, CreateBody, Grant, Grantee, ObjectKind, Property, PropertyValue,
    Revoke, Statement, TaskBody,
};
use lakespace_sql::error::{ErrorCode, LakeSpaceError};
use lakespace_sql::features::Phase;
use lakespace_sql::parser::{LakeSpaceParser, SpannedStatement};
use lakespace_sql::plan::references::TableColumns;
use lakespace_sql::plan::types::type_name;
use lakespace_sql::plan::{LakeSpaceSession, Parameters};
use lakespace_sql::validate::{ValidationContext, validate};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use tonic::Status;

/// The action's type.
pub const ANALYZE_STATEMENTS: &str = "AnalyzeStatements";
/// The request body's format.
pub const REQUEST_FORMAT: &str = "lakespace-analyze-request/1";
/// The result's format.
pub const FORMAT: &str = "lakespace-analysis/1";

/// The largest script analysed, in bytes.
const MAX_SQL_BYTES: usize = 1 << 20;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    format: String,
    sql: String,
    #[serde(default)]
    bind: bool,
    #[serde(default)]
    references: bool,
    #[serde(default)]
    parameters: RequestParameters,
}

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct RequestParameters {
    /// Names for `IDENTIFIER(:name)`, used when binding.
    #[serde(default)]
    names: BTreeMap<String, String>,
}

/// What the audit records of one analysis.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AnalysisDigest {
    /// SHA-256 of the script, hex.
    pub sha256: String,
    pub statements: usize,
}

/// Analyses the request `body` in `lakespace`; the JSON result and what the audit
/// records. A malformed request is `INVALID_ARGUMENT`; SQL errors are part
/// of the result.
pub async fn analyze_request(
    lakespace: &LakeSpaceSession,
    body: &[u8],
) -> Result<(Value, AnalysisDigest), Status> {
    let request: Request = serde_json::from_slice(body).map_err(|_| {
        Status::invalid_argument(format!("the body is not a {REQUEST_FORMAT} request"))
    })?;
    if request.format != REQUEST_FORMAT {
        return Err(Status::invalid_argument(format!(
            "the request format is not {REQUEST_FORMAT}"
        )));
    }
    if request.sql.len() > MAX_SQL_BYTES {
        return Err(Status::invalid_argument(format!(
            "the script is longer than {MAX_SQL_BYTES} bytes"
        )));
    }
    if request.references && !request.bind {
        return Err(Status::invalid_argument(
            "references are reported only with bind",
        ));
    }
    let sha256 = hex(&Sha256::digest(request.sql.as_bytes()));
    let (database, schema) = lakespace.current();
    let mut out = Map::new();
    out.insert("format".into(), FORMAT.into());
    out.insert("database".into(), database.clone().into());
    out.insert("schema".into(), schema.clone().into());
    let spanned = match LakeSpaceParser::new().parse_with_spans(&request.sql) {
        Ok(s) => s,
        Err(e) => {
            out.insert("statements".into(), json!([]));
            let mut error = error_json(&e);
            error["worksheet_command"] = LakeSpaceParser::new()
                .worksheet_command(&request.sql, e.position.as_ref())
                .into();
            out.insert("error".into(), error);
            return Ok((
                Value::Object(out),
                AnalysisDigest {
                    sha256,
                    statements: 0,
                },
            ));
        }
    };
    let mut params = Parameters::default();
    for (name, value) in &request.parameters.names {
        params = params.with_name(name, value);
    }
    let mut statements = Vec::with_capacity(spanned.len());
    for s in &spanned {
        let bind = match (request.bind, request.references) {
            (false, _) => Bind::No,
            (true, false) => Bind::Columns,
            (true, true) => Bind::References,
        };
        statements.push(statement_json(lakespace, s, &database, &schema, bind, &params).await);
    }
    out.insert("statements".into(), Value::Array(statements));
    Ok((
        Value::Object(out),
        AnalysisDigest {
            sha256,
            statements: spanned.len(),
        },
    ))
}

pub const AUTOPILOT_STRUCTURE: &str = "AnalyzeAutopilotQuery";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AutopilotRequest {
    format: String,
    sql: String,
    #[serde(default)]
    mapping: BTreeMap<String, String>,
    sandbox: Option<String>,
}

pub async fn autopilot_request(
    session: &LakeSpaceSession,
    body: &[u8],
) -> Result<(Value, AnalysisDigest), Status> {
    if body.len() > MAX_SQL_BYTES {
        return Err(Status::invalid_argument(
            "Autopilot analysis request too large",
        ));
    }
    let r: AutopilotRequest = serde_json::from_slice(body)
        .map_err(|_| Status::invalid_argument("invalid Autopilot request"))?;
    if r.format != "lakespace-autopilot-request/1"
        || r.mapping.len() > 1024
        || r.sandbox.is_some() == r.mapping.is_empty()
    {
        return Err(Status::invalid_argument(
            "invalid Autopilot mapping or format",
        ));
    }
    let parsed = LakeSpaceParser::new()
        .parse(&r.sql)
        .map_err(|_| Status::invalid_argument("one query required"))?;
    let [stmt] = parsed.as_slice() else {
        return Err(Status::invalid_argument("one query required"));
    };
    let Statement::Query(query) = &stmt.statement else {
        return Err(Status::invalid_argument("one query required"));
    };
    let (db, schema) = session.current();
    let a = analyze_parsed(stmt, &db, &schema);
    if !a.read_only()
        || a.carries_secret
        || !stmt.stage_reads.is_empty()
        || !stmt.type_refs.is_empty()
        || a.parameters.positional != 0
        || !a.parameters.named.is_empty()
    {
        return Err(Status::invalid_argument("unsupported Autopilot query"));
    }
    session
        .check_sandbox_statement(stmt)
        .map_err(|_| Status::permission_denied("Autopilot scope refused"))?;
    validate(
        stmt,
        &ValidationContext {
            release: Phase::V1,
            in_transaction: session.in_transaction(),
        },
    )
    .map_err(|_| Status::invalid_argument("unsupported Autopilot query"))?;
    let (output, _) = session
        .describe(stmt, &Parameters::default())
        .await
        .map_err(|_| {
            Status::permission_denied("Autopilot query cannot be bound as the active role")
        })?;
    let columns: Vec<_> = output.fields().iter().map(|f| f.name().clone()).collect();
    let result = lakespace_sql::autopilot::structure(
        query,
        &db,
        &schema,
        &columns,
        &r.mapping,
        r.sandbox.as_deref(),
    )
    .map_err(Status::invalid_argument)?;
    Ok((
        json!({"format":"lakespace-autopilot/1","family":result.family,"canonical":result.canonical,"tables":result.tables,"enrolled":result.enrolled,
       "order":result.order,"columns":columns,"aggregate":result.grouped_aggregate,"replay":result.replay}),
        AnalysisDigest {
            sha256: hex(&Sha256::digest(r.sql.as_bytes())),
            statements: 1,
        },
    ))
}

pub const VERIFY_SEMANTIC: &str = "VerifySemanticQuery";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct VerificationRequest {
    format: String,
    expected: String,
    supplied: String,
}

pub async fn verify_request(
    session: &LakeSpaceSession,
    body: &[u8],
) -> Result<(Value, AnalysisDigest), Status> {
    if body.len() > MAX_SQL_BYTES {
        return Err(Status::invalid_argument(
            "semantic verification request too large",
        ));
    }
    let request: VerificationRequest = serde_json::from_slice(body)
        .map_err(|_| Status::invalid_argument("invalid semantic verification request"))?;
    if request.format != "lakespace-verify-semantic/1" {
        return Err(Status::invalid_argument(
            "unknown semantic verification format",
        ));
    }
    let equivalent = session
        .verify_semantic_query(&request.expected, &request.supplied)
        .await
        .map_err(|_| {
            Status::failed_precondition("semantic queries cannot be verified under the active role")
        })?;
    Ok((
        json!({"format":"lakespace-semantic-verification/1","equivalent":equivalent}),
        AnalysisDigest {
            sha256: hex(&Sha256::digest(body)),
            statements: 2,
        },
    ))
}

fn worksheet_refusal(a: &StatementAnalysis) -> Option<&'static str> {
    use lakespace_sql::analyze::Access;
    use lakespace_sql::ast::ObjectKind;
    if let Some(command) = a.worksheet_app_call {
        return Some(command);
    }
    for object in &a.objects {
        let Some(name) = object.name.last() else {
            continue;
        };
        if object.kind == Some(ObjectKind::Role)
            && name.eq_ignore_ascii_case("accountadmin")
            && (matches!(object.access, Access::Drop | Access::Alter | Access::Create)
                || (a.kind == "revoke" && object.access == Access::Grant))
        {
            return Some("ACCOUNTADMIN is a protected role");
        }
        if object.kind == Some(ObjectKind::User)
            && object.access == Access::Drop
            && name.eq_ignore_ascii_case("root")
        {
            return Some("root is a protected user");
        }
    }
    None
}

/// The `AnalyzeExpressions` action (R11): semantic model expressions, each
/// parsed on its own by the engine's grammar (`lakespace_sql::expression`).
///
/// Request (`lakespace-expressions-request/1`):
/// `{"format": ..., "expressions": ["SUM(amount)", ...]}`, at most
/// [`MAX_EXPRESSIONS`] of at most [`MAX_EXPRESSION_BYTES`] bytes each.
///
/// Result (`lakespace-expressions/1`), one entry per expression in order:
/// its column references with byte spans, its outermost aggregates and
/// whether it is one aggregate; or `refused` (`comment`, `subquery`,
/// `variable`, `window`); or a syntax `error`. Nothing is read: the analysis
/// is the same under any role. The text is never echoed except as the
/// engine prints an aggregate and its terms; the audit records the body's
/// SHA-256 and the number of expressions.
pub const ANALYZE_EXPRESSIONS: &str = "AnalyzeExpressions";
pub const EXPRESSIONS_REQUEST_FORMAT: &str = "lakespace-expressions-request/1";
pub const EXPRESSIONS_FORMAT: &str = "lakespace-expressions/1";
pub const MAX_EXPRESSIONS: usize = 512;
pub const MAX_EXPRESSION_BYTES: usize = 16_000;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ExpressionsRequest {
    format: String,
    expressions: Vec<String>,
}

pub fn expressions_request(body: &[u8]) -> Result<(Value, AnalysisDigest), Status> {
    if body.len() > MAX_SQL_BYTES {
        return Err(Status::invalid_argument(
            "the expressions request is too large",
        ));
    }
    let r: ExpressionsRequest = serde_json::from_slice(body).map_err(|_| {
        Status::invalid_argument(format!(
            "the body is not a {EXPRESSIONS_REQUEST_FORMAT} request"
        ))
    })?;
    if r.format != EXPRESSIONS_REQUEST_FORMAT {
        return Err(Status::invalid_argument(format!(
            "the request format is not {EXPRESSIONS_REQUEST_FORMAT}"
        )));
    }
    if r.expressions.len() > MAX_EXPRESSIONS
        || r.expressions.iter().any(|e| e.len() > MAX_EXPRESSION_BYTES)
    {
        return Err(Status::invalid_argument(format!(
            "at most {MAX_EXPRESSIONS} expressions of at most {MAX_EXPRESSION_BYTES} bytes"
        )));
    }
    let expressions: Vec<Value> = r
        .expressions
        .iter()
        .map(String::as_str)
        .map(expression_json)
        .collect();
    Ok((
        json!({"format": EXPRESSIONS_FORMAT, "dialect": lakespace_sql::expression::DIALECT, "expressions": expressions}),
        AnalysisDigest {
            sha256: hex(&Sha256::digest(body)),
            statements: r.expressions.len(),
        },
    ))
}

pub const ANALYZE_JOINS: &str = "AnalyzeJoins";
pub const JOINS_REQUEST_FORMAT: &str = "lakespace-joins-request/1";
pub const JOINS_FORMAT: &str = "lakespace-joins/1";
pub const MAX_JOIN_STATEMENTS: usize = 512;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct JoinsRequest {
    format: String,
    statements: Vec<JoinStatement>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct JoinStatement {
    sql: String,
    database: Option<String>,
}

/// The column equalities between named tables in each statement
/// (`lakespace_sql::joins`). Syntax only: nothing is bound or read.
pub fn joins_request(body: &[u8]) -> Result<(Value, AnalysisDigest), Status> {
    if body.len() > MAX_SQL_BYTES {
        return Err(Status::invalid_argument("the joins request is too large"));
    }
    let r: JoinsRequest = serde_json::from_slice(body).map_err(|_| {
        Status::invalid_argument(format!("the body is not a {JOINS_REQUEST_FORMAT} request"))
    })?;
    if r.format != JOINS_REQUEST_FORMAT {
        return Err(Status::invalid_argument(format!(
            "the request format is not {JOINS_REQUEST_FORMAT}"
        )));
    }
    if r.statements.len() > MAX_JOIN_STATEMENTS {
        return Err(Status::invalid_argument(format!(
            "at most {MAX_JOIN_STATEMENTS} statements"
        )));
    }
    let statements: Vec<Value> = r.statements.iter().map(joins_json).collect();
    Ok((
        json!({"format": JOINS_FORMAT, "dialect": lakespace_sql::expression::DIALECT, "statements": statements}),
        AnalysisDigest {
            sha256: hex(&Sha256::digest(body)),
            statements: r.statements.len(),
        },
    ))
}

fn joins_json(s: &JoinStatement) -> Value {
    match lakespace_sql::joins::join_pairs(&s.sql, s.database.as_deref()) {
        Err(e) => json!({"error": error_json(&e)}),
        Ok(pairs) => json!({
            "pairs": pairs.iter().map(|p| json!({
                "left_table": p.left_table,
                "left_column": p.left_column,
                "right_table": p.right_table,
                "right_column": p.right_column,
            })).collect::<Vec<_>>(),
        }),
    }
}

fn references_json(tables: &[TableColumns]) -> Value {
    Value::Array(
        tables
            .iter()
            .map(|t| json!({"table": t.table, "columns": t.columns}))
            .collect(),
    )
}

/// The `AnalyzeAuditText` action (R11): each statement's literal-free text
/// for the audit display ([`lakespace_sql::audit_text::literal_free`]), so
/// an administrator reads stored audit text without the app's grammar and
/// without the author's session. Syntax only: nothing is bound or read.
///
/// Request (`lakespace-audit-text-request/1`): `{"format": ...,
/// "statements": ["...", ...]}`, at most [`MAX_AUDIT_TEXTS`]. Result
/// (`lakespace-audit-text/1`): `{"format": ..., "statements": [text or
/// null, ...]}` in order; `null` is "Statement hidden". The audit records
/// the body's SHA-256 and the number of statements, never the text.
pub const ANALYZE_AUDIT_TEXT: &str = "AnalyzeAuditText";
pub const AUDIT_TEXT_REQUEST_FORMAT: &str = "lakespace-audit-text-request/1";
pub const AUDIT_TEXT_FORMAT: &str = "lakespace-audit-text/1";
pub const MAX_AUDIT_TEXTS: usize = 512;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AuditTextRequest {
    format: String,
    statements: Vec<String>,
}

pub fn audit_text_request(body: &[u8]) -> Result<(Value, AnalysisDigest), Status> {
    if body.len() > MAX_SQL_BYTES * 4 {
        return Err(Status::invalid_argument(
            "the audit text request is too large",
        ));
    }
    let r: AuditTextRequest = serde_json::from_slice(body).map_err(|_| {
        Status::invalid_argument(format!(
            "the body is not a {AUDIT_TEXT_REQUEST_FORMAT} request"
        ))
    })?;
    if r.format != AUDIT_TEXT_REQUEST_FORMAT {
        return Err(Status::invalid_argument(format!(
            "the request format is not {AUDIT_TEXT_REQUEST_FORMAT}"
        )));
    }
    if r.statements.len() > MAX_AUDIT_TEXTS {
        return Err(Status::invalid_argument(format!(
            "at most {MAX_AUDIT_TEXTS} statements"
        )));
    }
    let texts: Vec<Value> = r
        .statements
        .iter()
        .map(|sql| lakespace_sql::audit_text::literal_free(sql).into())
        .collect();
    Ok((
        json!({"format": AUDIT_TEXT_FORMAT, "statements": texts}),
        AnalysisDigest {
            sha256: hex(&Sha256::digest(body)),
            statements: r.statements.len(),
        },
    ))
}

fn expression_json(sql: &str) -> Value {
    match lakespace_sql::expression::analyze_expression(sql) {
        Err(e) => json!({"error": error_json(&e)}),
        Ok(Err(refusal)) => json!({"refused": refusal.as_str()}),
        Ok(Ok(a)) => json!({
            "columns": a.columns.iter().map(|c| json!({
                "parts": c.parts,
                "quoted": c.quoted,
                "start": c.bytes.start,
                "end": c.bytes.end,
            })).collect::<Vec<_>>(),
            "aggregates": a.aggregates.iter().map(|g| json!({
                "function": g.function,
                "distinct": g.distinct,
                "text": g.text,
                "columns": g.columns,
                "terms": g.terms,
            })).collect::<Vec<_>>(),
            "whole": a.whole,
        }),
    }
}

/// How much of a query [`statement_json`] binds.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Bind {
    No,
    /// Its output columns.
    Columns,
    /// Its output columns and the columns of each table it uses.
    References,
}

async fn statement_json(
    lakespace: &LakeSpaceSession,
    s: &SpannedStatement,
    database: &str,
    schema: &str,
    bind: Bind,
    params: &Parameters,
) -> Value {
    let stmt = &s.statement;
    let a = analyze_parsed(stmt, database, schema);
    let mut v = analysis_json(&a);
    if let Some(o) = v.as_object_mut() {
        if let Some(detail) = detail_json(&stmt.statement) {
            o.insert("detail".into(), detail);
        }
        o.insert("index".into(), stmt.index.into());
        let role = match &stmt.statement {
            Statement::Use(lakespace_sql::ast::Use::Role(name)) => Some(name.value.as_str()),
            _ => None,
        };
        o.insert("worksheet".into(), json!({
            "confirmation": a.effects.deletes_rows || a.effects.updates_rows ||
                a.effects.drops_objects || a.effects.exports_data || a.effects.replaces_data,
            "stage_export": a.effects.exports_data,
            "affected_rows": matches!(stmt.statement, Statement::Dml(_) | Statement::InsertByName { .. }),
            "switch_role": role,
                "refusal": worksheet_refusal(&a),
        }));
        o.insert(
            "span".into(),
            json!({
                "start": s.bytes.start,
                "end": s.bytes.end,
                "line": stmt.position.line,
                "column": stmt.position.column,
            }),
        );
        let checked = lakespace.check_sandbox_statement(stmt).and_then(|()| {
            validate(
                stmt,
                &ValidationContext {
                    release: Phase::V1,
                    in_transaction: lakespace.in_transaction(),
                },
            )
        });
        let error = match checked {
            Err(e) => Some(e.with_statement_index(stmt.index)),
            Ok(()) if bind != Bind::No && matches!(stmt.statement, Statement::Query(_)) => {
                match lakespace.describe(stmt, params).await {
                    Ok((output, _)) => {
                        let columns: Vec<Value> = output
                            .fields()
                            .iter()
                            .map(|f| {
                                json!({
                                    "name": f.name(),
                                    "type": type_name(f),
                                    "nullable": f.is_nullable(),
                                })
                            })
                            .collect();
                        o.insert("columns".into(), Value::Array(columns));
                        if bind == Bind::References {
                            match lakespace.query_uses(stmt, params).await {
                                Ok(uses) => {
                                    o.insert("references".into(), references_json(&uses.tables));
                                    match uses.functions {
                                        Ok(names) => {
                                            o.insert("functions".into(), json!(names));
                                        }
                                        Err(e) => {
                                            let e = e.with_statement_index(stmt.index);
                                            o.insert("functions_error".into(), error_json(&e));
                                        }
                                    }
                                }
                                Err(e) => {
                                    let e = bind_error(e, stmt.position)
                                        .with_statement_index(stmt.index);
                                    o.insert("references_error".into(), error_json(&e));
                                }
                            }
                        }
                        None
                    }
                    Err(e) => Some(bind_error(e, stmt.position).with_statement_index(stmt.index)),
                }
            }
            Ok(()) => None,
        };
        if let Some(e) = error {
            o.insert("error".into(), error_json(&e));
        }
    }
    v
}

/// The definition of a statement the app still applies itself on LakeSpace
/// (W5 R11): user DDL, applied through the app's user store, and task
/// definitions, which the app scheduler keeps when the body is Python or the
/// graph is mixed. Nothing here is bound.
pub fn detail_json(stmt: &Statement) -> Option<Value> {
    match stmt {
        // Role statements the gateway applies to the policy store, so the
        // app can tell whose roles change: the role as the store names it
        // and, for a grant or revoke, the grantee.
        Statement::Create(c) if matches!(c.body, CreateBody::Role { .. }) => Some(role_json(
            "create",
            &defined_role(&c.name),
            None,
            json!({"if_not_exists": c.if_not_exists}),
        )),
        Statement::Drop(d) if d.kind == ObjectKind::Role => Some(role_json(
            "drop",
            &defined_role(&d.name),
            None,
            json!({"if_exists": d.if_exists}),
        )),
        Statement::Grant(Grant::Role { role, to }) => {
            Some(role_json("grant", &folded_role(role), Some(to), json!({})))
        }
        Statement::Revoke(Revoke::Role { role, from }) => Some(role_json(
            "revoke",
            &folded_role(role),
            Some(from),
            json!({}),
        )),
        Statement::Create(c) => match &c.body {
            CreateBody::User { properties } => Some(json!({"user": {
                "action": "create",
                "name": c.name.to_string(),
                "or_replace": c.or_replace,
                "if_not_exists": c.if_not_exists,
                "properties": properties_json(properties),
            }})),
            CreateBody::Task(t) => {
                let (language, body) = match &t.body {
                    TaskBody::Statement(s) => ("sql", vec![s.to_string()]),
                    TaskBody::Block(list) => ("sql", list.iter().map(|s| s.to_string()).collect()),
                    TaskBody::Code(code) => ("python", vec![code.clone()]),
                };
                let when = t.when.as_ref().map(|(first, rest)| {
                    json!({
                        "streams": std::iter::once(first)
                            .chain(rest.iter().map(|(_, s)| s))
                            .map(|s| s.to_string())
                            .collect::<Vec<_>>(),
                        "connectives": rest.iter().map(|(c, _)| match c {
                            Connective::And => "and",
                            Connective::Or => "or",
                        }).collect::<Vec<_>>(),
                    })
                });
                Some(json!({"task": {
                    "name": c.name.to_string(),
                    "or_replace": c.or_replace,
                    "if_not_exists": c.if_not_exists,
                    "after": t.after.iter().map(|a| a.to_string()).collect::<Vec<_>>(),
                    "when": when,
                    "properties": properties_json(&t.properties),
                    "language": language,
                    "body": body,
                }}))
            }
            // The app trains the model after `AuthorizeCreateModel`; the
            // query runs as the caller when it reads the training data.
            CreateBody::Model { properties, query } => Some(json!({"model": {
                "name": c.name.to_string(),
                "or_replace": c.or_replace,
                "if_not_exists": c.if_not_exists,
                "properties": properties_json(properties),
                "query": query.to_string(),
            }})),
            _ => None,
        },
        Statement::Alter(a) if a.kind == ObjectKind::User => {
            let (action, properties, unset) = match &a.action {
                AlterAction::Set(p) => ("set", properties_json(p), Vec::new()),
                AlterAction::Unset(keys) => ("unset", Map::new(), keys.clone()),
                AlterAction::ResetPassword => ("reset_password", Map::new(), Vec::new()),
                AlterAction::RenameTo(_) => ("rename", Map::new(), Vec::new()),
                _ => ("other", Map::new(), Vec::new()),
            };
            Some(json!({"user": {
                "action": action,
                "name": a.name.to_string(),
                "if_exists": a.if_exists,
                "properties": properties,
                "unset": unset,
                "rename_to": match &a.action {
                    AlterAction::RenameTo(n) => Some(n.to_string()),
                    _ => None,
                },
            }}))
        }
        Statement::Alter(a) if a.kind == ObjectKind::Task => {
            fn names<T: ToString>(list: &[T]) -> Vec<String> {
                list.iter().map(ToString::to_string).collect()
            }
            let (action, properties, unset, after, resume_after) = match &a.action {
                AlterAction::Resume => ("resume", Map::new(), vec![], vec![], None),
                AlterAction::ResumeAfter(at) => {
                    ("resume", Map::new(), vec![], vec![], Some(at.clone()))
                }
                AlterAction::Suspend => ("suspend", Map::new(), vec![], vec![], None),
                AlterAction::Set(p) => ("set", properties_json(p), vec![], vec![], None),
                AlterAction::Unset(keys) => ("unset", Map::new(), keys.clone(), vec![], None),
                AlterAction::AddAfter(list) => ("add_after", Map::new(), vec![], names(list), None),
                AlterAction::RemoveAfter(list) => {
                    ("remove_after", Map::new(), vec![], names(list), None)
                }
                _ => ("other", Map::new(), vec![], vec![], None),
            };
            Some(json!({"task_alter": {
                "action": action,
                "name": a.name.to_string(),
                "if_exists": a.if_exists,
                "properties": properties,
                "unset": unset,
                "after": after,
                "resume_after": resume_after,
            }}))
        }
        Statement::Drop(d) if d.kind == ObjectKind::User => Some(json!({"user": {
            "action": "drop",
            "name": d.name.to_string(),
            "if_exists": d.if_exists,
        }})),
        // The app answers system procedures as the caller (ddl.md §12): a
        // create asks `AuthorizeCreateSemanticView` before it stores a view.
        Statement::Call(c) => Some(json!({"procedure": {
            "name": c.procedure.sql_name(),
            "arguments": c.arguments.iter().map(|a| match a {
                lakespace_sql::ast::CallArgument::String(s) => json!(s),
                lakespace_sql::ast::CallArgument::Boolean(b) => json!(b),
            }).collect::<Vec<_>>(),
        }})),
        _ => None,
    }
}

/// `{"role": {"action", "role", "grantee_kind", "grantee", "if_exists",
/// "if_not_exists"}}`: `grantee_kind` is `user` or `role` for a grant or
/// revoke and null otherwise.
fn role_json(action: &str, role: &str, grantee: Option<&Grantee>, flags: Value) -> Value {
    let (kind, name) = match grantee {
        Some(Grantee::User(u)) => (Some("user"), Some(folded_role(u))),
        Some(Grantee::Role(r)) => (Some("role"), Some(folded_role(r))),
        None => (None, None),
    };
    json!({"role": {
        "action": action,
        "role": role,
        "grantee_kind": kind,
        "grantee": name,
        "if_exists": flags.get("if_exists").cloned().unwrap_or(Value::Bool(false)),
        "if_not_exists": flags.get("if_not_exists").cloned().unwrap_or(Value::Bool(false)),
    }})
}

/// A name in `GRANT ROLE` and `REVOKE ROLE` as the session folds it: lower
/// case unless quoted.
fn folded_role(id: &datafusion::sql::sqlparser::ast::Ident) -> String {
    if id.quote_style.is_some() {
        id.value.clone()
    } else {
        id.value.to_lowercase()
    }
}

/// The role `CREATE ROLE` and `DROP ROLE` name, as the store keeps it: lower
/// case, quoted or not. A name of more parts is refused when it runs.
fn defined_role(name: &datafusion::sql::sqlparser::ast::ObjectName) -> String {
    match name.0.as_slice() {
        [part] => part
            .as_ident()
            .map_or_else(|| part.to_string(), |i| i.value.clone())
            .to_lowercase(),
        _ => name.to_string().to_lowercase(),
    }
}

/// Properties by key: booleans, strings and lists as JSON, a schedule as
/// `{"every": "5 MINUTES"}` or `{"cron": ..., "timezone": ...}`, anything
/// else as written.
fn properties_json(properties: &[Property]) -> Map<String, Value> {
    properties
        .iter()
        .map(|p| (p.key.clone(), property_value_json(&p.value)))
        .collect()
}

fn property_value_json(value: &PropertyValue) -> Value {
    match value {
        PropertyValue::Boolean(b) => Value::Bool(*b),
        PropertyValue::String(s) => Value::String(s.clone()),
        PropertyValue::Null => Value::Null,
        PropertyValue::List(items) => Value::Array(items.iter().map(property_value_json).collect()),
        PropertyValue::Nested(properties) => Value::Object(properties_json(properties)),
        PropertyValue::Every(d) => json!({"every": d.to_string()}),
        PropertyValue::Cron {
            expression,
            timezone,
        } => json!({"cron": expression, "timezone": timezone}),
        other => Value::String(other.to_string()),
    }
}

/// The statement's analysis as JSON, without its index and span.
pub fn analysis_json(a: &StatementAnalysis) -> Value {
    let effects: Map<String, Value> = a
        .effects
        .fields()
        .iter()
        .map(|(name, on)| ((*name).to_owned(), Value::Bool(*on)))
        .collect();
    let objects: Vec<Value> = a
        .objects
        .iter()
        .map(|o| {
            json!({
                "kind": o.kind_name(),
                "written": o.written,
                "name": o.name,
                "access": o.access.as_str(),
            })
        })
        .collect();
    json!({
        "kind": a.kind,
        "effects": effects,
        "read_only": a.read_only(),
        "transaction_control": a.transaction_control,
        "session_state": a.session_state,
        "allowed_in_transaction": a.allowed_in_transaction,
        "carries_secret": a.carries_secret,
        "objects": objects,
        "target": a.target,
        "parameters": {
            "positional": a.parameters.positional,
            "named": a.parameters.named,
        },
    })
}

/// A binding refusal that does not tell a missing object from one the role
/// may not use (NSQL-VAL-008): both read as not found, at the statement.
fn bind_error(e: LakeSpaceError, at: lakespace_sql::Position) -> LakeSpaceError {
    if matches!(
        e.code,
        ErrorCode::PermissionDenied | ErrorCode::ObjectNotFound
    ) {
        return LakeSpaceError::new(
            ErrorCode::ObjectNotFound,
            "an object the statement names does not exist or the active role may not use it",
        )
        .at(at);
    }
    e.at_if_unset(Some(at))
}

fn error_json(e: &LakeSpaceError) -> Value {
    let mut v = json!({
        "code": e.code.as_str(),
        "sqlstate": e.sqlstate(),
        "message": e.message,
    });
    if let Some(o) = v.as_object_mut() {
        if let Some(p) = e.position {
            o.insert(
                "position".into(),
                json!({"line": p.line, "column": p.column}),
            );
        }
        if let Some(i) = e.statement_index {
            o.insert("statement_index".into(), i.into());
        }
        if let Some(h) = &e.hint {
            o.insert("hint".into(), h.clone().into());
        }
    }
    v
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod expression_tests {
    use super::*;

    fn request(expressions: &[&str]) -> Vec<u8> {
        serde_json::to_vec(
            &json!({"format": EXPRESSIONS_REQUEST_FORMAT, "expressions": expressions}),
        )
        .unwrap()
    }

    /// The golden file the Python client's tests read too.
    #[test]
    fn the_golden_expressions_analyse_as_recorded() {
        let golden: Value = serde_json::from_str(include_str!(
            "../tests/fixtures/lakespace-expressions-1.json"
        ))
        .unwrap();
        let expressions: Vec<&str> = golden["expressions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e.as_str().unwrap())
            .collect();
        let (v, digest) = expressions_request(&request(&expressions)).unwrap();
        assert_eq!(v, golden["result"], "{v:#}");
        assert_eq!(digest.statements, expressions.len());
        assert!(
            !v.to_string().contains("SELECT 1"),
            "a refusal echoes nothing"
        );
    }

    #[test]
    fn a_syntax_error_is_the_expressions_error() {
        let (v, _) = expressions_request(&request(&["a +", "b"])).unwrap();
        assert_eq!(
            v["expressions"][0]["error"]["code"],
            "LAKESPACE_SYNTAX_ERROR"
        );
        assert_eq!(v["expressions"][1]["columns"][0]["parts"], json!(["b"]));
    }

    #[test]
    fn malformed_and_oversized_requests_are_refused() {
        assert!(expressions_request(b"{}").is_err());
        let wrong = serde_json::to_vec(&json!({"format": "x", "expressions": []})).unwrap();
        assert!(expressions_request(&wrong).is_err());
        let long = "a".repeat(MAX_EXPRESSION_BYTES + 1);
        assert!(expressions_request(&request(&[long.as_str()])).is_err());
        let many = vec!["a"; MAX_EXPRESSIONS + 1];
        assert!(expressions_request(&request(&many)).is_err());
    }
}

#[cfg(test)]
mod detail_tests {
    use super::*;

    fn detail(sql: &str) -> Value {
        let parsed = LakeSpaceParser::new().parse(sql).unwrap();
        detail_json(&parsed[0].statement).unwrap_or(Value::Null)
    }

    #[test]
    fn user_ddl_carries_its_action_name_and_properties() {
        let created = detail(
            "CREATE USER IF NOT EXISTS alice DEFAULT_ROLE = analyst MUST_CHANGE_PASSWORD = TRUE",
        );
        assert_eq!(created["user"]["action"], "create");
        assert_eq!(created["user"]["name"], "alice");
        assert_eq!(created["user"]["if_not_exists"], true);
        assert_eq!(created["user"]["properties"]["MUST_CHANGE_PASSWORD"], true);
        assert_eq!(created["user"]["properties"]["DEFAULT_ROLE"], "analyst");

        let altered = detail("ALTER USER alice SET MUST_CHANGE_PASSWORD = FALSE");
        assert_eq!(altered["user"]["action"], "set");
        assert_eq!(altered["user"]["properties"]["MUST_CHANGE_PASSWORD"], false);
        assert_eq!(
            detail("ALTER USER alice RESET PASSWORD")["user"]["action"],
            "reset_password"
        );
        let dropped = detail("DROP USER IF EXISTS alice");
        assert_eq!(dropped["user"]["action"], "drop");
        assert_eq!(dropped["user"]["if_exists"], true);
    }

    #[test]
    fn role_statements_carry_the_role_and_grantee() {
        let created = detail("CREATE ROLE IF NOT EXISTS QA_Viewer COMMENT = 'x'");
        assert_eq!(
            created,
            json!({"role": {"action": "create", "role": "qa_viewer", "grantee_kind": null,
                "grantee": null, "if_exists": false, "if_not_exists": true}})
        );
        let dropped = detail("DROP ROLE IF EXISTS \"QA_Viewer\"");
        assert_eq!(dropped["role"]["action"], "drop");
        assert_eq!(dropped["role"]["role"], "qa_viewer");
        assert_eq!(dropped["role"]["if_exists"], true);
        let granted = detail("GRANT ROLE Analyst TO USER Bo");
        assert_eq!(
            granted,
            json!({"role": {"action": "grant", "role": "analyst", "grantee_kind": "user",
                "grantee": "bo", "if_exists": false, "if_not_exists": false}})
        );
        let revoked = detail("REVOKE ROLE analyst FROM ROLE lead");
        assert_eq!(revoked["role"]["action"], "revoke");
        assert_eq!(revoked["role"]["grantee_kind"], "role");
        assert_eq!(revoked["role"]["grantee"], "lead");
        // Privilege grants are not role changes.
        assert!(detail("GRANT SELECT ON TABLE t TO ROLE analyst").is_null());
        assert!(detail("REVOKE SELECT ON TABLE t FROM ROLE analyst").is_null());
    }

    #[test]
    fn a_task_carries_its_language_body_and_graph() {
        let python = detail(
            "CREATE TASK etl.public.score AFTER etl.public.load LANGUAGE = PYTHON AS $$print(1)$$",
        );
        assert_eq!(python["task"]["language"], "python");
        assert_eq!(python["task"]["body"][0], "print(1)");
        assert_eq!(python["task"]["after"][0], "etl.public.load");

        let sql =
            detail("CREATE TASK t SCHEDULE = EVERY 5 MINUTES AS INSERT INTO a SELECT * FROM b");
        assert_eq!(sql["task"]["language"], "sql");
        assert!(
            sql["task"]["body"][0]
                .as_str()
                .unwrap()
                .contains("INSERT INTO a")
        );
        assert!(sql["task"]["when"].is_null());
        assert_eq!(sql["task"]["properties"]["SCHEDULE"]["every"], "5 MINUTES");
        let cron = detail(
            "CREATE TASK t SCHEDULE = CRON '0 2 * * *' TIMEZONE 'Asia/Jakarta' \
             LANGUAGE = PYTHON PACKAGES = ('pandas==2.2.3') AS $$print(1)$$",
        );
        let properties = &cron["task"]["properties"];
        assert_eq!(properties["SCHEDULE"]["cron"], "0 2 * * *");
        assert_eq!(properties["SCHEDULE"]["timezone"], "Asia/Jakarta");
        assert_eq!(properties["PACKAGES"][0], "pandas==2.2.3");
    }

    #[test]
    fn alter_task_carries_its_action() {
        assert_eq!(
            detail("ALTER TASK t RESUME")["task_alter"]["action"],
            "resume"
        );
        assert_eq!(
            detail("ALTER TASK t SUSPEND")["task_alter"]["action"],
            "suspend"
        );
        let set = detail("ALTER TASK IF EXISTS db.s.t SET OVERLAP = QUEUE");
        assert_eq!(set["task_alter"]["action"], "set");
        assert_eq!(set["task_alter"]["name"], "db.s.t");
        assert_eq!(set["task_alter"]["if_exists"], true);
        assert_eq!(set["task_alter"]["properties"]["OVERLAP"], "QUEUE");
        let added = detail("ALTER TASK t ADD AFTER a, b");
        assert_eq!(added["task_alter"]["action"], "add_after");
        assert_eq!(added["task_alter"]["after"][1], "b");
    }

    #[test]
    fn create_model_carries_its_properties_and_query() {
        let model = detail(
            "CREATE OR REPLACE MODEL demand TYPE = FORECAST TARGET = units \
             TIMESTAMP_COLUMN = day SERIES = (store) \
             OPTIONS = (HORIZON = 14 FEATURES = (price, promo) HYPERPARAMETERS = '{\"a\": 1}') \
             AS SELECT day, store, units FROM sales",
        );
        let m = &model["model"];
        assert_eq!(m["name"], "demand");
        assert_eq!(m["or_replace"], true);
        assert_eq!(m["properties"]["TYPE"], "FORECAST");
        assert_eq!(m["properties"]["TARGET"], "units");
        assert_eq!(m["properties"]["SERIES"][0], "store");
        assert_eq!(m["properties"]["OPTIONS"]["HORIZON"], "14");
        assert_eq!(m["properties"]["OPTIONS"]["FEATURES"][1], "promo");
        assert_eq!(m["properties"]["OPTIONS"]["HYPERPARAMETERS"], "{\"a\": 1}");
        assert_eq!(m["query"], "SELECT day, store, units FROM sales");
        let clustering = detail("CREATE MODEL segments TYPE = CLUSTERING AS SELECT * FROM c");
        assert_eq!(clustering["model"]["properties"]["TYPE"], "CLUSTERING");
    }

    #[test]
    fn a_system_procedure_carries_its_name_and_arguments() {
        let create = detail(
            "CALL system$create_semantic_view_from_ossie_yaml('sales.public', \
             $$version: \"0.1.1\"$$, TRUE)",
        );
        let p = &create["procedure"];
        assert_eq!(p["name"], "SYSTEM$CREATE_SEMANTIC_VIEW_FROM_OSSIE_YAML");
        assert_eq!(p["arguments"][0], "sales.public");
        assert_eq!(p["arguments"][1], "version: \"0.1.1\"");
        assert_eq!(p["arguments"][2], true);
        let read = detail("CALL SYSTEM$READ_OSSIE_YAML_FROM_SEMANTIC_VIEW('sales.public.orders')");
        assert_eq!(read["procedure"]["arguments"][0], "sales.public.orders");
    }

    #[test]
    fn other_statements_have_no_detail() {
        assert!(detail("SELECT 1").is_null());
        assert!(detail("DROP TABLE t").is_null());
    }
}

#[cfg(test)]
mod reference_tests {
    use std::sync::Arc;

    use arrow::array::{ArrayRef, Int32Array, RecordBatch, StringArray};
    use arrow::datatypes::{DataType, Field, Schema};
    use datafusion::common::{ScalarValue, TableReference};
    use datafusion::datasource::MemTable;
    use datafusion::prelude::{col, lit};
    use lakespace_sql::plan::policy::{PolicyProvider, TablePolicy};

    use super::*;

    /// analyst reads `emp` under a row filter on `dept` and a mask on `salary`.
    #[derive(Debug)]
    struct Rules;

    impl PolicyProvider for Rules {
        fn table_policy(
            &self,
            _table: &TableReference,
            role: &str,
        ) -> lakespace_sql::error::Result<TablePolicy> {
            Ok(match role {
                "analyst" => TablePolicy {
                    row_filter: Some(col("dept").eq(lit("eng"))),
                    column_masks: vec![("salary".into(), lit(ScalarValue::Int32(None)))],
                    bound: vec![],
                },
                _ => TablePolicy::default(),
            })
        }
        fn may_activate(&self, _user: &str, role: &str) -> lakespace_sql::error::Result<bool> {
            Ok(role == "analyst")
        }
        fn revision(&self) -> lakespace_sql::error::Result<String> {
            Ok("r1".into())
        }
    }

    fn session(role: Option<&str>) -> LakeSpaceSession {
        let mut s = LakeSpaceSession::new();
        let schema = Arc::new(Schema::new(vec![
            Field::new("dept", DataType::Utf8, false),
            Field::new("name", DataType::Utf8, false),
            Field::new("salary", DataType::Int32, false),
        ]));
        let columns: Vec<ArrayRef> = vec![
            Arc::new(StringArray::from(vec!["eng", "ops"])),
            Arc::new(StringArray::from(vec!["ana", "bo"])),
            Arc::new(Int32Array::from(vec![300, 100])),
        ];
        let batch = RecordBatch::try_new(schema.clone(), columns).unwrap();
        let table = MemTable::try_new(schema, vec![vec![batch]]).unwrap();
        s.context().register_table("emp", Arc::new(table)).unwrap();
        s.set_policy_provider(Arc::new(Rules));
        if let Some(role) = role {
            s.set_role(role);
        }
        s
    }

    /// The first statement of `sql` analysed as `role` with references.
    fn analysed(
        role: Option<&'static str>,
        sql: &'static str,
        references: bool,
    ) -> Result<Value, Status> {
        std::thread::Builder::new()
            .stack_size(16 << 20)
            .spawn(move || {
                let runtime = tokio::runtime::Builder::new_current_thread()
                    .build()
                    .unwrap();
                let body = serde_json::to_vec(&json!({"format": REQUEST_FORMAT, "sql": sql,
                    "bind": true, "references": references}))
                .unwrap();
                runtime
                    .block_on(analyze_request(&session(role), &body))
                    .map(|(v, _)| v["statements"][0].clone())
            })
            .unwrap()
            .join()
            .unwrap()
    }

    fn columns(statement: &Value) -> Vec<String> {
        let references = statement["references"]
            .as_array()
            .unwrap_or_else(|| panic!("no references: {statement}"));
        assert_eq!(references.len(), 1, "{statement}");
        assert_eq!(references[0]["table"], "lakespace.public.emp");
        serde_json::from_value(references[0]["columns"].clone()).unwrap()
    }

    #[test]
    fn each_column_in_any_clause_is_resolved_to_its_table() {
        let s = analysed(
            Some("analyst"),
            "select e.name from emp e where e.salary > 100 order by e.name",
            true,
        )
        .unwrap();
        // The row filter's dept is the policy's, never the query's.
        assert_eq!(columns(&s), ["name", "salary"]);
        let s = analysed(Some("analyst"), "select * from emp", true).unwrap();
        assert_eq!(columns(&s), ["dept", "name", "salary"]);
        let s = analysed(
            Some("analyst"),
            "select name from emp a where exists (select 1 from emp b where b.dept = a.dept)",
            true,
        )
        .unwrap();
        let used = columns(&s);
        assert!(
            used.contains(&"name".into()) && used.contains(&"dept".into()),
            "{used:?}"
        );
    }

    fn functions(statement: &Value) -> Vec<String> {
        serde_json::from_value(statement["functions"].clone())
            .unwrap_or_else(|_| panic!("no functions: {statement}"))
    }

    #[test]
    fn every_function_the_plan_calls_is_reported_by_its_canonical_name() {
        let s = analysed(
            Some("analyst"),
            "select upper(name), count(*), row_number() over (order by name) from emp \
             where length(dept) > 1 and salary > (select max(salary) from emp where abs(salary) > 0) \
             group by name",
            true,
        )
        .unwrap();
        let called = functions(&s);
        for name in ["upper", "count", "row_number", "max", "abs"] {
            assert!(
                called.contains(&name.to_owned()),
                "{name} not in {called:?}"
            );
        }
        // length is an alias: the canonical name is reported.
        assert!(called.iter().any(|f| f.contains("length")), "{called:?}");
        // The row filter and the mask are the policy's, never the query's.
        let s = analysed(Some("analyst"), "select name from emp", true).unwrap();
        assert_eq!(functions(&s), Vec::<String>::new());
    }

    #[test]
    fn a_table_function_reports_no_functions() {
        let s = analysed(
            Some("analyst"),
            "select value from emp, lateral flatten(input => parse_json('[1]'))",
            true,
        )
        .unwrap();
        assert!(s.get("functions").is_none(), "{s}");
        assert!(
            s.get("functions_error").is_some()
                || s.get("references_error").is_some()
                || s.get("error").is_some(),
            "{s}"
        );
    }

    #[test]
    fn an_alias_never_stands_for_another_column() {
        let s = analysed(Some("analyst"), "select salary as name from emp", true).unwrap();
        assert_eq!(columns(&s), ["salary"]);
    }

    #[test]
    fn a_query_the_role_may_not_run_reports_no_references() {
        let s = analysed(None, "select name from emp", true).unwrap();
        assert!(s.get("error").is_some(), "{s}");
        assert!(s.get("references").is_none(), "{s}");
    }

    #[test]
    fn references_need_bind_and_are_asked_for() {
        let s = analysed(Some("analyst"), "select name from emp", false).unwrap();
        assert!(
            s.get("references").is_none() && s.get("columns").is_some(),
            "{s}"
        );
        let body = serde_json::to_vec(
            &json!({"format": REQUEST_FORMAT, "sql": "select 1", "references": true}),
        )
        .unwrap();
        let refused = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap()
            .block_on(analyze_request(&LakeSpaceSession::new(), &body))
            .unwrap_err();
        assert_eq!(refused.code(), tonic::Code::InvalidArgument);
    }

    #[test]
    fn audit_text_is_literal_free_or_hidden() {
        let body = |statements: Vec<&str>| {
            serde_json::to_vec(
                &json!({"format": AUDIT_TEXT_REQUEST_FORMAT, "statements": statements}),
            )
            .unwrap()
        };
        let (v, digest) = audit_text_request(&body(vec![
            "select name from emp where salary > 100",
            "create user u password = 'x'",
        ]))
        .unwrap();
        assert_eq!(
            v,
            json!({"format": AUDIT_TEXT_FORMAT,
                   "statements": ["select name from emp where salary > ?", null]})
        );
        assert_eq!(digest.statements, 2);
        assert!(audit_text_request(&body(vec!["select 1"; MAX_AUDIT_TEXTS + 1])).is_err());
        assert!(audit_text_request(br#"{"format":"x","statements":[]}"#).is_err());
    }
}
