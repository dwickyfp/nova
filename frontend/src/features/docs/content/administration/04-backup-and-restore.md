---
title: Protect and restore data
description: Bring back a dropped table, read or restore a table as it was earlier, keep a copy of a table, and choose how long LakeSpace keeps the history that makes this possible.
---

## What it is

Every change to a LakeSpace table is saved as a new version, and LakeSpace
keeps the earlier versions for the table's **retention**. Within that time
you can:

- bring back a table you dropped, with `UNDROP TABLE`;
- read a table as it was earlier (**time travel**);
- put earlier rows back, or keep them as a copy in another table.

There are no backup jobs or repositories to manage: `BACKUP`, `RESTORE` and
the repository statements are not LakeSpace SQL, and stop with the message
`backup is not a LakeSpace statement`.

## Before you start

- Run the examples on [Create schemas and tables](/docs/sql/databases-and-tables)
  first. They use `orders` and `customers` in `lake.sql_demo`.
- Reading a table's earlier versions needs the same access as reading the
  table now; row filters and masked columns apply to them too. Changing a
  table's retention needs its ownership.

## Choose how long history is kept

A table keeps its history, and can be restored after a drop, for **1 day**
unless it sets `RETENTION`. Set a longer time on a table, or on a schema for
its tables that set none:

```sql
USE SCHEMA lake.sql_demo;

ALTER TABLE customers SET RETENTION = 7 DAYS;
```

`RETENTION` takes whole days. A longer retention keeps more old files in
storage. Your administrator's storage policy sets the longest retention
allowed.

## Bring back a dropped table

`DROP TABLE` asks you to confirm. Within the retention, `UNDROP TABLE` brings
the table back with its rows:

```sql
CREATE TABLE customers_copy AS SELECT * FROM customers;
DROP TABLE customers_copy;
UNDROP TABLE customers_copy;
```

- When another table has taken the name since, restore under a new name:
  `UNDROP TABLE customers_copy RENAME TO customers_restored`.
- After `DROP SCHEMA ... CASCADE`, create the schema again, then restore
  each table with `UNDROP TABLE`.
- `UNDROP TABLE` restores the table only; create its views again.

## Read a table as it was earlier

Add `AT (...)` after a table name to read the version current at that point,
or `BEFORE (...)` to read the version just before it:

```sql waits
SELECT COUNT(*) AS orders_a_minute_ago
FROM orders AT (OFFSET => -1 MINUTE);
```

| Point | Reads |
| --- | --- |
| `AT (OFFSET => -1 HOUR)` | The version current one hour ago. |
| `AT (TIMESTAMP => TIMESTAMPTZ '2026-05-07 09:00:00+07:00')` | The version current at that moment. Write the time with its time zone. |
| `BEFORE (QUERY => '<query ID>')` | The version just before a statement you ran changed the table. Copy the query ID from the statement's result or from `SHOW QUERIES`. |

A point before the table's first version, or older than its retention,
fails with `LAKESPACE_SNAPSHOT_EXPIRED`; LakeSpace never reads a newer
version instead.

## Put earlier rows back

Undo a mistaken change by replacing the table's rows with an earlier
version. `INSERT OVERWRITE` asks you to confirm:

```sql no-run
INSERT OVERWRITE INTO orders
SELECT * FROM orders BEFORE (QUERY => '<query ID of the mistaken DELETE>');
```

Or keep an earlier version in a table of its own:

```sql waits
CREATE TABLE IF NOT EXISTS orders_earlier AS
SELECT * FROM orders AT (OFFSET => -1 MINUTE);
```

## Keep a copy outside LakeSpace

To keep a table's rows as files, for example for another system, unload them
to a stage with `COPY INTO @<stage>`. See
[Unload data to a stage](/docs/sql/unload-data-to-stages).

## Limits and errors

| Message | What it means |
| --- | --- |
| `backup is not a LakeSpace statement` | `BACKUP`, `RESTORE`, `CREATE REPOSITORY` and `SHOW BACKUP` are not LakeSpace SQL. Use the statements on this page. |
| `LAKESPACE_SNAPSHOT_EXPIRED` | The point is before the table's first version or older than its retention. |
| `LAKESPACE_TYPE_MISMATCH` with the hint `write TIMESTAMPTZ '... +07:00'` | Write the time of a `TIMESTAMP` point with its time zone. |

- `UNDROP SCHEMA` and `UNDROP DATABASE` are not available yet. A database
  dropped with `DROP DATABASE`, and the tables it held, cannot be brought
  back.
- A dynamic table has no earlier versions to read.
- Your administrator protects the deployment itself, including its storage
  and metadata. Ask them how long those copies are kept.
