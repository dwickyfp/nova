# 01 — The SQL Pipeline

> LakeSpace SQL is the LakeSpace dialect (ADR-002). The Rust LakeSpace engine parses, binds, plans and runs every statement; the app keeps only the guard, the confirmation check, redaction, audit and the few statements it owns.

Sources: `engine/crates/lakespace-sql` (the dialect's parser, analyzer and planner),
`engine/crates/lakespace-gateway` (the Flight SQL gateway that runs it),
`backend/app/sql_frontend/` (the app-to-engine boundary),
`backend/app/modules/query/` (`worksheet.py`, `native.py`, `service.py`).
See the [dialect decision](../architecture/native-engine/ADR-002-lakespace-sql-dialect.md),
the [grammar](../architecture/native-engine/grammar/README.md),
[statement analysis](../architecture/native-engine/STATEMENT_ANALYSIS.md) and
[the app-to-engine boundary](../arch-13-sql-frontend.md).

## Entry Points

| Entry point | Integration |
| --- | --- |
| Workspace / POST `/api/v1/query/execute` | `run_worksheet` on the caller's gateway session: the gateway analyses the whole script, then each statement runs on that session |
| Workspace / POST `/api/v1/query/explain` | The same worksheet path with `EXPLAIN` in front of one read-only query |
| MySQL proxy (port 4406) | Session handling, then `QueryService.execute` → `native.run_statement` on the caller's gateway session |
| ML training and batch prediction input | The query is analysed with binding on the caller's session and must be exactly one read (`MLEngineService._gateway_read`) |
| Assistant syntax validation and read-only checks | `EngineSession.analyze` on the caller's session (`modules/assistant/tools/policy.py`) |

The app has no SQL grammar of its own (W5 R11). A statement the engine refuses is
reported to the caller; nothing falls back to an app parser.

## Execution

```text
SQL Workspace                               MySQL proxy / QueryService
  │                                            │
  │                                            ├─ db.default.table placeholder normalised
  │                                            ├─ app SQL guard (sql_guard.guard_sql)
  │                                            └─ app ML syntax refused (native.is_ml_statement)
  ▼                                            ▼
caller's gateway session (identity assertion, exactly one active role)
  │
  ├─ AnalyzeStatements: parse, validate, bind, effects, objects, worksheet admission
  ├─ confirmation check (destructive effects) and stage-export check
  ├─ app-owned statements: CREATE/ALTER/DROP USER, app scheduler tasks,
  │  CREATE MODEL training, CALL SYSTEM$... procedures
  └─ everything else: executed by the gateway as the caller's active role
  │
  ▼
redacted QueryResult + audit (lakespace_meta.audit_log)
```

The worksheet runner (`modules/query/worksheet.py`) asks the gateway to analyse
the whole script before any statement runs. Each statement carries the gateway's
worksheet admission: `confirmation`, `stage_export`, `affected_rows`,
`switch_role` (a `USE ROLE`) and `refusal`. The refusal protects `ACCOUNTADMIN`
(no `DROP`, `ALTER`, `CREATE` or `REVOKE ... FROM` it) and the `root` user (no
`DROP`), and names statements only the app's own interfaces run. A refusal, a
syntax or binding error, or a missing confirmation stops the script before the
first statement runs. The statements then run in order on the same session and
stop at the first failure. A transaction still open at the end is rolled back.

`QueryService.execute` (the proxy, and services that call it) applies the app's
lexical guard first (`common/sql_guard.py`), then analyses the statement with
binding on the caller's session (`native.run_statement`). Its kind and effects
decide the destructive confirmation (`confirmation_policy`) and the stage-write
refusal, and fill the result and the audit. Scripts are split by the app's
lexical splitter (`split_sql_statements`); every part is analysed without binding
before the first runs, so one confirmation covers the script.

Plans declare reads, writes, deletes, updates, replaced data, schema changes,
security changes, dropped objects, exported data, metadata writes and external
I/O (`sql_frontend/analysis/effects.py`, the same field names and order as the
gateway's analysis). Confirmation is separate from the effects. Statements in a
script stop on failure; they are not one transaction unless the script uses
`BEGIN` ... `COMMIT`.

## Stages and Redaction

Stage references (`@stage[/path]`) are parsed, authorized and read by the gateway.
The gateway checks the role's privilege on the stage and then issues a storage key
for that one stage; the app never resolves a stage's storage location or
credentials for a query. See [stage queries](02-stage-queries.md).

The app still redacts every statement it stores or returns
(`redact_sql_credentials`), and a statement the analysis marks as
`carries_secret` (for example a connection's `SECRET`) is audited without its
text. The result and response safety layers fail closed when redaction cannot
complete.

## What the app still owns

From the analysis's `detail`, the app applies (`modules/query/native.py`):

- `CREATE`, `ALTER` and `DROP USER` through the user store, as the caller (`modules/auth/user_ddl.py`);
- tasks the app scheduler owns (a Python body, a graph after an app task, and `ALTER`, `DROP` or `EXECUTE TASK` of one) (`modules/task_orchestration/gateway_ddl.py`);
- `CREATE MODEL ... AS query`, trained by the app's ML engine after the gateway's `AuthorizeCreateModel` (`modules/ml_engine/gateway_models.py`);
- `CALL SYSTEM$...` semantic-view procedures (`modules/intelligence/ossie_procedures.py`).

The app's former ML syntax (`CREATE ML_MODEL`, `ML_PREDICT`, `ML_FORECAST`,
`ML_MATERIALIZE`) is not LakeSpace SQL. `QueryService.execute` refuses it before
analysis with `feature_unsupported` and a hint to `CREATE MODEL`,
`TABLE(PREDICT(...))` and `TABLE(FORECAST(...))` (`native.ML_SYNTAX_REFUSED`); the
worksheet's gateway admission refuses the function calls. Routine load statements
are refused with a hint to `COPY INTO` or a pipe (`native.ROUTINE_LOAD_RETIRED`).

See [stage syntax](02-stage-queries.md) and [guardrail invariants](09-guardrails-invariants.md).
