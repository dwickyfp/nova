DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM nova_engine.linked_databases) THEN
        RAISE EXCEPTION 'linked databases require migration 0032';
    END IF;
END $$;
DROP TABLE nova_engine.linked_databases;
ALTER TABLE nova_engine.engine_connections DROP COLUMN endpoint_revision;
