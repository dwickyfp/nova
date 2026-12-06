# StarRocks → Iceberg v3 table migration

- Decision: [ADR-003](ADR-003-access-protocol-platform.md) D4.
- Code: `engine/crates/lakespace-migrate` (the `lakespace-migrate` tool).
- Tests: `engine/crates/lakespace-migrate/tests/it/` (local files only).

This is cutover tooling for roadmap wave W5 (M6-007, the data part).
StarRocks stays the only product engine until then; nothing here is active
product behavior. The tool never connects to StarRocks and never deletes a
source. Only `load` writes, and only into empty target tables that
`CREATE TABLE` made through the gateway.

The load of a migration belongs to `lakespace-migrate`. `COPY INTO` in the
gateway is a separate product path (Lane B) and is not used here.

## Export

The operator exports each table once writes to it have stopped, into one
directory with `manifest.json`:

```json
{
  "format": "lakespace-starrocks-export/1",
  "tables": [
    {"database": "sales", "table": "orders", "rows": 12000,
     "ddl": "sales/orders.sql",
     "files": ["sales/orders/0.parquet", "sales/orders/1.parquet"]}
  ]
}
```

- `ddl`: the text of `SHOW CREATE TABLE`.
- `files`: the table's rows as Parquet (`INSERT INTO FILES` or
  `SELECT ... INTO OUTFILE`).
- `rows`: the table's `SELECT COUNT(*)`, taken with the export. A
  difference from the files' rows is `export_incomplete`.

Paths are relative and stay inside the directory; the tool refuses
absolute paths, `..` and links that leave it.

## Type mapping

A column maps to one LakeSpace type exactly or is reported. Nothing is
approximated, and a reported type has no mapping to verify.

| StarRocks | LakeSpace | Note |
|---|---|---|
| `BOOLEAN` | `BOOLEAN` | |
| `SMALLINT` | `SMALLINT` | Stored as `int`; the table declares `SMALLINT` and writes check its range (NSQL-TYPE-003) |
| `INT`, `BIGINT` | `INT`, `BIGINT` | A display width such as `int(11)` is ignored |
| `FLOAT`, `DOUBLE` | `REAL`, `DOUBLE` | |
| `DECIMAL(p,s)`, p ≤ 38 | `DECIMAL(p,s)` | |
| `VARCHAR(n)` | `VARCHAR(n)` | Info `varchar_length`: StarRocks counts bytes, LakeSpace characters, so every value fits. A target without the declared lengths is `target_schema` |
| `STRING` | `VARCHAR` | |
| `BINARY`, `VARBINARY` | `BINARY` | Info `binary_length` when `VARBINARY(n)` has a length |
| `DATE` | `DATE` | |
| `DATETIME` | `TIMESTAMP` | Wall-clock time, microseconds |
| `JSON` | `VARIANT` | Owner decision, 2026-12-05. Info `json_as_variant`. Each document is read from the export's JSON text and must convert exactly: every number keeps its decimal value (an integer that fits 64 bits, or the double nearest to it) and no object repeats a key; otherwise `inexact_value` (W5 R16) |
| `ARRAY<T>`, `MAP<K,V>`, `STRUCT<...>` | `ARRAY(T)`, `MAP(K, V)`, `STRUCT(...)` | Element types map by the same rules |
| `TINYINT`, `LARGEINT`, `CHAR(n)`, `DECIMAL` with p > 38 | — | `no_exact_type` |
| `HLL`, `BITMAP`, `PERCENTILE` | — | `aggregate_state_type` |
| any other type | — | `unknown_type` |

Whether LakeSpace creates a type is not decided by this table: every mapped
column goes through the gateway's own `CREATE TABLE` schema builder, so a
type becomes migratable when the gateway serves it.

Names fold to lower case (info `name_folded`); two names that fold to one
are `name_collision`.

Two source features are dropped by rule (W5 decision T1, 5 December 2026)
and noted as info; they hold no table:

| Info | What happens | Later |
|---|---|---|
| `primary_key_dropped` | The table moves without its key. LakeSpace does not enforce keys (KEY-001..004) | Carried as an informational `NOT ENFORCED` constraint once `CREATE TABLE` takes one |
| `column_default_dropped` | The column moves without its default; writes that omit it store NULL | Carried as the Iceberg v3 write-default once `CREATE TABLE` takes `DEFAULT` |

`plan` gives `columns_sql` whenever every source column is mapped, so a
table with a dropped default, an open `auto_increment` or `generated_column`
decision, or a table-level decision still has its column list.

## Decisions

These need an owner decision before the table moves:

| Code | Why | Acceptable per table |
|---|---|---|
| `aggregate_key` | Merged on write; the copy keeps today's merged rows | yes |
| `unique_key` | Merged on write by key; LakeSpace does not enforce keys (KEY-001..004) | yes |
| `auto_increment` | LakeSpace does not generate values | yes |
| `generated_column` | The stored values are kept; LakeSpace does not compute them | yes |
| `external_table` | The data lives outside StarRocks | no |
| `not_a_table` | A view or materialized view is SQL (ADR-001 consequence 7); [`plan-views` and `apply-views`](#views-and-materialized-views) recreate it | no |
| type codes above, `name_collision`, `no_columns` | No exact mapping | no |

An accepted code leaves every stored value unchanged, so the copy is still
verified value for value. A targets file lists accepted codes per table in
`accept`; the report repeats them under `accepted`. Any other code in
`accept` refuses the whole run.

## Verification

`lakespace-migrate verify --export DIR --targets FILE` checks, per table:

1. The export is complete (`export_incomplete`) and each file holds exactly
   the mapped columns (`export_schema`).
2. Every export value converts exactly to its LakeSpace type, within one kind of
   type: text never becomes a number, and a timestamp never loses a digit
   (`column_type`, `inexact_value`, `null_in_not_null`). A `JSON` document
   becomes a `VARIANT` exactly as the gateway encodes it, or is
   `inexact_value` (see the type table).
3. The target is an Iceberg format 3 table (`target_format_version`) with
   exactly the schema `CREATE TABLE` gives the mapped columns: names, types
   and `NOT NULL` (`target_schema`).
4. The target, read with LakeSpace's delete-aware scan at its current or a
   pinned snapshot, holds the same number of rows (`row_count`) and the same
   multiset of rows (`content`, naming the columns that differ).

The content digest is the sum, modulo 2^256, of the SHA-256 hash of each
row in Arrow's row format after conversion to the LakeSpace type (a `VARIANT`
by its encoded bytes, so the target's values are compared with the
export's documents value for value). It ignores row
order and file layout and counts duplicate rows. Both sides are digested in
the same run, so the digest is never compared across tool versions.

A table is `verified` only when every check passes; the report then names
the snapshot it verified. The run is `VERIFIED` only when every export table
is. A table without a target is `no_target`: its source stays.

Reports name tables, columns and reason codes. They carry no stored value
and no credential; a targets file that does not parse is reported by line
and column only.

## Load

`lakespace-migrate load --export DIR --targets FILE` writes each export table
named in the targets file into its target, as one snapshot:

1. The export is read and digested as `verify` reads it. A value that does
   not convert exactly, or files that hold another number of rows than the
   source counted, stop the table before anything is written.
2. The target must be format 3 with exactly the mapped columns (the
   `target_format_version` and `target_schema` checks of `verify`) and
   hold no rows: `target_not_empty` otherwise.
3. The export is read again and written as Parquet data files with the
   gateway's writer (`lakespace-iceberg-write`), then committed as one append
   through the writer's snapshot producer (v3 row lineage included). The
   snapshot summary carries `starrocks-migration.export-digest` (the content
   digest) and `starrocks-migration.source`. If the second read differs from
   the first, nothing is committed (`export_changed`).

A load is safe to run again. A target whose `main` history already holds
the digest of this export is `loaded` with info `already_loaded` and is not
written. A rerun after an error, a conflict or a commit whose outcome was
unknown therefore completes the load without writing rows twice. A target
loaded from another export, or by another build of the tool, is refused
(`target_loaded_from_other_export`). An empty export writes no snapshot
(info `empty_export`). Files written by a load that did not commit are left
for orphan removal.

With `catalog`, the load connects as the database's writer principal
(`ddl_credential`, as the gateway sends DDL and writes) with vended,
table-scoped storage credentials inside `lake_root`, and commits through the
catalog: a conflict or an unknown outcome is reported, never retried. With
`local_root`, it commits to the local warehouse by writing the next
metadata file. The report gives that file as `metadata_location`, and the
next run and `verify` use it. The local form is for rehearsal on a copy and
for tests: one process at a time.

The run is `LOADED` (exit 0) when every target is `loaded`, `NOT_VERIFIED`
(exit 2) otherwise. `snapshot_id` in a targets file is ignored by `load`.

### Files a pipe already loaded

A table that an app pipe fills gets a gateway pipe at W5 (W5_CUTOVER_PLAN.md,
Migrated pipes). Its `COPY INTO` must not load again the files the app's pipe
already loaded. The pipe migration step lists those files in the table's
entry of the targets file, each as checked in object storage:

```json
{ "source": "sales.orders", "table": "sales.orders",
  "loaded_files": [
    { "stage": "<gateway stage object ID>", "path": "orders/2026-12-01.csv",
      "size": 5120, "etag": "\"9b2cf535f27731c974343645a3985328\"" } ] }
```

`path` is below the stage's location, and `etag` is the object store's ETag
exactly as `LIST @stage` gives it. `load` writes each file's key (the key
`COPY INTO` computes from stage, path, size and ETag) into the import
snapshot as `lakespace.copy.loaded-files`, in the same commit as the rows,
with info `loaded_files`. An export without rows then still commits one
snapshot, without data files, to hold the keys. A file without its stage,
path or ETag refuses the run. A rerun is `already_loaded` only when the
committed load holds every listed key; a key cannot be added to a committed
load, so a list that grew after the load is `loaded_files_not_recorded`
(drop and recreate the table, then load again). `verify` reports
`loaded_files_missing` when a listed key is not in the history of the
verified snapshot.

## Runbook (M6-007 data migration)

Per migration window, for each StarRocks database to move. The export and
the gateway statements are operator steps; the `lakespace-migrate` steps can run
again at any point with the same result.

1. **Stop writes** to the tables being moved (migration window, ADR-003
   D4). Writes after the export are not migrated.
2. **Export** per database: each StarRocks database gets its own export
   directory, targets file and gateway database (catalog), because a
   targets file names one catalog. Export each table of the database into
   its directory, from StarRocks:
   - `SHOW CREATE TABLE db.t` into `db/t.sql`;
   - `SELECT COUNT(*) FROM db.t` into the manifest's `rows`;
   - the rows as Parquet, for example
     `INSERT INTO FILES('path' = '<dir>/db/t/', 'format' = 'parquet', ...) SELECT * FROM db.t`
     without `partition_by` (the files must hold every column);
   - `manifest.json` listing each table and its files.

   These StarRocks statements are the operator's; this tool and its tests
   never run StarRocks.
3. **Plan:** `lakespace-migrate plan --export DIR`. Every table is `exact`, or
   its `decisions` go to the table owner. Record accepted decisions in the
   targets file's `accept`; a table with an unacceptable code stays on
   StarRocks.
4. **Create the targets** through the gateway, as the role that will own
   each table: `CREATE TABLE ns.t (<columns_sql>)`, with `columns_sql` from
   the plan. The gateway creates Iceberg format 3 tables and records their
   owner.
5. **Targets file:** the gateway's database setting as `catalog`, including
   `ddl_credential`, and one entry per table (`source`, `table`, `accept`).
   It holds credentials: keep it outside Git with restricted permissions.
6. **Load:** `lakespace-migrate load --export DIR --targets FILE`. Repeat until
   the result is `LOADED`. A `mismatch` names what to fix: the export
   (`export_incomplete`, `export_schema`, `column_type`, `inexact_value`) or
   the target (`target_schema`, `target_not_empty`). Fix the input and run
   again; a loaded table is not written twice.
7. **Verify:** `lakespace-migrate verify --export DIR --targets FILE`, with each
   table's `snapshot_id` from the load report to pin what is verified. Keep
   the `VERIFIED` report as acceptance evidence for the table.
8. **Cut over** only tables that are `verified`. Until W5 sign-off, the
   source is kept: rolling a table back means routing it to StarRocks again
   and dropping its target, and nothing on StarRocks has to be restored.

Offline rehearsal: the same steps run against a copy of the warehouse with
`local_root` and each table's `metadata_location` instead of `catalog`.
`tests/it/rehearsal.rs` runs the runbook end to end on local files in CI,
every `lakespace-migrate` step through the binary: a sample export of a
duplicate key table and a primary key table, `plan`, `CREATE TABLE` with
each plan's `columns_sql` (declared `VARCHAR(n)` lengths included) through
a LakeSpace session as the owning role (its DDL hook creates the table in a
local warehouse with the gateway's schema builder), `load` (the duplicate
key table filled by an app pipe, with the files the pipe already loaded), a
rerun that writes nothing, and `verify` at the loaded snapshots; the dropped
primary key is a note, so nothing is accepted. It then recreates three
views: `plan-views`, then `apply` through the session as the owner, in
dependency order, with the loaded tables read by the gateway's Iceberg
provider at the verified snapshots; a rerun reports each view `exists`, and
each view returns the rows of its source. Last, `plan-tasks` translates an
app task's `DELETE` (with `IFNULL`), and `CREATE TASK` with that body binds
it to the loaded table under the owner's user and role. A second run moves a table with a `JSON` column and an
`ARRAY<JSON>` column the same way, as `VARIANT`: `plan` maps it exactly,
`load` writes it and `verify` finds the same row count and content digest;
an export with a number a double does not keep, or with a repeated key, is
`inexact_value` at `load` and `verify`.
`tests/it/load.rs` covers the refusals: a target that holds rows or another
export. It also covers loaded files: their keys in the import commit as
`COPY INTO` computes them, `verify` of a missing key or another ETag, a
rerun, an export without rows, and the refusal of an incomplete entry.

## Not covered yet

- The export itself is not automated: the operator runs the StarRocks
  statements of step 2.
- Partition layout and sort order of the target: physical, not verified.
- A `JSON` number that only a decimal would keep (more digits than a
  double, or an integer beyond 64 bits) is refused, not stored as a variant
  decimal: the VARIANT encoder reads such a number as a double.
- Canary, shadow reads and the read/write switch of M6-007 belong to the
  cutover of the proxy and the app path, not to this tool.

## Views and materialized views

Views and materialized views are SQL, not data (ADR-001 consequence 7).
They are recreated in LakeSpace SQL after their tables are loaded, by
`lakespace-migrate plan-views` and `apply-views` (`src/views/`).

**Export.** Next to `manifest.json`, the export holds `views.json` (format
`lakespace-starrocks-views/1`). It has one entry per object: `database`, `name`,
`kind` and `ddl`, the path of its `SHOW CREATE VIEW` or `SHOW CREATE
MATERIALIZED VIEW` text. `kind` is one of:

- `view`;
- `materialized_view`, an asynchronous materialized view;
- `synchronous_materialized_view`, listed with `refresh_type = ROLLUP` in
  `information_schema.materialized_views`.

**Names file.** `databases` maps each StarRocks database to a LakeSpace
`database.schema`. `objects` renames one table or view from
`database.name` to `database.schema.name`. It holds no credentials.

**Mapping.**

| StarRocks | LakeSpace |
|---|---|
| View | `CREATE VIEW` with the same columns, column comments and comment |
| Asynchronous materialized view | `CREATE DYNAMIC TABLE` (pipelines.md §6) |
| `REFRESH ASYNC EVERY (INTERVAL n SECOND/MINUTE/HOUR/DAY)` | `TARGET_LAG = n unit`; `WEEK` becomes days |
| `REFRESH MANUAL` | `TARGET_LAG = DOWNSTREAM` (info `manual_refresh`) |
| `REFRESH DEFERRED` | `INITIALIZE = ON_SCHEDULE` |
| `START (...)`, `PARTITION BY`, `DISTRIBUTED BY`, `ORDER BY`, storage, rewrite and `session.` properties | Dropped, each as an info entry |
| `default_catalog.db.t`, `db.t`, `t` | The full LakeSpace name from the names file |
| `IF`, `IFNULL`, `SUBSTR` | `IFF`, `COALESCE`, `SUBSTRING` |
| Backquoted names, double-quoted strings | LakeSpace quoting: bare when lower case and not a keyword, else `"..."`; strings in `'...'` with the same characters |

A function is kept only when it is on the list of functions with the same
meaning in both engines (`translate::SAME`) and in LakeSpace's registry. Every
statement must then pass LakeSpace's own parser and admission validator.

Every translated materialized view carries the info entry `no_query_rewrite`:
StarRocks answered queries on the base tables from it, while LakeSpace reads a
dynamic table only when a query names it. Views that did not say `SECURITY
INVOKER` carry the info entry `invoker_rights`: a LakeSpace view runs with the
reader's rights, so its readers need `SELECT` on the tables it reads.

**Manual items.** An object that cannot be translated exactly gets no
statement. It is reported as `manual`, with one entry per reason:

| Code | Why |
|---|---|
| `synchronous_materialized_view` | A rollup inside its base table; LakeSpace has no rollups |
| `refresh_lag` | `REFRESH ASYNC` without `EVERY`, or a month or year interval: choose a `TARGET_LAG` |
| `refresh` | Another `REFRESH` form, or one that cannot be read |
| `property` | `partition_ttl`, `partition_ttl_number`, `excluded_trigger_tables`, or a property this tool does not know |
| `function` | A function without a known same-meaning LakeSpace function (for example `AVG` of integers, `LENGTH` in bytes, `DATE_FORMAT`, bitmap functions, user-defined functions) |
| `operator` | `\|\|`, which is OR in StarRocks by default |
| `cross_database` | It reads a table in another LakeSpace database; a LakeSpace view reads only its own |
| `external_catalog` | It reads an external catalog; recreate it on the LakeSpace connection |
| `unmapped_database` | The names file does not map a database it reads |
| `renamed_qualifier` | A column is qualified with the old name of a renamed table |
| `sql_refused` | LakeSpace's parser or validator refuses the translation; the detail is LakeSpace's message |
| `unreadable_definition`, `unreadable_query` | The text is not a definition this tool reads |

An object that reads a manual object is `blocked`. Its statement is still
printed, but `apply-views` does not send it. `plan-views` is `TRANSLATED`
(exit 0) only when every object translates, and otherwise `NOT_COMPLETE`
(exit 2).

**Apply.** `lakespace-migrate apply-views --export DIR --names FILE --gateway URL
--user NAME [--ca FILE]` signs in over Flight SQL as the user who will own
the objects. The password is read from `LAKESPACE_MIGRATE_PASSWORD`. No
service credential is used: the gateway authorizes each `CREATE` as that
user and role, and records them as the owner and execution principal of each
dynamic table. `https` needs the gateway's CA certificate. Plain `http` is
refused unless the gateway is on the same host.

Objects are created in dependency order, one statement each. The status of
each one is:

- `created`;
- `exists`, when an object of that name exists already; it is not replaced
  or compared;
- `failed`, when the gateway refused the statement; the objects that read it
  become `blocked`;
- `unknown`, when the connection or sign-in ended before the outcome was
  known.

After an `unknown` outcome the run stops, the remaining objects are
`not_run`, and nothing is sent again. A rerun creates nothing twice: an
object that was created reports `exists`. The run is `APPLIED` (exit 0) only
when every object is `created` or `exists`.

Tests: `tests/it/views.rs` runs the exported definitions in
`tests/fixtures/views/`: translated views and dynamic tables, every manual
code, dependency order and blocking, apply against a recording session
(rerun, refusal, unknown outcome), and the gateway's error classification.
No StarRocks and no gateway run in these tests. Creating the objects on a
real gateway is part of the W5 rehearsal.

## Task bodies (W5 R7)

The app's SQL tasks that move to the gateway (W5_CUTOVER_PLAN R7) keep
their bodies as StarRocks SQL in the app's metadata. The app parses no SQL
(R11), so `lakespace-migrate plan-tasks --tasks FILE --names FILE`
(`src/tasks.rs`) translates them. The transfer tool reads its report.

The bodies file holds every SQL task, not only those that move. The SQL
tasks the app scheduler keeps (a mixed graph, a held graph, a task started
only by hand) run on the gateway on the LakeSpace engine. After `apply`, the
transfer tool's `rewrite-bodies` replaces each kept task's StarRocks body
with its translated statements. It runs them as a script and writes the
target's LakeSpace database and schema in `handler_config.gateway_scope`.
The task's name, stored scope and graph do not change: graph IDs are keyed
by them. The worker selects `gateway_scope` on the gateway session on the
LakeSpace engine only. A row is written only while it still holds the
exported body. A row changed since the export is reported as
`changed_since_export`. A task without a whole translation, or with a `WHEN`
that is not over streams (`condition_sql`), is reported `held` and keeps its
body, so it fails on LakeSpace until it is fixed by hand. `restore-bodies`
writes the exported StarRocks bodies back for a rollback to StarRocks. It
needs the export taken before the cutover.

The tasks file (`"format": "lakespace-app-tasks/1"`) lists each task with
its app ID, the StarRocks database its body runs in, its name and its
statements, one per element. The names file is the one `plan-views` uses.
Each statement is translated by the view rules: names become
`database.schema.name` (a one-part name is in the task's database),
`IF` and `IFNULL` are rewritten, and every function or operator whose
meaning differs is a manual item with the same codes as a view. A task
reads only the LakeSpace database it is in (`cross_database`).

A statement must be a query, `INSERT`, `UPDATE` or `DELETE`. Otherwise it is
reported as `statement`. `INSERT OVERWRITE` is reported as `insert_overwrite`,
because StarRocks replaces partitions and LakeSpace has no partition
overwrite. More than one statement in one element is `statement`, and an
empty body is `empty_body`. A task is `translated` with all its statements,
or `manual` with every item found and no statements, so it is never half
applied. `plan-tasks` is `TRANSLATED` (exit 0) only when every task
translates, and otherwise `NOT_COMPLETE` (exit 2). A tasks file of another
format, or one that lists a task twice, is refused (exit 1). Its error names
only a position, never the SQL.

A task with a stream condition also carries `condition`, the app's stored
tree (`{"op": "and" | "or" | "not", "args": [...]}` over `{"op":
"has_data", "stream": "database.name"}`), never its SQL. Its report has
`when`, the gateway condition after `WHEN`: the tree as an `OR` of `AND`
groups (`STREAM a HAS DATA AND STREAM c HAS DATA OR STREAM b HAS DATA`),
because the gateway binds `AND` tighter than `OR`, with each stream named
by the names file as a table is. `NOT` (`condition_not`), more than 16
groups (`condition_too_large`), a stream without a name
(`unmapped_stream`) and any other shape (`condition_shape`) are manual
items, and the task is `manual`.

Tests: `tests/it/tasks.rs` (an `INSERT ... SELECT`, `UPDATE`, `DELETE` and a
renamed table, stream conditions, every manual code, and the file checks). No StarRocks and no
gateway.
