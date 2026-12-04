# StarRocks → Iceberg v3 table migration

- Decision: [ADR-003](ADR-003-access-protocol-platform.md) D4.
- Code: `engine/crates/nova-migrate` (the `nova-migrate` tool).
- Tests: `engine/crates/nova-migrate/tests/it/` (local files only).

This is cutover tooling for roadmap wave W5. StarRocks stays the only
product engine until then; nothing here is active product behavior. The
tool reads only. It never connects to StarRocks, never writes a table and
never deletes a source. Loading the data into Iceberg is a separate step.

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
| `SMALLINT` | `SMALLINT` | Reported `type_not_served` while the gateway does not create SMALLINT columns (NSQL-TYPE-003) |
| `INT`, `BIGINT` | `INT`, `BIGINT` | A display width such as `int(11)` is ignored |
| `FLOAT`, `DOUBLE` | `REAL`, `DOUBLE` | |
| `DECIMAL(p,s)`, p ≤ 38 | `DECIMAL(p,s)` | |
| `VARCHAR(n)` | `VARCHAR(n)` | Info `varchar_length`: StarRocks counts bytes, Nova characters, so every value fits |
| `STRING` | `VARCHAR` | |
| `BINARY`, `VARBINARY` | `BINARY` | Info `binary_length` when `VARBINARY(n)` has a length |
| `DATE` | `DATE` | |
| `DATETIME` | `TIMESTAMP` | Wall-clock time, microseconds |
| `ARRAY<T>`, `MAP<K,V>`, `STRUCT<...>` | `ARRAY(T)`, `MAP(K, V)`, `STRUCT(...)` | Element types map by the same rules |
| `TINYINT`, `LARGEINT`, `CHAR(n)`, `DECIMAL` with p > 38, `JSON` | — | `no_exact_type` |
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

## Not covered yet

- The load itself (export to Iceberg v3 through the Nova writer): Lane B.
- Partition layout and sort order of the target: physical, not verified.
- Owner decisions for the non-acceptable codes, for example a `JSON` to
  `VARIANT` rule, once the gateway serves `VARIANT`.
