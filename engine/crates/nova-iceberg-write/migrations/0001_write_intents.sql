-- Write intents (NOVA-TXN-002 §2, §5). Applied by the schema owner
-- (nova_engine_owner) in one transaction, never by an engine process.
-- The engine's data-only login (nova_engine_app) reads and writes rows.
CREATE TABLE nova_engine.write_intents (
    txn_id      text        PRIMARY KEY,
    table_name  text        NOT NULL,
    operation   text        NOT NULL,
    state       text        NOT NULL CHECK (state IN
                  ('OPEN', 'COMMITTING', 'UNKNOWN', 'COMMITTED', 'DONE', 'ABORTED')),
    -- Compare-and-swap version: every update requires the previous value.
    version     bigint      NOT NULL CHECK (version > 0),
    body        jsonb       NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Recovery scans unfinished transactions per table.
CREATE INDEX write_intents_unfinished
    ON nova_engine.write_intents (table_name, state)
    WHERE state NOT IN ('DONE', 'ABORTED');
