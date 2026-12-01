CREATE TABLE nova_engine.merge_query_receipts (
    query_id uuid PRIMARY KEY REFERENCES nova_engine.gateway_queries(query_id) ON DELETE CASCADE,
    catalog_name text NOT NULL,
    table_uuid uuid NOT NULL,
    source_snapshots jsonb NOT NULL CHECK (jsonb_typeof(source_snapshots) = 'object'),
    txn_id uuid NOT NULL UNIQUE
);
