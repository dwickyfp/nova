---
title: Multi-statement tasks
description: Run several SQL statements in order as one task, and what a task body can and cannot do.
---

## Several statements in one task

A task can run more than one SQL statement. Put the statements between
`BEGIN` and `END`, and end **each** statement with a semicolon. LakeSpace runs
them in order, one after the other.

This task writes a summary of the orders by status and records that it ran:

```sql
CREATE TASK summarize_orders
  SCHEDULE = EVERY 1 DAY
AS BEGIN
  INSERT INTO daily_totals SELECT status, COUNT(*), SUM(amount) FROM orders GROUP BY status;
  INSERT INTO step_log SELECT 'summarize', CURRENT_TIMESTAMP;
END;
```

Run it once and look at the result:

```sql
EXECUTE TASK summarize_orders;
```

```sql
SELECT * FROM daily_totals ORDER BY status;
```

### How it runs

- Each statement runs with the same checks as a statement you type in a
  worksheet: the run's role, its permissions and the tables' data policies all
  apply.
- Each statement is saved as soon as it finishes. The block is not a
  transaction: if a statement fails, LakeSpace stops there, and the statements
  that already ran are **kept**, not undone. The run's `failed_statement`
  (in `SHOW TASK RUNS`) says which statement failed, counting from 0.
- A task that must write all or nothing uses one statement.

### What a task body can do

| You write | You get |
| --- | --- |
| `INSERT ... SELECT` or `INSERT ... VALUES` | Runs. |
| `UPDATE`, `DELETE` or `MERGE` in a task | Refused when you create the task: `this DML in a task is not served yet`. |
| `BEGIN`, `COMMIT` or `ROLLBACK` inside the block | Refused: the block is not a transaction. |
| A `$$ ... $$` body | Refused: `a $$ body needs LANGUAGE = PYTHON`. |

## Python tasks

Python tasks (`LANGUAGE = PYTHON`) are not available yet. Creating one is
refused with `a Python task (LANGUAGE = PYTHON) is not served yet`. To run
Python on a schedule, use a [notebook](/docs/notebooks/create-and-run) for now
and run it by hand.

## Limits and errors

| Message | What it means |
| --- | --- |
| `this DML in a task is not served yet` | A task body may insert rows but not update, delete or merge them yet. |
| `a Python task (LANGUAGE = PYTHON) is not served yet` | Python tasks are not available yet. |
| `runtime_version and packages apply to LANGUAGE = PYTHON only` | `RUNTIME_VERSION` and `PACKAGES` are Python settings. Remove them from a SQL task. |
