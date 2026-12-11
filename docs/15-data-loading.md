# Module 15: Data Loading

> The ways to load data into LakeSpace tables.

> **Implementation status.** LakeSpace loads files from a **stage**
> ([Stage Manager](04-stage-manager.md)) through the LakeSpace gateway. The
> statements are in the
> [pipelines grammar](architecture/native-engine/grammar/pipelines.md)
> (stages §1, `COPY INTO` §2, pipes §3).
>
> StarRocks' Stream Load (HTTP on the FE), Broker Load (`LOAD LABEL`),
> Routine Load (Kafka), Spark Load and `FILES()` were removed with StarRocks
> at the W5 cutover. `LOAD LABEL`, `SHOW LOAD` and `CANCEL LOAD` stop with
> `load is not a LakeSpace statement`; LakeSpace has no Kafka loading.

---

## Loading Methods Overview

| Method | Mode | Source | Formats |
|--------|------|--------|---------|
| **`COPY INTO table FROM @stage`** | Sync | Files in a stage | CSV, Parquet, JSON (one record per line) |
| **`INSERT … SELECT … FROM @stage`** | Sync | Files in a stage, with column picks and expressions | CSV, Parquet, JSON |
| **`CREATE TABLE … AS SELECT`** | Sync | A query, files in a stage included | — |
| **`INSERT VALUES`** | Sync | Inline values | — |
| **`INSERT SELECT` / `MERGE INTO`** | Sync | LakeSpace tables, linked databases ([External Catalogs](10-external-catalogs.md)) | — |
| **Pipe** | Continuous (checked every minute) | New files in a stage | Same as `COPY INTO` |
| **`PUT` / Upload** | Sync | A file from the client into an internal stage | Any file; loaded afterwards with `COPY INTO` |

Not served yet (`LAKESPACE_FEATURE_UNSUPPORTED`): AVRO and ORC files,
`SKIP_ROWS`, a non-UTF8 `ENCODING`, `STRIP_OUTER_ARRAY = TRUE`, and
`COPY INTO table FROM (SELECT … FROM @stage)`; use `INSERT … SELECT` for the
last.

---

## COPY INTO (Recommended for files)

```sql
COPY INTO loaded_orders
  FROM @landing/orders/
  FORMAT = (TYPE = CSV HEADER = TRUE);

-- Parquet, columns matched by name
COPY INTO prices
  FROM @landing
  PATTERN = 'prices/.*[.]parquet'
  FORMAT = (TYPE = PARQUET)
  MATCH_BY_NAME = TRUE;
```

- Needs `INSERT` on the table and `READ` on the stage. The statement's
  `FORMAT` applies, else the stage's.
- `PATTERN` is a regular expression that must match the whole path below the
  stage. At most 1000 files load per statement.
- Columns go by position (or by name, ignoring case, with
  `MATCH_BY_NAME = TRUE`); a column the files do not fill is `NULL`.
- `ON_ERROR = ABORT` (default) commits nothing on the first error;
  `SKIP_FILE` leaves out each file with an error; `CONTINUE` leaves out each
  bad row and loads the rest.
- One `COPY INTO` commits one snapshot. The table remembers the files it
  loaded, so a file is not loaded twice unless `FORCE = TRUE`.
- The result has one row per file: `file`, `status` (`LOADED`,
  `PARTIALLY_LOADED`, `LOAD_FAILED`, `SKIPPED`), `rows_loaded`,
  `rows_skipped`, `note`.

---

## INSERT … SELECT from a stage

Pick, convert or filter columns while loading:

```sql
INSERT INTO loaded_orders (order_id, amount, status)
SELECT CAST($1 AS INT), CAST($4 AS DECIMAL(10,2)), UPPER($5)
FROM @landing/orders/ (FORMAT => (TYPE = CSV HEADER = TRUE));

-- New table from Parquet files
CREATE TABLE june_prices AS
SELECT * FROM @landing/prices/ (FORMAT => (TYPE = PARQUET));
```

CSV columns are text named `$1`, `$2`, …; Parquet and JSON columns keep
their names. A view, task or dynamic table that reads a stage is
`LAKESPACE_FEATURE_UNSUPPORTED`.

---

## Continuous loading with pipes

```sql
CREATE PIPE raw.orders_pipe AUTO_INGEST = TRUE AS
  COPY INTO raw.orders FROM @landing/orders/
  FORMAT = (TYPE = CSV HEADER = TRUE)
  ON_ERROR = SKIP_FILE;
```

See [Pipe Manager](09-pipe-manager.md).

---

## Data Loading UI

### Upload

In the **Database Explorer**, open an internal stage and click **Upload**.
The file is sent with a `PUT` statement and can be queried or loaded as soon
as it finishes. Uploading needs `WRITE` on the stage; an external stage takes
no uploads, and a file of the same name is kept unless you choose to
overwrite it. Load the uploaded file with `COPY INTO` from a worksheet.

### Load History

`SHOW LOADS` and `information_schema.loads` list loads newest first:

```sql
SHOW LOADS LIKE 'loaded_orders' IN SCHEMA lake.stage_demo LIMIT 5;
```

Each load has its table, stage, user and role, the pipe run it ran in,
`state` (`loaded`, `partially_loaded`, `load_failed`), `error_code`,
`files_loaded`, `files_failed`, `rows_loaded`, `rows_rejected`, the file,
row, column and reason of the first rejected row, and `load_log` (per file).
Values the load read are never shown. A load is visible to the user who ran
it, to `ACCOUNTADMIN`, and for a pipe's load to the roles that may monitor or
operate the pipe.
