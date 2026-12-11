# Module 09: Pipe Manager

A pipe loads new files from a stage into a table as they arrive. On LakeSpace
a pipe is the gateway's own object (`CREATE PIPE … AS COPY INTO`,
[pipe grammar](architecture/native-engine/grammar/pipelines.md), section 3),
and the gateway runs its loads on the task schedule. The app is a control
surface only (`backend/app/modules/pipes/gateway.py`). This describes the SQL
and API behavior; the archived pipe UI is not an active Console route.

StarRocks pipes (`CREATE PIPE … AS INSERT INTO … SELECT FROM FILES(…)` with
`POLL_INTERVAL`, `BATCH_SIZE`, `BATCH_FILES`, `information_schema.pipe_files`)
and StarRocks Routine Load were removed with StarRocks at the W5 cutover.
`CREATE ROUTINE LOAD` is refused with a message that points to `COPY INTO`
and pipes. Pipes that existed before the cutover were moved to gateway pipes
by `python -m app.modules.pipes.migration` (export, plan, files, apply,
resume).

## Authorization

Every request runs the gateway's pipe statements in the caller's own gateway
session, signed in by identity under the active role, so the gateway decides
what the caller may see or change. Source statements and errors pass through
the shared credential redactor before they appear in responses.

- `CREATE PIPE` needs `CREATE PIPE` on the schema, and the creating role needs
  `INSERT` on the table and `READ` on the stage, checked at `CREATE` and again
  by every load.
- `OPERATE` on the pipe resumes, suspends and refreshes it; `MONITOR` or
  `OPERATE` lists it; its ownership replaces and drops it.
- Loads run as the pipe's run-as user (its creator) under its owner role.
  `GRANT OWNERSHIP ON PIPE p TO ROLE r` changes the role;
  `ALTER PIPE p SET RUN_AS_USER = u` changes the user (ownership of the pipe
  and `IMPERSONATE` on `u`, or `ACCOUNTADMIN`). Pending loads of the old
  identity are cancelled.

## SQL operations

Configure storage through LakeSpace stages. User SQL names stages, never
storage locations or credentials.

```sql
CREATE PIPE sales.public.orders_pipe
  AUTO_INGEST = TRUE
  COMMENT = 'Orders from the landing stage'
AS COPY INTO sales.public.orders
   FROM @sales.public.landing/orders/
   PATTERN = '.*[.]csv'
   FORMAT = (TYPE = CSV HEADER = TRUE);

SHOW PIPES IN SCHEMA sales.public;
DESCRIBE PIPE sales.public.orders_pipe;
ALTER PIPE sales.public.orders_pipe SUSPEND;
ALTER PIPE sales.public.orders_pipe RESUME;
ALTER PIPE sales.public.orders_pipe REFRESH;
DROP PIPE sales.public.orders_pipe;
```

- The body is one `COPY INTO table FROM @stage[/path]` with the `COPY INTO`
  options except `FORCE`. Unloading and loading from a query are
  `LAKESPACE_FEATURE_UNSUPPORTED`. The table and the stage must be in the
  pipe's database and are bound by object ID.
- Without `ON_ERROR`, a pipe uses `SKIP_FILE`, so one bad file does not hold
  back the others; the run records the failure.
- The stage has no event feed, so a running pipe looks for new files every
  minute. `COPY INTO` loads each file once (by stage, path, size and ETag), so
  a look that finds nothing new commits nothing.
- `AUTO_INGEST = TRUE` starts the pipe when it is created; otherwise it waits
  for `RESUME`. `REFRESH` queues one load now, even while the pipe is
  suspended.
- `SHOW PIPES` and `DESCRIBE PIPE` return the columns of `SHOW TASKS`, with
  `owner_role`, `run_as_user` and `run_as_role`. Each load appears in
  `SHOW TASK RUNS` and in `SHOW LOADS`.

## REST API

All routes use `/api/v1/pipes` and require an authenticated session. Each
takes `database` and `schema` query parameters (`schema` defaults to `public`).

| Method and suffix | Behavior |
| --- | --- |
| `GET /` | `SHOW PIPES` in the account, database or schema |
| `GET /{name}` | One pipe with its redacted definition; 404 when absent or invisible |
| `POST /` | `CREATE PIPE … AUTO_INGEST = … AS <sql>` |
| `PATCH /{name}/suspend` | `ALTER PIPE … SUSPEND` |
| `PATCH /{name}/resume` | `ALTER PIPE … RESUME` |
| `DELETE /{name}` | `DROP PIPE` |
| `GET /{name}/files` | The files the pipe's loads read, newest load first, from `SHOW LOADS` |

Create fields are `name`, `database`, `schema_name`, `sql` (one `COPY INTO`
statement) and `auto_ingest`. The StarRocks-only fields `poll_interval`,
`batch_size` and `batch_files` are refused when sent.

The pipe response maps `SHOW PIPES` columns: `name`, `database_name`,
`schema_name`, `state`, `definition` (as `sql`), `created_at`, and in
`properties` the `OWNER_ROLE`, `RUN_AS_ROLE`, `COMMENT`, `LAST_RUN_STATE`,
`LAST_RUN_AT` and `NEXT_RUN_AT` it reports.

File status comes from the load log of each of the pipe's loads in
`SHOW LOADS`: `file_name`, `state` (`LOADED`, `PARTIALLY_LOADED`,
`LOAD_FAILED`, `SKIPPED`), `error_message` (the file's note, never a value it
held) and `loaded_at` (when the load finished). `file_size` is not reported.
A pipe the caller cannot see lists nothing, and the list covers at most the
gateway's `SHOW` limit of loads.

## Validation

Unit coverage: [test_pipes.py](../backend/tests/unit/test_pipes.py).
