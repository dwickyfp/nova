-- Manual task runs as the requester (W5 R7, decided 2026-12-06).
--
-- EXECUTE TASK queues a run that runs as the requesting user under that
-- user's active role, instead of the task's run-as user and role. The run
-- row says so (`run_as_requester`), and so do the members of a graph run
-- it starts. The runner then admits the run on OPERATE (which the owner
-- holds) on the graph root instead of ownership of the task, and every
-- statement runs with the requester's privileges. Scheduled and
-- stream-triggered runs keep the task's run-as user and role.
--
-- For the audit trail a manual run also records the requester's active
-- role (`requested_role`) and the task's owner role when it was queued
-- (`task_owner_role`). `ALTER PIPE ... REFRESH` records both too but
-- stays the pipe's run-as user's load.
ALTER TABLE nova_engine.engine_task_runs
    ADD COLUMN run_as_requester boolean NOT NULL DEFAULT false,
    ADD COLUMN requested_role   text CHECK (requested_role <> ''),
    ADD COLUMN task_owner_role  text CHECK (task_owner_role <> ''),
    ADD CONSTRAINT engine_task_runs_requester
        CHECK (NOT run_as_requester OR trigger IN ('execute', 'graph')),
    ADD CONSTRAINT engine_task_runs_requested_role
        CHECK (requested_role IS NULL OR trigger = 'execute');
