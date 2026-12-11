# Module 16: Data Export

> Export data from LakeSpace tables to files in a stage.

> **Implementation status.** LakeSpace unloads with
> `COPY INTO @stage FROM …` on the LakeSpace gateway
> ([pipelines grammar](architecture/native-engine/grammar/pipelines.md), §2).
> StarRocks' `INSERT INTO FILES(...)` and `SELECT … INTO OUTFILE`, with their
> compression, `single`, `partition_by` and `csv.*` options, were removed with
> StarRocks at the W5 cutover. You never write a storage address or keys:
> the stage supplies them ([Stage Manager](04-stage-manager.md)).

---

## Export Methods

### COPY INTO @stage

```sql
-- Export a table
COPY INTO @landing/exports/orders/ FROM orders
  FORMAT = (TYPE = CSV HEADER = TRUE);

-- Export a query
COPY INTO @landing/exports/by_status/
FROM (
  SELECT status, COUNT(*) AS orders, SUM(amount) AS total
  FROM orders
  WHERE order_date >= '2026-01-01'
  GROUP BY status
)
FORMAT = (TYPE = PARQUET);

-- A stage with its own FORMAT needs none in the statement
COPY INTO @csv_files/exports/ FROM orders;
```

- Needs `WRITE` on the stage (or its ownership), checked before the query
  runs. The query reads as the role's `SELECT` would, with its row filters
  and masks; a query that reads a stream is
  `LAKESPACE_FEATURE_UNSUPPORTED`.
- Files are new objects below the path,
  `data_<statement>_<n>.<csv|json|parquet>`; an unload never replaces a file.
  A query without rows writes no file. When the statement fails, the files it
  wrote are removed.
- The result has one row per file: `file` (path below the stage),
  `rows_unloaded` and `bytes`.
- An external stage is read-only, so unloads go to an internal stage.
- Run unloads in the SQL worksheet, which asks for confirmation because the
  data leaves the governed tables.

### Export Parameters

| Parameter | Description | Default |
|-----------|-------------|---------|
| `FORMAT = (TYPE = CSV …)` | CSV, with `HEADER`, `DELIMITER`, `QUOTE`; `NULL` is written as the first `NULL_IF` value, else empty | The stage's `FORMAT` |
| `FORMAT = (TYPE = JSON)` | One object per line | The stage's `FORMAT` |
| `FORMAT = (TYPE = PARQUET)` | Column names and types kept | The stage's `FORMAT` |
| `MAX_FILE_SIZE` | Bytes after which a file closes (it can pass the size by part of a batch) | 16 MiB, at most 256 MiB |

`PATTERN`, `ON_ERROR`, `MATCH_BY_NAME`, `FORCE`, `SKIP_ROWS` and
`STRIP_OUTER_ARRAY` apply to loading only and are
`LAKESPACE_INVALID_PROPERTY` here. There is no compression option, no
single-file mode and no partitioned export.

---

## After the export

Read the files back with `SELECT … FROM @stage/path (FORMAT => (...))`, load
them into another table with `COPY INTO` ([Data Loading](15-data-loading.md)),
or `LIST @stage/path` to see them. A single file of up to the gateway's
`stage_get_max_bytes` (2 MiB unless set) can be fetched with `GET`; larger
files are read from the stage's storage by a tool that has access to it.
