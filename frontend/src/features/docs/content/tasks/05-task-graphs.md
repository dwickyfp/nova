---
title: Task graphs
description: Chain tasks so they run in order, run steps side by side, and add a final step.
---

## What a task graph is

A **task graph** is a set of tasks that run as one job, in an order you set.
For example: load raw data first, then clean two tables at the same time, then
publish when both are clean.

You build a graph with two settings on `CREATE TASK`:

| Setting | Meaning |
| --- | --- |
| `AFTER parent[, parent...]` | Run this task after its parent task(s) succeed. With several parents, it waits for **all** of them. |
| `FINALIZER_OF = root_task` | Run this task once at the very end, after the whole graph succeeds. |

The first task (the one with no `AFTER`) is the **root**. The root has the
schedule or stream condition, and its overlap setting applies to the whole
graph. A task that runs `AFTER` another has no schedule of its own.

## Build a graph

This graph loads, cleans two things side by side, publishes, and writes a
final log line. Run it in a worksheet with `lake.task_demo` selected:

```sql
CREATE TASK load_raw
  SCHEDULE = EVERY 1 DAY
AS INSERT INTO step_log SELECT 'load_raw', CURRENT_TIMESTAMP;

CREATE TASK clean_a AFTER load_raw AS INSERT INTO step_log SELECT 'clean_a', CURRENT_TIMESTAMP;
CREATE TASK clean_b AFTER load_raw AS INSERT INTO step_log SELECT 'clean_b', CURRENT_TIMESTAMP;
CREATE TASK publish AFTER clean_a, clean_b AS INSERT INTO step_log SELECT 'publish', CURRENT_TIMESTAMP;
CREATE TASK notify_done FINALIZER_OF = load_raw AS INSERT INTO step_log SELECT 'finalize', CURRENT_TIMESTAMP;
```

Create the parents before their children. All tasks of a graph are in one
database and have one owner role.

## Run the graph

Run a graph through its root:

```sql
EXECUTE TASK load_raw;
```

All five tasks run. `clean_a` and `clean_b` run at the same time, `publish`
waits for both, and `notify_done` runs last. Check the rows they wrote:

```sql
SELECT step FROM step_log ORDER BY at;
```

You cannot start a graph from the middle. Running a child is refused with
`EXECUTE TASK starts at the graph root`. In the same way, `ALTER TASK ...
RESUME` and `SUSPEND` apply to the root: `RESUME and SUSPEND apply to the graph
root`.

## See the graph

1. Open **Tasks** in the sidebar.
2. A graph shows as one row, named after its root. Click it.
3. The page shows the schedule, then the tasks as boxes joined by lines, in
   the order they run. A finalizer comes last, with a dashed border. Each box
   shows its last state.
4. In the step on the right, open **Runs** and click **Open all runs**. In
   **Run history** at the bottom, click a run to see the state of each task in
   that run.

`SHOW TASK RUNS` lists each task's run in the graph, with the trigger `graph`
for the tasks after the root:

```sql
SHOW TASK RUNS IN SCHEMA lake.task_demo LIMIT 10;
```

## Change the links

Add or remove a parent without creating the task again:

```sql
ALTER TASK publish REMOVE AFTER clean_b;
ALTER TASK publish ADD AFTER clean_b;
```

A link that would make a loop is refused.

## What happens when a step fails

- A failed task fails the graph run. Tasks after it are skipped.
- Tasks that already succeeded keep their results; nothing is undone.
- The finalizer runs only when the whole graph succeeds. It is skipped when
  anything fails or the root was skipped.

## Remove a graph

Drop children before their parents. Dropping a task that others still depend
on is refused with `drop dependent tasks first`. Remove the graph from the
end:

```sql
DROP TASK notify_done;
DROP TASK publish;
DROP TASK clean_a;
DROP TASK clean_b;
DROP TASK load_raw;
```

## Limits

- All tasks in one graph are in one database and have the same owner role
  (`a task graph belongs to one database`).
- A task that runs `AFTER` another cannot have a schedule
  (`a child task (AFTER) has no schedule`).
- A finalizer has neither `AFTER` nor `SCHEDULE`.
