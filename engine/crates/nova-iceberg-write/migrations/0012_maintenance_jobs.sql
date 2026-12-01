-- Durable maintenance scheduler (M4-003): jobs with fenced leases,
-- deduplication and compute-pool quotas.
--
-- A pool caps how many of its jobs hold a lease at once. Claims of one pool
-- serialize on its row, so the cap holds across scheduler processes.
CREATE TABLE nova_engine.maintenance_pools (
    pool         text        PRIMARY KEY,
    max_running  integer     NOT NULL CHECK (max_running >= 0),
    updated_at   timestamptz NOT NULL DEFAULT now()
);

-- One row per job. `fence` advances on every lease, so a worker whose lease
-- expired and was taken over can no longer heartbeat or finish the job.
-- `run_id` names the job's audit row in `maintenance_runs`, if it ran.
CREATE TABLE nova_engine.maintenance_jobs (
    job_id        text        PRIMARY KEY,
    table_name    text        NOT NULL,
    kind          text        NOT NULL CHECK (kind IN ('EXPIRE_SNAPSHOTS', 'REMOVE_ORPHANS',
                      'REWRITE_DATA_FILES', 'REWRITE_MANIFESTS', 'REWRITE_DELETE_FILES',
                      'ROW_TTL', 'REFRESH_STATISTICS')),
    dedup_key     text        NOT NULL,
    pool          text        NOT NULL REFERENCES nova_engine.maintenance_pools (pool),
    priority      integer     NOT NULL,
    params        jsonb       NOT NULL,
    state         text        NOT NULL CHECK (state IN ('PENDING', 'LEASED', 'SUCCEEDED',
                      'SKIPPED', 'FAILED', 'CANCELLED', 'SAFE_HOLD')),
    attempts      integer     NOT NULL DEFAULT 0,
    max_attempts  integer     NOT NULL CHECK (max_attempts > 0),
    not_before    timestamptz NOT NULL,
    fence         bigint      NOT NULL DEFAULT 0,
    lease_owner   text,
    lease_until   timestamptz,
    last_error    text,
    run_id        text,
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now(),
    CHECK ((state = 'LEASED') = (lease_owner IS NOT NULL AND lease_until IS NOT NULL))
);

-- Deduplication: one open (pending, leased or held) job per key.
CREATE UNIQUE INDEX maintenance_jobs_dedup ON nova_engine.maintenance_jobs (dedup_key)
    WHERE state IN ('PENDING', 'LEASED', 'SAFE_HOLD');
-- Maintenance of one table runs one job at a time.
CREATE UNIQUE INDEX maintenance_jobs_table_lease ON nova_engine.maintenance_jobs (table_name)
    WHERE state = 'LEASED';
CREATE INDEX maintenance_jobs_ready ON nova_engine.maintenance_jobs (pool, priority, not_before)
    WHERE state = 'PENDING';
CREATE INDEX maintenance_jobs_table ON nova_engine.maintenance_jobs (table_name, created_at DESC);

-- Jobs are kept for history; the application never deletes them.
REVOKE DELETE, TRUNCATE ON nova_engine.maintenance_jobs FROM nova_engine_app;
REVOKE DELETE, TRUNCATE ON nova_engine.maintenance_pools FROM nova_engine_app;
