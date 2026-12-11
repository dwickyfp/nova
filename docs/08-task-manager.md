# Module 08: Task Manager

> Schedule SQL and Python work: `CREATE TASK`, task graphs, streams, runs.

---

## How tasks run now

LakeSpace has one engine, the LakeSpace gateway, and it parses every task
statement ([task grammar](architecture/native-engine/grammar/pipelines.md),
section 5). A task is then run by one of two runners:

| Runner | Which tasks | Where they are kept | Who runs them |
|---|---|---|---|
| **Gateway task runner** | Every SQL task: one statement or a `BEGIN … END` block, scheduled, stream-triggered or in an `AFTER` graph | The gateway's engine metadata | The gateway, as the task's run-as user under its role |
| **App scheduler** | `LANGUAGE = PYTHON` tasks, and any task `AFTER` one of them (a mixed graph) | `lakespace_meta.config_task*` in PostgreSQL | `python -m app.scheduler` plans runs; the task worker (`python -m app.worker --role task`) executes them |

`app.modules.query.native.app_owned_task` decides which runner owns a
statement: a Python body, or an `AFTER` that names an app task, goes to the
app scheduler (`task_orchestration/gateway_ddl.py`); `ALTER`, `DROP` and
`EXECUTE TASK` follow the task they name. Everything else stays on the
gateway. Both kinds appear on the **Tasks** page.

> **Removed with StarRocks (W5).** `SUBMIT TASK`, StarRocks'
> `information_schema.tasks` / `task_runs`, the FE task configs
> (`task_runs_concurrency`, `task_runs_ttl_second`, …), auto-pause after
> consecutive failures, and one-shot native tasks per graph node are gone.
> The native `/api/v1/tasks` route still exists but answers `501` ("not
> available on LakeSpace; run the SQL in a worksheet"). The app's earlier
> Snowflake-style spellings (`SCHEDULE = 'USING CRON …'`, `OVERLAP_POLICY`,
> `FINALIZE`, `SYSTEM$STREAM_HAS_DATA`) are not LakeSpace SQL; use the forms
> below.

---

## Create a task

```sql
-- A scheduled task (cron with an IANA zone, or EVERY <duration>)
CREATE TASK analytics.etl.etl_root
  SCHEDULE = CRON '0 2 * * *' TIMEZONE 'Asia/Jakarta'
  AS INSERT OVERWRITE INTO agg_daily SELECT * FROM staging;

-- A child: runs after its parents succeed
CREATE TASK analytics.etl.etl_clean
  AFTER analytics.etl.etl_root
  AS INSERT OVERWRITE INTO agg_clean SELECT * FROM agg_daily;

-- Several statements, run in order, each with autocommit
CREATE TASK analytics.etl.close_day
  SCHEDULE = EVERY 1 HOUR
  AS BEGIN
    UPDATE orders SET status = 'closed' WHERE order_date < CURRENT_DATE;
    INSERT INTO daily_totals SELECT order_date, SUM(amount) FROM orders GROUP BY order_date;
  END;

-- A finalizer: runs once the whole graph has succeeded
CREATE TASK analytics.etl.etl_notify
  FINALIZER_OF = analytics.etl.etl_root
  AS INSERT INTO etl_log SELECT 1;
```

Properties: `SCHEDULE = EVERY <duration> | CRON '<5 fields>' [TIMEZONE '<zone>']`,
`OVERLAP = SKIP | QUEUE | ALLOW` (default `SKIP`), `FINALIZER_OF = <root>`,
`LANGUAGE = SQL | PYTHON`, `RUNTIME_VERSION` and `PACKAGES` (Python only),
`RETRIES`, `TIMEOUT` and `COMMENT`.

Rules the gateway enforces:

- A root task has `SCHEDULE`, `WHEN`, or both. A child has `AFTER` and no
  `SCHEDULE`. The graph must be acyclic; all members share one database, one
  owner role and one root. `ALTER TASK … ADD AFTER | REMOVE AFTER` changes
  predecessors.
- `CREATE TASK` needs `CREATE TASK` on the schema; the creating role owns the
  task.
- A task that reads a stage (`@stage`) is `LAKESPACE_FEATURE_UNSUPPORTED`.
- `BEGIN`, `COMMIT` and `ROLLBACK` are rejected inside a block, and the block
  is not a transaction: a failure keeps the statements that already ran. Use
  one statement (for example `MERGE`) when the write must be atomic.

### Lifecycle: tasks start suspended

A new task never runs on its schedule or stream until its root is resumed.
`EXECUTE TASK` still runs a suspended graph once.

```sql
ALTER TASK analytics.etl.etl_root RESUME;
ALTER TASK analytics.etl.etl_root RESUME AFTER '2026-12-01T00:00:00+07:00';
ALTER TASK analytics.etl.etl_root SUSPEND;
```

`RESUME AFTER '<instant>'` starts at the first schedule time strictly after
the instant; times already passed coalesce into one run. Resume and suspend
apply to a graph root and need `OPERATE`. `SET` / `UNSET` need `ALTER`.

### Run, drop and inspect

```sql
EXECUTE TASK analytics.etl.etl_root;   -- queue one graph run now, returns its ID
DROP TASK analytics.etl.etl_notify;    -- needs DROP; drop dependents first

SHOW TASKS IN SCHEMA analytics.etl;
DESCRIBE TASK analytics.etl.etl_root;
SHOW TASK RUNS LIKE 'etl_root' IN SCHEMA analytics.etl LIMIT 20;
```

- `EXECUTE TASK` names a root; it runs as the requesting user under their
  active role, needs `OPERATE` on the root, and every member of that run uses
  the requester's own privileges. The gateway audits it (`execute_task`).
- `SHOW TASKS` lists tasks visible through `MONITOR` or `OPERATE` and includes
  `last_scheduled_at`. `SHOW TASK RUNS` (and `information_schema.task_runs`)
  lists recorded runs, a pipe's loads included, newest first: `run_id`, `name`,
  `kind`, `trigger`, `state`, `run_as_user`, `run_as_role`, `requested_by`,
  `scheduled_at`, `started_at`, `finished_at`, `attempt`, `failed_statement`,
  `error_code` and `reason`; never a value the run read.

### Identity

- A scheduled or stream-triggered run runs as the task's run-as user (its
  creator) under the role persisted at `CREATE` or given by
  `GRANT OWNERSHIP ON TASK`; both are checked again before every run.
- `ALTER TASK t SET RUN_AS_USER = u` pins another user: it needs ownership of
  the task and `IMPERSONATE` on `u` (or `ACCOUNTADMIN`), and `u` must be able
  to activate the task's role. Pending runs of the old identity are cancelled.
- There is no `EXECUTE AS` and no warehouse property.

### Schedule semantics

- `EVERY` uses elapsed time, at least 10 seconds.
- `CRON` uses local time in its IANA zone, or UTC. A wall time skipped by a
  clock change fires at the end of the gap; a repeated wall time fires once.
- After downtime the gateway records one due occurrence and moves on to the
  next future time.
- `OVERLAP` on the root decides what a due run does while an earlier run is
  active: `SKIP` drops it, `QUEUE` waits, `ALLOW` runs concurrently.

### Graph semantics

Each child waits for every predecessor to succeed; a failed or skipped
predecessor skips its dependents. The one optional `FINALIZER_OF` task runs
only after the whole graph succeeded: a failed, interrupted, cancelled or
skipped member, or a skipped root, suppresses it. A graph snapshots its edges
and member revisions when the run is admitted.

### Stream-triggered tasks

```sql
CREATE TASK analytics.etl.orders_cdc
  WHEN STREAM analytics.public.orders_stream HAS DATA
  AS INSERT INTO analytics.public.order_events
     SELECT order_id, amount, lakespace$action FROM analytics.public.orders_stream;

ALTER TASK analytics.etl.orders_cdc RESUME;
```

`WHEN STREAM s HAS DATA` (combinable with `AND` / `OR`) binds each stream by
ID at `CREATE`. A task with only a stream condition is checked every minute,
reading as the task owner. A false condition records a skipped run and keeps
the stream's offset; only a consuming write moves it. With `SCHEDULE` too, the
condition is checked on each occurrence. See
[Streams](sql_docs/13-lakespace-streams.md).

---

## Python tasks (app scheduler)

```sql
CREATE TASK sales.etl.score_customers
  SCHEDULE = CRON '0 2 * * *' TIMEZONE 'Asia/Jakarta'
  LANGUAGE = PYTHON
  RUNTIME_VERSION = '3.12'
  PACKAGES = ('scikit-learn==1.5.2', 'tabulate')
AS $$
import lakespace
con = lakespace.connect()
df = con.sql("SELECT * FROM lakespace.sales.customers").df()
df["score"] = df["orders"] / df["orders"].max()
con.write(df, "lakespace.sales.customer_scores", mode="overwrite")
print(f"scored {len(df)} customers")
$$;
```

The gateway parses the statement; the app scheduler stores and runs it
(`task_orchestration/gateway_ddl.py`, `python_task.py`). The app scheduler
takes `SCHEDULE`, `OVERLAP`, `FINALIZER_OF`, `LANGUAGE`, `RUNTIME_VERSION` and
`PACKAGES`; `RETRIES`, `TIMEOUT`, `RUN_AS_USER` and `COMMENT` are refused for
its tasks rather than dropped. A graph is scoped to one `database.schema`.
A SQL task `AFTER` a Python task is an app task too; its statements run on
the gateway in the run's session, like a block (`script_task.py`).

- Checked at `CREATE TASK`: the code compiles (syntax only), is at most 512 KB,
  `RUNTIME_VERSION` is the runtime image's interpreter (`3.12`, the default),
  and every package is written `name` or `name==version` and is on
  `NOTEBOOK_PACKAGE_ALLOWLIST` (at most 30, no duplicates). Range specifiers
  are not accepted; omit the version for the newest one the allowlist allows.
  Packages are checked against the allowlist again on every run, so removing
  one from the allowlist stops the tasks that need it.
- Each run gets a new sandbox from the notebook runtime image
  (`NOTEBOOK_RUNTIME_IMAGE`, `NOTEBOOK_RUNTIME_CPU/MEMORY`), so the code has
  what a notebook kernel has: `lakespace.connect()` with every catalog the run's
  role sees, `con.write` / `con.merge_into` / `con.put` done by LakeSpace as the run's
  user, and pandas, numpy, pyarrow, polars and DuckDB preinstalled. A pinned
  version that conflicts with those preinstalled libraries fails the install.
- Identity: a manual run reads and writes as the person who started it; their
  session must still have the owner role active, or the run fails instead of
  switching roles. A scheduled run acts as the owner under the task's role:
  the app signs a grant for that owner, role and run
  (`access_control/run_delegation`) and proves the gateway accepts it before
  any token exists. Nothing falls back to a service identity.
- The sandbox gets a data token of purpose `task`
  (`access_control/data_tokens.py`), bound to that session and to the run's
  sandbox (`lakespace:task:rt:<runtime id>`): it stops verifying when the run ends.
  The MySQL proxy accepts it only from `NOTEBOOK_SANDBOX_NETWORKS` and treats
  the connection like a notebook's. Egress is the proxy only; the package index
  is open only while the task's packages install.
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
`END` does not close the block.

---

## App scheduler internals

### Metadata

App tasks live in PostgreSQL 17, database `lakespace_control`, schema
`lakespace_meta` (metadata migrations `0016_task_orchestration.sql` and later).
Startup creates no tables; the one-shot metadata migrator does.

| Table | Holds |
|-------|-------|
| `config_tasks` | One row per task: scope, body or `handler_config`, `handler` (`sql`, `sql_script`, `python`), schedule kind and expression, timezone, `WHEN` tree, overlap policy, owner role, creator, version |
| `config_task_edges` | `parent_task → child_task` per graph; `edge_kind` is `after` or `finalize` |
| `config_task_graph_runs` | One row per graph run: trigger, state, overlap policy, execution user and role, timings |
| `config_task_runs` | One row per node attempt: state, output, redacted error, heartbeat |
| `config_task_role_bindings` | The execution user bound to an owner role for scheduled runs |
| `config_task_transfers` | Graphs moved to the gateway at the W5 cutover (`ownership_migration.py`) |

### Scheduler and worker

- **Scheduler** (`python -m app.scheduler`, `task_orchestration/scheduler.py`).
  Holds a PostgreSQL leader lease fenced by an increasing token
  (`leadership.py`). It never runs SQL against data. A due occurrence, its
  graph run, the durable `task.graph` job and the job's outbox wakeup commit in
  one PostgreSQL transaction that locks the live lease. The graph-run ID is
  derived from the graph and due instant, so two ticks for the same time
  create one run.
- **Worker** (`python -m app.worker --role task`, `worker.py`,
  `worker_service.py`). Redis Streams carry only wakeups and IDs; the worker
  reloads the graph from PostgreSQL, claims each ready node with a lease
  generation, runs it, and writes each transition conditionally. A delivery
  that arrives twice runs nothing twice.
- **Reconciler** (`reconciler.py`). A node whose heartbeat stopped is
  abandoned, not trusted; a graph run that lost its delivery is enqueued
  again from PostgreSQL. An outcome that cannot be proven is reported, never
  replayed.
- **Node execution** (`execution.py`). Every node runs as statements on a
  gateway session: a manual run on the exact triggering session, a scheduled
  run as the owner under the task's role. The gateway checks the role and
  every statement's privileges.

### Graph rules kept by the app scheduler

**`OVERLAP`** is enforced at enqueue and claim:

| Policy | Behaviour |
|---|---|
| `skip` | If any run for the graph is still `pending`/`running`, the due occurrence is **not** enqueued (it is dropped). |
| `queue` | The run **is** enqueued; the worker **defers** it while another run for the same graph is active, then runs it. |
| `allow` | The run **is** enqueued and may execute **concurrently** with an active run. |

An unknown or absent value behaves as `skip`.

**`FINALIZER_OF`** — a finalizer is removed from the dependency graph and
staged separately, so it can never run as a zero-dependency root. It is
enqueued only once every dependency node settled successfully. A failed or
skipped graph skips the finalizer: running a write such as
`INSERT INTO etl_log` over a failed run would report something that did not
happen. A finalizer's own failure fails the graph. There is no "run even on
failure" flag.

**`WHEN`** is evaluated under the node's execution identity before the node
runs. False marks the node `skipped`, and its descendants are skipped too; an
evaluation error fails the node. For a stream condition, each scheduler tick
reads the gateway's `SHOW STREAMS` in the owner's confined session
(`gateway_streams.py`); a run that succeeds without consuming its stream does
not start again until the stream changes (`STREAM_NOT_CONSUMED`), and a failed
run backs off from `STREAM_TRIGGER_MIN_INTERVAL_SECONDS` (30 s) up to an hour.

**Cron** times are local wall-clock times in the task's timezone. A
nonexistent DST time is skipped; a repeated DST time fires once for each real
instant. An occurrence exactly equal to the task creation instant is excluded.

### Design rules

- **Credential-invisible.** No task column holds a password, secret, token or
  credential; to reference one, a task stores the *name* of the object that
  holds it. Bodies with a literal credential are refused at `CREATE TASK`.
- **Timezones are explicit IANA**; nothing assumes UTC.
- **Edges are rows**, so multi-parent graphs and cycle checks are plain
  queries. DAG limits (validated in pure code): acyclic, ≤ 1000 nodes,
  ≤ 100 parents and ≤ 100 children per task.
- **Writes are column-whitelisted** and name the version they read
  (compare-and-swap).

### Module layout

```
backend/app/modules/task_orchestration/
├── gateway_ddl.py        # gateway analysis -> LoweredTask; ALTER/DROP/EXECUTE of app tasks
├── ddl.py / lowering.py  # shared task types; persist a LoweredTask (cycle-checked)
├── graph.py / dag.py     # pure DAG validation and graph-run state machine
├── schedule.py           # cron/interval parsing and next-fire times
├── scheduler.py          # due-graph planning, overlap at enqueue
├── leadership.py         # PostgreSQL leader lease
├── worker.py             # executes ready nodes, finalizers, WHEN
├── worker_service.py     # the worker loop: drain, claim, reconcile
├── execution.py          # a node's statements on the gateway session
├── script_task.py        # SQL nodes and blocks of app graphs
├── python_task.py        # LANGUAGE PYTHON runs in a sandbox
├── gateway_graphs.py     # gateway tasks on the Tasks page (SHOW TASKS / SHOW TASK RUNS)
├── gateway_streams.py    # stream conditions read from the gateway
├── reconciler.py         # lost deliveries, stale heartbeats
├── repository.py         # PostgreSQL metadata, fenced runs
└── router.py             # /api/v1/task-orchestration
```

---

## Task API — `/api/v1/task-orchestration`

These endpoints serve both the app scheduler's graphs and the gateway's
tasks (read in the caller's own gateway session).

| Method & path | Behavior |
|---|---|
| `GET /graphs` | Graph summaries, owner role, `can_run`, schedule, last run, run tallies, `lifecycle_state`. |
| `GET /graphs/{graph_id}` | Nodes, dependency/finalizer edges, last observed states. |
| `GET /graphs/{graph_id}/runs` | Run history with execution user/role and timings. |
| `GET /runs/{graph_run_id}` | Node attempts and redacted errors. |
| `GET /graphs/{graph_id}/nodes/{task_id}/sql` | Stored SQL (or Python), credentials redacted, with `language`, `packages`, `runtime_version`. |
| `POST /graphs/{graph_id}/runs` | Queue a manual run as the caller (the same path as `EXECUTE TASK`). |
| `POST /graphs/{graph_id}/lifecycle` | `{"action": "resume" \| "suspend"}` on the root, owner role only. |
| `POST /graphs/{graph_id}/drop` | Drop every task of the graph, children first, through the governed SQL path. |
| `GET /graphs/{graph_id}/triggers` | Stream offsets, heads, `has_data`, recent stream-triggered runs, `STREAM_NOT_CONSUMED`. |
| `GET /graphs/{graph_id}/insights` | Next scheduled run and the tables the graph reads and writes (names only). |
| `GET`/`PUT /graphs/{graph_id}/notifications` | The graph's run notifications. |
| `POST /definitions` | Create one task from the Tasks page form (runs the `CREATE TASK` as the caller). |
| `GET /tasks` | App tasks, optionally scoped to one `database.schema`. |
| `GET /schedule-preview` | The next three instants of a cron expression in a timezone. |
| `GET /stream-consumers` | Tasks that consume a stream. |
| `…/ownership-transfers` | Two-party hand-off of a suspended graph between task roles. |

Unknown and unauthorized graph IDs both return `404`; a revoked active role
returns `403`. Active task administrators can inspect every graph but must
activate a graph's owner role to run it.

## Task UI — `/tasks`

The table shows owner role, tallies, schedule, Created, Last run, and Run. Run
is disabled until the graph's owner role is active. Pending/running summaries
refresh automatically. Failed runs expose **View error**.

Scheduled and stream graphs show a **Suspended** badge until resumed, and a
Resume/Suspend button beside Run (owner role only). Stream graphs show the
schedule "On stream data".

Opening a row shows the graph above Run history. Selecting a node reveals the
SQL button, which opens the stored, redacted SQL. The history shows the
execution user and role.

## Limitations

- A task that reads a stage is `LAKESPACE_FEATURE_UNSUPPORTED`; to load new
  files as they arrive, use a pipe ([Pipe Manager](09-pipe-manager.md)).
- A `BEGIN … END` block is not atomic: a failure keeps the statements that
  already ran.
- Python tasks need the notebook runtime service and take a sandbox start
  (seconds) per run; there is no warm pool.
- A manual run of an app task needs the triggering session to stay valid
  until each node starts.
