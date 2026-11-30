-- Audit of table maintenance (M4-005, M4-006): one row per run, including
-- dry runs and refusals. Append-only for the engine's application role.
CREATE TABLE nova_engine.maintenance_runs (
    run_id       text        PRIMARY KEY,
    table_name   text        NOT NULL,
    kind         text        NOT NULL CHECK (kind IN ('EXPIRE_SNAPSHOTS', 'REMOVE_ORPHANS')),
    dry_run      boolean     NOT NULL,
    outcome      text        NOT NULL CHECK (outcome IN ('DONE', 'DRY_RUN', 'ABORTED', 'FAILED')),
    reason       text,
    stats        jsonb       NOT NULL,
    started_at   timestamptz NOT NULL,
    finished_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX maintenance_runs_table ON nova_engine.maintenance_runs (table_name, started_at DESC);

REVOKE UPDATE, DELETE, TRUNCATE ON nova_engine.maintenance_runs FROM nova_engine_app;
