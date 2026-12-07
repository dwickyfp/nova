DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM nova_engine.internal_databases) THEN
        RAISE EXCEPTION 'internal databases require migration 0037';
    END IF;
END $$;
DROP TABLE nova_engine.internal_databases;
