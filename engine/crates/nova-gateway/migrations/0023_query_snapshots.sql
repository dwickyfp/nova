-- Table snapshot receipts expire with their owning query record.
ALTER TABLE nova_engine.gateway_queries
    ADD COLUMN snapshots jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(snapshots) = 'object');
