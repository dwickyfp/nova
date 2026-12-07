---
title: Task and stream SQL reference
description: The syntax of every task and stream statement, with a short example of each.
---

## How to read the syntax

- Words in capitals are typed as shown.
- `[ ... ]` is optional. `a | b` means one or the other.
- `name` can be a plain name (the selected database is used) or
  `database.schema.name`. LakeSpace databases have one schema, `default`.

## CREATE TASK

```text
CREATE TASK name
  [ AFTER parent_task [, parent_task ...] ]
  [ FINALIZE = root_task ]
  [ WHEN condition ]
  [ OVERLAP_POLICY = skip | queue | allow ]
  [ SCHEDULE EVERY (INTERVAL n SECOND | MINUTE | HOUR | DAY)
  | SCHEDULE = '[USING CRON] min hour day month weekday [time_zone]' ]
  [ LANGUAGE SQL | PYTHON ]
  [ RUNTIME_VERSION = '3.12' ]
  [ PACKAGES = ('package' [, 'package' ...]) ]
AS body
```

Clauses must appear in this order. The body is one of:

- one `INSERT` statement;
- `BEGIN statement; statement; ... END` or `$$ statement; statement; ... $$`;
- with `LANGUAGE PYTHON`, a Python script between `$$` and `$$`.

A new task is suspended. See [Create a task](/docs/tasks/create-a-task),
[Schedules](/docs/tasks/schedules),
[Multi-statement and Python tasks](/docs/tasks/multi-statement-and-python-tasks)
and [Task graphs](/docs/tasks/task-graphs).

```sql
CREATE TASK nightly_log
  SCHEDULE = 'USING CRON 0 3 * * * Asia/Jakarta'
AS INSERT INTO order_log SELECT NOW(), COUNT(*), SUM(amount) FROM orders;
```

## EXECUTE TASK

```text
EXECUTE TASK name
```

Queues one run now, as you, with the task's owner role. Only a root or
standalone task can be executed.

```sql
EXECUTE TASK log_orders;
```

## SUBMIT TASK

```text
SUBMIT [/*+ SET_VAR(variable = value, ...) */] TASK [name]
  [ SCHEDULE EVERY (INTERVAL n SECOND | MINUTE | HOUR | DAY) ]
  [ PROPERTIES ("session.variable" = "value", ...) ]
AS CREATE TABLE ... AS SELECT ... | INSERT ... | CACHE SELECT ...
```

The StarRocks way to run one statement in the background. In LakeSpace it creates
a LakeSpace task owned by your active role, exactly like `CREATE TASK`:

- **Without `SCHEDULE`** the task runs **once, now**, as you: LakeSpace saves it and
  queues one run, as `EXECUTE TASK` does. The result has one row:
  `TaskName` (`database.default.name`), `Status` (`SUBMITTED`), `task_id`,
  `run_id`, `run_state` and `owner_role`.
- **With `SCHEDULE EVERY`** the task is saved suspended with that schedule,
  like `CREATE TASK`. Start it with `ALTER TASK name RESUME`.
- Without a name, LakeSpace names the task `submit_task_<date and time>_<code>`.
  `database.name` puts it in that database.
- `PROPERTIES` take only session variables, written `"session.<variable>"`,
  for example `"session.insert_timeout" = "10000"`. LakeSpace adds them, and a
  `SET_VAR` hint written between `SUBMIT` and `TASK`, to the statement as a
  `/*+ SET_VAR(...) */` hint. Write them one way or the other, not both.

```sql
SUBMIT TASK etl1
PROPERTIES ("session.insert_timeout" = "10000")
AS INSERT INTO tbl2 SELECT * FROM src_tbl;
```

Follow the run with `DESCRIBE TASK etl1` (`last_run_state` becomes `success`
or `failed`), `SHOW TASKS`, or on the **Tasks** page. The engine's
`information_schema.tasks` and `task_runs` do not list LakeSpace tasks by their
names. The task stays after its run; remove it with `DROP TASK etl1`.

Because the run uses your LakeSpace sign-in, `SUBMIT TASK` works in the SQL
worksheet and not from MySQL clients
(`SUBMIT TASK runs under your LakeSpace sign-in; run it from a Workspace`). Like
`CREATE TASK`, the statement may not read a stage or hold credentials, and
`SCHEDULE START(...)` is not supported.

## ALTER TASK

```text
ALTER TASK name RESUME | SUSPEND
```

`RESUME` starts the task's schedule or stream trigger; `SUSPEND` stops it.
Use the root task of a graph.

```sql
ALTER TASK log_orders RESUME;
ALTER TASK log_orders SUSPEND;
```

### Python tasks and their graphs on the LakeSpace engine

On the LakeSpace engine, tasks use the LakeSpace task syntax:
`CREATE TASK name [AFTER parent] [WHEN STREAM s HAS DATA] property* AS body`.
LakeSpace's own scheduler runs a Python task (`LANGUAGE = PYTHON`), any task
that runs after one, and their graphs. For those tasks:

- `CREATE TASK` takes `SCHEDULE`, `OVERLAP`, `FINALIZER_OF`, `LANGUAGE`,
  `RUNTIME_VERSION` and `PACKAGES`. `RETRIES`, `TIMEOUT` and `COMMENT` are
  refused, and so is `CREATE OR REPLACE TASK`: drop the task first.
- `ALTER TASK` takes `RESUME`, `SUSPEND` and `SET SCHEDULE = ...` or
  `SET OVERLAP = ...`. Schedule only the graph's root task. For any other
  change, drop the task and create it again.
- A stream in `WHEN` is a LakeSpace stream, named like a table:
  `stream`, `schema.stream` or `database.schema.stream`, with plain names.
  `CREATE TASK` checks that the stream exists and that your active role may
  read it. The task is tied to that stream: if the stream is dropped and
  created again, the task stops with an error until you create the task
  again.
- A SQL task in such a graph runs on LakeSpace as the run's user under the
  task's role, with the task's database and schema selected. A run you
  start runs as you, and fails if your active role is not the task's
  role. A scheduled run runs as the task's owner.
- `ALTER TASK IF EXISTS` of a task your role cannot see changes nothing.
- A task whose only trigger is `WHEN` starts a run when one of its streams
  has new changes. A scheduled task with `WHEN` skips a run when its streams
  have none. LakeSpace checks the streams as the task's owner under the
  task's role. That check can only list streams; it reads no data.

```sql
CREATE TASK etl.public.score
  SCHEDULE = CRON '0 2 * * *' TIMEZONE 'Asia/Jakarta'
  LANGUAGE = PYTHON
AS $$
print("scoring")
$$;
ALTER TASK etl.public.score SET OVERLAP = QUEUE;
ALTER TASK etl.public.score RESUME;
```

## DROP TASK

```text
DROP TASK [IF EXISTS] name
```

Removes a task. Asks for confirmation. Refused while the task has a run in
progress or while other tasks run after it. Run history is kept.

```sql
DROP TASK IF EXISTS log_orders;
```

## SHOW TASKS

```text
SHOW TASKS [IN database.schema]
```

Lists the tasks of the selected (or named) database that belong to your active
role.

```sql
SHOW TASKS IN DOCS_QA_TASK.default;
```

## DESCRIBE TASK

```text
DESCRIBE TASK name
```

Shows one task's properties and code, and for stream-triggered tasks the
position of each stream.

```sql
DESCRIBE TASK log_orders;
```

## CREATE STREAM

```text
CREATE [OR REPLACE] STREAM [IF NOT EXISTS] name
  ON TABLE source_table
  [ APPEND_ONLY = TRUE | FALSE ]
  [ SHOW_INITIAL_ROWS = TRUE | FALSE ]
```

`OR REPLACE` and `IF NOT EXISTS` cannot be used together. See
[Streams](/docs/tasks/streams).

```sql
CREATE STREAM orders_changes ON TABLE orders;
CREATE STREAM orders_new ON TABLE orders APPEND_ONLY = TRUE;
CREATE OR REPLACE STREAM orders_snapshot ON TABLE orders SHOW_INITIAL_ROWS = TRUE;
```

## DROP STREAM

```text
DROP STREAM [IF EXISTS] name
```

```sql
DROP STREAM IF EXISTS orders_changes;
```

## SHOW STREAMS

```text
SHOW STREAMS
```

Lists the streams of the selected database whose source your role can read,
with their mode and `status` (`READY` or `STALE`).

## DESCRIBE STREAM and SHOW STREAM STATUS

```text
DESCRIBE STREAM name
SHOW STREAM STATUS name
```

Both show the stream's source, mode, owner, status, offset, head, waiting
changes and when it would become stale.

## SHOW STREAM BACKLOG

```text
SHOW STREAM BACKLOG name
```

How many writes and row changes are waiting, and the time of the oldest.

## Reading and consuming a stream

```text
SELECT columns FROM stream ...                       -- read, does not move the bookmark
INSERT INTO target SELECT columns FROM stream ...    -- consume, moves the bookmark
```

Extra columns: `METADATA$ACTION`, `METADATA$ISUPDATE`, `METADATA$ROW_ID`.

```sql
INSERT INTO order_events
SELECT order_id, amount, METADATA$ACTION, METADATA$ISUPDATE, METADATA$ROW_ID
FROM orders_changes;
```

## SYSTEM$STREAM_HAS_DATA

```text
SYSTEM$STREAM_HAS_DATA('stream')
```

True when the stream has changes waiting. Use it in `SELECT` or in a task's
`WHEN`.

```sql
SELECT SYSTEM$STREAM_HAS_DATA('orders_changes') AS has_changes;
```
