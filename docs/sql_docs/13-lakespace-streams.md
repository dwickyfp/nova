# LakeSpace Streams

A Stream records the row changes of one table (its *source*) so a query or a
task can read what changed since it last consumed them. A Stream is a governed
schema object of the LakeSpace engine: it holds an offset on its source, not a
copy of the table, and each Stream on a table has its own offset. Its changes
are the source table's own Iceberg commits after the offset, so the change
record commits in the same transaction as the data it records.

Normative grammar: [Stream, task and dynamic table grammar](../architecture/native-engine/grammar/pipelines.md) §4.

```sql
-- MODE = ALL (the default): insert and delete events; an update is both.
CREATE STREAM analytics.public.orders_changes ON TABLE analytics.public.orders;

-- Append-only: inserts that are not half of an update.
CREATE STREAM analytics.public.orders_new ON TABLE analytics.public.orders MODE = APPEND_ONLY;

-- Read the changes (does not consume them).
SELECT order_id, amount, "lakespace$action", "lakespace$is_update", "lakespace$row_id"
FROM analytics.public.orders_changes;

-- Consume: the offset moves only after this insert is verified committed.
INSERT INTO analytics.public.order_events
SELECT order_id, amount, "lakespace$action", "lakespace$is_update", "lakespace$row_id"
FROM analytics.public.orders_changes;
```

The StarRocks-era Streams (a journal table per source written by a stream
writer account, guarded by Ranger policies, with `SYSTEM$STREAM_HAS_DATA`,
`SHOW STREAM STATUS` and `SHOW STREAM BACKLOG`) were removed in W5. The
historical design is in [stream-capture-feasibility](../reports/stream-capture-feasibility.md).

## Statements

| Statement | Behavior |
| --- | --- |
| `CREATE [OR REPLACE] STREAM [IF NOT EXISTS] name ON TABLE source [AT (point)] [MODE = ALL \| APPEND_ONLY] [INITIAL_ROWS = TRUE \| FALSE] [COMMENT = '...']` | Starts the Stream at the source's current snapshot, or at the snapshot an `AT` point names, and turns on change tracking on the source (table property `lakespace.change-tracking`). Commits before that are not reported. `OR REPLACE` starts the Stream again from the current snapshot. |
| `ALTER STREAM name SET ... \| UNSET ...` | Changes properties; `MODE` is fixed at `CREATE` (`ALTER STREAM ... SET MODE` is refused). |
| `DROP STREAM [IF EXISTS] name` | Destructive confirmation as usual. |
| `SHOW STREAMS`, `information_schema.streams` | One row per Stream the role holds a grant on. |
| `DESCRIBE STREAM name` | The same row, one row per property. |
| `SELECT … FROM stream` | The changes after the offset. Never moves the offset; reading again returns the same events plus newer ones. |
| `INSERT INTO target … SELECT … FROM stream` | Consumes: once the write is verified committed, the offset moves to the snapshot the statement read up to. |

`SHOW STREAMS` columns: `name`, `database_name`, `schema_name`, `table_name`
(the source's full name, `NULL` once it is dropped), `mode`, `initial_rows`,
`state` (`ACTIVE`, `STALE` or `BROKEN_SOURCE`), `stale`, `reason`,
`offset_snapshot_id`, `current_snapshot_id`, `pending_commits` (source commits
after the offset), `owner_role`, `created_at` and `comment`.

## Rows and metadata

Every current source column, then four metadata columns that cannot clash with
user columns:

| Column | Type | Meaning |
|---|---|---|
| `lakespace$action` | `VARCHAR` | `INSERT` or `DELETE` |
| `lakespace$is_update` | `BOOLEAN` | The event is half of an update |
| `lakespace$row_id` | `BIGINT` | Iceberg v3 row lineage `_row_id` |
| `lakespace$commit_sequence` | `BIGINT` | Iceberg sequence number of the change |

- `MODE = ALL` returns every change event: inserts, deletes, and an update as a
  delete plus an insert with `lakespace$is_update = TRUE`. It is an event feed,
  not a net-change summary.
- `MODE = APPEND_ONLY` returns inserts that are not half of an update.
- `INITIAL_ROWS = TRUE` also returns the rows of the starting snapshot, as
  insert events, before the first change.

## Consuming

- The whole range read is consumed, including events a filter or the source's
  row policy left out; an `INSERT` whose query returns no rows still consumes it.
  A Stream read twice in one statement is one range.
- A failed `INSERT` moves nothing. One whose commit outcome is unknown holds the
  Stream (`LAKESPACE_COMMIT_OUTCOME_UNKNOWN`) until the next statement on the
  Stream resolves it from the write's transaction, never writing it twice and
  never skipping its range.
- Two statements never consume the same range: the second is refused
  (`LAKESPACE_CATALOG_CONFLICT`) and, run again, reads after the new offset. Use
  one Stream per independent consumer.
- Inside an explicit transaction, one `INSERT` may select from one Stream in the
  target database; `COMMIT` claims the range, and a rollback or disconnect leaves
  the offset where it was.
- Not yet: `INSERT OVERWRITE`, `UPDATE`, `DELETE` and `MERGE` that read a Stream,
  and an `INSERT` into a table of another database than the Stream.

## Governance

- Reading needs a grant on the Stream and on its source. The source's row access
  policies and masks apply to every event, the before image of a delete
  included. A row filter or mask on the Stream itself is refused
  (`LAKESPACE_FEATURE_UNSUPPORTED`); put it on the source.
- `CREATE STREAM` needs `CREATE` on the schema and read access to the source;
  `ALTER` and `DROP` need those privileges on the Stream.

## Source binding and staleness

- A Stream is bound to its source by object ID and Iceberg table UUID, never by
  name. When the source is dropped, reading fails with `LAKESPACE_STREAM_STALE`
  and `SHOW STREAMS` reports `BROKEN_SOURCE`; a new table of the same name is
  never read instead. `UNDROP` of the same table binds it again.
- Snapshot expiry run by LakeSpace keeps each live Stream's offset snapshot and
  every later snapshot of the source's main branch. If that history is removed
  anyway, the Stream is stale (`LAKESPACE_STREAM_STALE`) and is never reset
  silently.

Not supported (`LAKESPACE_FEATURE_UNSUPPORTED`): reading a Stream `AT` or
`BEFORE` a point, a view that reads a Stream, and a Stream on a table of another
database.

## Tasks

`CREATE TASK … WHEN STREAM s HAS DATA` runs when its Streams have pending
commits; conditions combine with `AND` / `OR`. See
[the task manager](../08-task-manager.md#stream-triggered-tasks) and the
[task grammar](../architecture/native-engine/grammar/pipelines.md) §5.

## API

The Streams API reads `SHOW STREAMS` in the caller's own gateway session, so the
gateway decides which Streams the active role may see
(`backend/app/modules/streams/`).

| Endpoint | Returns |
| --- | --- |
| `GET /api/v1/streams?database=` | Streams the active role may see, with mode and state |
| `GET /api/v1/streams/{database}/{name}` | The Stream's status (its `SHOW STREAMS` row) |
| `GET /api/v1/streams/{database}/{name}/backlog` | Commits waiting to be consumed (`pending_commits`) |
| `GET /api/v1/streams/{database}/{name}/insights` | `501 STREAM_NOT_SERVED`: change counts by kind are not available on LakeSpace yet |
| `GET /api/v1/streams/{database}/{name}/consumptions` | `501 STREAM_NOT_SERVED`: the gateway keeps no consumption history the app can read |

`404` means missing or not visible (the same answer), `410` stale.

## Verification

Conformance IDs in `engine/crates/lakespace-sql/conformance/registry.tsv`:
`NSQL-STRM-001` (`SELECT` does not move the offset), `-003` (`MODE = ALL`
updates), `-004` (`APPEND_ONLY`), `-005` (`INITIAL_ROWS`), `-006` (stale past
retention) and `-007` (`SET MODE` refused) are `pass`. `NSQL-STRM-002`
(committed DML that reads a Stream moves its offset; a rolled-back one does not)
is listed with status `frontend` (`B-W5`).
