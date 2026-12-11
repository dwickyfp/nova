# Module 28: Migration Connector

> Move a StarRocks deployment into LakeSpace: tables, views, materialized
> views, tasks and pipes.

> **The in-app connector was removed.** It copied a source StarRocks cluster
> into the StarRocks engine with StarRocks DDL. LakeSpace runs only its own
> engine (owner decision, 7 December 2026), so the connector, its API, the
> `ingestion` worker role and the Console **Migration** page were removed in
> W5 step B1. The `lakespace_meta_ingestion` login, the `ingestion` durable-job
> queue name and the `config_migration_*` tables remain in the applied
> metadata migrations. Moving from StarRocks now uses the operator tools
> below; the rest of this page describes the removed module.

---

## Moving from StarRocks to LakeSpace

The target is always LakeSpace: Iceberg v3 tables in the Polaris catalog,
created through the gateway, and gateway views, tasks and pipes. The full
runbook, type mapping and verification rules are in
[StarRocks → Iceberg v3 table migration](architecture/native-engine/TABLE_MIGRATION.md).

**Tables, views and materialized views** use the `lakespace-migrate` tool
(`engine/crates/lakespace-migrate`). It never connects to StarRocks and never
deletes a source: the operator exports each table once writes to it have
stopped (its `SHOW CREATE TABLE` text, its rows as Parquet and its row count,
listed in `manifest.json`), and the tool works from that export.

```text
lakespace-migrate plan        --export DIR
lakespace-migrate load        --export DIR --targets FILE
lakespace-migrate verify      --export DIR --targets FILE
lakespace-migrate plan-views  --export DIR --names FILE
lakespace-migrate apply-views --export DIR --names FILE --gateway URL --user NAME [--ca FILE]
lakespace-migrate plan-tasks  --tasks FILE --names FILE
```

- `plan` maps each StarRocks table to its Iceberg v3 table and reports what
  cannot be kept exactly.
- `load` writes only into empty target tables that `CREATE TABLE` made
  through the gateway; `verify` compares the targets with the export.
- `plan-views` translates views and materialized views into LakeSpace SQL;
  `apply-views` creates them through the gateway, signed in as `--user` (the
  owner of the new objects) with the password in
  `LAKESPACE_MIGRATE_PASSWORD`.
- Each command prints its report as JSON and exits 0 when the result is
  complete (`EXACT`, `LOADED`, `VERIFIED`, `TRANSLATED` or `APPLIED`), 2 when
  it is `NOT_VERIFIED` or `NOT_COMPLETE`, and 1 on a refusal or error.

**Tasks.** Complete SQL-only task graphs move to the gateway's task scheduler
([Task Manager](08-task-manager.md)) with
`python -m app.modules.task_orchestration.ownership_migration`
(`export`, then `lakespace-migrate plan-tasks` to translate the bodies, then
`dry-run`, `apply`, `resume`, `rollback`, `rewrite-bodies`, `restore-bodies`).
Gateway statements run as the administrator `--actor` with `ACCOUNTADMIN`
active.

**Pipes.** The app's pipes move to gateway pipes
([Pipe Manager](09-pipe-manager.md)) with
`python -m app.modules.pipes.migration` (`export`, `plan`, `files`, `apply`,
`resume`). A pipe whose `INSERT INTO t SELECT *` reads one stage path becomes
`CREATE PIPE ... AS COPY INTO t FROM @stage ... ON_ERROR = SKIP_FILE`, and the
files it already loaded are carried over so they are not loaded twice; a
transformation in the `SELECT` is only reported.

Not covered: the export itself (the operator runs the StarRocks statements),
and the target's partition layout and sort order.

---

# Removed connector (historical)

The sections below describe the removed in-app connector. Its target was the
StarRocks engine with Ranger authorization; neither is part of LakeSpace now.

## Status

Source discovery, dry-run, planning, preflight, and execution are
implemented. The operator first enters the source address and optional secret reference,
then selects one or more databases returned by that source. The API persists
job state in `LAKESPACE_SYSTEM`; `lakespace-worker` performs source reads and target
mutations. Execution is always available; each job still requires omission
acknowledgement and an explicit confirmation phrase.

| Capability | v1 |
|---|---|
| Register a **source cluster** (host / port / username + secret reference) | ✅ |
| Enumerate databases / tables / views / MVs / functions / tasks / pipes / policies **on that source** | ✅ |
| Dry-run verdict per object (`migratable` / `lossy` / `skipped`) with reason | ✅ |
| Reconstruct DDL for table / view / MV / SQL function (db + global) | ✅ |
| Retarget DDL for a target database (qualify, repoint, strip/map properties) | ✅ |
| Dependency-ordered apply **plan** with a blocked list | ✅ |
| Audit rows for source registration, dry-run, and plan | ✅ |
| Detect the operator-provided `starrocks-cluster-sync` binary | ✅ (status only) |
| Batch execute with per-database progress | ✅ gated on #7 |

## API

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/v1/migration/capabilities` | Declares implemented phases and current execute gate |
| GET | `/api/v1/migration/engine` | Binary availability (no execution) |
| GET | `/api/v1/migration/sources` | List registered source clusters |
| POST | `/api/v1/migration/sources/test` | Test an unsaved source in the worker with a read-only `SELECT 1` |
| POST | `/api/v1/migration/sources` | Register a source cluster by address |
| POST | `/api/v1/migration/databases` | List databases visible on the registered source |
| POST | `/api/v1/migration/enumerate` | Enumerate a database's objects on a **registered source** |
| POST | `/api/v1/migration/dry-run` | Classify objects on a **registered source**; read-only |
| POST | `/api/v1/migration/plan` | Build a dependency-ordered apply plan; read-only |
| POST | `/api/v1/migration/preflight` | Check target privileges and shared storage; read-only |
| POST | `/api/v1/migration/execute` | Accept one database and return `202` + job ID; **gated on #7** |
| POST | `/api/v1/migration/execute-batch` | Accept 1–50 selected databases; return `202` and a job ID |
| GET | `/api/v1/migration/jobs/{id}` | Read job and per-database progress/results |

`source` is required on enumerate and dry-run. If it is missing the request is
rejected (`422`) and if it is unknown the request returns `404`; the local engine
is never used as a silent fallback.

The backend validates and submits a batch. The worker claims its job from
`LAKESPACE_SYSTEM.CONFIG_MIGRATION_JOBS`, checks the originating session and active
security context in Redis, then handles the selected databases in order. A
database can fail while others report their own outcomes; the job can finish
`succeeded`, `partial`, `failed`, or `interrupted`. Poll `GET /jobs/{id}` after
the `202` response. No password or encrypted password is stored in the job row.
Source connection tests, database discovery, enumerate, dry-run, plan, and preflight also run on the
worker; their HTTP routes wait a bounded time for the read result.
For password-protected sources, the worker needs access to the same secret
provider configuration as the backend; it resolves `secret_ref` when it opens
the source connection.
Whole-database dry-run, plan, and execute omit cluster-wide global functions
by default. Enumeration lists them, and a single-database request can select
one explicitly.

## Verdict rules

The rules live in `backend/app/modules/migration/verdicts.py` as pure functions
with no I/O. They are grounded in the NOVA-84 research on StarRocks 4.1.4
(commit pin `4a9848ed`).

| Object | Surface | Verdict |
|---|---|---|
| Base table | `information_schema.tables` (`TABLE_TYPE = 'BASE TABLE'`) | `migratable` (distribution props remapped) |
| View | `information_schema.views` + `SHOW CREATE VIEW` | `migratable` |
| Async materialized view | `information_schema.materialized_views` + **`SHOW CREATE MATERIALIZED VIEW`** | `migratable` |
| Sync materialized view | same surface | **`lossy`** — the statement emits only `CREATE MATERIALIZED VIEW ... AS SELECT` |
| Function (native SQL) | `SHOW FULL FUNCTIONS` | `lossy` — argument names are inferred |
| Function (non-native body) | `SHOW FULL FUNCTIONS` | `lossy` |
| TASK | `information_schema.tasks` | **`lossy`** — no `SHOW CREATE`; DDL is reconstructed |
| PIPE | `information_schema.pipes` | **`lossy`** — no `SHOW CREATE`; the `SELECT` body is lost |
| MASKING POLICY | `SHOW MASKING POLICIES` | **`skipped`** — no DDL export in 4.1.4 |
| ROW ACCESS POLICY | `SHOW ROW ACCESS POLICIES` | **`skipped`** — no DDL export in 4.1.4 |

**Why `skipped` is not an error.** Masking and row-access policies have no DDL
export at all. If they were silently dropped, an operator would believe the
migration was complete while the policies vanished. They are reported as
`skipped` with an explicit reason — the report exists to make that visible.

**Materialized views.** MVs are enumerated from
`information_schema.materialized_views`, **never** from
`information_schema.tables` (where StarRocks reports them as `VIEW`, which loses
their identity). Async MV DDL is read through `SHOW CREATE MATERIALIZED VIEW`,
the only surface that carries `REFRESH`, `PARTITION BY` and `PROPERTIES`.
`SHOW CREATE VIEW` on an async MV drops all three and is not used.

## Credential security

The invariant is AGENTS.md §2: credentials never appear in an API response, log,
`LAKESPACE_SYSTEM`, audit row, exception message, or frontend state.

- **A source is addressed by host/port/username plus an optional secret
  *reference*.**
  `LAKESPACE_SYSTEM.CONFIG_MIGRATION_SOURCES` has no password column; the password is
  fetched from the configured secret provider at call time
  (`app.modules.migration.source`) and lives in memory only. A broken reference
  fails closed and never falls back to another principal. The frontend never
  sends a password.
- **Every DDL string is filtered** through the existing
  `sql_guard.redact_sql_credentials` before it reaches a response. There is no
  second redactor (Ruling 3 hardening): one rule, one implementation.
  `SHOW CREATE MATERIALIZED VIEW` has no `hidePassword` equivalent, so a future
  or custom MV property holding a secret would be emitted verbatim — the
  LakeSpace-side filter is what closes that gap. It fails closed: a statement the
  redactor refuses becomes a placeholder, never the raw string.
- **`SanitizingJSONResponse`** is the response class on every endpoint, so a
  statement that somehow escaped the service is stripped at the boundary.

## Engine adapter (`starrocks-cluster-sync`)

`backend/app/modules/migration/engine.py` only checks whether an optional
operator-provided binary exists. It never executes the binary, uses
`subprocess`, or shells out. The current migration path uses LakeSpace's SQL planner
and data mover.

The binary's license is **not declared** (no `LICENSE`, no pom `<licenses>`, no
public source repo → all-rights-reserved by default). LakeSpace never bundles or
redistributes it. An operator may point `MIGRATION_CLUSTER_SYNC_BINARY` at a
local copy for status reporting; a missing binary is a typed, non-fatal
condition and does not block LakeSpace's assessment or execute path.

## Lossy / skipped list (v1)

This is the report the operator reviews before cutover:

- **Skipped (cannot migrate):** `MASKING POLICY`, `ROW ACCESS POLICY`.
- **Lossy (migrates with loss):** `TASK` (definition reconstructed), `PIPE`
  (`SELECT` body lost), sync materialized views (no `REFRESH`/`PROPERTIES`),
  SQL functions (argument names are inferred — no `SHOW CREATE FUNCTION` exists),
  non-native UDF bodies (jar/payload not carried).
- **Not migrated by this connector at all:** RBAC users/roles/grants (passwords
  are never exportable), `ACCOUNTADMIN` (**must not** be replicated), external
  catalog credentials, resource groups, storage volumes, session variables.

## Apply planning (`plan`)

`retarget.py` and `planner.py` turn the collected definitions into an executable,
dependency-ordered plan. Both are **pure** — no I/O, no execution.

**Retargeting** (`retarget.py`) rewrites a source `SHOW CREATE` statement for the
target:

- **Qualifies** the created object with the target database. `SHOW CREATE` emits
  an unqualified name (``CREATE TABLE `t` …``); internal references keep the
  source database.
- **Repoints** `source_db.object` references to the target. A reference to any
  other database is left untouched — an external dependency, not something LakeSpace
  invents.
- **Preserves semantic clauses**: `SECURITY`, `REFRESH`, `PARTITION BY`,
  `DISTRIBUTED BY`, `DUPLICATE KEY`.
- **Strips deployment-specific `PROPERTIES`** (`replication_num`,
  `replicated_storage`, `storage_medium`, `compression`,
  `fast_schema_evolution`, …). `replication_num` is special: it is **remapped** to
  the target's safe backend count when known (a multi-BE source must not produce
  a table a 1-BE target cannot place); otherwise it is dropped.
- **Refuses** with `RetargetError` when a statement cannot be retargeted with
  confidence. A silently mis-rewritten statement is worse than one the operator
  fixes by hand.

**Planning** (`planner.py`) emits steps in dependency order:

```
database → table → view → materialized_view → function
```

A view may reference a table or another view; an MV is built on tables; a
function may be called from a body. Objects with no usable definition (some
tasks, pipes, policies, non-native UDFs) are reported as **blocked** with a reason —
never silently dropped.

The plan is surfaced by `POST /api/v1/migration/plan`. The batch apply path is
`POST /api/v1/migration/execute-batch`, described below.

## Execute (gated on #7)

`POST /api/v1/migration/execute-batch` accepts 1–50 unique source database
names and responds `202` with a job ID. The worker builds and applies each
database's plan against LakeSpace's local target, then persists each database's
status and counts. `GET /api/v1/migration/jobs/{id}` reports `queued`,
`running`, `succeeded`, `partial`, `failed`, or `interrupted` and the current
database. A single-database `POST /execute` compatibility route also queues a
worker job and responds `202`.

Two gates are enforced before submission and again when needed in the
worker:

1. **Omission acknowledgement** — `acknowledge_omissions=true` is required. The
   report is the product; executing without reading it is refused → `422`.
2. **Confirmation** — when `MIGRATION_EXECUTE_REQUIRE_CONFIRMATION` is set
   (default True), batch `confirmation` must equal
   `MIGRATE <number of selected databases> DATABASES` → `422`. The single-DB
   route still requires its target database name.

The HTTP process performs no source enumeration, DDL, export, or import during
execution. `lakespace-worker` claims a durable job from `LAKESPACE_SYSTEM`, resolves the
originating session from Redis, and runs under that user's active role. The job
record contains request options and progress, never a password or encrypted
password. If the session disappears or its security context changes before
claim, execution fails closed.

### Preflight (fail fast)

`POST /api/v1/migration/preflight` asks the access-control service whether
Ranger policies allow the caller's **active role** each access the plan needs
and, for data movement, reports whether a transfer stage is configured. Native
StarRocks grants (`SHOW GRANTS`) are never consulted: they authorize nothing in
strict Ranger mode. It is **pure analysis over a read** — nothing is created.

- Only privileges relevant to the plan are required (a tables-only plan does not
  demand `CREATE VIEW`/`CREATE FUNCTION`).
- Each privilege is checked at its Ranger resource level: `create database` on
  the catalog, `create table`/`create view`/`create materialized view`/
  `create function` on the target database, and `insert`/`select` on every
  target table. Wildcards and exclusions follow Ranger's matching.
- The check fails closed: a deny item, a conditional or time-bounded policy, a
  column-scoped item, a missing active role, or an unreachable Ranger reports
  the access as missing.
- **Execute runs the preflight first** (``MIGRATION_EXECUTE_PREFLIGHT``, default
  on) against the exact plan it is about to run, and refuses with **409** rather
  than half-applying. The response names the missing privilege and why it is
  needed.

### Task reconstruction

StarRocks has no `SHOW CREATE TASK`. `information_schema.tasks` exposes
`SCHEDULE` and `DEFINITION` (its filter column is `DATABASE`, not
`DATABASE_NAME`), so `verdicts.reconstruct_task_ddl` rebuilds a `CREATE TASK`.
It is a first-class plan step (after functions), retargeted to the target
database, and stays **lossy** — properties and the exact original statement may
differ. A task without a schedule or body yields no definition rather than an
invalid statement. PIPEs cannot be reconstructed: `information_schema.pipes` has
no SELECT body.

### Data movement (11-C)

`include_data=true` copies rows after the schema is applied. The move is
storage-agnostic and reuses the `@stage` mechanism:

1. **Export** on the source: `INSERT INTO FILES('path'='s3://<bucket>/migration-staging/<run>/<db>/<table>/', 'format'='parquet', ...) SELECT <cols> FROM src.t`.
2. **Import** on the target: `INSERT INTO target.t SELECT <cols> FROM FILES('path'='.../*.parquet', ...)`.
3. **Verify** on both sides: row count plus an order-independent
   `SUM(CAST(numeric AS DOUBLE))` digest. A mismatch is reported, not hidden.

Both clusters must reach the same object storage. The FILES() parameter set
mirrors the `@stage` builder: localhost endpoints are rewritten to the Docker
service name. Clusters on separate Docker networks need an endpoint reachable
from both engines. Path-style access is required for MinIO/S3-compatible
storage. Each table yields a `data` result (rows exported/imported, verified,
digest match, errors); `rows_moved` counts only verified copies. The copy is
per-table (not chunked) in this version.

Behaviour:

- **Runs as the caller**, through the shared `query_service` pipeline. Ranger is
  the real authority: a caller whose active role lacks `create database` /
  `create table` / … on the target is refused by preflight, not given a
  privileged bypass. A migration operator's role needs Ranger policies for
  `create database` on `default_catalog` and `create table`, `create view`,
  `create materialized view` on the target database.
- **Per-object results** — each step reports `ok` / `failed` with the engine
  error message. A failing step does not abort the rest, so a partial run is
  fully visible.
- **Repeatable schema steps** — supported object DDL carries `IF NOT EXISTS`;
  `CREATE TASK` has no such form on StarRocks 4.1.4 and needs review before a
  re-run.
- **Audited** — queue, execute, and terminal job outcomes write
  `LAKESPACE_SYSTEM.AUDIT_LOG` rows.
- **Nothing is retargeted at execute time from client input** — the plan is
  recomputed from the source, so a stale client plan cannot be applied.

## Module layout

```
backend/app/modules/migration/
├── __init__.py
├── schemas.py      # API contract (verdicts, requests/responses)
├── verdicts.py     # Pure classification rules + function reconstruction (no I/O)
├── retarget.py     # Pure DDL retargeting for the target (no I/O)
├── planner.py      # Pure dependency-ordered apply planning (no I/O)
├── preflight.py    # Pure Ranger access requests/analysis (no I/O)
├── data_mover.py   # Pure data-copy SQL builders + copy plan (no I/O)
├── source.py       # Resolve a registered source into a real connection
├── engine.py       # starrocks-cluster-sync adapter (status only)
├── repository.py   # Source metadata reads + LAKESPACE_SYSTEM registry
├── jobs.py         # Durable job state + short-lived session link
├── job_worker.py   # Job claim and worker-side operation dispatch
├── service.py      # Orchestration + credential filtering + audit
└── router.py       # HTTP submission, read responses, and job status
```

Tests: `backend/tests/unit/test_migration_connector.py`,
`backend/tests/unit/test_migration_retarget.py`,
`backend/tests/unit/test_migration_data_mover.py`, and
`backend/tests/unit/test_migration_preflight.py` (unit, no engine);
`backend/tests/integration/test_migration_l3.py` (real StarRocks 4.1.4),
including execute end-to-end, idempotency, and data movement with count/digest
verification. The existing L3 suite registers the same test engine as source
and target; it does not by itself prove an independent source cluster can
reach shared storage or the target. Report any skipped data-copy test as a
coverage gap, not as a pass.

## Limitations

- Sync materialized views are not listed by
  `information_schema.materialized_views` on 4.1.4; if the engine reports one it
  is classified `lossy`, but the connector does not synthesise entries the
  engine does not expose.
- Policy enumeration is best-effort: `SHOW MASKING POLICIES` /
  `SHOW ROW ACCESS POLICIES` may be absent on some builds, in which case the
  report is empty rather than wrong.
- Data movement needs object storage that both clusters can reach.
- `SHOW CREATE FUNCTION` does not exist on 4.1.4. SQL UDFs are reconstructed from
  `SHOW FULL FUNCTIONS`; argument names are inferred from the body's backticked
  identifiers, which is why the verdict is `lossy`, not `migratable`.
- Execute is implemented but **disabled by default**; the operator opens the gate
  after a restorable backup exists (#7). The flag is the operator's
  acknowledgement, not a guarantee LakeSpace can enforce.
- Batch requests allow 1–50 unique databases. A valid originating session
  must remain available until the worker claims the job; logout, expiry, or
  security-context change makes the job fail closed.
- The copy is per-table and not chunked: a large table is one export and one
  import, with no retry or parallelism yet.
- Pipe definitions and non-native UDF bodies are still `blocked`, so a cutover
  omits them by design — visible in the plan's blocked list.
- Task reconstruction is best-effort and `lossy`; some engine builds disable
  tasks entirely, in which case none are enumerated.
