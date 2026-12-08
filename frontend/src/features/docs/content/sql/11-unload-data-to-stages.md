---
title: Unload data to a stage
description: Write query results or whole tables to CSV, JSON or Parquet files in a stage with COPY INTO.
---

## What it is

**Unloading** writes rows out of LakeSpace into files. The files go into a
[stage](/docs/data/stages), a named folder of files that LakeSpace manages. You
can then read them back with `SELECT ... FROM @stage/...`, load them into
another table, or hand them to another tool.

LakeSpace unloads with one statement:

```sql no-run
COPY INTO @<stage>/<folder>/ FROM { <table> | (<query>) } [ FORMAT = (...) ] [ MAX_FILE_SIZE = <bytes> ]
```

You never type storage addresses or keys: the stage supplies them, and
LakeSpace checks your access before it writes.

## Before you start

- Run the examples on [Stages](/docs/data/stages) first. They create the
  stages `landing` and `csv_files` and the table `orders` in
  `lake.stage_demo`.
- Your **active role** needs `WRITE` on the stage (or its ownership), and
  `SELECT` on the tables the query reads. The query reads them as your role
  would, with their row filters and masks.
- Run unloads in the **SQL worksheet**. An unload copies data out of the
  governed tables into files, so the worksheet asks you to confirm it, as it
  does for a delete or a drop. MySQL clients refuse unloads.

## Unload a table

```sql
USE SCHEMA lake.stage_demo;

COPY INTO @landing/exports/orders/ FROM orders FORMAT = (TYPE = CSV HEADER = TRUE);
```

The result has one row per file written: `file` (its path below the stage),
`rows_unloaded` and `bytes`.

## Unload a query

Put the query in parentheses:

```sql
COPY INTO @landing/exports/by_status/
FROM (
  SELECT status, COUNT(*) AS orders, SUM(amount) AS total
  FROM orders
  GROUP BY status
)
FORMAT = (TYPE = PARQUET);
```

## File formats

| Format | Write | Files |
| --- | --- | --- |
| CSV | `FORMAT = (TYPE = CSV)` | `.csv`. Add `HEADER = TRUE` for a header line, `DELIMITER = ';'` for another separator and `QUOTE` for another quote character. A missing value is written as an empty value. |
| JSON | `FORMAT = (TYPE = JSON)` | `.json`, one object per line. |
| Parquet | `FORMAT = (TYPE = PARQUET)` | `.parquet`, with the column names and types. |

A stage with its own `FORMAT` needs none in the statement:

```sql
COPY INTO @csv_files/exports/ FROM orders;
```

```sql
COPY INTO @landing/exports/pipe_separated/
FROM orders
FORMAT = (TYPE = CSV HEADER = TRUE DELIMITER = '|');
```

## Where the files go and how big they are

- Files are new objects below the path, named `data_<id>_<n>.csv` (or
  `.json`, `.parquet`), with an ID that is new for each statement. An unload
  never replaces a file, so running it again adds new files next to the old
  ones. Use a new folder per run if you will read a folder back as one data
  set.
- A file closes once it holds `MAX_FILE_SIZE` bytes (16 MB by default, at
  most 256 MB) and the rest goes into the next file:

```sql
COPY INTO @landing/exports/small_files/
FROM orders
FORMAT = (TYPE = CSV)
MAX_FILE_SIZE = 1048576;
```

- A query without rows writes no file.
- If the query or a write fails, the files the statement wrote are removed.

## Read the files back

```sql
SELECT * FROM @landing/exports/by_status/ (FORMAT => (TYPE = PARQUET)) ORDER BY status;
```

## Limits and errors

| Message | What it means |
| --- | --- |
| `COPY INTO needs a FORMAT, from the statement or the stage` | Add `FORMAT = (TYPE = ...)`, or give the stage a `FORMAT`. |
| `file_format is not a LakeSpace property` | Write `FORMAT`, not `FILE_FORMAT`. |
| `COPY INTO requires confirmation` | Confirm the unload in the worksheet. |

- `INSERT INTO FILES(...)`, `SELECT ... INTO OUTFILE` and `EXPORT TABLE` are
  not LakeSpace SQL. Use `COPY INTO @stage`.
- A stage that reads files from a connection is read-only; unloading into it
  is refused.
- `PATTERN`, `ON_ERROR`, `MATCH_BY_NAME` and `FORCE` are for loading only.
- A query that reads a stream cannot be unloaded.
