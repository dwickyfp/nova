# Stage, stream, task and dynamic table grammar

Target grammar from [ADR-002](../ADR-002-nova-sql-dialect.md). Notation,
lexical rules, names, `duration` and `property` are in
[README.md](README.md). These statements are platform commands: they change
durable Nova metadata and start no query by themselves.

## 1. Stage and files

```ebnf
-- [v1]
create_stage ::= CREATE [ OR REPLACE ] STAGE [ IF NOT EXISTS ] object_name property*
-- properties: CONNECTION = object_name (omit for a Nova-managed stage),
--             PATH = string, FORMAT = format_spec, COMMENT
format_spec  ::= '(' TYPE '=' ( PARQUET | CSV | JSON | AVRO | ORC ) property* ')'
-- CSV: HEADER = boolean, DELIMITER = string, QUOTE = string, NULL_IF = ( list(string) )
--      SKIP_ROWS = integer, ENCODING = string
-- JSON: STRIP_OUTER_ARRAY = boolean

list_stmt    ::= LIST stage_ref [ LIKE string_literal ]
remove_stmt  ::= REMOVE stage_ref [ LIKE string_literal ]
```

- Users name files through `@stage` and connection names only, never physical
  storage locations.
- `REMOVE` deletes files and requires the destructive-action confirmation.
- `FORMAT` is the only name for the file format property. A named
  `FILE FORMAT` object is `[P2]`.

Reading files as a table (see `table_ref` in [query.md](query.md)):

```sql
SELECT $1, $2 FROM @landing/orders.csv (FORMAT => (TYPE = CSV HEADER = TRUE));
```

`$n` addresses columns by position for formats without a schema.

## 2. COPY INTO `[v1.x]`

```ebnf
copy_stmt ::= COPY INTO object_name [ '(' list(column_name) ')' ]
              FROM ( stage_ref | '(' SELECT list(expr) FROM stage_ref ')' )
              copy_property*
            | COPY INTO stage_ref
              FROM ( object_name | '(' query ')' )
              copy_property*
copy_property ::= PATTERN '=' string_literal          -- regular expression on file names
                | FORMAT '=' format_spec
                | ON_ERROR '=' ( ABORT | SKIP_FILE | CONTINUE )
                | MATCH_BY_NAME '=' boolean_literal
                | FORCE '=' boolean_literal           -- reload already loaded files
                | MAX_FILE_SIZE '=' integer_literal   -- unload only, bytes
```

- Loading records the files it loaded; the same file is not loaded twice
  unless `FORCE = TRUE`.
- One `COPY INTO` table commits one snapshot. `ON_ERROR = CONTINUE` reports
  skipped rows in the result; nothing is skipped silently.

## 3. Pipe `[v1.x]`

```ebnf
create_pipe ::= CREATE [ OR REPLACE ] PIPE [ IF NOT EXISTS ] object_name
                property* AS copy_stmt
-- properties: AUTO_INGEST = boolean, COMMENT
pipe_action ::= RESUME | SUSPEND | REFRESH
```

A pipe runs its `COPY INTO` as files arrive. It runs as its owner role.

## 4. Stream `[v1.x]`

```ebnf
create_stream ::= CREATE [ OR REPLACE ] STREAM [ IF NOT EXISTS ] object_name
                  ON TABLE object_name
                  [ AT '(' point ')' ]
                  property*
-- properties: MODE = ALL | APPEND_ONLY   (default ALL)
--             INITIAL_ROWS = boolean     (default FALSE)
--             COMMENT
stream_action ::= SET property+ | UNSET list(property_key)    -- MODE is fixed at CREATE
```

Semantics:

- A stream records an offset on its source table. `SELECT` from a stream
  returns the changes after the offset and does **not** move it. A DML
  statement that reads the stream and commits moves the offset in the same
  commit as its write.
- `MODE = ALL` returns every change event (insert and delete events; an update
  is a delete plus an insert with `nova$is_update = TRUE`). It is an event
  feed, not a net-change summary. `MODE = APPEND_ONLY` returns inserts only.
- Metadata columns, which cannot clash with user columns:

  | Column | Type | Meaning |
  |---|---|---|
  | `nova$action` | `VARCHAR` | `INSERT` or `DELETE` |
  | `nova$is_update` | `BOOLEAN` | Event is half of an update |
  | `nova$row_id` | `BIGINT` | Iceberg v3 row lineage `_row_id` |
  | `nova$commit_sequence` | `BIGINT` | Iceberg sequence number of the change |

- A stream whose offset falls outside the source table's retention is stale.
  Reading it fails with `NOVA_STREAM_STALE`; it is never reset silently.
- `SHOW STREAMS` and `DESCRIBE STREAM` report the state, the offset snapshot
  and the lag.

## 5. Task `[v1.x]`

```ebnf
create_task ::= CREATE [ OR REPLACE ] TASK [ IF NOT EXISTS ] object_name
                [ AFTER list(object_name) ]
                [ WHEN task_condition ]
                task_property*
                AS task_body
task_condition ::= STREAM object_name HAS DATA
                   ( ( AND | OR ) STREAM object_name HAS DATA )*
task_property ::= SCHEDULE '=' schedule
                | OVERLAP '=' ( SKIP | QUEUE | ALLOW )        -- default SKIP
                | FINALIZER_OF '=' object_name
                | LANGUAGE '=' ( SQL | PYTHON )               -- default SQL
                | RUNTIME_VERSION '=' string_literal          -- PYTHON only
                | PACKAGES '=' '(' list(string_literal) ')'   -- PYTHON only
                | RETRIES '=' integer_literal
                | TIMEOUT '=' duration
                | COMMENT '=' string_literal
schedule  ::= EVERY duration
            | CRON string_literal [ TIMEZONE string_literal ]  -- five-field cron, IANA zone
task_body ::= statement
            | BEGIN ( statement ';' )+ END
            | dollar_string                                    -- LANGUAGE = PYTHON

task_action ::= RESUME | SUSPEND
              | SET task_property+ | UNSET list(property_key)
              | ADD AFTER list(object_name) | REMOVE AFTER list(object_name)
execute_task_stmt ::= EXECUTE TASK object_name
```

- A task is created suspended; `ALTER TASK t RESUME` starts it.
- A root task has `SCHEDULE`, `WHEN`, or both. A child task has `AFTER` and
  no `SCHEDULE`. The task graph must be acyclic; a cycle is rejected at
  `CREATE` or `ALTER`.
- `WHEN STREAM s HAS DATA` is checked before each scheduled run and skips the
  run when false. Stream names are bound, not strings.
- A task runs as its owner principal with the execution role persisted at
  `CREATE`; both are revalidated before every run. There is no
  `EXECUTE AS USER` and no warehouse property; compute placement is decided by
  Nova admission.
- A `BEGIN ... END` body runs its statements in order, each with autocommit,
  and stops at the first error. The block is not a transaction, and
  `BEGIN`, `COMMIT` and `ROLLBACK` statements are rejected inside it in
  v1.x, so a block keyword is never confused with a transaction start. A
  task that needs an atomic write uses one statement (for example `MERGE`).
- `EXECUTE TASK` runs the task once now, even when suspended.

## 6. Dynamic table `[v1.x]`

```ebnf
create_dynamic_table ::= CREATE [ OR REPLACE ] DYNAMIC TABLE [ IF NOT EXISTS ] object_name
                         [ '(' list(column_name [ COMMENT '=' string_literal ]) ')' ]
                         [ table_clause* ]
                         property+
                         AS query
-- required: TARGET_LAG = duration | DOWNSTREAM
-- optional: REFRESH_MODE = AUTO | FULL | INCREMENTAL (default AUTO)
--           INITIALIZE = ON_CREATE | ON_SCHEDULE   (default ON_CREATE)
--           RETENTION, COMMENT
dynamic_table_action ::= REFRESH | SUSPEND | RESUME
                       | SET property+ | UNSET list(property_key)
```

- `TARGET_LAG` is the maximum staleness Nova tries to keep. `DOWNSTREAM`
  refreshes only when a dependent dynamic table needs it.
- `REFRESH_MODE = INCREMENTAL` is rejected at `CREATE` when the query cannot
  be maintained incrementally; `AUTO` chooses and records the choice, visible
  in `DESCRIBE DYNAMIC TABLE`.
- Each refresh commits one snapshot and records the source snapshots it read.
- A dynamic table is read-only for DML.
