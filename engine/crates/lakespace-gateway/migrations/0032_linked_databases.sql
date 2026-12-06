ALTER TABLE nova_engine.engine_connections
    ADD COLUMN endpoint_revision bigint NOT NULL DEFAULT 1 CHECK (endpoint_revision > 0);

CREATE TABLE nova_engine.linked_databases (
    database_name text PRIMARY KEY,
    connection_id uuid NOT NULL REFERENCES nova_engine.engine_connections(connection_id)
        ON UPDATE RESTRICT ON DELETE RESTRICT,
    owner_role text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
