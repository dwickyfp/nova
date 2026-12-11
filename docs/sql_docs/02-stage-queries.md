# 02 — Stage Queries (`@stage`)

> `@stage[/path]` is LakeSpace's file-access abstraction. A stage is a governed schema object in the LakeSpace engine; the gateway checks the caller's privilege on it, issues a storage key for that one stage, and reads or writes its files. Users never see a bucket, endpoint or credential.

Sources: `engine/crates/lakespace-sql/src/parser/` (`parse_stage_ref`, `rewrite_stage_reads`),
`engine/crates/lakespace-sql/src/plan/` (`stages.rs`, `stage_reads.rs`, `copy.rs`, `unload.rs`, `loads.rs`),
`engine/crates/lakespace-gateway/src/stage_vending.rs`, `backend/app/modules/stages/gateway.py`.
Normative grammar: [Stage, stream, task and dynamic table grammar](../architecture/native-engine/grammar/pipelines.md) §1–2.

---

## Concept

A **stage** is an object of a schema, in the same name space as its tables:

```sql
CREATE STAGE sales.public.landing
  PATH = 'orders'
  FORMAT = (TYPE = CSV HEADER = TRUE);
```

- Without `CONNECTION` it is a LakeSpace-managed (internal) stage whose files live
  below the lake's stage folder. `PATH` names folders below the stage; storage
  addresses, `.`, `..` and empty folders are refused (`LAKESPACE_INVALID_PROPERTY`).
- `CREATE STAGE s CONNECTION = c [PATH = '...']` is an **external** stage over an
  `S3` account connection. It is read-only.
- `SHOW STAGES` and `DESCRIBE STAGE` never return a storage location.
- Creating a stage needs `CREATE STAGE` on the schema; the creating role owns it.
  `USAGE`, `READ` or `WRITE` lets a role see a stage; a role with none of them gets
  `LAKESPACE_OBJECT_NOT_FOUND`, the same answer as for a stage that does not exist.

The Stage Manager page runs the same statements (`SHOW STAGES`, stage DDL, `LIST`,
`REMOVE`, `PUT`) in the caller's own gateway session (`backend/app/modules/stages/gateway.py`).

---

## Syntax

```
@name                    the stage (its PATH, or the whole stage)
@name/                   the same, written as a folder
@name/folder/            every file below a folder
@name/folder/file.csv    one file
@schema.name/...         a stage in another schema of the current database
@db.schema.name/...      a fully qualified stage
```

- The stage name is an ordinary object name: one, two or three parts, completed
  from the session's current database and schema. The path follows the first `/`.
- The dotted file forms of the StarRocks-era dialect (`@stage1.data.csv`) are not
  a path: the dots make a qualified *stage name*. Write `@stage1/data.csv`.
- A stage is recognised as a relation only directly after `FROM` or `JOIN`, and as
  the stage of `COPY INTO`, `LIST`, `REMOVE`, `GET` and `PUT`. Text inside string
  literals and comments is never a stage.
- In a statement that reads a stage, `$1`, `$2`, ... are columns by position, never
  parameters.

---

## Reading files as a table

```sql
SELECT $1, $2 FROM @landing/orders.csv (FORMAT => (TYPE = CSV HEADER = TRUE));
SELECT * FROM @landing/2026/ ;
```

- Allowed in a query and in the statements that run one: DML, `CREATE TABLE ... AS`,
  `COPY INTO @stage FROM (query)` and `EXPLAIN`.
- Needs `READ` on the stage (or its ownership), checked when the statement is
  planned. The files are the stage's: no table grant, row filter or mask applies.
- The path names one file or a folder (every file below it). At most 1000 files
  are read (`LAKESPACE_RESOURCE_EXHAUSTED`); a path without files is
  `LAKESPACE_OBJECT_NOT_FOUND`.
- **Format.** The read's `FORMAT` applies, else the stage's. Without either the
  statement is `LAKESPACE_INVALID_PROPERTY`. There is no detection from a file
  extension or from file contents.
- CSV columns are text named `$1`, `$2`, ... by position; `HEADER = TRUE` skips the
  header line (it does not rename the columns). Parquet and JSON columns keep
  their names.
- A view, task or dynamic table that reads a stage is `LAKESPACE_FEATURE_UNSUPPORTED`.

---

## File commands

| Statement | Needs | Returns |
| --- | --- | --- |
| `LIST @stage[/path] [LIKE '...']` | `READ` (or ownership) | One row per file: `name`, `size`, `last_modified`, `etag` |
| `REMOVE @stage[/path] [LIKE '...']` | `WRITE`; asks for destructive confirmation | The number of files removed |
| `GET @stage/path/to/file` | `READ` | One row: `path`, `size`, `content` (binary). Larger than the gateway's `stage_get_max_bytes` (2 MiB unless set) is refused |
| `PUT 'file://<name>' @stage[/folder] [OVERWRITE = TRUE \| FALSE]` | `WRITE`; internal stages only | One row: `source`, `target`, `size`, `status`. The file travels with the statement as a Flight SQL update |

An external stage refuses `REMOVE`, `PUT` and `COPY INTO @stage` with
`LAKESPACE_FEATURE_UNSUPPORTED`.

---

## Loading and unloading

```sql
-- load
COPY INTO sales.public.orders FROM @landing/2026/
  PATTERN = '.*[.]csv' FORMAT = (TYPE = CSV HEADER = TRUE) ON_ERROR = CONTINUE;

-- unload (exports data)
COPY INTO @exports/orders/ FROM (SELECT * FROM sales.public.orders) FORMAT = (TYPE = PARQUET);
```

- `COPY INTO table FROM @stage` needs `INSERT` on the table and `READ` on the stage.
  It records the files it loaded (by the stage's object ID, path, size and ETag) and
  skips them next time unless `FORCE = TRUE`. One load commits one snapshot. The
  result has one row per file (`file`, `status`, `rows_loaded`, `rows_skipped`, `note`).
  `SHOW LOADS` and `information_schema.loads` list load history.
- `COPY INTO @stage FROM (table | (query))` needs `WRITE` on the stage. The query
  reads as the role's `SELECT` would, with its row filters and masks; a query that
  reads a stream is refused. `MAX_FILE_SIZE` closes a file (16 MiB unless set, at most
  256 MiB). The result has one row per file (`file`, `rows_unloaded`, `bytes`). Files are new
  objects (`data_<statement>_<n>.<csv|json|parquet>`); an unload never replaces a file.
- An unload has the `exports_data` effect: the SQL Workspace asks for confirmation,
  and contexts that may not export (the MySQL proxy, assistant read-only tools)
  refuse it.
- Not served yet (`LAKESPACE_FEATURE_UNSUPPORTED`): loading from a query over a
  stage, `AVRO` and `ORC`, and some CSV/JSON load options. See the grammar §2 for
  the full list.

---

## Credentials

After the privilege check, the gateway issues a short-lived storage key for that
one stage: STS `AssumeRole` as the database's `stage_vendor` storage user, with a
session policy limited to the stage's folder and to the checked access (`READ`
keys get and list; `WRITE` keys put, delete and list). An external stage is read
with a `READ` key limited to its connection's bucket and folder. The key never
leaves the gateway, and no SQL text, plan, result or audit row carries it.

A database without `stage_vendor` answers `LAKESPACE_FEATURE_UNSUPPORTED` after the
privilege check.

---

## Limitations and error paths

| Situation | Behaviour |
|-----------|-----------|
| Unknown stage, or one the role may not see | `LAKESPACE_OBJECT_NOT_FOUND` (the same answer) |
| No `FORMAT` on the read or the stage | `LAKESPACE_INVALID_PROPERTY` |
| More than 1000 files | `LAKESPACE_RESOURCE_EXHAUSTED` |
| Path without files | `LAKESPACE_OBJECT_NOT_FOUND` |
| Writing to an external stage | `LAKESPACE_FEATURE_UNSUPPORTED` |
| Stage export from the MySQL proxy or a read-only tool | Refused before it runs |
| `FILES(...)` or a storage URL in user SQL | Not LakeSpace SQL; files are read only through `@stage` |

The SQL Workspace's schema picker sends `default` when no schema is chosen; it means
"keep the database's current schema", not a schema name. The MySQL proxy path
(`QueryService.execute`) still rewrites a `<db>.default.<table>` reference in a
table position to `<db>.<table>` (`service.py`, `_normalize_default_schema_qualification`).

---

## Verification

| Claim | Evidence |
|-------|----------|
| Stage reads, `LIST`, `REMOVE`, `COPY INTO` load/unload, `ON_ERROR = CONTINUE`, load history | Conformance IDs `NSQL-STG-001` to `NSQL-STG-009` in `engine/crates/lakespace-sql/conformance/registry.tsv` (all `pass`) |
| Stage reference parsing and stage reads | `engine/crates/lakespace-sql/tests/it/stage_reads.rs`, `stages.rs`, `frontend.rs` |
| Load and unload | `engine/crates/lakespace-sql/tests/it/copy.rs`, `unload.rs` |
| Stage DDL and files through the gateway | `engine/crates/lakespace-gateway/tests/it/binary.rs`, `flight_sql.rs` |
