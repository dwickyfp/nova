-- A downgrade cannot discard a target registration or a refresh receipt.
DO $$
BEGIN
    IF EXISTS(SELECT 1 FROM nova_engine.engine_objects WHERE kind='dynamic_table') THEN
        RAISE EXCEPTION 'dynamic table metadata requires migration 0021';
    END IF;
END $$;
DROP TABLE nova_engine.engine_dynamic_waits;
DROP TABLE nova_engine.engine_dynamic_refreshes;
DROP TABLE nova_engine.engine_dynamic_sources;
DROP TABLE nova_engine.engine_dynamic_tables;
ALTER TABLE nova_engine.engine_objects DROP CONSTRAINT engine_objects_kind_check,
    ADD CONSTRAINT engine_objects_kind_check CHECK (kind IN ('table','view','schema','stream','task'));
