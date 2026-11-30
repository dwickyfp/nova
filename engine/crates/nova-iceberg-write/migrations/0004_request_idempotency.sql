-- Request idempotency (NOVA-TXN-002 §5). A client's retried write request
-- carries the same key and maps to the one transaction the first attempt
-- began, never to a second one.
CREATE TABLE nova_engine.request_idempotency (
    idempotency_key  text        PRIMARY KEY,
    txn_id           text        NOT NULL REFERENCES nova_engine.write_intents (txn_id),
    created_at       timestamptz NOT NULL DEFAULT now()
);

-- The recovery sweep scans unfinished transactions by age.
CREATE INDEX write_intents_unfinished_age
    ON nova_engine.write_intents (updated_at)
    WHERE state NOT IN ('DONE', 'ABORTED');
