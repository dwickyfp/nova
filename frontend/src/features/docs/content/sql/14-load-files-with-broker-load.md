---
title: Moving from Broker Load
description: Broker Load is not part of LakeSpace SQL. Load files from a stage with COPY INTO, INSERT ... SELECT or a pipe instead, and find the form for each Broker Load feature.
---

## What it is

**Broker Load** was the earlier engine's way to load files as a background
job, with `LOAD LABEL`, `SHOW LOAD`, `ALTER LOAD` and `CANCEL LOAD`. It is not
part of LakeSpace SQL: these statements stop with the message
`load is not a LakeSpace statement`, and nothing is loaded.

Files in a [stage](/docs/data/stages) are loaded with these instead:

| You want to | Use |
| --- | --- |
| Load the files of a stage folder into a table | `COPY INTO <table> FROM @<stage>/<folder>/`. See [Load data from files](/docs/sql/load-data-from-files). |
| Load new files as they arrive | A pipe. See [Load files continuously with pipes](/docs/sql/pipes). |
| Pick, rename, convert or filter columns while loading | `INSERT INTO <table> SELECT ... FROM @<stage>/<path> (FORMAT => (...))`. See [Load data from files](/docs/sql/load-data-from-files#pick-and-convert-columns-with-insert-select). |
| Look at a file before loading it | `SELECT` from the stage path. See [Query files in a stage](/docs/sql/query-files-in-stages). |
| Load on a schedule | A task that runs `COPY INTO`. See [Create a task](/docs/tasks/create-a-task). |

## Broker Load features and their LakeSpace form

| Broker Load | In LakeSpace |
| --- | --- |
| `DATA INFILE (...)` with several files | One `COPY INTO` per table, with a folder and `PATTERN = '<regular expression>'` to choose the files. |
| `FORMAT AS "csv"`, `"parquet"`, `"json"` | `FORMAT = (TYPE = CSV)`, `(TYPE = PARQUET)` or `(TYPE = JSON)`, or the stage's own format. ORC files are not available. |
| Column list and `SET (col = expression)` | `INSERT INTO ... SELECT` with the expressions in the `SELECT`. |
| `WHERE` while loading | `INSERT INTO ... SELECT ... WHERE ...`. |
| `max_filter_ratio` | `ON_ERROR = CONTINUE` leaves out each row with a bad value; `ON_ERROR = SKIP_FILE` leaves out each file with one. |
| `SHOW LOAD` | `SHOW LOADS` lists the files each table has loaded, and the result of `COPY INTO` reports each file. |
| A load job that runs in the background | A pipe, or a task that runs `COPY INTO`; follow its runs with `SHOW TASK RUNS`. |
| `CANCEL LOAD` | `ALTER PIPE ... SUSPEND`, or `CANCEL QUERY '<query ID>'` for a running statement. |

A `COPY INTO` remembers the files it loaded into a table and skips them the
next time, so running it again does not load a file twice.

## Limits and errors

| Message | What it means |
| --- | --- |
| `load is not a LakeSpace statement` | `LOAD LABEL`, `SHOW LOAD`, `ALTER LOAD` and `CANCEL LOAD` are not LakeSpace SQL. Use the forms above. |

- One `COPY INTO` loads one table. To load several tables, run one
  statement per table; each one saves its rows or none of them.
- Taking values from folder names (`COLUMNS FROM PATH`) and loading into
  chosen partitions are not available. Partitioned tables place each row in
  its partition by its values.
