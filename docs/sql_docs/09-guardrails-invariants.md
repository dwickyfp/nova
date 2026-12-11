# 09 — Guardrails & Invariants

> The rules that constrain every statement, query, and document in LakeSpace: what is refused before a statement runs, what needs confirmation, what redaction removes, and the invariants enforced by tests.

Sources: `backend/app/modules/query/worksheet.py`, `backend/app/modules/query/native.py`,
`backend/app/modules/query/sql_pipeline.py`, `backend/app/common/sql_guard.py`,
`backend/app/common/responses.py`, `backend/app/sql_frontend/analysis/effects.py`,
`engine/crates/lakespace-gateway/src/analyze.rs` (worksheet admission), `AGENTS.md`.

---

## Part 1 — Refusals before a statement runs

There are two entry paths (see [01 — The SQL Pipeline](01-dialect-pipeline.md)), and each has its own pre-run checks. The engine's own authorization (Part 3.5) applies to both.

### SQL Workspace (`POST /api/v1/query/execute`, `/explain`)

`run_worksheet` asks the gateway's `AnalyzeStatements` for the whole script on the caller's session. Every statement carries a `worksheet` object computed by the gateway (`analyze.rs`, `worksheet_refusal`). The worksheet refuses the script before anything runs when a statement:

| Condition | Refusal |
|---|---|
| Creates, alters or drops the `ACCOUNTADMIN` role, or revokes from it | `security_rejection`: "ACCOUNTADMIN is a protected role" |
| Drops the user `root` | `security_rejection`: "root is a protected user" |
| Calls `ML_PREDICT`, `ML_PREDICT_TABLE` or `ML_FORECAST` (StarRocks-era functions) | `security_rejection` |
| Does not parse | The engine's error code and message |
| Carries a secret and is not connection DDL | `unsupported_worksheet_command` |
| Is `USE ROLE` mixed with other statements | `security_rejection`: "Run USE ROLE on its own" |
| Exports to a stage where export is not allowed (`/explain`) | `security_rejection` |
| Needs confirmation and `confirm_destructive` is false | `confirmation_required` (the API answers `needs_confirmation=true`) |

`/explain` also requires exactly one read-only query. The app's regex guard does not run on this path.

### `QueryService.execute` (MySQL proxy and other app callers)

`guard_user_statement` (`sql_pipeline.py`) splits the script and runs `guard_sql` (`common/sql_guard.py`) on each statement, after `_normalize_default_schema_qualification`. A blocked statement raises `ForbiddenSQLError`, is audited as `ERROR`, and never reaches the gateway.

`BLOCKED_PATTERNS` (matched with `re.IGNORECASE | re.DOTALL`):

```
DROP ROLE [IF EXISTS] ACCOUNTADMIN
REVOKE … FROM ROLE [IF EXISTS] ACCOUNTADMIN
REVOKE … FROM [IF EXISTS] ACCOUNTADMIN
ALTER ROLE [IF EXISTS] ACCOUNTADMIN
ALTER ROLE <src> RENAME TO ACCOUNTADMIN
DROP USER … root
DROP GLOBAL FUNCTION [IF EXISTS] <AI_*|ML_PREDICT> (   — with signature
DROP GLOBAL FUNCTION [IF EXISTS] <AI_*|ML_PREDICT> ;   — without signature
```

Egress patterns, checked on the statement with its string literals blanked and skipped when the caller allows stage export:

```
INTO OUTFILE
INTO FILES(
INTO @<stage>
EXPORT TABLE
```

The MySQL proxy never allows stage export, so `COPY INTO @stage` from the proxy is refused. After the guard, `native.is_ml_statement` refuses the old ML syntax with `ML_SYNTAX_REFUSED`, and `native.run_statement` asks the gateway for its analysis and applies the confirmation rule below. The proxy passes `confirm_destructive=True`.

### Normalization before matching

`normalize_sql` applies, in order:

1. **Comment removal** — block comments dropped (the first `*/` closes; comments do not nest), line comments stripped to end of line.
2. **Identifier unquoting** — backtick, double-quote, single-quote and bracket forms of an *identifier-shaped* body are collapsed, so `'ACCOUNTADMIN'`, `` `ACCOUNTADMIN` ``, `"ACCOUNTADMIN"` and `[ACCOUNTADMIN]` all reduce to `ACCOUNTADMIN`.
3. **Whitespace squeeze** — runs collapse to a single space.

`guard_sql` checks statement by statement (`split_sql_statements`), so a blocked statement after the first `;` is still found.

### Destructive confirmation

Whether a statement needs confirmation comes from the gateway's analysis of the statement on the caller's session, not from the app's text:

- Worksheet: the gateway's `worksheet.confirmation` = `deletes_rows || updates_rows || drops_objects || exports_data || replaces_data`.
- `QueryService`: `confirmation_policy` (`sql_frontend/analysis/effects.py`) = `deletes_rows || updates_rows || drops_objects || exports_data`.

So `DELETE`, `UPDATE`, a `MERGE` that updates or deletes, `INSERT OVERWRITE`, `DROP`, `CREATE OR REPLACE`, `REMOVE @stage` and `COPY INTO @stage` need confirmation. (`TRUNCATE` is not LakeSpace SQL; the parser points to `DELETE FROM` or `INSERT OVERWRITE`.) `is_destructive_sql` and `is_unscoped_mutation` remain in `sql_guard.py` but no caller uses them.

---

## Part 2 — Credential redaction

### What is a credential

`CREDENTIAL_PARAM_SUFFIXES` (`sql_guard.py`):

```
api_key, access_key, secret_key, session_token, account_key, sas_token,
service_account_key, shared_key, private_key, password, credential
```

Matching is on the **suffix** of a dotted or underscore-joined parameter name, and accepts `_` or `.` between words (`account_key` and `account.key` both match).

### How redaction works

`redact_sql_credentials(sql)` replaces the **value** with `***` while preserving the parameter name, its quoting and the operator:

```
'aws.s3.access_key'='<value>'   →   'aws.s3.access_key'='***'
aws.s3.secret_key="<value>"   →   aws.s3.secret_key='***'
```

### Fails closed

After substitution, `_redaction_is_complete` re-scans for any populated credential assignment. If one survives, `redact_sql_credentials` raises `CredentialsRedactionError` rather than return the raw statement.

### Where redaction is applied

| Layer | Mechanism |
|-------|-----------|
| `QueryResult.__post_init__` (`modules/query/repository.py`) | Redacts `original_sql`, `executed_sql` and `error` on construction. |
| `run_worksheet` | Redacts statement text for results and history; connection DDL is kept out of telemetry and history. |
| Audit writes | Audit rows in `lakespace_meta.audit_log` carry the redacted SQL. |
| Module error paths | Stages, pipes, catalog, agents and access control redact engine errors before returning them. |
| `SanitizingJSONResponse` (`common/responses.py`) | Recursively redacts the serialized HTTP body as a last line of defence. |

---

## Part 3 — The invariants

These are the rules from `AGENTS.md`, restated with their enforcement.

### 3.1 Credentials never appear in user-visible output

Session passwords stay encrypted in Redis; supported provider keys are encrypted before persistence in `lakespace_meta`. Stored secret material and credential-bearing execution state must not appear in API responses, frontend state, logs, errors or provider context. Response and audit SQL use the redacted form.

**Enforcement:** the redaction layers above; `tests/unit/test_credential_leaks.py`, `test_audit_credential_redaction.py`, `test_exception_handler_credential_leak.py`, `test_explain_credential_leak.py`, `test_defense_in_depth_hardening.py`.

### 3.2 No storage credential in SQL, plans or results

The app no longer injects storage credentials into SQL: the `FILES()` translation was removed in W5 R11. The gateway authorizes a stage first, then issues a short-lived key for that one stage and access, and keeps it in the process; plans, results and audit rows never carry it ([02 — Stage Queries](02-stage-queries.md)).

### 3.3 `@stage` is a first-class abstraction

`@stage[/path]` is the user-facing file access form. It is a governed schema object of the LakeSpace engine; users never type a storage URL or key. `FILES(...)` is not LakeSpace SQL.

**Enforcement:** conformance IDs `NSQL-STG-001`..`NSQL-STG-009` in `engine/crates/lakespace-sql/conformance/registry.tsv`.

### 3.4 Every action reaches the audit log

`QueryService.execute` writes a `SUCCESS` **or** `ERROR` row to `lakespace_meta.audit_log` for every attempt, including pre-engine refusals (`_audit_engine_result`). The gateway records its own query history and audit events (for example `AI_FUNCTION`).

**Enforcement:** `tests/unit/test_query_pre_engine_audit.py`, `tests/unit/test_audit_credential_redaction.py`.

### 3.5 Authentication and authorization retain caller context

The app and the MySQL proxy authenticate the user against the PG user store (`lakespace_meta.lakespace_users` / `lakespace_user_roles`) and open a gateway session by identity assertion. The gateway enforces roles, privileges, row access and masking policies from the policy store in `lakespace_meta`, with exactly one named active role per session. There is no second authorization engine in the app.

System metadata reads do not authorize caller-visible data. Never substitute root, system, service or agent-owner credentials to widen the caller's access. See the [policy store](../architecture/native-engine/POLICY_STORE.md), [identity assertion](../architecture/native-engine/IDENTITY_ASSERTION.md) and the [access-control guide](../../backend/app/modules/access_control/AGENTS.md).

**Enforcement:** `test_query_active_role.py`, `test_shared_agent_rbac.py`, `tests/eval/test_security_context_boundary.py`, and the gateway's policy-store and role acceptance (CI "Engine policy store").

### 3.6 No plaintext credentials in persistence or logs

- Training SQL is persisted redacted (`test_ml_engine_training_sql.py`).
- Execution logs use redacted SQL (`test_explain_credential_leak.py`).
- Provider keys are encrypted at rest in `lakespace_meta.config_ai_provider_credentials`.

**Enforcement:** `test_credential_leaks.py`, `test_audit_credential_redaction.py`, `test_ml_engine_training_sql.py`.

### 3.7 No credential in the SQL text

A user must never need to type (and must never type) a storage credential. Account connections keep their secrets in the gateway; connection DDL is run only through its protected interface and kept out of history.

### 3.8 Documentation invariant

Every document in `docs/sql_docs/` obeys the same rules:

- No real access key, secret key, token or password appears in any example, response or UI state.
- No mechanism that could extract a secret is shown.
- `@stage` is presented as the first-class form; raw storage URIs are not the user-facing form.
- LakeSpace SQL is described only via the Workspace / `POST /api/v1/query/execute` or the MySQL proxy on port 4406. The gateway (Flight SQL) has no host port.

---

## Part 4 — Error contract

| Site | Behaviour |
|------|-----------|
| `run_worksheet` | Answers a refusal (`error`, `error_code`, `needs_confirmation`) without running any statement of the script. |
| `QueryService.execute` | `ForbiddenSQLError` from the guard: audits `ERROR`, then re-raises. |
| `QueryService.explain` | Runs the guard, then executes `EXPLAIN <sql>` through `execute`. |
| `MLEngineService._prepare_user_sql` | Propagates to the caller (train / batch predict). |

A `CredentialsRedactionError` from the redactor is fatal for the response being built; `SanitizingJSONResponse` replaces the offending string with a placeholder rather than shipping it.

---

## Part 5 — What the guards do *not* do

- The app's regex guard is pattern-based, not a parser, and runs only on the `QueryService` path. Authorization is the gateway's.
- A destructive statement with `confirm_destructive=true` **is executed** — confirmation is an acknowledgement, not a check on the effect.
- Control metadata in `lakespace_meta` is not reachable by user SQL at all; there is no SQL connection to it.
- The internal endpoints the gateway calls (ML and AI functions) require a loopback (or `LAKESPACE_INTERNAL_TRUSTED_PROXY`) peer plus the `X-LakeSpace-Internal-Token` shared secret, and fail closed when `LAKESPACE_INTERNAL_TOKEN` is unset (`ml_engine/internal_auth.py`).

---

## Verification

```
cd backend
uv run pytest tests/unit/test_sql_guard.py tests/unit/test_sql_guard_bypass.py \
              tests/unit/test_sql_guard_egress.py \
              tests/unit/test_sql_guard_revoke_hardening.py \
              tests/unit/test_credential_leaks.py \
              tests/unit/test_audit_credential_redaction.py \
              tests/unit/test_defense_in_depth_hardening.py \
              tests/unit/test_ml_engine_training_sql.py -q
```

| Claim | Test |
|-------|------|
| ACCOUNTADMIN/root/UDF patterns | `test_sql_guard.py`, `test_sql_guard_bypass.py` |
| Egress patterns | `test_sql_guard_egress.py` |
| Revoke-form hardening | `test_sql_guard_revoke_hardening.py` |
| Worksheet admission (gateway) | `engine/crates/lakespace-gateway/src/analyze.rs` unit tests |
| No credential leaks end-to-end | `test_credential_leaks.py` |
| Audit rows are redacted | `test_audit_credential_redaction.py` |
| Exception handlers do not leak | `test_exception_handler_credential_leak.py` |
| Stored training SQL redacted | `test_ml_engine_training_sql.py` |
| Pre-engine refusals audited | `test_query_pre_engine_audit.py` |
