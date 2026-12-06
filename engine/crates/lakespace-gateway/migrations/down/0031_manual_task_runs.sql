-- A downgrade cannot keep an open manual run: without its flag it would run
-- as the task's run-as user instead of its requester.
DO $$
BEGIN
    IF EXISTS(SELECT 1 FROM nova_engine.engine_task_runs
              WHERE run_as_requester AND state IN ('pending', 'running')) THEN
        RAISE EXCEPTION 'open manual task runs require migration 0031';
    END IF;
END $$;
ALTER TABLE nova_engine.engine_task_runs
    DROP CONSTRAINT engine_task_runs_requested_role,
    DROP CONSTRAINT engine_task_runs_requester,
    DROP COLUMN task_owner_role,
    DROP COLUMN requested_role,
    DROP COLUMN run_as_requester;
