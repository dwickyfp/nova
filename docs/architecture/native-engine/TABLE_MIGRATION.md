# StarRocks → Iceberg v3 table migration

- Decision: [ADR-003](ADR-003-access-protocol-platform.md) D4.
- Code: `engine/crates/nova-migrate` (the `nova-migrate` tool).
- Tests: `engine/crates/nova-migrate/tests/it/` (local files only).

This is cutover tooling for roadmap wave W5 (M6-007, the data part).
StarRocks stays the only product engine until then; nothing here is active
product behavior. The tool never connects to StarRocks and never deletes a
source. Only `load` writes, and only into empty target tables that
`CREATE TABLE` made through the gateway.

The load of a migration belongs to `nova-migrate`. `COPY INTO` in the
gateway is a separate product path (Lane B) and is not used here.

## Export

The operator exports each table once writes to it have stopped, into one
directory with `manifest.json`:

```json
{
  "format": "nova-starrocks-export/1",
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

A column maps to one Nova type exactly or is reported. Nothing is
approximated, and a reported type has no mapping to verify.

| StarRocks | Nova | Note |
|---|---|---|
| `BOOLEAN` | `BOOLEAN` | |
| `SMALLINT` | `SMALLINT` | Stored as `int`; the table declares `SMALLINT` and writes check its range (NSQL-TYPE-003) |
| `INT`, `BIGINT` | `INT`, `BIGINT` | A display width such as `int(11)` is ignored |
| `FLOAT`, `DOUBLE` | `REAL`, `DOUBLE` | |
| `DECIMAL(p,s)`, p ≤ 38 | `DECIMAL(p,s)` | |
| `VARCHAR(n)` | `VARCHAR(n)` | Info `varchar_length`: StarRocks counts bytes, Nova characters, so every value fits. A target without the declared lengths is `target_schema` |
| `STRING` | `VARCHAR` | |
| `BINARY`, `VARBINARY` | `BINARY` | Info `binary_length` when `VARBINARY(n)` has a length |
| `DATE` | `DATE` | |
| `DATETIME` | `TIMESTAMP` | Wall-clock time, microseconds |
| `JSON` | `VARIANT` | Owner decision, 2026-12-05. Held as `variant_write_pending` until the VARIANT write path exists (below) |
| `ARRAY<T>`, `MAP<K,V>`, `STRUCT<...>` | `ARRAY(T)`, `MAP(K, V)`, `STRUCT(...)` | Element types map by the same rules |
| `TINYINT`, `LARGEINT`, `CHAR(n)`, `DECIMAL` with p > 38 | — | `no_exact_type` |
| `HLL`, `BITMAP`, `PERCENTILE` | — | `aggregate_state_type` |
| any other type | — | `unknown_type` |

Whether Nova creates a type is not decided by this table: every mapped
column goes through the gateway's own `CREATE TABLE` schema builder, so a
type becomes migratable when the gateway serves it.

Names fold to lower case (info `name_folded`); two names that fold to one
are `name_collision`.

## Decisions

These need an owner decision before the table moves:

| Code | Why | Acceptable per table |
|---|---|---|
| `aggregate_key` | Merged on write; the copy keeps today's merged rows | yes |
| `unique_key`, `primary_key` | Nova does not enforce keys (KEY-001..004) | yes |
| `column_default` | The default is not carried over | yes |
| `auto_increment` | Nova does not generate values | yes |
| `generated_column` | The stored values are kept; Nova does not compute them | yes |
| `external_table` | The data lives outside StarRocks | no |
| `not_a_table` | A view or materialized view is SQL (ADR-001 consequence 7) | no |
| type codes above, `name_collision`, `no_columns` | No exact mapping | no |
| `variant_write_pending` | A column maps to `VARIANT` (a `JSON` column, nested or not), and neither the gateway nor `load` writes VARIANT yet (NSQL-TYPE-009, Lane B) | no: the table waits |

A table with `variant_write_pending` is held at every step. `plan` names
the column and gives no `columns_sql`. `load` and `verify` report the table
as `decision_needed` before they read its target. A targets file that
accepts the code refuses the run. When the VARIANT write path lands, the
hold is replaced by the load and verification of VARIANT values in the
same change, with tests.

An accepted code leaves every stored value unchanged, so the copy is still
verified value for value. A targets file lists accepted codes per table in
`accept`; the report repeats them under `accepted`. Any other code in
`accept` refuses the whole run.

## Verification

`nova-migrate verify --export DIR --targets FILE` checks, per table:

1. The export is complete (`export_incomplete`) and each file holds exactly
   the mapped columns (`export_schema`).
2. Every export value converts exactly to its Nova type, within one kind of
   type: text never becomes a number, and a timestamp never loses a digit
   (`column_type`, `inexact_value`, `null_in_not_null`).
3. The target is an Iceberg format 3 table (`target_format_version`) with
   exactly the schema `CREATE TABLE` gives the mapped columns: names, types
   and `NOT NULL` (`target_schema`).
4. The target, read with Nova's delete-aware scan at its current or a
   pinned snapshot, holds the same number of rows (`row_count`) and the same
   multiset of rows (`content`, naming the columns that differ).

The content digest is the sum, modulo 2^256, of the SHA-256 hash of each
row in Arrow's row format after conversion to the Nova type. It ignores row
order and file layout and counts duplicate rows. Both sides are digested in
the same run, so the digest is never compared across tool versions.

A table is `verified` only when every check passes; the report then names
the snapshot it verified. The run is `VERIFIED` only when every export table
is. A table without a target is `no_target`: its source stays.

Reports name tables, columns and reason codes. They carry no stored value
and no credential; a targets file that does not parse is reported by line
and column only.

## Load

`nova-migrate load --export DIR --targets FILE` writes each export table
named in the targets file into its target, as one snapshot:

1. The export is read and digested as `verify` reads it. A value that does
   not convert exactly, or files that hold another number of rows than the
   source counted, stop the table before anything is written.
2. The target must be format 3 with exactly the mapped columns (the
   `target_format_version` and `target_schema` checks of `verify`) and
   hold no rows: `target_not_empty` otherwise.
3. The export is read again and written as Parquet data files with the
   gateway's writer (`nova-iceberg-write`), then committed as one append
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

## Runbook (M6-007 data migration)

Per migration window, for each StarRocks database to move. The export and
the gateway statements are operator steps; the `nova-migrate` steps can run
again at any point with the same result.

1. **Stop writes** to the tables being moved (migration window, ADR-003
   D4). Writes after the export are not migrated.
2. **Export** each table into one directory, from StarRocks:
   - `SHOW CREATE TABLE db.t` into `db/t.sql`;
   - `SELECT COUNT(*) FROM db.t` into the manifest's `rows`;
   - the rows as Parquet, for example
     `INSERT INTO FILES('path' = '<dir>/db/t/', 'format' = 'parquet', ...) SELECT * FROM db.t`
     without `partition_by` (the files must hold every column);
   - `manifest.json` listing each table and its files.

   These StarRocks statements are the operator's; this tool and its tests
   never run StarRocks.
3. **Plan:** `nova-migrate plan --export DIR`. Every table is `exact`, or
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
6. **Load:** `nova-migrate load --export DIR --targets FILE`. Repeat until
   the result is `LOADED`. A `mismatch` names what to fix: the export
   (`export_incomplete`, `export_schema`, `column_type`, `inexact_value`) or
   the target (`target_schema`, `target_not_empty`). Fix the input and run
   again; a loaded table is not written twice.
7. **Verify:** `nova-migrate verify --export DIR --targets FILE`, with each
   table's `snapshot_id` from the load report to pin what is verified. Keep
   the `VERIFIED` report as acceptance evidence for the table.
8. **Cut over** only tables that are `verified`. Until W5 sign-off, the
   source is kept: rolling a table back means routing it to StarRocks again
   and dropping its target, and nothing on StarRocks has to be restored.

Offline rehearsal: the same steps run against a copy of the warehouse with
`local_root` and each table's `metadata_location` instead of `catalog`.
`tests/it/rehearsal.rs` runs the runbook end to end on local files in CI,
every `nova-migrate` step through the binary: a sample export of a
duplicate key table and a primary key table, `plan`, `CREATE TABLE` with
each plan's `columns_sql` (declared `VARCHAR(n)` lengths included) through
a Nova session as the owning role (its DDL hook creates the table in a
local warehouse with the gateway's schema builder), `load`, a rerun that
writes nothing, and `verify` at the loaded snapshots, with the primary key
decision accepted. It also holds a `JSON` table at every step.
`tests/it/load.rs` covers the refusals: a target that holds rows or another
export.

## Not covered yet

- The export itself is not automated: the operator runs the StarRocks
  statements of step 2.
- Partition layout and sort order of the target: physical, not verified.
- Loading and verifying `JSON` as `VARIANT`: waits for the VARIANT write
  path (NSQL-TYPE-009, Lane B).
- Canary, shadow reads and the read/write switch of M6-007 belong to the
  cutover of the proxy and the app path, not to this tool.
