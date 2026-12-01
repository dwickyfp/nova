-- Existing graph definitions and receipts require the newer runtime.
-- Refuse a downgrade until an operator has archived them.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM nova_engine.engine_tasks WHERE cardinality(after_ids)>0 OR finalizer_of IS NOT NULL)
       OR EXISTS (SELECT 1 FROM nova_engine.engine_task_runs WHERE trigger='graph')
    THEN RAISE EXCEPTION 'task graphs or graph receipts require migration 0020';
    END IF;
END $$;

ALTER TABLE nova_engine.engine_task_runs
    DROP COLUMN graph_run_id, DROP COLUMN graph_root_id, DROP COLUMN required_tasks, DROP COLUMN is_finalizer,
    DROP CONSTRAINT engine_task_runs_trigger_check,
    ADD CONSTRAINT engine_task_runs_trigger_check CHECK (trigger IN ('execute','schedule'));
ALTER TABLE nova_engine.engine_tasks
    DROP CONSTRAINT task_trigger_shape, DROP COLUMN finalizer_of, DROP COLUMN after_ids,
    ADD CONSTRAINT engine_tasks_check3 CHECK (schedule_kind IS NOT NULL OR cardinality(when_stream_ids)>0);
