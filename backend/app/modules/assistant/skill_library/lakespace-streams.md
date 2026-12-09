---
name: lakespace-streams
title: Explain, draft and run LakeSpace Streams SQL
summary: Create, read, consume and drop LakeSpace Streams (table change tracking) and trigger tasks from them, within their supported sources and limits.
triggers: streams, create stream, drop stream, show streams, describe stream, change tracking, change data capture, cdc, stale stream, stream has data, lakespace$action, metadata$action, system$stream_has_data, show_initial_rows, buat stream, hapus stream, perubahan tabel
source: frontend/src/features/docs/content/tasks/07-streams.md
---

# Skill: lakespace-streams

A Stream records the row changes of one table so a query or task can read what
changed since the Stream was last consumed. It keeps a bookmark (its offset),
and each Stream on a table keeps its own.

Report a Stream as created, read, consumed or dropped only from a successful
execution result. Loading this skill grants no permission to execute SQL.

## Names

A Stream lives in a schema, like a table: `database.schema.stream`. With a
database and schema selected, `orders_stream` names the Stream in that schema.
A Stream cannot share a name with a table or view, and `IF NOT EXISTS` does
not bypass that or any access check.

## Examples

These examples use the database `analytics` and the schema `sales`.

```sql
CREATE STREAM analytics.sales.orders_stream ON TABLE analytics.sales.orders;
```

```sql
CREATE STREAM IF NOT EXISTS analytics.sales.new_orders
ON TABLE analytics.sales.orders MODE = APPEND_ONLY COMMENT = 'New orders only';
```

```sql
SHOW STREAMS IN SCHEMA analytics.sales;
```

```sql
DESCRIBE STREAM analytics.sales.orders_stream;
```

```sql
SELECT order_id, amount, lakespace$action, lakespace$is_update, lakespace$row_id
FROM analytics.sales.orders_stream
ORDER BY lakespace$commit_sequence;
```

```sql
INSERT INTO analytics.sales.order_events
SELECT order_id, amount, lakespace$action, lakespace$is_update, lakespace$row_id
FROM analytics.sales.orders_stream;
```

```sql
CREATE OR REPLACE STREAM analytics.sales.orders_stream ON TABLE analytics.sales.orders
INITIAL_ROWS = TRUE;
```

```sql
ALTER STREAM analytics.sales.orders_stream SET COMMENT = 'Feeds order_events';
```

```sql
DROP STREAM IF EXISTS analytics.sales.orders_stream;
```

## Behavior

- Reading a Stream returns the table's own columns and four more:
  `lakespace$action` (`INSERT` or `DELETE`), `lakespace$is_update` (true when
  the row is half of an update: the old values as `DELETE`, the new as
  `INSERT`), `lakespace$row_id` and `lakespace$commit_sequence` (the order of
  the writes). These are LakeSpace's names; `METADATA$ACTION`,
  `METADATA$ISUPDATE` and `METADATA$ROW_ID` do not exist here.
- The default mode returns every change after the offset, an update as a
  `DELETE` and `INSERT` pair. `MODE = APPEND_ONLY` returns inserted rows only.
- A new Stream starts at the table's current state. With `INITIAL_ROWS = TRUE`
  its first read also returns the rows the table held then, as `INSERT`s.
  `AT (SNAPSHOT => n)` or `AT (TIMESTAMP => …)` starts it at an earlier point
  of the table's history.
- `SELECT … FROM stream` reads the changes without consuming them, and the
  result can be joined and filtered.
- `INSERT INTO target SELECT … FROM stream` consumes the changes. The offset
  moves only once the insert is saved; a failed or rolled-back insert leaves
  it where it was, so retrying reads the same changes. Inside `BEGIN … COMMIT`
  the offset moves with the commit.
- The table's row filters and masks apply to every change a Stream returns,
  the old values of a delete included. Reading needs a grant on the Stream
  and on its table.
- Give each independent consumer its own Stream.
- DROP is destructive and asks for confirmation. Only the owning role can drop
  or replace a Stream.

## State

`SHOW STREAMS` and `DESCRIBE STREAM` give `state`: `ACTIVE`, `STALE` when the
table's history after the offset is gone, or `BROKEN_SOURCE` when the table was
dropped, with `reason`. `offset_snapshot_id` is the offset,
`current_snapshot_id` the table's latest write, and `pending_commits` counts
the writes waiting. A stale or broken Stream is never reset by itself:
recreate it with `CREATE OR REPLACE STREAM` (owner role) or drop it.

A Stream cannot be read at a point in time (`AT`/`BEFORE` in a query) or by a
view. There is no `SYSTEM$STREAM_HAS_DATA` function and no `SHOW STREAM STATUS`
or `SHOW STREAM BACKLOG`: use `pending_commits` in `SHOW STREAMS`.

## Tasks

A task with `WHEN STREAM analytics.sales.orders_stream HAS DATA` and no
`SCHEDULE` runs when the Stream has changes waiting. Several conditions join
with `AND` or `OR`. A new task is created suspended and runs only after
`ALTER TASK … RESUME`. Its body should consume the Stream with
`INSERT … SELECT … FROM stream`; otherwise the changes stay waiting and the
task runs again for them.

```sql
CREATE TASK analytics.sales.apply_order_changes
  WHEN STREAM analytics.sales.orders_stream HAS DATA
AS INSERT INTO analytics.sales.order_events
   SELECT order_id, amount, lakespace$action, lakespace$is_update, lakespace$row_id
   FROM analytics.sales.orders_stream;
```
