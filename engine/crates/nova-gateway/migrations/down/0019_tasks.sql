-- Reverses migrations/0019_tasks.sql. Run as the schema owner, in one
-- transaction, then delete its row from nova_engine.schema_migrations.
-- Removes every task, its runs and its object rows. Run it only while no
-- gateway runs tasks: a running run loses its record, and what its
-- statements wrote is left to their own recovery.
DELETE FROM nova_engine.engine_objects WHERE kind = 'task';
DROP TABLE nova_engine.engine_task_runs;
DROP TABLE nova_engine.engine_tasks;
ALTER TABLE nova_engine.engine_objects
    DROP CONSTRAINT engine_objects_kind_check,
    ADD CONSTRAINT engine_objects_kind_check
        CHECK (kind IN ('table', 'view', 'schema', 'stream'));
