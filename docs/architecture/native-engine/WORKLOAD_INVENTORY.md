# Workload inventory (C1 S2)

Status: **complete (code-based).** On 2026-11-30 the owner decided that the
code-based inventory is enough: the query-history corpus is dropped from the
inventory, and the extractor stays as optional tooling. The live engine items
are not required either, under the same day's decision that the engine change
needs no StarRocks testing (see [Not required](#not-required)). This
inventory feeds the [benchmark harness](../../../backend/tests/benchmark/engine/)
and the ADR-001 C1 exit gate; it describes LakeSpace at commit `9a6c5749` plus the
C1 branches.

Spec references: DISC-001 (workload inventory) and DISC-002 (feature
inventory) in [IMPLEMENTATION_HANDOFF](source/IMPLEMENTATION_HANDOFF.md).

## How the corpus is built

[`extract_corpus.py`](../../../backend/tests/benchmark/engine/extract_corpus.py)
reads LakeSpace query history from `nova_meta.audit_log` (`event_type = 'query'`)
and writes a redacted corpus. It is read-only:

- It uses the web workload login with the deployment's normal metadata
  settings, in `READ ONLY` transactions, under an administrator actor context.
  Row-level security admits all users' query events only for that context.
- It reads five columns: `sql_text`, `status`, `duration_ms`, `file_id` and
  `event_time`. It never reads user names, roles, sessions, client addresses,
  error messages or rewritten SQL.
- [`corpus.py`](../../../backend/tests/benchmark/engine/corpus.py) redacts
  each statement with the LakeSpace lexer. Every string, number, binary and typed
  literal becomes `?s`, `?n` or `?b`. IN-lists become `?list`. Comments and
  optimizer hints are dropped. Only the counts after `LIMIT` and `OFFSET`
  stay. The shape is lexed again, and any remaining literal rejects it.
- A statement that may carry credentials, that the lexer cannot read, or that
  is longer than the audit limit is dropped and counted by reason. It is
  never stored.
- Shapes are grouped by a hash of the redacted text. Each shape keeps its
  execution and error counts, a worksheet flag count, p50/p95/max history
  durations and its first and last month.

Output: `corpus.jsonl` (one shape per line) and `summary.json` (class shares
and drop counts). The tests in `backend/tests/unit/test_engine_workload_corpus.py`
cover the redaction rules, including comments, hints, every literal kind,
credential refusal and lexer failure.

## Workload classes

`classify` assigns one class from the redacted shape only.

| Class | Rule (first match wins) | Typical product source |
|---|---|---|
| `catalog_metadata` | A query reading `information_schema`, `sys` or `_statistics_` | Explorer, assistant schema lookups, Studio grounding |
| `session_probe` | A SELECT without FROM | `SELECT current_role()`, client health checks |
| `time_intelligence` | Aggregated and grouped, with a date bucket or date arithmetic call (`DATE_TRUNC`, `TIME_SLICE`, `YEAR`, `DATE_SUB`, `LAG`, …) | Dataviz line charts, semantic views with time grain |
| `top_k` | Aggregated, grouped, ordered and limited | Dataviz bar charts, Studio "top N" answers |
| `crossfilter` | Aggregated and grouped, with a WHERE holding two or more values or an IN-list | Dashboard filters and cross-filtering |
| `kpi` | Aggregated without GROUP BY | KPI tiles, single-number answers |
| `grouped_aggregate` | Any other grouped aggregate | Breakdowns, pivots |
| `drill` | Not aggregated, with WHERE | Row-level drill-through, detail tables |
| `scan_preview` | Not aggregated, no WHERE | Data previews (`SELECT * … LIMIT n`) |
| `etl` | INSERT/UPSERT/REPLACE/MERGE … SELECT, CREATE TABLE AS, materialized views | Tasks, pipes, Autopilot, worksheets |
| `dml` | INSERT VALUES, UPDATE, DELETE, MERGE without SELECT | Worksheets, Streams consumers |
| `ddl` | CREATE/ALTER/DROP/TRUNCATE/RENAME without SELECT | Table Manager, worksheets |
| `metadata_session` | SHOW, DESCRIBE, EXPLAIN, USE, SET, GRANT, REVOKE, ADMIN, … | Every client session |
| `transaction` | BEGIN/START/COMMIT/ROLLBACK | BI drivers, composite plans |
| `other` | Anything else | — |

These classes map to the spec's BI workload names (KPI, Top-K, crossfilter,
drill, time intelligence, ETL, DML). The benchmark harness uses the same
names.

## What query history covers

Every path that executes through `QueryService` or the `sql_frontend`
executor writes a `query` audit event. Direct engine connections do not.

| Entry point | Engine path | In query history? |
|---|---|---|
| SQL worksheets (HTTP Query API) | `QueryService` → `sql_frontend` executor | Yes; `file_id` is set for a worksheet tab |
| MySQL protocol clients (BI tools, JDBC, notebook `lakespace`) | `app/proxy/` → `QueryService` | Yes |
| Studio assistant `query_execute` | `query_service.execute_statements` | Yes |
| Dataviz datasets, charts and dashboards | `viz/dataset_service.py` and `viz/service.py` → `QueryService` | Yes |
| Task runs, Streams, custom agent tools, admission refusals | `sql_frontend/execution/adapters.py`, `streams/sql.py`, `agents/tools/custom_tool.py`, `query/admission.py` | Yes |
| Catalog and object introspection (dataset binding, explorer, objects, functions, indexes) | Direct `db.user_conn` | No |
| Pipes runner, ML MySQL fallback, LLM function registration, migration | Direct connections | No |
| Authentication and role activation | Direct connections (login, `SET ROLE`) | No, audited as auth events |

The corpus therefore represents the governed user workload. It
under-represents catalog introspection and background ingestion. S4 moves the
direct callers behind the Engine Port; the benchmark adds introspection
probes separately.

## Feature inventory from code (DISC-002)

These features are exposed today and each one must have a replacement,
equivalent or explicit removal decision before any engine cutover. Counts are
from [GAP-VS-CURRENT §0](analysis/GAP-VS-CURRENT.md#0-coupling-to-starrocks)
at `9a6c5749`.

| Area | What LakeSpace exposes | Where |
|---|---|---|
| Table models | Primary-key and duplicate-key tables in LakeSpace DDL; user tables of any StarRocks model through the Table Manager and SQL | `modules/tables/`, `PRIMARY KEY` 45×, `DUPLICATE KEY` in 5 files |
| Materialized views | Async MVs with refresh and transparent rewrite; Autopilot recommends and applies them | `modules/views/`, `modules/query_autopilot/` |
| Indexes | Bitmap, bloom filter and n-gram bloom indexes | `modules/indexes/`, `docs/24-advanced-indexes.md` |
| Ingestion | LakeSpace Pipes on `@stage`, `INSERT … FROM FILES`, Broker Load and Routine Load handling (partly refused in the product path), the ingestion worker | `sql_frontend/pipes.py`, `broker_load.py`, `routine_load.py`, `modules/pipes/`, `docs/15-data-loading.md` |
| Change capture | LakeSpace Streams in one StarRocks transaction; tasks with `WHEN` over streams | `modules/streams/`, `modules/task_orchestration/` |
| Transactions | Multi-statement `BEGIN … COMMIT` for composite plans and Streams capture | `sql_frontend/execution/transactions.py` |
| Federation | PostgreSQL and Snowflake external catalogs through the JDBC catalog | `modules/catalog/sources/`, `docs/10-external-catalogs.md` |
| Governance | Ranger permissions, row filters and masks in the patched FE; one active role | `patches/starrocks/`, `integrations/ranger/` |
| Operations | Resource groups, backup/restore snapshots, cluster monitor, compaction manager, storage volumes, query profiles, Java UDFs | `modules/resource_groups/`, `modules/backup/`, `modules/monitoring/`, `backend/java-udf` |
| SQL generators | Dataviz compiler, semantic compiler, assistant tools, views, Autopilot; all emit StarRocks backtick SQL | `modules/viz/compiler.py`, `modules/agents/semantic/compiler.py` |
| Clients | HTTP Query API, MySQL protocol proxy, notebook `lakespace` via the proxy | `modules/query/`, `app/proxy/`, `docker/notebook-runtime/` |

## Not required

These items were planned and are no longer needed for the inventory
(owner, 2026-11-30). They can still be collected later if a decision needs them.

| Item | Source | State |
|---|---|---|
| Redacted SQL corpus and class shares | `nova_meta.audit_log` through `extract_corpus.py` | **Dropped**; the code-based inventory is enough. The extractor stays as optional tooling with its [run and verify steps](../../../backend/tests/benchmark/engine/README.md#run-the-query-history-extractor). |
| User tables by model, partitions, buckets, row and size buckets | `information_schema.tables_config` and `partitions_meta`, read as a non-root user | **Not required**: a StarRocks read, and no StarRocks testing is done |
| Materialized views, indexes, routine loads, pipes and resource groups in use | `information_schema.materialized_views`, `SHOW INDEX`, `SHOW ROUTINE LOAD`, LakeSpace pipe and task metadata | **Not required**, same reason |
| BI client mix on the MySQL protocol | Proxy session metrics (client attribute names only) | **Not required**, same reason |
