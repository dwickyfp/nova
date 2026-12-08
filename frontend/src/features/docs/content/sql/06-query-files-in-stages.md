---
title: Query files in a stage
description: Read CSV, JSON and Parquet files in a stage with SELECT, as if they were tables.
---

## What it is

A **stage** is a named folder of files that LakeSpace can read, such as CSV
exports. You read its files in a `SELECT` by writing `@`, the stage name and
a path where a table name would go:

| You write | Means |
| --- | --- |
| `@landing` | Every file in the stage. |
| `@landing/orders/` | Every file in the `orders` folder. |
| `@landing/orders/data_1.csv` | One file. |
| `@lake.stage_demo.landing/orders/` | The same folder, with the stage's full name. |

To create a stage and put files in it, see [Stages](/docs/data/stages).

## Before you start

- Run the examples on [Stages](/docs/data/stages) first. They create the
  stage `landing` with the folders `orders/` (CSV) and `prices/` (Parquet),
  and the table `customers`, in `lake.stage_demo`.
- Your active role needs `READ` on the stage. You do not need storage
  passwords or keys.

## Say how the files are written

LakeSpace reads files in the format you give after the path, with
`(FORMAT => (...))`. Without it, the stage's own `FORMAT` applies; a stage
without one refuses the query.

| Format | Write |
| --- | --- |
| CSV with a header line | `(FORMAT => (TYPE = CSV HEADER = TRUE))` |
| CSV with `;` between values | `(FORMAT => (TYPE = CSV DELIMITER = ';'))` |
| JSON, one record per line | `(FORMAT => (TYPE = JSON))` |
| Parquet | `(FORMAT => (TYPE = PARQUET))` |

## Read CSV files

CSV columns are text, named `$1`, `$2` and so on by their position in the
file. A header line is skipped, not used for names. Name and convert the
columns in the `SELECT`:

```sql
USE SCHEMA lake.stage_demo;

SELECT
  CAST($1 AS INT) AS order_id,
  CAST($4 AS DECIMAL(10,2)) AS amount,
  $5 AS status
FROM @landing/orders/ (FORMAT => (TYPE = CSV HEADER = TRUE))
ORDER BY order_id;
```

A stage with a CSV `FORMAT`, such as `csv_files` on [Stages](/docs/data/stages),
needs no `FORMAT` in the query:

```sql
COPY INTO @csv_files/export/ FROM orders;
SELECT $1, $2 FROM @csv_files/export/;
```

## Read Parquet and JSON files

Parquet and JSON files carry their own column names and types:

```sql
SELECT order_id, amount
FROM @landing/prices/ (FORMAT => (TYPE = PARQUET))
ORDER BY order_id;
```

## Join files to a table

```sql
SELECT CAST(o.$1 AS INT) AS order_id, c.name
FROM @landing/orders/ (FORMAT => (TYPE = CSV HEADER = TRUE)) AS o
JOIN customers c ON c.customer_id = CAST(o.$2 AS INT)
ORDER BY order_id;
```

A file read can be used anywhere a table can in a query, including
`INSERT ... SELECT` and `CREATE TABLE ... AS`. See
[Load data from files](/docs/sql/load-data-from-files).

## Get one file

`GET` returns one file as one row: its `path`, its `size` in bytes and its
`content`. Use a name from `LIST @landing`:

```sql no-run
GET @landing/orders/data_01a25069605177d98a6219177b7df422_0.csv;
```

A text file's content is shown as text. Any other file, such as a PDF or an
image, is shown as hexadecimal starting with `0x`. A file larger than 2 MB is
refused before it is read.

To attach a stage file to a LakeStudio chat instead, use **Attach** >
**From a stage**. See [Attach files](/docs/studio/ask-questions#attach-files).

## Limits and errors

| Message | What it means |
| --- | --- |
| `stage lake.stage_demo.landing has no FORMAT; give one` | Add `(FORMAT => (TYPE = ...))` after the path, or give the stage a `FORMAT`. |
| `file_format is not a LakeSpace property` | Write `FORMAT`, not `FILE_FORMAT`. |
| `role ... does not hold READ on stage ...` | Your active role may not read the stage. Ask its owner for `READ`. |

- Read one kind of file at a time: point the path at a folder that holds only
  CSV, only JSON or only Parquet files.
- `AVRO` and `ORC` files cannot be read yet.
- A view, task or dynamic table cannot read a stage. Load the files into a
  table first.
- The `FILES(...)` table function is not LakeSpace SQL. Read files through a
  stage path instead.
