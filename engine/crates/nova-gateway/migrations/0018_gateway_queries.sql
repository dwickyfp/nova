-- The gateway's query records (M6-002): one row per statement a gateway
-- admitted, written before the statement runs and closed when it ends, so
-- a restarted gateway knows which statements its predecessor left open.
--
-- A gateway instance runs under a configured name (one host slot). At
-- start it fences every live instance of its name in one transaction:
-- their state becomes 'fenced', their open reads 'failed' and their open
-- writes 'interrupted' (the write's own intent recovery in
-- nova-iceberg-write decides what it did; nothing here replays it). A
-- fenced instance can open no record, so it stops admitting statements.
-- At most one instance of a name is live, under a strictly greater epoch
-- than every earlier one.
--
-- A record holds no statement text and no value it read: the principal,
-- active role, workload pool, kind, state, Nova error code and reason.
-- Read and written by the engine's application login only (default
-- privileges of the schema).
CREATE TABLE nova_engine.gateway_instances (
    instance_id  uuid        PRIMARY KEY,
    name         text        NOT NULL CHECK (name ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
    epoch        bigint      NOT NULL CHECK (epoch > 0),
    state        text        NOT NULL CHECK (state IN ('running', 'draining', 'stopped', 'fenced')),
    started_at   timestamptz NOT NULL DEFAULT now(),
    heartbeat_at timestamptz NOT NULL DEFAULT now(),
    stopped_at   timestamptz,
    UNIQUE (name, epoch),
    CHECK ((state IN ('running', 'draining')) = (stopped_at IS NULL))
);

-- One live instance per name.
CREATE UNIQUE INDEX gateway_instances_live ON nova_engine.gateway_instances (name)
    WHERE state IN ('running', 'draining');

CREATE TABLE nova_engine.gateway_queries (
    query_id    uuid        PRIMARY KEY,
    instance_id uuid        NOT NULL
                            REFERENCES nova_engine.gateway_instances (instance_id) ON DELETE CASCADE,
    session_id  text        NOT NULL,
    principal   text        NOT NULL,
    role        text        NOT NULL,
    pool        text        NOT NULL,
    kind        text        NOT NULL CHECK (kind IN ('read', 'write')),
    state       text        NOT NULL
                            CHECK (state IN ('running', 'succeeded', 'failed', 'cancelled', 'interrupted')),
    error_code  text,
    reason      text,
    started_at  timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz,
    CHECK ((state = 'running') = (finished_at IS NULL)),
    CHECK (state <> 'interrupted' OR kind = 'write')
);

CREATE INDEX gateway_queries_open ON nova_engine.gateway_queries (instance_id)
    WHERE finished_at IS NULL;
CREATE INDEX gateway_queries_started ON nova_engine.gateway_queries (started_at);
