# SQL Documentation — LakeSpace SQL

> Reference for every SQL surface LakeSpace exposes: the LakeSpace dialect as the engine runs it, stages, the ML/AI statements, LakeSpace's metadata, the execution API, and the guardrails that constrain all of it.

Engine: **the LakeSpace engine** (Rust). The dialect is [ADR-002](../architecture/native-engine/ADR-002-lakespace-sql-dialect.md), parsed and planned by the `lakespace-sql` crate and executed by the gateway (Flight SQL). StarRocks and Ranger were removed in the W5 cutover (7 December 2026).
Backend: FastAPI + Python (`backend/`).

---

## Scope

This folder documents the SQL that LakeSpace accepts and what happens to it. It is written from the implementation — the gateway's statement analysis, the app's worksheet and query service, and the engine's grammar — not from feature summaries. Every SQL example here is either:

- a statement the LakeSpace dialect accepts, or
- a statement LakeSpace refuses, with the error path named.

No example contains a real storage or user credential. Placeholders (`'<secret>'`, `'***'`) are used wherever a value would be one.

The normative grammar is [docs/architecture/native-engine/grammar/](../architecture/native-engine/grammar/README.md); the per-feature status is `engine/crates/lakespace-sql/conformance/registry.tsv`.

---

## Reading order

| # | Document | What it covers |
|---|----------|----------------|
| 00 | `00-index.md` | This file — scope, reading order, the pipeline at a glance. |
| 01 | [01-dialect-pipeline.md](01-dialect-pipeline.md) | The SQL pipeline: entry points, the gateway's statement analysis, admission and confirmation, what the app still owns. |
| 02 | [02-stage-queries.md](02-stage-queries.md) | Stages: `@stage[/path]` reads, `LIST`/`REMOVE`/`GET`/`PUT`, `COPY INTO` load and unload, per-stage credentials. |
| 03 | [03-ml-model-ddl.md](03-ml-model-ddl.md) | `CREATE MODEL ... AS query` — grammar, validation, what it stores. |
| 04 | [04-ml-predict-evaluate.md](04-ml-predict-evaluate.md) | `TABLE(PREDICT(...))`, `TABLE(FORECAST(...))`, the prediction API, aliases. |
| 05 | [05-ai-functions.md](05-ai-functions.md) | The seven `AI_*` functions served by the gateway, their limits, errors and configuration. |
| 06 | [06-lakespace-system-tables.md](06-lakespace-system-tables.md) | Where LakeSpace's metadata lives now (`lakespace_meta` in PostgreSQL, formerly `LAKESPACE_SYSTEM`) and SQL discovery. |
| 07 | [07-query-execution-api.md](07-query-execution-api.md) | `POST /api/v1/query/execute`, `/explain`, `/history`, the request/response contract, the MySQL proxy. |
| 09 | [09-guardrails-invariants.md](09-guardrails-invariants.md) | Refusals before a statement runs, destructive confirmation, credential redaction, and the invariants every document must respect. |
| 11 | [11-query-catalog.md](11-query-catalog.md) | Catalog of statement classes and who handles them (Indonesian). |
| 12 | [12-functional-test-matrix.md](12-functional-test-matrix.md) | The StarRocks-era functional matrix and its status on the LakeSpace engine. |
| 13 | [13-lakespace-streams.md](13-lakespace-streams.md) | Streams: change tracking, reading and consuming, task conditions. |

Documents `08` (plain StarRocks SQL) and `10` (StarRocks reference comparison) were removed with the StarRocks engine.

---

## The pipeline in one picture

```
user SQL (SQL Workspace or MySQL proxy 4406)
   │
   ▼
┌──────────────────────────────────────────────────────────────┐
│ 1. SESSION    the caller's gateway session, opened by         │
│               identity assertion (one named active role)      │
├──────────────────────────────────────────────────────────────┤
│ 2. ANALYZE    gateway `AnalyzeStatements` (lakespace-sql):    │
│               kind, effects, objects, worksheet admission     │
├──────────────────────────────────────────────────────────────┤
│ 3. ADMIT      refusals (protected role/user, retired syntax), │
│               confirmation for destructive effects,           │
│               stage export only where allowed                 │
├──────────────────────────────────────────────────────────────┤
│ 4. RUN        app-owned statements (CREATE USER, app tasks,   │
│               CREATE MODEL, CALL SYSTEM$...) in the app;      │
│               everything else on the gateway                  │
├──────────────────────────────────────────────────────────────┤
│ 5. RECORD     redacted result + audit row in                  │
│               lakespace_meta.audit_log                         │
└──────────────────────────────────────────────────────────────┘
```

The gateway enforces roles, privileges, row access and masking policies from the policy store ([POLICY_STORE.md](../architecture/native-engine/POLICY_STORE.md)). The app does not translate SQL and does not inject credentials: stages are engine objects whose short-lived keys the gateway issues after the privilege check. See [01](01-dialect-pipeline.md).

---

## Feature map

| Surface | Statement / function | Where |
|---------|----------------------|-------|
| Stage file access | `@stage[/path]`, `LIST`, `REMOVE`, `GET`, `PUT`, `COPY INTO` | `02-stage-queries.md` |
| ML model training | `CREATE [OR REPLACE] MODEL name TYPE = … AS query` | `03-ml-model-ddl.md` |
| ML inference | `TABLE(PREDICT(MODEL => …, INPUT => (…)))`, `TABLE(FORECAST(MODEL => …, HORIZON => …))` | `04-ml-predict-evaluate.md` |
| LLM functions | `AI_COMPLETE`, `AI_SENTIMENT`, `AI_CLASSIFY`, `AI_SUMMARIZE`, `AI_EXTRACT`, `AI_TRANSLATE`, `AI_FILTER` | `05-ai-functions.md` |
| Streams and tasks | `CREATE STREAM … ON TABLE …`, `CREATE TASK … WHEN STREAM s HAS DATA` | `13-lakespace-streams.md` |

All of these are part of the LakeSpace dialect and parsed by the gateway. `CREATE MODEL` is trained by the app after the gateway's analysis; `PREDICT`, `FORECAST` and the `AI_*` functions run on the gateway, which asks the app's internal ML and AI services under the caller's identity.

The StarRocks-era forms `CREATE ML_MODEL`, `ML_PREDICT(...)`, `ML_FORECAST(...)`, `FILES(...)`, `ai_query()` and Routine Load are not LakeSpace SQL and are refused.

### Execution surfaces

LakeSpace SQL reaches the engine through exactly two user-facing paths:

1. **SQL Workspace** (UI) → `POST /api/v1/query/execute`.
2. **MySQL proxy** on port **4406** (TLS, users from the LakeSpace user store).

The gateway has no host port. See `07-query-execution-api.md`.

---

## Invariants (apply to every document here)

These are hard rules from `AGENTS.md`; the tests in `backend/tests/unit/` and the engine's conformance suite enforce them.

1. **No credentials in user-visible output.** Stored secrets never appear in `lakespace_meta` rows in plaintext, API JSON, frontend state, logs, or error messages. This documentation obeys the same rule.
2. **No mechanism that could extract a secret.** The documents show what is redacted and where; they do not show how to make the redactor fail or how to read a key back out.
3. **`@stage` is a first-class abstraction.** Users never write storage URLs or credentials; the documentation never presents raw storage URIs as the user-facing form.
4. **LakeSpace SQL goes through the Workspace or `POST /api/v1/query/execute`** (or the MySQL proxy on 4406).
5. **The gateway is the authorization point.** Every statement runs on the caller's gateway session with exactly one named active role; LakeSpace's own metadata reads do not widen what a statement can reach.

---

## Verification status

```
cd backend
uv run pytest tests/unit/test_sql_guard.py tests/unit/test_sql_guard_bypass.py \
              tests/unit/test_sql_guard_egress.py \
              tests/unit/test_sql_guard_revoke_hardening.py \
              tests/unit/test_gateway_analysis.py \
              tests/unit/test_ml_gateway_models.py \
              tests/unit/test_ml_engine_training_sql.py \
              tests/unit/test_credential_leaks.py -q
```

Engine-side behaviour (stages, streams, ML and AI functions, discovery) is covered by the conformance registry (`engine/crates/lakespace-sql/conformance/registry.tsv`) and the integration tests in `engine/crates/lakespace-sql/tests/it/`. These commands were not run as part of this documentation update.
