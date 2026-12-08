---
title: Load data from files
description: Copy rows from files in a stage into a table with COPY INTO or INSERT ... SELECT, and check what was loaded.
---

## What it is

**Loading** means copying rows from files into a table, so you can query them
quickly and change them later. In LakeSpace the files are in a
[stage](/docs/data/stages); one SQL statement copies them into a table.

## Before you start

- Run the examples on [Stages](/docs/data/stages) first. They put CSV files
  in `@landing/orders/` and Parquet files in `@landing/prices/`, in
  `lake.stage_demo`.
- Create the target table. Its columns should match the files' columns.
- Your active role needs `READ` on the stage and `INSERT` on the table.

## Load files with COPY INTO

`COPY INTO` copies the files' columns into the table **in order**: the file's
first column goes into the table's first column, and so on. CSV values are
read as text and converted to the column's type.

```sql
USE SCHEMA lake.stage_demo;

CREATE TABLE loaded_orders (
  order_id INT,
  customer_id INT,
  order_date DATE,
  amount DECIMAL(10,2),
  status VARCHAR(20)
);

COPY INTO loaded_orders
  FROM @landing/orders/
  FORMAT = (TYPE = CSV HEADER = TRUE);
```

The result has one row per file: `file`, `status` (`LOADED`,
`PARTIALLY_LOADED`, `LOAD_FAILED` or `SKIPPED`), `rows_loaded`,
`rows_skipped` and `note`.

LakeSpace remembers which files a table loaded. Running the same `COPY INTO`
again skips them (`SKIPPED`, note `already loaded`), so new files can be loaded
without copying old ones twice. Add `FORCE = TRUE` to load them again.

```sql
COPY INTO loaded_orders
  FROM @landing/orders/
  FORMAT = (TYPE = CSV HEADER = TRUE);
```

### Choose files and columns

| Option | What it does |
| --- | --- |
| `FORMAT = (TYPE = ...)` | How the files are written. Without it, the stage's `FORMAT` applies. |
| `PATTERN = '<regular expression>'` | Load only files whose path below the stage matches, for example `PATTERN = 'orders/.*[.]csv'`. |
| `MATCH_BY_NAME = TRUE` | Match the files' columns to the table's by name, ignoring case, instead of by position. For Parquet and JSON files. |
| `ON_ERROR = ABORT` | The default. The first bad value stops the load and nothing is saved. |
| `ON_ERROR = SKIP_FILE` | Leave out each file that has a bad value; load the others. |
| `ON_ERROR = CONTINUE` | Leave out each row with a bad value; load the rest. |
| `FORCE = TRUE` | Load files again even if this table loaded them before. |

Load Parquet files by column name:

```sql
CREATE TABLE prices (amount DECIMAL(10,2), order_id INT);

COPY INTO prices
  FROM @landing
  PATTERN = 'prices/.*[.]parquet'
  FORMAT = (TYPE = PARQUET)
  MATCH_BY_NAME = TRUE;
```

## Pick and convert columns with INSERT ... SELECT

When you want only some columns, a different order, or a calculation, use
`INSERT ... SELECT` over the files:

```sql
INSERT INTO loaded_orders (order_id, amount, status)
SELECT CAST($1 AS INT), CAST($4 AS DECIMAL(10,2)), UPPER($5)
FROM @landing/orders/ (FORMAT => (TYPE = CSV HEADER = TRUE));
```

You can filter, join and transform in the `SELECT` like any other query.

## Load into a new table

Create the table and fill it from files in one statement:

```sql
CREATE TABLE june_prices AS
SELECT * FROM @landing/prices/ (FORMAT => (TYPE = PARQUET));
```

The new table takes the column names and types of the Parquet files. For CSV
files, create the table first with the types you want and load it with
`COPY INTO`.

## Check what was loaded

`SHOW LOADS` lists recent loads into tables, newest first, with the rows they
loaded and rejected:

```sql
SHOW LOADS LIKE 'loaded_orders' IN SCHEMA lake.stage_demo LIMIT 5;
```

Each load has its `state` (`loaded`, `partially_loaded` or `load_failed`),
`files_loaded`, `rows_loaded`, `rows_rejected`, and for the first rejected row
its file, row number, column and reason, such as `does not cast to
DECIMAL(10,2)`. The values themselves are never shown. The same rows are in
`information_schema.loads`.

## Load new files as they arrive

A [pipe](/docs/sql/pipes) runs a `COPY INTO` every minute and loads each new
file once.

## Limits and errors

| Message | What it means |
| --- | --- |
| `COPY INTO needs a FORMAT, from the statement or the stage` | Add `FORMAT = (TYPE = ...)`, or give the stage a `FORMAT`. |
| `file_format is not a LakeSpace property` | Write `FORMAT`, not `FILE_FORMAT`. |
| `load is not a LakeSpace statement` | Broker Load (`LOAD LABEL ...`) is not LakeSpace SQL. Use `COPY INTO` or a pipe. |

- At most 1000 files load in one `COPY INTO`. Use `PATTERN` or a folder to load
  fewer at a time.
- Loading from a query over a stage (`COPY INTO t FROM (SELECT ... FROM @stage)`),
  and `AVRO` or `ORC` files, are not available yet. Use `INSERT ... SELECT`
  instead.
- One `COPY INTO` saves all its rows at once or none of them.
