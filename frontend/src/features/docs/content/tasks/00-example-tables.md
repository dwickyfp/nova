---
title: Prepare the task examples
description: Create the small tables used throughout the task and stream guides.
---

## Before you start

The examples use the schema `task_demo` in the database `lake`. Your active
role needs to create a schema in `lake`, and then to create tables and tasks
in that schema. If you cannot, ask an administrator to create the schema and
grant your role access to it, for example:

```sql no-run
GRANT ALL ON SCHEMA lake.task_demo TO ROLE analyst;
```

Choose another schema name if `task_demo` already holds work you need to keep,
and use that name in the later examples too.

## Create the tables

Open a SQL worksheet in **Workspaces** and run this once:

```sql
CREATE SCHEMA lake.task_demo;
USE SCHEMA lake.task_demo;

CREATE TABLE orders (
  order_id INT NOT NULL,
  customer VARCHAR(100),
  amount DECIMAL(12,2),
  status VARCHAR(20)
);

INSERT INTO orders VALUES
  (1, 'Ana', 120.00, 'open'),
  (2, 'Budi', 75.50, 'open'),
  (3, 'Citra', 300.00, 'closed');

CREATE TABLE order_log (run_at TIMESTAMPTZ, n BIGINT, total DECIMAL(12,2));
CREATE TABLE daily_totals (status VARCHAR(20), n BIGINT, total DECIMAL(12,2));
CREATE TABLE step_log (step VARCHAR(30), at TIMESTAMPTZ);
CREATE TABLE order_events (
  order_id INT,
  amount DECIMAL(12,2),
  action VARCHAR(10),
  is_update BOOLEAN
);
```

`TIMESTAMPTZ` is a moment in time; LakeSpace shows it in your session's time
zone. Keep `lake.task_demo` selected in the worksheet when you run the later
examples, or start each script with `USE SCHEMA lake.task_demo;`. Begin with
[Create a task](/docs/tasks/create-a-task).

## Run examples independently

Some pages show alternative definitions with the same task name, such as
`log_orders`. Drop the previous definition before creating its replacement,
or use `CREATE OR REPLACE TASK`. Tasks that only demonstrate a schedule can
stay suspended.

Each successful task run adds rows to its output tables, so counts grow when
you repeat a run.

## Clean up afterwards

Suspend scheduled and stream-triggered root tasks first. Drop tasks in reverse
dependency order, then drop streams, then the schema:

```sql no-run
DROP SCHEMA lake.task_demo CASCADE;
```
