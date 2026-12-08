---
title: Create a task
description: Save a SQL statement as a task, run it once, and check that it worked.
---

## What you will do

You will save an `INSERT` statement as a task with `CREATE TASK`, run it with
`EXECUTE TASK`, and look at the result on the **Tasks** page.

## Before you start

- [Prepare the task examples](/docs/tasks/example-tables) if you want to copy
  the SQL on this page. It creates `orders` and `order_log` in
  `lake.task_demo`.
- You need a SQL worksheet. Open **Workspaces** in the sidebar and open or
  create a SQL worksheet.
- Your active role needs `CREATE TASK` on the schema, and permission to read
  and write the tables the task uses. The task runs with this role (its
  **owner role**).
- A task lives in a schema. Either select the schema at the top of the
  worksheet, or give the task a full name: `database.schema.task_name`, for
  example `lake.task_demo.log_orders`.

## Steps

1. In the worksheet, select `lake.task_demo`.
2. Type a `CREATE TASK` statement. Every task that is not part of a
   [task graph](/docs/tasks/task-graphs) needs a `SCHEDULE`, a stream
   condition (`WHEN`), or both. This one adds a row to `order_log` with the
   number of orders and their total, every hour:

   ```sql
   CREATE TASK log_orders
     SCHEDULE = EVERY 1 HOUR
   AS INSERT INTO order_log SELECT CURRENT_TIMESTAMP, COUNT(*), SUM(amount) FROM orders;
   ```

3. Run the statement. The task is saved **suspended**: its schedule does not
   start until you resume it (see [Schedules](/docs/tasks/schedules)).
4. Run the task once now, without waiting for the schedule:

   ```sql
   EXECUTE TASK log_orders;
   ```

   The result shows the task and the ID of the run it queued (`run_id`).
   A manual run works while the task is suspended.
5. Open **Tasks** in the sidebar. Find `log_orders` in the list. After a few
   seconds its last run changes to **Succeeded** (or **Failed**).
6. Check the table the task wrote to:

   ```sql
   SELECT * FROM order_log;
   ```

You can also run a task from the **Tasks** page with **Run now** in its row's
**⋯** menu. It does the same as `EXECUTE TASK`.

## What a task body can be

The part after `AS` is the **body**. It can be:

| Body | Example |
| --- | --- |
| One `INSERT ... SELECT` | `AS INSERT INTO order_log SELECT CURRENT_TIMESTAMP, COUNT(*), SUM(amount) FROM orders` |
| One `INSERT ... VALUES` | `AS INSERT INTO step_log VALUES ('values', CURRENT_TIMESTAMP)` |
| Several statements run in order | `AS BEGIN INSERT ...; INSERT ...; END` (see [Multi-statement tasks](/docs/tasks/multi-statement-and-python-tasks)) |

Use `CURRENT_TIMESTAMP` for the current time. `NOW()` is not LakeSpace SQL and
is refused.

## Change a task

`ALTER TASK` changes a task's properties, such as its schedule:

```sql
ALTER TASK log_orders SET SCHEDULE = EVERY 2 HOURS;
```

To change what a task does, replace it:

```sql
CREATE OR REPLACE TASK log_orders
  SCHEDULE = EVERY 1 HOUR
AS INSERT INTO order_log SELECT CURRENT_TIMESTAMP, COUNT(*), SUM(amount) FROM orders;
```

A replaced task starts suspended again.

## Limits and errors

| Message | What it means |
| --- | --- |
| `a root task needs SCHEDULE, WHEN or both` | Add a `SCHEDULE` or a stream condition, or make the task run `AFTER` another task. |
| `object lake.task_demo.log_orders already exists` | Task names are unique within a schema. Use `CREATE OR REPLACE TASK`, drop the old task, or pick another name. |
| `table lake.task_demo.no_such_table does not exist` | The tables in the body are checked when you create the task. Create the table first, or fix its name. |
| `now is not LakeSpace SQL` | Use `CURRENT_TIMESTAMP` instead of `NOW()`. |
| `role ... does not hold CREATE TASK on schema ...` | Your active role may not create tasks in that schema. Ask an administrator for `CREATE TASK` on it. |

Every error shows its code, such as `LAKESPACE_INVALID_PROPERTY`, under the
message in the worksheet's result panel.

## Create from Tasks

Choose **New task**, enter the task name, and select **Runs as**. The list
contains your assigned roles. Enter the SQL under **Steps** and choose the
schedule. The preview shows the role that will own the task.

If that role differs from your active role, **Create task** asks whether to
switch. **Cancel** keeps the draft and your current role. **Switch and create**
activates the selected role and submits the definition under that role.

**When a file arrives** is unavailable until pipes support stream triggers for stage folders.

Choose **Templates** to start with an ordered set of steps. Search or filter by category, choose **Use template**, then enter the SQL for each step before creating the task.
