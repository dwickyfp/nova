---
title: Run a task when data changes
description: Make a task run by itself whenever a stream has new changes, and process each change once.
---

## What it is

A **stream-triggered task** watches a [stream](/docs/tasks/streams) and runs
when new changes arrive in the stream's table. Its body consumes the stream,
so each change is processed once.

## Before you start

- [Create the stream](/docs/tasks/streams#create-a-stream) first. The task's
  owner role must be able to read it and its source table.
- A triggered run runs as the user who created the task, under the task's
  owner role, like a scheduled run.

## Steps

1. Create a stream on the table you want to watch (skip this if it exists):

   ```sql
   CREATE STREAM IF NOT EXISTS orders_changes ON TABLE orders;
   ```

2. Create the task. Use `WHEN STREAM <stream> HAS DATA` and make the body an
   `INSERT ... SELECT` from the stream:

   ```sql
   CREATE TASK apply_changes
     WHEN STREAM orders_changes HAS DATA
   AS INSERT INTO order_events
      SELECT order_id, amount, lakespace$action, lakespace$is_update
      FROM orders_changes;
   ```

   On the **Tasks** page the schedule reads **On new data**.
3. Start it. Like every new task, it is created suspended:

   ```sql
   ALTER TASK apply_changes RESUME;
   ```

4. Change the table. Within about a minute, LakeSpace starts a run with
   trigger `stream`. You see it in the task's **Run history** (step **Runs**
   → **Open all runs**) or with `SHOW TASK RUNS`.
5. To stop reacting to changes:

   ```sql
   ALTER TASK apply_changes SUSPEND;
   ```

You can still run the task by hand with `EXECUTE TASK apply_changes`. A manual
run consumes the stream in the same way.

## How it decides to run

- LakeSpace checks the stream about every minute, as the task's owner. When
  the stream has changes, it starts one run.
- When the stream has nothing new, the check records a `skipped` run and the
  bookmark stays where it is.
- If the run consumes the stream, the stream is empty again and the task waits
  for the next change.
- If a run fails, the bookmark does not move. Fix the cause, then run the task
  by hand; it consumes everything still waiting.

## Conditions with more than one stream

`WHEN` can combine stream checks with `AND` and `OR`:

```sql
CREATE STREAM IF NOT EXISTS orders_new ON TABLE orders MODE = APPEND_ONLY;

CREATE TASK two_streams
  WHEN STREAM orders_changes HAS DATA OR STREAM orders_new HAS DATA
AS INSERT INTO step_log SELECT 'two', CURRENT_TIMESTAMP;
```

Each stream must already exist and be readable by your role. A condition is
only ever `STREAM <name> HAS DATA`; other conditions are refused with
`a task condition is STREAM <name> HAS DATA`.

## A schedule plus a stream condition

If you add a `SCHEDULE` as well, the task runs on its schedule, and the `WHEN`
check decides at each start whether it does anything: with no changes
waiting, the run is skipped.

```sql
CREATE TASK nightly_changes
  WHEN STREAM orders_changes HAS DATA
  SCHEDULE = CRON '0 3 * * *' TIMEZONE 'Asia/Jakarta'
AS INSERT INTO step_log SELECT 'nightly', CURRENT_TIMESTAMP;
```

## Limits and errors

| Message | What it means |
| --- | --- |
| `stream ... does not exist` | Create the stream first, or check its name. |
| `a task condition is STREAM <name> HAS DATA` | Only stream conditions can follow `WHEN`. |

A stream that is stale, or whose source was dropped, makes its triggered task
fail until the stream is replaced. See [Streams](/docs/tasks/streams).
