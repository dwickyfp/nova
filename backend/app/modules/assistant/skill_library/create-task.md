---
name: create-task
title: Schedule work with CREATE TASK
summary: Author a LakeSpace CREATE TASK statement with a schedule, stream trigger, graph or Python body, and start or run it.
triggers: create task, execute task, run task, resume task, suspend task, show tasks, describe task, stream task, jalankan task, schedule, jadwal, terjadwal, buat task, cron, pipeline, dag, finalize, finalizer, orchestration, python task, multi statement
source: docs/architecture/native-engine/grammar/pipelines.md, docs/08-task-manager.md
---

# Skill: create-task

Author a `CREATE TASK` statement. LakeSpace records the task and runs it on its
schedule, its stream trigger or on request.

## Shape

```sql
CREATE [OR REPLACE] TASK [IF NOT EXISTS] <db>.<schema>.<name>
  [AFTER <parent>[, <parent>...]]
  [WHEN STREAM <stream> HAS DATA [AND | OR STREAM <stream> HAS DATA ...]]
  [SCHEDULE = EVERY <n> MINUTE[S] | HOUR[S] | DAY[S]]
  [SCHEDULE = CRON '<five-field cron>' [TIMEZONE '<IANA zone>']]
  [OVERLAP = SKIP | QUEUE | ALLOW]
  [FINALIZER_OF = <root task>]
  [LANGUAGE = SQL | PYTHON]
  [RUNTIME_VERSION = '3.12']               -- Python only
  [PACKAGES = ('name', 'name==1.2.3')]     -- Python only
  AS <body>;
```

The body is one of:

- one statement, such as `INSERT ... SELECT`, `MERGE INTO` or `CREATE TABLE ... AS`;
- a block run in order: `AS BEGIN INSERT ...; DELETE ...; END`;
- Python between `$$` and `$$` with `LANGUAGE = PYTHON`.

## Rules

- A root task has `SCHEDULE`, `WHEN`, or both. A child task has `AFTER` and no
  `SCHEDULE`. The graph must be acyclic and stay in one database and owner role.
- `EVERY` takes at least 10 seconds. `CRON` uses five fields in the given IANA
  zone, or UTC.
- `OVERLAP = SKIP` (default) skips a run while one is active; `QUEUE` waits;
  `ALLOW` runs alongside.
- `FINALIZER_OF = <root>` runs once after the whole graph succeeds. It is
  skipped when a member fails or the root is skipped.
- A block is not a transaction: each statement commits on its own and the block
  stops at the first error. `BEGIN`, `COMMIT` and `ROLLBACK` are refused inside
  it; use one `MERGE` for an atomic change.
- `WHEN STREAM s HAS DATA` is checked before each run; a false check skips the
  run. The body should consume the stream, for example
  `INSERT ... SELECT ... FROM <stream>`. Load `lakespace-streams` for stream rules.
- A Python task runs in its own runtime, like a notebook:
  `con = lakespace.connect()` reads what the role can read, and `con.write`,
  `con.merge_into` and `con.put` write back. Packages must be on the approved
  list; pandas, numpy, pyarrow, polars and DuckDB are already installed.

## Start, stop and run

- A new task is created **suspended**. `ALTER TASK <root> RESUME` starts its
  schedule or trigger, and `ALTER TASK <root> SUSPEND` stops it.
- `EXECUTE TASK <root>` queues one run of the graph now, even when suspended.
  It runs as the person who asks, under their active role, which needs
  `OPERATE` on the task.
- `ALTER TASK t SET SCHEDULE = EVERY 1 HOUR`, `ALTER TASK t ADD AFTER p` and
  `ALTER TASK t REMOVE AFTER p` change a task. `DROP TASK t` removes it once no
  other task runs after it.
- `SHOW TASKS [IN SCHEMA db.schema]`, `DESCRIBE TASK t` and `SHOW TASK RUNS`
  show tasks, their state and their runs.

## Templates

```sql
CREATE TASK sales.etl.refresh_orders
  SCHEDULE = CRON '0 3 * * *' TIMEZONE 'Asia/Jakarta'
  AS INSERT INTO sales.etl.order_facts SELECT * FROM sales.public.orders;

CREATE TASK sales.etl.close_day
  SCHEDULE = EVERY 1 DAY
  AS BEGIN
    DELETE FROM sales.etl.daily_totals WHERE order_date = CURRENT_DATE;
    INSERT INTO sales.etl.daily_totals
      SELECT order_date, SUM(amount) FROM sales.public.orders
      WHERE order_date = CURRENT_DATE GROUP BY order_date;
  END;

CREATE TASK sales.etl.publish AFTER sales.etl.close_day
  AS INSERT INTO sales.etl.published SELECT * FROM sales.etl.daily_totals;

CREATE TASK sales.etl.orders_cdc
  WHEN STREAM sales.public.orders_stream HAS DATA
  AS INSERT INTO sales.etl.order_events
     SELECT order_id, amount, "lakespace$action" FROM sales.public.orders_stream;

CREATE TASK sales.etl.score_customers
  SCHEDULE = CRON '0 2 * * *' TIMEZONE 'Asia/Jakarta'
  LANGUAGE = PYTHON
  PACKAGES = ('scikit-learn')
AS $$
import lakespace
con = lakespace.connect()
df = con.sql("SELECT * FROM sales.public.customers").df()
df["score"] = df["orders"] / df["orders"].max()
con.write(df, "sales.public.customer_scores", mode="overwrite")
print(f"scored {len(df)} customers")
$$;

ALTER TASK sales.etl.close_day RESUME;
EXECUTE TASK sales.etl.close_day;
```

## Caveats

- `CREATE TASK` needs `CREATE TASK` on the schema; the creating role owns the task.
- A task name is unique in its schema. Name it `database.schema.task`, or
  select a database first.
- Creating a task does not run it. Say that it was saved and is suspended rather
  than implying a run happened.
- Draft without execution when requested. For explicit execution use
  query_mutate with approval. A successful `CREATE TASK` proves the task was
  recorded, not that a run completed; check Tasks or `SHOW TASK RUNS`.
