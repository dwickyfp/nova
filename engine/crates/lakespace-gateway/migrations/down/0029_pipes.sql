-- A downgrade cannot discard a pipe: it would stop loading unannounced.
DO $$
BEGIN
    IF EXISTS(SELECT 1 FROM nova_engine.engine_objects WHERE kind='pipe') THEN
        RAISE EXCEPTION 'pipe metadata requires migration 0029';
    END IF;
END $$;
ALTER TABLE nova_engine.engine_objects DROP CONSTRAINT engine_objects_kind_check,
    ADD CONSTRAINT engine_objects_kind_check
        CHECK (kind IN ('table','view','schema','stream','task','dynamic_table','stage'));
