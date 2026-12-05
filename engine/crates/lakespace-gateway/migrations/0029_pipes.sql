-- Pipes (grammar/pipelines.md §3): a pipe is an object of kind 'pipe' in
-- the engine object catalog, so it shares the name space of its schema and
-- has an owner, comment, DROP and a revision like the others. It runs on
-- the task schedule: its definition is one row in engine_tasks, whose body
-- is its one COPY INTO statement with the target table and stage bound by
-- object ID, and each load is one row in engine_task_runs. The runner
-- runs it as its owner principal under its recorded role, as a task.
--
-- Nothing else changes: COPY INTO records the files it loaded in the
-- table's own commit, so a load that runs again skips them.
ALTER TABLE nova_engine.engine_objects DROP CONSTRAINT engine_objects_kind_check,
    ADD CONSTRAINT engine_objects_kind_check
        CHECK (kind IN ('table','view','schema','stream','task','dynamic_table','stage','pipe'));
