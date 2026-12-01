-- Tasks (grammar/pipelines.md §5; M5-005): a task is an object of kind
-- 'task' in the engine object catalog, so it shares the name space of its
-- schema and has an owner, comment, DROP and a revision like the others.
-- What only a task has is one row in engine_tasks, and one row per run in
-- engine_task_runs.
--
-- A task runs as the principal that created it (`owner_principal`) under
-- the role that was active then (`run_role`); both are checked again
-- before every run. The body is the statements as written, one element per
-- statement of a BEGIN ... END block, run in order with autocommit. The
-- streams of `WHEN STREAM s HAS DATA` are bound by object ID, never by
-- name; `when_connectives` joins them in order (AND before OR).
--
-- A task is created 'suspended'; a 'started' task has its next scheduled
-- run time. A gateway inserts each due run once (UNIQUE task_id,
-- scheduled_at) and moves `next_run_at` past now; missed runs are not
-- caught up. EXECUTE TASK inserts a run due now, suspended or not.
--
-- A run is claimed under a fence: every claim increments `fence`, and the
-- claimant changes the run only while the fence is still its own and its
-- lease (`lease_until`, measured on the database clock) has not run out.
-- A run whose lease ran out is closed 'interrupted' and never run again:
-- what its statements wrote is left to their own recovery. A failed attempt
-- that wrote nothing is retried up to the task's `retries`; an attempt
-- that committed a write or whose outcome is unknown is not.
--
-- A run record holds no statement text and no value it read: the trigger,
-- state, attempt, fence, the failing statement's position, its Nova error
-- code and a fixed reason. Read and written by the engine's application
-- login only (default privileges of the schema).
ALTER TABLE nova_engine.engine_objects
    DROP CONSTRAINT engine_objects_kind_check,
    ADD CONSTRAINT engine_objects_kind_check
        CHECK (kind IN ('table', 'view', 'schema', 'stream', 'task'));

CREATE TABLE nova_engine.engine_tasks (
    task_id          uuid        PRIMARY KEY
                                 REFERENCES nova_engine.engine_objects (object_id) ON DELETE CASCADE,
    owner_principal  text        NOT NULL CHECK (owner_principal <> ''),
    service_purpose  text        CHECK (service_purpose <> ''),
    run_role         text        NOT NULL CHECK (run_role <> ''),
    body             text[]      NOT NULL CHECK (cardinality(body) > 0),
    body_bindings    jsonb       NOT NULL,
    schedule_kind    text        CHECK (schedule_kind IN ('every', 'cron')),
    every_seconds    bigint      CHECK (every_seconds > 0),
    cron_expression  text,
    cron_timezone    text,
    when_stream_ids  uuid[]      NOT NULL DEFAULT '{}',
    when_connectives text[]      NOT NULL DEFAULT '{}'
                                 CHECK (when_connectives <@ ARRAY['and', 'or']),
    overlap          text        NOT NULL CHECK (overlap IN ('skip', 'queue', 'allow')),
    retries          integer     NOT NULL DEFAULT 0 CHECK (retries BETWEEN 0 AND 10),
    timeout_seconds  bigint      CHECK (timeout_seconds > 0),
    state            text        NOT NULL CHECK (state IN ('suspended', 'started')),
    next_run_at      timestamptz,
    revision         bigint      NOT NULL DEFAULT 1 CHECK (revision > 0),
    CHECK ((schedule_kind IS NOT DISTINCT FROM 'every') = (every_seconds IS NOT NULL)),
    CHECK ((schedule_kind IS NOT DISTINCT FROM 'cron') = (cron_expression IS NOT NULL)),
    CHECK (cron_timezone IS NULL OR schedule_kind IS NOT DISTINCT FROM 'cron'),
    CHECK (schedule_kind IS NOT NULL OR cardinality(when_stream_ids) > 0),
    CHECK (cardinality(when_connectives) = greatest(cardinality(when_stream_ids) - 1, 0)),
    CHECK ((state = 'started') = (next_run_at IS NOT NULL))
);

CREATE INDEX engine_tasks_due ON nova_engine.engine_tasks (next_run_at)
    WHERE state = 'started';

CREATE TABLE nova_engine.engine_task_runs (
    run_id           uuid        PRIMARY KEY,
    task_id          uuid        NOT NULL
                                 REFERENCES nova_engine.engine_tasks (task_id) ON DELETE CASCADE,
    task_revision    bigint      NOT NULL CHECK (task_revision > 0),
    scheduled_at     timestamptz NOT NULL,
    owner_principal  text        NOT NULL,
    run_role         text        NOT NULL,
    requested_by     text,
    trigger          text        NOT NULL CHECK (trigger IN ('schedule', 'execute')),
    state            text        NOT NULL
                                 CHECK (state IN ('pending', 'running', 'succeeded', 'failed',
                                                  'skipped', 'cancelled', 'timed_out', 'interrupted')),
    attempt          integer     NOT NULL DEFAULT 0 CHECK (attempt >= 0),
    fence            bigint      NOT NULL DEFAULT 0 CHECK (fence >= 0),
    held_by          text,
    lease_until      timestamptz,
    failed_statement integer     CHECK (failed_statement >= 0),
    error_code       text,
    reason           text,
    created_at       timestamptz NOT NULL DEFAULT now(),
    started_at       timestamptz,
    finished_at      timestamptz,

    CHECK ((trigger = 'execute') = (requested_by IS NOT NULL)),
    CHECK ((state = 'running') = (lease_until IS NOT NULL)),
    CHECK ((state IN ('pending', 'running')) = (finished_at IS NULL))
);

CREATE UNIQUE INDEX engine_task_runs_scheduled ON nova_engine.engine_task_runs (task_id, scheduled_at)
    WHERE trigger = 'schedule';
CREATE INDEX engine_task_runs_open ON nova_engine.engine_task_runs (task_id, scheduled_at)
    WHERE state IN ('pending', 'running');
CREATE INDEX engine_task_runs_finished ON nova_engine.engine_task_runs (finished_at)
    WHERE finished_at IS NOT NULL;
