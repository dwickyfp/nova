-- A downgrade cannot discard a stage: its files would lose their owner.
DO $$
BEGIN
    IF EXISTS(SELECT 1 FROM nova_engine.engine_objects WHERE kind='stage') THEN
        RAISE EXCEPTION 'stage metadata requires migration 0027';
    END IF;
END $$;
DROP TABLE nova_engine.engine_stages;
ALTER TABLE nova_engine.engine_objects DROP CONSTRAINT engine_objects_kind_check,
    ADD CONSTRAINT engine_objects_kind_check CHECK (kind IN ('table','view','schema','stream','task','dynamic_table'));
