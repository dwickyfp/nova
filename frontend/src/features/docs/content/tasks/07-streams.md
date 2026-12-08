---
title: Streams
description: Track the rows that change in a table, read those changes, and process each change once.
---

## What a stream is

A **stream** watches one table (its **source**) and records every row that is
added, changed or removed. You can then ask "what changed since I last
looked?" and get just those rows.

A stream does not copy the table. It keeps a bookmark (its **offset**) in the
table's history. Reading the stream shows the changes after the bookmark.
**Consuming** the stream, by inserting its rows into another table, moves the
bookmark forward, so the same changes are not processed twice.

You work with streams in SQL. There is no streams screen; the
[Tasks](/docs/tasks/manage-and-monitor-tasks) page shows the tasks that use
them.

## Before you start

- [Prepare the task examples](/docs/tasks/example-tables) for the source and
  destination tables used below, and select `lake.task_demo`.
- Your active role needs `CREATE` on the schema and read access to the source
  table. Reading a stream needs access to both the stream and its source.

## Create a stream

```sql
CREATE STREAM orders_changes ON TABLE orders;
```

A new stream starts at the table's current state: rows already in the table
are not changes, so the stream starts empty. Creating the first stream on a
table turns on change tracking for it; changes made before that are not
reported.

## Read the changes

Make some changes, then read the stream with `SELECT`:

```sql
INSERT INTO orders VALUES (4, 'Dewi', 50.00, 'open');
UPDATE orders SET amount = 80.00 WHERE order_id = 2;
DELETE FROM orders WHERE order_id = 3;

SELECT order_id, customer, amount, lakespace$action, lakespace$is_update
FROM orders_changes
ORDER BY order_id, lakespace$action;
```

Besides the table's own columns, a stream has four extra columns:

| Column | Meaning |
| --- | --- |
| `lakespace$action` | `INSERT` for a new row (or the new version of a changed row), `DELETE` for a removed row (or the old version of a changed row). |
| `lakespace$is_update` | True when the row is half of an update: the old values as `DELETE` and the new values as `INSERT`. |
| `lakespace$row_id` | A stable ID for the row, the same across updates. |
| `lakespace$commit_sequence` | The position in the table's history of the write that made the change. |

Reading with `SELECT` never moves the bookmark. You can read, filter and join
the stream as often as you like. A stream lists every change event: a row
inserted and then updated before you read shows its insert, then the update
as a `DELETE` and an `INSERT`.

## Consume the changes

To process changes once, insert them into another table:

```sql
INSERT INTO order_events
SELECT order_id, amount, lakespace$action, lakespace$is_update
FROM orders_changes;
```

Once the insert is saved, the bookmark moves past the changes it read, so the
stream is now empty:

```sql
SELECT COUNT(*) AS waiting FROM orders_changes;
```

- Only `INSERT INTO ... SELECT ... FROM stream` consumes a stream. If the
  insert fails, the bookmark does not move, and the next try reads the same
  changes. An insert whose query returns no rows (for example because of a
  `WHERE`) still consumes everything it read.
- Two statements never consume the same changes. The second one is refused
  and, run again, reads only the newer changes.
- `UPDATE`, `DELETE`, `MERGE` and `INSERT OVERWRITE` cannot read a stream.
- Each stream has its own bookmark. If two processes need the same changes,
  give each its own stream on the table.

## Kinds of streams

| Kind | Create with | Returns |
| --- | --- | --- |
| All changes (default) | `CREATE STREAM s ON TABLE t` | Inserts and deletes; an update shows as a `DELETE` and an `INSERT`. |
| Inserts only | `CREATE STREAM s ON TABLE t MODE = APPEND_ONLY` | Only inserted rows. Updates and deletes are not shown. |
| With initial rows | `CREATE STREAM s ON TABLE t INITIAL_ROWS = TRUE` | The rows the table held when the stream was created, as `INSERT`s, then the changes since. |

```sql
CREATE STREAM orders_new ON TABLE orders MODE = APPEND_ONLY;
CREATE STREAM orders_snapshot ON TABLE orders INITIAL_ROWS = TRUE;
```

`MODE` is fixed when the stream is created.

## Check a stream's health

List the streams your active role may use:

```sql
SHOW STREAMS IN SCHEMA lake.task_demo;
```

Each row has the stream's `name`, its source (`table_name`), `mode`,
`initial_rows`, `state`, `reason`, `offset_snapshot_id` (the bookmark),
`current_snapshot_id` (the table's latest write), `pending_commits` (how many
writes are waiting), `owner_role`, `created_at` and `comment`.

| `state` | Meaning |
| --- | --- |
| `ACTIVE` | The stream is healthy. |
| `STALE` | The table's history after the bookmark is gone, so the stream cannot read its changes. |
| `BROKEN_SOURCE` | The source table was dropped. |

See one stream's details, one property per row:

```sql
DESCRIBE STREAM orders_changes;
```

To use a stale stream again, replace it. It starts again at the table's
current state:

```sql
CREATE OR REPLACE STREAM orders_snapshot ON TABLE orders;
```

## Remove a stream

```sql
DROP STREAM IF EXISTS orders_new;
```

`DROP STREAM` asks you to confirm.

## Limits and errors

| Message | What it means |
| --- | --- |
| `role ... cannot read table ...` | Your active role cannot read the source. Ask for access to it. |
| `stream ... does not exist` | Check the name, and that your active role has access to the stream. |

- A row filter or masking policy goes on the source table, not on the stream;
  it applies to every change the stream returns.
- A stream on a view, or a view that reads a stream, is not supported.
- An `INSERT` that reads a stream must write to a table in the same database.
- A stream's past consumptions, and counts of its waiting rows by kind, are
  not available yet; `SHOW STREAMS` shows where its bookmark is and how many
  writes are waiting.
