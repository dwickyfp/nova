-- Load history (accepted UI deviation 52a, W5 R1): one record per COPY INTO
-- a table that read at least one file, a pipe's loads included, written once
-- the load committed or failed.
--
-- A record keeps counts, the stage's file paths, error codes and where the
-- first rejected row is (file, row number among the file's data rows,
-- column, reason); never a value the load read. A file's note is a fixed
-- reason or an error code, never an engine message.
--
-- Who sees a load is decided by the gateway: the loading user, every load
-- under the active role accountadmin, and a pipe's loads for roles that may
-- monitor or operate the pipe. Reading the target table does not show them.
--
-- Names are as they were at load time; task_id binds a pipe (or task) load
-- to its object, whose current name is read at listing.
CREATE TABLE nova_engine.engine_loads (
    load_id        uuid PRIMARY KEY,
    database_name  text NOT NULL CHECK (database_name <> ''),
    schema_name    text NOT NULL CHECK (schema_name <> ''),
    table_name     text NOT NULL CHECK (table_name <> ''),
    stage_name     text NOT NULL CHECK (stage_name <> ''),
    principal      text NOT NULL CHECK (principal <> ''),
    role           text NOT NULL CHECK (role <> ''),
    task_id        uuid,
    task_run_id    uuid,
    state          text NOT NULL
                   CHECK (state IN ('loaded', 'partially_loaded', 'load_failed')),
    error_code     text CHECK (error_code <> ''),
    rows_loaded    bigint NOT NULL CHECK (rows_loaded >= 0),
    rows_rejected  bigint NOT NULL CHECK (rows_rejected >= 0),
    first_rejected jsonb CHECK (first_rejected IS NULL OR jsonb_typeof(first_rejected) = 'object'),
    files          jsonb NOT NULL CHECK (jsonb_typeof(files) = 'array'),
    started_at     timestamptz NOT NULL,
    finished_at    timestamptz NOT NULL,
    CHECK (finished_at >= started_at),
    CHECK ((task_id IS NULL) = (task_run_id IS NULL)),
    CHECK ((state = 'load_failed') OR error_code IS NULL)
);
CREATE INDEX engine_loads_recent ON nova_engine.engine_loads (database_name, finished_at DESC);
CREATE INDEX engine_loads_task ON nova_engine.engine_loads (task_id) WHERE task_id IS NOT NULL;
