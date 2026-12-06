-- Table health history (M4-001): one row per collection. The scheduler and
-- SHOW TABLE HEALTH read the latest row of a table. Append-only for the
-- engine's application role, except that it may delete old rows.
CREATE TABLE nova_engine.table_health (
    id                  bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    table_name          text        NOT NULL,
    collected_at        timestamptz NOT NULL,
    snapshot_id         bigint,
    recommended_action  text        NOT NULL,
    health              jsonb       NOT NULL
);

CREATE INDEX table_health_table ON nova_engine.table_health (table_name, collected_at DESC);

REVOKE UPDATE, TRUNCATE ON nova_engine.table_health FROM nova_engine_app;
