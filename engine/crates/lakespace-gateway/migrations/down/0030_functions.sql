-- A downgrade cannot discard a function: queries and views that call it
-- would stop working.
DO $$
BEGIN
    IF EXISTS(SELECT 1 FROM nova_engine.engine_objects WHERE kind='function') THEN
        RAISE EXCEPTION 'function metadata requires migration 0030';
    END IF;
END $$;
DROP TABLE nova_engine.engine_functions;
ALTER TABLE nova_engine.engine_objects DROP CONSTRAINT engine_objects_kind_check,
    ADD CONSTRAINT engine_objects_kind_check
        CHECK (kind IN ('table','view','schema','stream','task','dynamic_table','stage','pipe'));
