---
title: Load files continuously with pipes
description: Create a pipe that loads every new file in a stage folder into a table once, and monitor, pause, refresh and remove it.
---

## What it is

A **pipe** watches a folder in a [stage](/docs/data/stages) and loads every
new file it finds into a table. You write the load once, as a `COPY INTO`
statement, and the pipe runs it every minute while it is running.

Each file is loaded once: `COPY INTO` remembers the files a table loaded, so a
look that finds nothing new loads nothing.

## Before you start

- Run the examples on [Stages](/docs/data/stages) first. They put CSV files
  in `@landing/orders/` in `lake.stage_demo`.
- The target table and the stage must be in the pipe's database.
- Your **active role** becomes the pipe's owner role. It needs `CREATE PIPE`
  on the schema, `INSERT` on the table and `READ` on the stage. LakeSpace
  checks them when you create the pipe and again before every load.

## Create a pipe

```sql no-run
CREATE [ OR REPLACE ] PIPE [ IF NOT EXISTS ] <name>
  [ AUTO_INGEST = { TRUE | FALSE } ]
  [ COMMENT = '<text>' ]
AS COPY INTO <table> FROM @<stage>[/<folder>/] <copy options>
```

The body is one `COPY INTO` a table, with the options described on
[Load data from files](/docs/sql/load-data-from-files#choose-files-and-columns)
except `FORCE`. Without `ON_ERROR`, a pipe uses `ON_ERROR = SKIP_FILE`, so one
bad file does not hold back the others.

Example: load every CSV file in the `orders` folder of the stage `landing`
into the table `piped_orders`:

```sql
USE SCHEMA lake.stage_demo;

CREATE TABLE piped_orders (
  order_id INT,
  customer_id INT,
  order_date DATE,
  amount DECIMAL(10,2),
  status VARCHAR(20)
);

CREATE PIPE orders_pipe
  COMMENT = 'New order files from landing'
AS COPY INTO piped_orders
  FROM @landing/orders/
  FORMAT = (TYPE = CSV HEADER = TRUE);
```

A new pipe waits until you resume it. With `AUTO_INGEST = TRUE` it starts
running as soon as it is created.

## Run, pause and resume a pipe

Load what is there now, once, even while the pipe is paused:

```sql
ALTER PIPE orders_pipe REFRESH;
```

Start looking for new files every minute, and stop again:

```sql
ALTER PIPE orders_pipe RESUME;
ALTER PIPE orders_pipe SUSPEND;
```

A pipe runs each load as the user who created it, under its owner role.

## Monitor a pipe

```sql
SHOW PIPES IN SCHEMA lake.stage_demo;
DESCRIBE PIPE orders_pipe;
```

Each pipe has its `state` (`STARTED` or `SUSPENDED`), `schedule`,
`owner_role`, `run_as_user`, `definition` (its `COPY INTO`), `next_run_at`,
`last_run_state` and `last_run_at`.

Each load a pipe made is in `SHOW LOADS`, with the pipe's name in
`pipe_name`, and each run is in `SHOW TASK RUNS` with `kind` = `pipe`:

```sql
SHOW LOADS LIKE 'piped_orders' IN SCHEMA lake.stage_demo LIMIT 5;
SHOW TASK RUNS LIKE 'orders_pipe' IN SCHEMA lake.stage_demo LIMIT 5;
```

## Remove a pipe

```sql
DROP PIPE IF EXISTS orders_pipe;
```

The table keeps the rows the pipe loaded.

## Change the owner

`GRANT OWNERSHIP ON PIPE orders_pipe TO ROLE <role>` makes another role the
pipe's owner and the role its loads run under. `ALTER PIPE orders_pipe SET
RUN_AS_USER = <user>` changes the user they run as. Both need ownership of the
pipe, or the `ACCOUNTADMIN` role.

## Limits and errors

- The stage has no event feed, so a running pipe looks for new files every
  minute.
- A pipe loads into a table; unloading and loading from a query are not
  available in a pipe.
- A table or stage that is renamed stays connected to the pipe; one that is
  dropped makes its loads fail.
- The `FILES(...)` source and `PROPERTIES (...)` of earlier pipes are not
  LakeSpace SQL. Write the load as `COPY INTO ... FROM @stage/folder/`.
