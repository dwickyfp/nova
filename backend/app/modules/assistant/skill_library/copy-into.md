---
name: copy-into
title: Load data from a stage
summary: Load stage files into a table with COPY INTO, list and remove stage files, and unload query results to a stage.
triggers: copy into, load, ingest, export, unload, import data, muat data, ekspor, list stage, remove files
source: docs/architecture/native-engine/grammar/pipelines.md
---

# Skill: copy-into

`COPY INTO` loads the files of a stage into a table, each file once. Name the
stage with its `@` form (`@database.schema.stage[/path]`), never a storage path
or credential.

## Templates

Load every new file under a path:

```sql
COPY INTO sales.public.orders FROM @sales.public.landing/orders;
```

Choose files, the format and what an error does:

```sql
COPY INTO sales.public.orders FROM @sales.public.landing
  PATTERN = '.*[.]csv'
  FORMAT = (TYPE = CSV HEADER = TRUE NULL_IF = ('NA'))
  ON_ERROR = SKIP_FILE;
```

JSON files map fields to columns by name:

```sql
COPY INTO sales.public.events FROM @sales.public.landing/events
  FORMAT = (TYPE = JSON) MATCH_BY_NAME = TRUE;
```

Load with a projection or a filter instead:

```sql
INSERT INTO sales.public.orders (order_id, amount)
SELECT $1, $2 FROM @sales.public.landing/orders.csv (FORMAT => (TYPE = CSV HEADER = TRUE));
```

Unload a table or a query to a stage (needs `WRITE` on the stage):

```sql
COPY INTO @sales.public.exports/daily FROM (SELECT * FROM sales.public.orders)
  FORMAT = (TYPE = PARQUET);
```

List or remove stage files:

```sql
LIST @sales.public.landing/2026 LIKE '%.csv';
REMOVE @sales.public.landing/2026 LIKE '%.csv';
```

## Options

- `PATTERN` is a regular expression that must match the whole file path.
- `FORMAT` takes `TYPE = CSV | JSON | PARQUET` with CSV options such as
  `HEADER`, `DELIMITER` and `NULL_IF`. A stage without a format needs one here.
- `ON_ERROR = ABORT` (default) fails at the first error; `SKIP_FILE` skips a
  file with an error; `CONTINUE` skips bad rows and reports them.
- `FORCE = TRUE` loads files again that were already loaded.

## Notes

- Loading needs `INSERT` on the table and `READ` on the stage.
- One `COPY INTO` commits once: the whole load or nothing. The result lists the
  files loaded and skipped.
- For explicitly requested loads use query_mutate with approval. Drafts do not execute.
- Before loading, inspect a file with `SELECT * FROM @stage/file LIMIT n` through
  the read-only tool, and compare its columns with the table.
- Success comes from the result's explicit status, not its shape.
