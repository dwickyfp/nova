# Module 08: Task Manager

> Manage asynchronous ETL tasks: SUBMIT TASK, ALTER TASK, task runs, scheduling.

---

## Task Concepts

| Concept | Description |
|---------|-------------|
| **Task** | Template for an async ETL job (INSERT, CTAS) |
| **TaskRun** | Single execution instance of a task |
| **Schedule** | One-shot or periodic (SCHEDULE EVERY) |

> **Statement surface.** The only task statement StarRocks 4.1.1 has is
> **`SUBMIT TASK`**. `CREATE TASK` is **not** an engine statement (`No viable
> statement for input 'CREATE TASK'`), and neither is `DROP TASK` or `SHOW TASKS`
> — see `docs/GUIDE_OBJECTS.md`. Everything sent to the engine uses `SUBMIT TASK`.
>
> LakeSpace now also parses the **LakeSpace surface** `CREATE TASK … AFTER / FINALIZE / WHEN
> / SCHEDULE / OVERLAP_POLICY` and lowers it to `CONFIG_TASK*` metadata (Phase 9,
> stage 1 grammar + stage 2 lowering, NOVA-54). That statement is **LakeSpace-only**:
> it is intercepted in the query pipeline and **never reaches the engine**. See
> "LakeSpace `CREATE TASK` surface" below. The design lives in
> `docs/specs/nova-23-task-orchestration-design.md`.

### Task States

Verified against a live StarRocks 4.1.1 engine (NOVA-23, 2026-09-17):

> **There is no `STATE` column on `information_schema.tasks`.** Its columns are
> `TASK_NAME`, `CREATE_TIME`, `SCHEDULE`, `CATALOG`, `DATABASE`, `DEFINITION`,
> `EXPIRE_TIME`, `PROPERTIES`, `CREATOR`. The `ACTIVE` / `PAUSE` values below were
> never observable, and `SHOW TASKS` is not a statement in 4.1.1 either
> (`No viable statement for input 'SHOW TASKS'`). Suspend/resume state is **not
> queryable** through a documented surface; infer it from the `SCHEDULE` string and
> your own bookkeeping.

| State | Description |
|-------|-------------|
| `ACTIVE` | Task is registered and ready — **not a queryable column** |
| `PAUSE` | Task is suspended — **not a queryable column** |

Suspended tasks: `ALTER TASK ... SUSPEND` stops future scheduled runs and
`... RESUME` restarts them (verified: run count stayed flat for 25 s after SUSPEND,
then advanced after RESUME).

### TaskRun States

| State | Description |
|-------|-------------|
| `PENDING` | Waiting in queue |
| `RUNNING` | Currently executing |
| `SUCCESS` | Completed successfully |
| `FAILED` | Execution failed |
| `MERGED` | Merged with newer pending task |
| `SKIPPED` | No data changes detected (MV refresh) |

---

## Operations

### Create Task

```sql
-- One-shot task
SUBMIT TASK etl_step1 AS
INSERT INTO staging SELECT * FROM raw_data;

-- Periodic task
SUBMIT TASK etl_hourly
SCHEDULE EVERY(INTERVAL 1 HOUR)
AS INSERT INTO agg_table SELECT * FROM staging;

-- With start time
SUBMIT TASK etl_daily
SCHEDULE START('2026-01-01 00:00:00') EVERY(INTERVAL 1 DAY)
AS INSERT OVERWRITE agg_table SELECT * FROM staging;
```

**Verified schedule surface (live 4.1.1, NOVA-23):** the only accepted schedule
forms are `MANUAL` (omit the clause), `SCHEDULE EVERY(INTERVAL …)`, and
`SCHEDULE START('<literal>') EVERY(INTERVAL …)`.

**There is no cron support.** `SCHEDULE = 'USING CRON 0 * * * * UTC'` is rejected
with `Unexpected input '='`; the parser only knows `EVERY` and `START`. Cron — the
user's primary requested trigger — therefore has **no native StarRocks primitive**
and must be implemented by LakeSpace. `START` also requires a single-quoted literal, not
an expression: `START(CURRENT_TIMESTAMP + INTERVAL 15 SECOND)` is rejected.

`START` literals are interpreted in the **session/engine timezone** (`@@time_zone`,
default `Asia/Jakarta`), not UTC — verified: a literal built from the local wall
clock fired at the expected wall-clock second, while an equal UTC literal fired
7 h later. Any LakeSpace scheduler must pin the timezone explicitly rather than assume
UTC.

### LakeSpace `CREATE TASK` surface (NOVA-54, Phase 9)

LakeSpace parses a Snowflake-shaped `CREATE TASK` and lowers it to `CONFIG_TASK*`
metadata. The statement is intercepted in the query pipeline and **never sent to
the engine**; each node's `SUBMIT TASK` is built by the worker from the stored
body at execution time.

**A task is scoped to a `database.schema`, like a stage.** The task name is a
qualified name (`database.schema.task`); the explorer shows a **Tasks** node
under each schema, and two schemas may each hold a task of the same name without
colliding. A graph is **single-schema**: `AFTER` / `FINALIZE` reference a bare
task name resolved in the same `database.schema`, and a qualified parent is
rejected rather than silently stripped. The graph id is the root's qualified
name, so a graph run is unambiguous across schemas.

> **Scope & identity.** Stored columns `CONFIG_TASKS.database_name` +
> `schema_name`; a name that omits the scope falls back to the session's
> database/schema. This mirrors `CONFIG_STAGES`, which is already
> schema-scoped, and keeps the single-database rule (`NOVA_SYSTEM` owns state).

```sql
-- Cron root task in analytics.etl (LakeSpace cron, not an engine cron)
CREATE TASK analytics.etl.etl_root
  SCHEDULE = 'USING CRON 0 2 * * * Asia/Jakarta'
  AS INSERT OVERWRITE agg_daily SELECT * FROM staging;

-- Dependency edge: parent is a bare name in the same schema
CREATE TASK analytics.etl.etl_clean
  AFTER etl_root
  AS INSERT OVERWRITE agg_clean SELECT * FROM agg_daily;

-- Multiple parents and a condition
CREATE TASK analytics.etl.etl_join
  AFTER etl_a, etl_b
  WHEN load_count > 0
  OVERLAP_POLICY = 'QUEUE'
  AS INSERT INTO etl_log SELECT 1;

-- Finalizer
CREATE TASK analytics.etl.etl_notify
  FINALIZE etl_root
  AS INSERT INTO etl_log SELECT 1;
```

Clause rules enforced by the lowering (the grammar accepts more than the surface
allows):

| Rule | Detail |
|---|---|
| **Scope** | The task name is `database.schema.task`; `schema.task` uses the session database, `task` uses the session database/schema. A four-part name is rejected. |
| **A database is required** | With no session database and no `database.schema.task` name, `CREATE TASK` is refused: an unscoped task could never run. |
| **Unique names** | A task name is unique within its `database.schema`; creating it again is refused until `DROP TASK` removes it. |
| **Order** | `AFTER`, `FINALIZE`, `WHEN`, `OVERLAP_POLICY`, `SCHEDULE`, `LANGUAGE`, `RUNTIME_VERSION`, `PACKAGES` — any other order is rejected. |
| **No duplicates** | Each clause appears at most once. |
| **`SCHEDULE`** | `SCHEDULE = '<cron>'` maps to `schedule_kind="cron"`; an optional `USING CRON` prefix and an optional trailing IANA zone are accepted (`'0 2 * * * Asia/Jakarta'`). `SCHEDULE EVERY(INTERVAL …)` maps to `interval`. Invalid cron, zero interval, and unknown timezone are rejected before anything is stored. `SCHEDULE START(…) EVERY(…)` is rejected because LakeSpace cannot honor its start time yet. |
| **`OVERLAP_POLICY`** | One of `skip` / `queue` / `allow` (case-insensitive). Anything else is rejected. Defaults to `skip`. |
| **`FINALIZE` / `OVERLAP_POLICY` spelling** | `FINALIZE b` and `FINALIZE = b` are the same clause. |
| **`WHEN`** | Stored verbatim, so `AND`/`OR` structure is preserved. A `WHEN` that calls `SYSTEM$STREAM_HAS_DATA` is compiled instead: only those calls combined with `AND`, `OR`, `NOT` and parentheses, each with one literal stream name; anything else is refused. See "Stream-triggered tasks". |
| **Body** | One `CTAS | INSERT | CACHE SELECT` statement (a native one-shot task), a statement block (`BEGIN …; …; END` or `$$ …; … $$`), or Python (`LANGUAGE PYTHON … AS $$ … $$`). See "Script and Python tasks" below. A bare `AS SELECT`, `UPDATE`, `DELETE` or `MERGE INTO` is not a single-statement body; put it in a block. AI/ML function calls can parse inside an `INSERT` query, but execution requires the corresponding engine UDF and configured provider/model. |
| **Cycles** | A statement that would close a cycle in the merged graph is rejected and rolled back. Cycle detection is scoped to the task's `database.schema`. |
| **`AFTER`** | One task cannot depend on itself; a repeated parent is rejected; a parent must be a bare name in the same schema (a qualified parent is rejected). |

`OVERLAP_POLICY` values are validated against the LakeSpace enum
(`backend/app/modules/task_orchestration/schemas.py`); `FINALIZE` edges are stored
with `edge_kind='finalize'` and excluded from the dependency adjacency until the
scheduler/worker wiring lands (PR 3b).

An `@stage` reference in a **single-statement** body is rejected even though
the LakeSpace grammar can parse it. Translating the stage to `FILES(...)` before
native `SUBMIT TASK` would persist injected storage credentials in StarRocks
task definitions. The worker also rejects old stored stage tasks before
submission. Put the statement in a `BEGIN … END` block instead: a block runs
through LakeSpace's SQL path, which resolves stage credentials at execution time and
never stores them.

### `EXECUTE TASK`

```sql
EXECUTE TASK analytics.etl.etl_root;
EXECUTE TASK etl_root;              -- session database.schema
```

Queues one manual run of the task's graph now, exactly like the Run button
(`POST /graphs/{graph_id}/runs`, shared code in
`task_orchestration/router.py:enqueue_manual_run`): the caller's active role
must be the graph's owner role, the run uses the caller's LakeSpace session, and
the root's `OVERLAP_POLICY` applies (`skip` refuses while a run is active). It
returns as soon as the run is queued, with `task`, `run_id`, `state` and
`trigger`; progress and results are in Tasks.

As in Snowflake, a run starts at the top of a graph. Only a root or standalone
task can be executed; naming a task that runs `AFTER` another is refused with
the root to execute instead. A graph is the unit of a run, so executing one
root of a graph with several roots runs the whole graph. An unknown task and a
task the caller's role does not own answer the same way. `EXECUTE TASK` is a
LakeSpace statement (`novaExecuteTaskStatement`); it never reaches the engine. It is
not allowed inside a task script.

### `DROP TASK`

```sql
DROP TASK analytics.etl.etl_clean;
DROP TASK IF EXISTS etl_clean;      -- session database.schema
```

A name that matches a LakeSpace task (scoped exactly like `CREATE TASK`) removes
that task and the edges that make it a child, so it can be created again.
Refused when the caller's active role does not own it, when other tasks run
`AFTER` or `FINALIZE` it (drop those first), or while its graph has a pending
or running run. Run history is kept. Any other name is the engine's own task
(a `SUBMIT TASK` template) and the statement goes to StarRocks unchanged, with
the same confirmation as before (`DROP TASK` drops an object, so the
Workspace asks first). Audited like `CREATE TASK`.

### Lifecycle: tasks start suspended

As in Snowflake, a new LakeSpace task is created **suspended**: it never runs on its
schedule or stream until its root is resumed. `EXECUTE TASK` and the Run button
still run a suspended graph once.

```sql
ALTER TASK analytics.etl.etl_root RESUME;
ALTER TASK etl_root SUSPEND;          -- session database.schema
ALTER TASK IF EXISTS etl_root RESUME;
```

Only the root (or a standalone task) carries the state; resuming or suspending
a child is refused with the root to use. The caller's active role must own the
task. A name that is not a LakeSpace task goes to the engine unchanged (its own
`SUBMIT TASK` templates). The Tasks page shows a **Suspended** badge and a
Resume/Suspend button on scheduled and stream graphs
(`POST /graphs/{graph_id}/lifecycle`).

### `SHOW TASKS` and `DESCRIBE TASK`

```sql
SHOW TASKS;                          -- every LakeSpace task your role owns
SHOW TASKS IN analytics.etl;         -- one database.schema (or IN analytics)
DESCRIBE TASK analytics.etl.etl_root;
```

`SHOW TASKS` returns name, database, schema, state (`STARTED`/`SUSPENDED`),
schedule kind and schedule, `WHEN`, language, owner role, last run state and
created time. `DESCRIBE TASK` returns one property per row, including the
redacted body, Python packages, and for a stream task the offset and head of
each stream it reads. Admins see every task; others see tasks their active role
owns, so an unknown task and someone else's answer the same way.

### Stream-triggered tasks

A task with a stream `WHEN` and no `SCHEDULE` runs when its
[Streams](sql_docs/13-nova-streams.md) have data (`schedule_kind = 'stream'`):

```sql
CREATE TASK analytics.etl.orders_cdc
  WHEN SYSTEM$STREAM_HAS_DATA('analytics.orders_stream')
  AS INSERT INTO analytics.order_events
     SELECT order_id, amount, METADATA$ACTION FROM analytics.orders_stream;

ALTER TASK analytics.etl.orders_cdc RESUME;
```

- **Triggering is level-based.** Every scheduler tick the planner evaluates the
  compiled `WHEN` against each stream's verified head and committed offset, so a
  restart or a lost notification cannot lose data. A tick that finds data
  creates one run whose id comes from what it observed (stream, offset, head):
  duplicate ticks and workers create one run, not several.
- **No hot loop.** A run that succeeds without consuming its stream does not
  start again until the stream changes. `DESCRIBE TASK` shows the warning
  `STREAM_NOT_CONSUMED` for this case. A failed run is retried with exponential
  back-off (from `STREAM_TRIGGER_MIN_INTERVAL_SECONDS`, 30 s, up to an hour), and
  runs of one graph are at least that interval apart.
- **The worker checks `WHEN` again** before the root runs, and skips the run when
  it is false. A blocked or invalid stream is an error, never `FALSE`.
- **Streams are bound at creation.** The stream must exist and the creator's
  role must read it. The task stores each stream's identity, so a stream that is
  dropped and recreated with the same name does not trigger the old task.
- `SCHEDULE` together with a stream `WHEN` makes a scheduled task that checks
  the stream on each occurrence (Snowflake's behavior). A `WHEN` with only
  `NOT SYSTEM$STREAM_HAS_DATA(…)` needs a `SCHEDULE`.
- A one-statement body that reads a stream runs through LakeSpace's SQL path (like a
  block), because consuming a stream needs LakeSpace's offset handling. Runs use the
  task's bound schedule account, exactly like scheduled runs.

### Script and Python tasks

Snowflake runs several statements in a task through a Snowflake Scripting
block, and Python through a stored procedure the task `CALL`s (with
`LANGUAGE PYTHON RUNTIME_VERSION … PACKAGES = (…)`). LakeSpace keeps both in the
task itself:

```sql
-- Several statements, run in order. Each ends with `;`.
CREATE TASK sales.etl.close_day AS BEGIN
  UPDATE orders SET status = 'closed' WHERE order_date < CURRENT_DATE();
  INSERT INTO daily_totals SELECT order_date, SUM(amount) FROM orders GROUP BY order_date;
END;

-- The same statements between $$ and $$ (LANGUAGE SQL is the default).
CREATE TASK sales.etl.close_day_2 AS $$
  UPDATE orders SET status = 'closed' WHERE order_date < CURRENT_DATE();
  INSERT INTO daily_totals SELECT order_date, SUM(amount) FROM orders GROUP BY order_date;
$$;

-- Python with lakespace, in its own runtime.
CREATE TASK sales.etl.score_customers
  SCHEDULE = 'USING CRON 0 2 * * * Asia/Jakarta'
  LANGUAGE PYTHON
  RUNTIME_VERSION = '3.12'
  PACKAGES = ('scikit-learn==1.5.2', 'tabulate')
AS $$
import lakespace
con = lakespace.connect()
df = con.sql("SELECT * FROM nova.sales.customers").df()
df["score"] = df["orders"] / df["orders"].max()
con.write(df, "nova.sales.customer_scores", mode="overwrite")
print(f"scored {len(df)} customers")
$$;
```

Stored as `CONFIG_TASKS.handler` = `sql_script` or `python`, with
`handler_config` (JSON, never a credential) holding the statements in order,
or the runtime version and package pins. `definition` holds the script text
or Python source shown by **View SQL / View Python** in Tasks. Script and
Python nodes are not native engine tasks (`CONFIG_TASK_RUNS.delegated =
false`); their outcome comes from LakeSpace itself, and `CONFIG_TASK_RUNS.output`
keeps what the node reported (a script's statement summary, the tail of what
Python printed), shown under the node in run history.

**Statement blocks** (`task_orchestration/script_task.py`):

- Checked at `CREATE TASK`: every statement parses on its own, passes the SQL
  guard (ACCOUNTADMIN protection and the other blocked forms), carries no
  literal credential, and is not one of the statements a task may not run:
  `CREATE/ALTER/DROP TASK`, `EXECUTE TASK`, `SET ROLE`, `SET DEFAULT ROLE`,
  `EXECUTE AS`, `BEGIN`, `COMMIT`, `ROLLBACK`. At most 100 statements.
- A block that updates, deletes or drops asks for confirmation once, when the
  task is created (the effects of `CREATE TASK` include its statements'
  effects); every run executes what was confirmed.
- At run time the worker opens the run's connection exactly as for a native
  node (manual: the caller's session; scheduled: the role-bound service
  account through the worker's impersonation), activates the owner role,
  selects the task's database, and runs the statements through
  `QueryService.execute_statements` on that connection. So each statement gets
  Ranger policy, the SQL guard, `@stage` resolution, `MERGE INTO` and audit as
  in a worksheet, and `USE` carries forward within the run.
- It stops at the first failing statement and fails the node with
  `Statement k of n failed: …`. Statements already run are kept: the pinned
  engine has no transaction that spans DDL and DML, so nothing is rolled back.
- Bounded by `WORKER_TASK_POLL_TIMEOUT_SECONDS`, with the node heartbeat
  stamped every 10 s.

**Python tasks** (`task_orchestration/python_task.py`):

- Checked at `CREATE TASK`: the code compiles (syntax only), is at most 512 KB,
  `RUNTIME_VERSION` is the runtime image's interpreter (`3.12`, the default),
  and every package is written `name` or `name==version` and is on
  `NOTEBOOK_PACKAGE_ALLOWLIST` (at most 30, no duplicates). Snowflake's preview
  range specifiers are not accepted; omit the version for the newest one the
  allowlist allows. Packages are checked against the allowlist again on every
  run, so removing one from the allowlist stops the tasks that need it.
- Each run gets a new sandbox from the notebook runtime image
  (`NOTEBOOK_RUNTIME_IMAGE`, `NOTEBOOK_RUNTIME_CPU/MEMORY`), so the code has
  what a notebook kernel has: `lakespace.connect()` with every catalog the run's
  role sees, `con.write` / `con.merge_into` / `con.put` done by LakeSpace as the run's
  user, and pandas, numpy, pyarrow, polars and DuckDB preinstalled. A pinned
  version that conflicts with those preinstalled libraries fails the install.
- Identity: a manual run reads and writes as the person who started it; their
  session must still have the owner role active, or the run fails instead of
  switching roles. A scheduled run first proves the worker may impersonate the
  role-bound service account with the owner role (the same check as a
  scheduled SQL node), then hands the sandbox a token for a delegated session
  that the MySQL proxy opens through that same impersonation.
- The sandbox gets a data token of purpose `task`
  (`access_control/data_tokens.py`), bound to that session and to the run's
  sandbox (`lakespace:task:rt:<runtime id>`): it stops verifying when the run ends.
  The proxy accepts it only from `NOTEBOOK_SANDBOX_NETWORKS` and treats the
  connection like a notebook's. Egress is the proxy only; the package index is
  open only while the task's packages install.
- Fails the node on a Python exception (`Name: value`, the traceback's last
  lines and the tail of the output), on an install failure, when LakeSpace data is
  unreachable, or after `TASK_PYTHON_TIMEOUT_SECONDS` (default 3600; the kernel
  is interrupted). The sandbox is removed when the run ends; a worker that dies
  mid-run leaves it to expire at its lifetime (timeout + 10 min), and the
  reconciler fails the node when its heartbeat stops. The notebook reconciler
  ignores task sandboxes (runtime ids `task-…`).
- Needs the notebook runtime service (`OPENSANDBOX_API_KEY`) and
  `NOTEBOOK_PROXY_ADDRESS`; without them a Python node fails with a message
  naming what is missing.

**Statement splitting.** A `BEGIN … END` block of a `CREATE TASK` and any
`$$ … $$` body (also `CREATE FUNCTION … AS $$ … $$`) are one statement to the
script splitters (`common/sql_guard.py:split_sql_statements` and the Workspace
editor's `sql-statements.ts`). Inside a block, `CASE … END` is tracked so its
`END` does not close the block. The `db.default.table` rewrite leaves `$$`
bodies alone, so Python is stored as written.

LakeSpace treats cron times as local wall-clock times in the task timezone. A
nonexistent DST time is skipped; a repeated DST time fires once for each real
instant. An occurrence exactly equal to the task creation instant is excluded.

### Alter Task (v4.1)

Engine tasks (`SUBMIT TASK`); for a LakeSpace `CREATE TASK` task see "Lifecycle:
tasks start suspended" under the LakeSpace surface.

```sql
-- Suspend
ALTER TASK etl_task SUSPEND;

-- Resume
ALTER TASK etl_task RESUME;

-- Update properties
ALTER TASK etl_task SET ('session.query_timeout' = '5000');

-- With IF EXISTS
ALTER TASK IF EXISTS etl_task SUSPEND;
```

### Drop Task

Engine tasks (`SUBMIT TASK`); for a LakeSpace `CREATE TASK` task see
"`DROP TASK`" under the LakeSpace surface.

```sql
DROP TASK etl_task;
DROP TASK IF EXISTS etl_task;
DROP TASK etl_task FORCE;  -- force drop pipe-internal tasks (v4.1)
```

### Authorization model (verified, NOVA-23)

Privileges are checked **at `SUBMIT TASK` time, against the submitting user's
identity** — not at run time and not against a service account. Verified:

- An unprivileged user (`'nova_limited'@'%'`, no grants) submitting a task whose
  body needs `INSERT` on `dst` is rejected immediately:
  `Access denied; you need (at least one of) the INSERT privilege(s) on TABLE dst`.
  The task row is never created.
- Granting that same `INSERT` privilege makes the identical `SUBMIT TASK` succeed.
- The submitter is recorded verbatim: `information_schema.tasks.CREATOR` holds
  `'nova_limited'@'%'`.

This is good news for LakeSpace: **the engine already enforces RBAC on task definition**,
so a LakeSpace DAG layer that creates each task under the requesting user's connection
inherits that enforcement for free. Note the corollary — the run executes with the
creator's identity, so a privilege revoked after `SUBMIT` is not re-checked at run
time.

The engine also **filters reads by the caller's privileges**: a user with no grants
on the task's database sees an empty `information_schema.tasks`, while root sees the
row.

> **Fixed (NOVA-34 / D9.8).** LakeSpace used to leak all tasks: `TaskService._connect()`
> opened a **root** connection with `STARROCKS_ROOT_USER` and the router passed only
> `get_current_user` for authentication, so the caller was never threaded into the
> query. `TaskService` now takes an injected `asyncmy` connection as the first
> argument of every method, and the router supplies it through
> `get_user_connection` (`backend/app/core/deps.py`) — the pattern `users` and
> `object` browsing already use. `GET /tasks` and the rest of the task surface now
> run as the calling user, and the engine's privilege filter applies. There is no
> root connection left in `backend/app/modules/tasks/`.
>
> `get_user_connection` itself had a latent bug — it did `await db.user_conn(...)`
> on an `@asynccontextmanager` factory, which raises `TypeError` at request time.
> It is corrected to `async with db.user_conn(...) as conn:`.

### Show Tasks

```sql
-- List all tasks
SELECT * FROM information_schema.tasks;

-- Task run history
SELECT * FROM information_schema.task_runs;

-- Task run details (MV-specific)
SELECT
    TASK_NAME,
    CREATE_TIME,
    get_json_string(EXTRA_MESSAGE, '$.refreshMode') AS refresh_mode,
    get_json_string(EXTRA_MESSAGE, '$.mvPartitionsToRefresh') AS mv_partitions
FROM information_schema.task_runs
WHERE TASK_NAME LIKE 'mv-%';
```

### Inspect Task Manager

```sql
-- Global pending/running task status
SELECT inspect_task_runs();
```

---

## Task Manager UI

### Task List

```
┌─ Tasks ─────────────────────────────────────────────────┐
│                                                          │
│  [+ Create Task]                                         │
│                                                          │
│  Name         Status   Schedule    Last Run   Actions    │
│  etl_step1    ACTIVE   Manual      2m ago ✅  [⏸][🗑]  │
│  etl_hourly   ACTIVE   Every 1h    15m ago ✅ [⏸][🗑]  │
│  etl_daily    PAUSE    Every 1d    —          [▶][🗑]   │
│  mv_refresh   ACTIVE   Auto        5m ago ✅  [⏸][🗑]  │
└──────────────────────────────────────────────────────────┘
```

### Task Run History

```
┌─ Task Runs: etl_hourly ─────────────────────────────────┐
│                                                          │
│  Run ID    Created       Finished      Status   Duration │
│  #142      18 Jun 14:00  18 Jun 14:02  ✅       2m      │
│  #141      18 Jun 13:00  18 Jun 13:01  ✅       1m      │
│  #140      18 Jun 12:00  18 Jun 12:00  ❌       0s      │
│          Error: key size exceeded                         │
│  #139      18 Jun 11:00  18 Jun 11:02  ✅       2m      │
└──────────────────────────────────────────────────────────┘
```

### Task Concurrency

Verified against a live StarRocks 4.1.1 engine (NOVA-23, 2026-09-17). These are
**FE configs**, read via `ADMIN SHOW FRONTEND CONFIG LIKE '%task%'` — **not**
session variables. A plain `SHOW VARIABLES LIKE 'task_…'` returns nothing for them
(and a broad `SHOW VARIABLES LIKE '%task%'` only ever includes them intermittently,
which is a trap: do not validate them that way). The earlier
`task_runs_ttl_second = 86400` figure in this doc was **wrong**; the engine default
is **604800 (7 days)**.

| Config | Default | Description |
|--------|---------|-------------|
| `task_runs_concurrency` | 4 | Max parallel TaskRuns |
| `task_runs_queue_length` | 500 | Max pending TaskRuns |
| `task_ttl_second` | 86400 | Task TTL (one-shot) |
| `task_runs_ttl_second` | **604800** | TaskRun TTL — **7 days**, not 24 h |
| `task_runs_max_history_number` | 10000 | Max TaskRun history retained |
| `task_runs_timeout_second` | 14400 | TaskRun execute timeout (4 h) |
| `task_min_schedule_interval_s` | 10 | Minimum schedule interval |
| `task_check_interval_second` | 60 | Interval of task background scheduled jobs |
| `max_task_consecutive_fail_count` | 10 | Consecutive failures before the task **auto-pauses** |
| `enable_task_history_archive` | true | Task run history archiving |

**TaskRun history cannot be deleted.** There is no `CLEAR TASK RUNS` statement
(rejected at parse) and `DELETE FROM information_schema.task_runs` fails with
`Where clause is not set`. Dropping a task does **not** delete its run rows — they
persist until TTL/archive. Any LakeSpace UI that drops a task must not assume the run
history went with it.

`task_check_interval_second = 60` is the scheduling granularity of the native
scheduler: a `SCHEDULE EVERY(INTERVAL 10 SECOND)` task is accepted (10 s is the
minimum), but the FE only scans for due tasks once per minute, so sub-minute
cadence is not honoured in practice. This is a strong argument for LakeSpace owning
its own tick (see NOVA-23).

---

## LakeSpace Orchestration Metadata (Phase 9)

The native engine above has **no DAG, no `AFTER`/`WHEN`/`FINALIZE`, no cron, and no
completion hook**. LakeSpace adds those as its own orchestration layer, separate from the
native task wrapper in `backend/app/modules/tasks/` (which only administers
`information_schema.tasks`). Phase 9a ships the **state layer only** — no scheduler,
worker, or execution.

### Tables

All four live in `NOVA_SYSTEM` as Primary-Key (CRUD) tables, following the flat
`CONFIG_*` convention in `docker/init-nova.sql`.

| Table | Holds | Key columns |
|-------|-------|-------------|
| `CONFIG_TASKS` | one row per task definition | `name`, `definition`, `schedule_kind` (`manual`/`interval`/`cron`), `schedule_expr`, `timezone` (IANA), `when_expr`, `overlap_policy`, `owner_role`, `created_by`, `version` |
| `CONFIG_TASK_EDGES` | directed `parent_task → child_task` per `graph_id` | one row per edge (`edge_kind` is `after` or `finalize`; supports multi-parent, cycle detection, delete-impact queries) |
| `CONFIG_TASK_GRAPH_RUNS` | one row per graph execution | `trigger_type`, `state`, `overlap_policy` (copied from the root task at enqueue), `execution_user`, `execution_role`, internal `execution_session_id` (manual caller or scheduled service snapshot), `wal_marks` (JSON metadata), `started_at`, `finished_at` |
| `CONFIG_TASK_ROLE_BINDINGS` | scheduled service account per owner role | `role_name`, `execution_user`, `configured_by`, `updated_at` |
| `CONFIG_TASK_RUNS` | one row per node attempt | `graph_run_id`, `task_id`, `attempt`, `state`, `delegated`, `starrocks_query_id`, `error_message` |

### Runtime semantics (stage 3b)

These are the behaviours the `CREATE TASK` surface promises, and where each is
enforced.

**Role ownership and execution identity.** `owner_role` is the task owner;
`created_by` records the creator for auditing. Users A and B can share a graph
when both activate its owner role. Every connected node must have the same role.
`CREATE TASK` requires an explicit active role and rejects cross-role dependencies.

Manual Run snapshots the caller, active owner role, and exact session reference
before enqueue. Every node, `WHEN`, and finalizer uses that caller's existing
session credentials and selected role. No creator impersonation is required.
The session reference is internal and omitted from HTTP responses. Expired or
logged-out sessions fail closed; start a new run after signing in again.

Scheduled runs snapshot the service account registered for the common owner role
in `CONFIG_TASK_ROLE_BINDINGS`. The dedicated worker has scoped impersonation of
that account; it verifies the effective user and role before submitting SQL.
Binding or owner-role changes while queued fail the old run. No privileged
fallback exists. Browser role changes do not change cron's execution identity.
Bind the account in `CONFIG_TASK_ROLE_BINDINGS` (the StarRocks provisioning
script was removed in W5); grant the service role only the SQL privileges its tasks require. Demo cron uses
`nova_task_service_demo` with `NOVA_TASK_DEMO_RUNNER`, restricted to the demo database.

Task API requests recheck active role membership against StarRocks. An active
administrator can inspect all graphs but must activate a graph's owner role to
run it. Having an inactive admin role does not bypass this rule. Legacy tasks
without an owner role remain creator-private and cannot run until assigned a
role. Ownership currently uses an exact active-role match; separate task
MONITOR/OPERATE grants and inherited-role ownership are not implemented.

Run history and audits record the effective user and role. Passwords remain in
the existing encrypted session path or worker environment, never task metadata.

**`AFTER` — dependency order.** The graph's adjacency is built from
`edge_kind='after'` edges; a node is ready when every parent has succeeded (or
been suspended, which never holds a join open). A failed parent fails the graph
and skips its descendants.

**`FINALIZE` — after the graph, never alongside it.**

> **This is a deliberate decision, not an accident of implementation.** It is
> written down here so a reader does not mistake the failure behaviour for a bug.
> The alternatives considered and rejected are listed below.

A finalizer is **not** a dependency. Two consequences drive the implementation:

1. **It must never be offered as a zero-dependency root.** A node with no
   incoming edge satisfies `all(parents succeeded)` vacuously, so if a finalizer
   were left in the dependency graph it would be `ready` on the first transition
   and run alongside — or before — the work it follows. Finalizer nodes are
   therefore **removed from the dependency graph entirely** and staged
   separately.
2. **It runs only after the graph completes, never alongside it.** The rule:
   a finalizer is enqueued only once the **entire dependency graph** has settled
   successfully (every dependency node `success` or `suspended`). The
   whole-graph reading is chosen over "after the specific target's ancestors"
   because the latter leaves a concurrency window with a downstream node.

**Decision: a failed or skipped dependency graph skips the finalizer.** A
finalizer is an engine task submitted under the run's execution identity, not a callback. Running it
over a failed run would execute a write (e.g. `INSERT INTO etl_log`) that claims
something which did not happen — a misreport, not a cleanup. It is also
unsafe-by-default: a finalizer would have to be failure-tolerant by
construction, and that is the task author's call, not the engine's. So the safe
default is not to run it.

**A finalizer's own failure fails the graph** (recorded and audited; the
dependent tasks are not silently marked successful). A finalizer's own `WHEN` is
honoured like any other node.

*Future option, not implemented:* an explicit per-task "run the finalizer even on
failure" flag would be the way to add always-run semantics, so the decision stays
with the author. No such flag exists today.

**`WHEN` — conditional skip.** Evaluated under the node's execution identity before the
node runs. False marks the node `skipped`, and its descendants are skipped too.
An evaluation **error** fails the node; an error is never treated as "no data".

**`OVERLAP_POLICY` — enforced at graph-run enqueue and claim.** Stage 2 stored and
validated the value; the scheduler and worker now act on it:

| Policy | Behaviour |
|---|---|
| `skip` | If any run for the graph is still `pending`/`running`, the due occurrence is **not** enqueued (it is dropped). |
| `queue` | The run **is** enqueued; the worker **defers** it while another run for the same graph is active, then runs it. |
| `allow` | The run **is** enqueued and may execute **concurrently** with an active run. |

An unknown or absent value behaves as `skip` — the strictest policy — so a bad
value can never start an overlap by accident.

**`SCHEDULE` — cron/interval firing.** Only root tasks (no incoming edge) are
schedule anchors; one due root creates one graph run covering every reachable
node. A cron expression is validated at create time by `schedule.parse_cron` and
evaluated by the scheduler tick against the task's own IANA timezone.

Each node attempt submits a one-shot StarRocks task under a deterministic
native name derived from its durable node-run ID. This lets a recurring LakeSpace
task submit repeatedly without colliding with the preceding native template
and lets reconciliation find the exact attempt. The worker drops the native
template after the run settles; the run history remains available until the
engine's history TTL. A worker crash after submission leaves an uncertain
write that requires inspection before a retry.

### Design rules

- **Credential-invisible (hard invariant).** No column may be named
  `password`/`secret`/`token`/`credential`, and `wal_marks` holds only metadata
  (partition names, IDs, timestamps). To reference a credential, store the *name*
  of the object (e.g. a storage-connection name), never its value. A test reads
  `information_schema.columns` for `CONFIG_TASK%` and asserts this holds.
- **Timezones are explicit IANA.** The engine's `SCHEDULE START` literals use the
  session timezone, so LakeSpace never assumes UTC — every task carries its own `timezone`.
- **Edges are rows, not a CSV.** Multi-parent graphs and cycle checks become plain
  queries instead of string surgery. Edges store task **names**
  (`parent_task`/`child_task`) — not ids — so graph membership is resolved by name,
  and a task belongs to a graph when it is either endpoint of an edge.
- **DAG limits** (validated in pure code, no I/O): acyclic, ≤ 1000 nodes, ≤ 100
  parents and ≤ 100 children per task.
- **Writes are column-whitelisted.** `update_*` validates payload keys against a
  per-entity whitelist before building the `SET` clause, so an unknown or
  injection-shaped key is rejected rather than spliced into SQL. Empty payloads are
  rejected too.

### Module layout

```
backend/app/modules/task_orchestration/
├── schemas.py     # Pydantic models for Task / Edge / GraphRun / TaskRun
├── repository.py  # CRUD via db.execute_system (no ad-hoc root connections)
├── graph.py       # pure DAG validation (acyclic, node/parent/child limits)
├── ddl.py         # pure CREATE TASK -> LoweredTask (parse + validate)
├── lowering.py    # persist a LoweredTask as CONFIG_TASK* rows (cycle-checked)
├── dag.py         # pure graph-run state machine + finalizer staging
├── scheduler.py   # due-graph planning + overlap_policy enforcement at enqueue
├── worker.py      # executes ready nodes, finalizers, WHEN, delegate-first
└── router.py      # read-only HTTP API for the metadata (see below)
```

---

## Task API — `/api/v1/task-orchestration`

These endpoints expose LakeSpace's `CONFIG_TASK*` graphs. The native `/api/v1/tasks`
endpoint separately exposes StarRocks `SUBMIT TASK` templates.

| Method & path | Behavior |
|---|---|
| `GET /graphs` | Graph summaries, owner role, `can_run`, schedule, last run, and run tallies. |
| `GET /graphs/{graph_id}` | Nodes, dependency/finalizer edges, and last observed states. |
| `GET /graphs/{graph_id}/runs` | Run history with execution user/role and timings. |
| `GET /runs/{graph_run_id}` | Node attempts and redacted errors. |
| `GET /graphs/{graph_id}/nodes/{task_id}/sql` | Stored SQL (or Python) before rewriting, with credentials redacted, plus `language`, `packages` and `runtime_version`. Graph nodes carry `language`, `statement_count`, `packages`; node runs carry `output`. |
| `POST /graphs/{graph_id}/runs` | Persist and enqueue a manual run under the authenticated caller (the same path as `EXECUTE TASK`). |
| `GET /graphs/{graph_id}/triggers` | For the root's stream `WHEN`: each stream's offset, head and `has_data` (or its error, such as `STREAM_STALE`), the last five stream-triggered runs with what they observed, and the `STREAM_NOT_CONSUMED` warning. |
| `POST /graphs/{graph_id}/lifecycle` | `{"action": "resume" \| "suspend"}` on the graph's root, owner role only (the same path as `ALTER TASK … RESUME/SUSPEND`). Summaries carry `lifecycle_state`. |

Authorization is enforced on every endpoint. Unknown and unauthorized graph IDs
both return `404`; revoked active roles return `403`. Run snapshots cannot be
overridden by request or queue payloads.

## Task UI — `/tasks`

The table shows owner role, tallies, schedule, Created, Last run, and Run. Run is
disabled until the graph's owner role is active. Pending/running summaries refresh
automatically. Failed runs expose **View error**, with a readable modal.

Scheduled and stream graphs show a **Suspended** badge until resumed, and a
Resume/Suspend button beside Run (owner role only). Stream graphs show the
schedule "On stream data".

Opening a row shows the graph centered in the canvas space above Run history.
Selecting a node reveals the SQL button at the canvas's upper right; it opens the
stored, redacted SQL in a modal. The history shows the execution user and role.
Headers and toolbars remain outside the page's content scrollers.

## Limitations

- **Native engine has no task dependencies/DAG** — LakeSpace implements the scheduler and graph worker over one-shot engine tasks.
- **No callback/trigger** on completion — progress must be observed by polling `information_schema.task_runs`
- **No conditional branching** (if A fails, run C)
- `MERGE INTO` runs in the Workspace and SQL API ([MERGE INTO](02-sql-worksheet.md#merge-into)) but is not a task body. In a task, use Primary Key `INSERT` for upsert, or `INSERT OVERWRITE` for replacement.
- Manual execution needs the triggering session to remain valid when each node starts.
- Single-statement (native) task bodies containing `@stage` references are rejected because expanded credentials would persist in engine task metadata; a `BEGIN … END` block can read stages.
- A statement block is not atomic: a failure keeps the statements that already ran.
- Python tasks need the notebook runtime service and take a sandbox start (seconds) per run; there is no warm pool.

### Verified against a live 4.1.1 engine (NOVA-23, 2026-09-17)

All five limitations above were probed directly against
`starrocks/fe-ubuntu:4.1.1` and confirmed. The rejection messages are the parser's
own, so these are grammar-level absences, not engine settings awaiting a flag:

| Requested clause | Engine answer |
|---|---|
| `AFTER <task>` (dependency) | `Unexpected input 'AFTER', the most similar input is {'PROPERTIES', 'AS', 'SCHEDULE'}` |
| `WHEN (…)` (stream/condition) | `Unexpected input 'WHEN', the most similar input is {'SCHEDULE', 'PROPERTIES', 'AS'}` |
| `FINALIZE <stmt>` | `Unexpected input 'INSERT', the most similar input is {<EOF>, ';'}` |
| `ALLOW_OVERLAPPING_EXECUTION = TRUE` | `Unexpected input 'ALLOW_OVERLAPPING_EXECUTION', the most similar input is {'PROPERTIES', 'AS', 'SCHEDULE'}` |
| `SCHEDULE = 'USING CRON …'` | `Unexpected input '='` |

**The task body is restricted by the grammar itself, not by runtime validation.**
`SUBMIT TASK` accepts only CTAS / `INSERT` / `CACHE SELECT` (plus `DESC`/`DESCRIBE`/
`EXPLAIN`/`CREATE` per the parser's suggestions below). Each of the following was
rejected at parse time: `CREATE TABLE`, `DROP TABLE`, `UPDATE`, `CREATE VIEW`,
`SET @x = 1`, and a bare `SELECT 1`. A LakeSpace worker therefore **cannot** be a thin
wrapper around `SUBMIT TASK` for arbitrary SQL — for anything outside those three
statements, LakeSpace must execute the statement itself.

Two additional constraints that matter for a LakeSpace scheduler:

- **No run-history hook and no dependency signal** exist, so every
  "task finished → run the next one" transition must **poll**
  `information_schema.task_runs`. There is no alternative.
- **Tasks auto-pause after `max_task_consecutive_fail_count` (10) consecutive
  failures.** A LakeSpace DAG that a paused task sits in will silently stop advancing
  unless LakeSpace reconciles this state.

### Provider blocker: `information_schema.partitions` is empty (superseded)

The planned `partition_change` stream provider first assumed
`information_schema.partitions` could supply a watermark. On the live 4.1.1 engine
**the table returns 0 rows for every schema**, including LakeSpace's own partitioned
tables, and stays empty after `ANALYZE TABLE`. It also has no `DATA_VERSION`
column — that column name does not exist.

**That conclusion was wrong, and the provider is live.** The error was querying an
unpopulated MySQL-compatibility view instead of the real surface. `SHOW PARTITIONS`
is the live surface, and its **`VisibleVersion`** column advances per-partition on
every non-DDL load while untouched partitions stay put (verified: an insert into
`p1` moved only `p1`; an insert into `p2` moved only `p2`). `partition_change`
therefore has a real, monotonic, per-partition watermark.

Two operational notes for the provider:

- Use **one full `SHOW PARTITIONS` sweep, then diff in Python**. The `WHERE` filter
  is accepted but not cheaper than a full scan (measured at 5,000 partitions:
  full sweep ~110–260 ms; per-partition `WHERE` ~65–150 ms for one row), so
  per-partition lookups are ~300× slower in aggregate. `IN (...)` is rejected.
- `SHOW PARTITIONS.UPDATE_TIME` is **DDL-only** and remains unusable as a
  watermark; `VisibleVersion` is the column to use.

Full rationale and measurements: `docs/specs/nova-23-task-orchestration-design.md`
§6 / D9.6.
