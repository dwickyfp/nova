# 07 — Query Execution API

> How LakeSpace SQL reaches the engine: `POST /api/v1/query/execute`, the multi-statement contract, `EXPLAIN`, history, and the two supported client surfaces.

Sources: `backend/app/modules/query/router.py`, `worksheet.py`, `service.py`, `native.py`, `repository.py`,
`backend/app/proxy/engine_login.py`, `backend/app/main.py`, `backend/app/common/responses.py`.

---

## Surfaces

LakeSpace SQL is executed through exactly two user-facing paths:

1. **SQL Workspace** in the UI → `POST /api/v1/query/execute` → `run_worksheet`.
2. **MySQL proxy** on port **4406** → `QueryService.execute`.

Both run every statement on a gateway session opened for the caller by identity assertion, so the gateway applies the caller's active role, privileges, row access and masking policies. The gateway itself (Flight SQL, TLS port 32010 inside the Docker network) has no host port and is not a user surface. See [01 — The SQL Pipeline](01-dialect-pipeline.md).

Router mounting (`main.py`):

```
/api/v1/query/*           → query router
/api/v1/ml/*              → ML router
/api/v1/ai/*              → AI providers/models + AI function aliases
/api/v1/internal/ml/*     → ML functions for the gateway (trusted peer + internal token)
/api/v1/internal/llm/*    → AI functions for the gateway (trusted peer + internal token)
```

---

## `POST /api/v1/query/execute`

Executes one or more SQL statements. `run_worksheet` sends the whole script to the gateway's `AnalyzeStatements`, checks every statement's worksheet admission (refusals, confirmation, stage export, `USE ROLE`) before anything runs, then runs the statements in order on the same session. It stops at the first failure, rolls back an open transaction, and returns the results collected so far plus the failure. The response is **always a list**, even for a single statement.

### Request

```json
{
  "sql": "SELECT $1, $2 FROM @landing/orders.csv (FORMAT => (TYPE = CSV HEADER = TRUE)) LIMIT 5",
  "database": "sales",
  "schema": "public",
  "max_rows": 500,
  "file_id": null,
  "confirm_destructive": false
}
```

| Field | Type | Default | Notes |
|-------|------|---------|-------|
| `sql` | string | required | Min length 1. |
| `database` | string \| null | null | Current database for the run. |
| `schema` | string \| null | null | Sent as `schema` (alias of `schema_name`). |
| `role` | string \| null | null | Accepted for backward compatibility and **ignored**: the active role comes from the session. |
| `group_role` | string \| null | null | An editor group's own role, used for this request only after the same checks as `POST /auth/switch-role`. |
| `max_rows` | int | 500 | 1 ≤ n ≤ 10 000 (`MAX_RESULT_ROWS`). |
| `file_id` | string \| null | null | Tags the audit row and history. |
| `confirm_destructive` | bool | false | Required for statements whose effects delete or update rows, drop or replace objects, or export data. |
| `temporary_password` | secret | null | Refused on this path: `CREATE USER requires its protected account interface`. |

`USE ROLE` / `SET ROLE` on its own switches the session's active role and answers one row (`CURRENT_ROLE()`, `SECURITY_CONTEXT_VERSION`).

### Response (list of statement results)

```json
[
  {
    "success": true,
    "columns": ["$1", "$2"],
    "rows": [["1001", "widget"]],
    "row_count": 1,
    "affected_rows": 0,
    "elapsed_ms": 42.7,
    "original_sql": "SELECT $1, $2 FROM @landing/orders.csv (FORMAT => (TYPE = CSV HEADER = TRUE)) LIMIT 5",
    "executed_sql": "SELECT $1, $2 FROM @landing/orders.csv (FORMAT => (TYPE = CSV HEADER = TRUE)) LIMIT 5",
    "warnings": [],
    "destructive": false,
    "needs_confirmation": false,
    "error": null
  }
]
```

| Field | Meaning |
|-------|---------|
| `success` | `error is None`. Never inferred from result shape. |
| `columns` / `rows` / `row_count` / `column_types` | Tabular result and the SQL type of each column. |
| `affected_rows` | For DML. |
| `truncated` | The result was cut at `max_rows`. |
| `original_sql` / `executed_sql` | The statement, **redacted**. The engine runs LakeSpace SQL as written; there is no translation, so the two normally match. |
| `warnings` | Informational only; never decides success. |
| `destructive` / `needs_confirmation` | From the gateway's analysis of the statement's effects. |
| `error`, `error_code`, `engine_error` | Failure message, the app's code, and the engine's code, SQLSTATE, message, hint and position. |
| `statement_kind`, `effects` | The gateway's analysis of the statement. |
| `engine_query_ids`, `statistics` | The gateway's query IDs and its record of the statement (rows scanned, bytes read, peak memory, pool, times). |
| `context_database`, `context_schema` | The context after the statement (a `USE` moves it). |
| `vertical` | The statement ended with `\G`. |
| `total_ms`, `engine_ms`, `engine_roundtrip_ms`, `fetch_ms`, `lakespace_ms` | Timings. |

### The `success` contract

`success` is `QueryResult.error is None` (`repository.py`). It is **not** computed from `warnings` or from an empty result; a successful `COPY INTO` returns no columns and is still a success. Covered by `tests/unit/test_query_success_contract.py`.

### Credential safety in the response

The response class is `SanitizingJSONResponse`, which recursively redacts credential values from the serialized payload as a last line of defence (`common/responses.py`). If the redactor refuses a string, the field is replaced with a fixed placeholder.

### Multi-statement behaviour

```json
{ "sql": "SELECT 1; SELECT 2; SELECT fail; SELECT 3" }
```

→ results for `SELECT 1`, `SELECT 2`, and a failure result for `SELECT fail`; `SELECT 3` never runs. A statement refused by admission (for example a `DELETE` without `confirm_destructive`) stops the whole script before any statement runs.

---

## `POST /api/v1/query/explain`

Returns the plan for exactly one read-only query, as a single `QueryResponse` (not a list). It runs through `run_worksheet` with `explain=True` and stage export not allowed; `EXPLAIN` of a write, of `CALL`, or of several statements is refused.

```json
{ "sql": "SELECT * FROM sales.public.orders WHERE amount > 100", "database": "sales" }
```

---

## History and diagnostics

### `GET /api/v1/query/history`

Reads `lakespace_meta.audit_log` through `AuditReader`, filtered to what the caller may see. Query parameters include `file_id`, `status`, `limit`, `offset`, `search`, `database_name`, `date_from`, `date_to`, `min_duration_ms`, and `user_name` (admins only).

### `GET /api/v1/query/history/stats`

Aggregates: total, average duration, error count, success count, error rate — with the same filters.

### `GET /api/v1/query/context`

Returns the caller's roles, databases, schemas and last-used defaults.

### `GET /api/v1/query/completions`

Completion items for roles, databases, schemas, columns, stages, stage files and other objects.

---

## The audit trail

Every execution writes to `lakespace_meta.audit_log` with `event_type='query'` and `action='execute'`:

| Outcome | `status` | `rewritten_sql` |
|---------|----------|-----------------|
| Executed successfully | `SUCCESS` | Redacted statement |
| Engine refused or failed | `ERROR` | Redacted statement |
| Refused before the engine (app guard on the `QueryService` path) | `ERROR` | `NULL` |

`_audit_engine_result` records refusals that never reach the engine, so "no ERROR rows" means "no failed attempts" (`tests/unit/test_query_pre_engine_audit.py`). Connection DDL is kept out of telemetry and history.

---

## MySQL proxy (port 4406)

A MySQL client connects on 4406 with TLS:

```
mysql --host=127.0.0.1 --port=4406 --ssl-mode=REQUIRED --user=<user> -p \
  --execute="SELECT * FROM sales.public.orders LIMIT 5"
```

The proxy uses `caching_sha2_password` with full authentication every time and refuses a client that does not upgrade to TLS. It verifies the password against the LakeSpace user store (Argon2id hashes) through the same `LakeSpaceSignIn` as the HTTP sign-in, then opens a gateway session for the user by identity assertion (`proxy/engine_login.py`). Statements run through `QueryService.execute`: the app's regex guard, the ML-syntax refusal, then the gateway's analysis. The proxy confirms destructive statements itself and never allows stage export.

---

## Limitations

- `max_rows` is capped at 10 000.
- A script does not continue past the first failure.
- `success` requires the explicit `error` marker.
- The internal endpoints (`/api/v1/internal/ml/*`, `/api/v1/internal/llm/*`) require a loopback (or `LAKESPACE_INTERNAL_TRUSTED_PROXY`) peer and the `X-LakeSpace-Internal-Token` shared secret, and fail closed when `LAKESPACE_INTERNAL_TOKEN` is unset.

---

## Verification

| Claim | Test |
|-------|------|
| `success` derived from `error`, not shape | `tests/unit/test_query_success_contract.py` |
| Worksheet admission from the gateway's analysis | `tests/unit/test_gateway_analysis.py` |
| Pre-engine refusals are audited | `tests/unit/test_query_pre_engine_audit.py` |
| Guard placement relative to execution | `tests/unit/test_query_guard_placement.py` |
| No credential leaks in JSON | `tests/unit/test_exception_handler_credential_leak.py`, `test_explain_credential_leak.py` |
