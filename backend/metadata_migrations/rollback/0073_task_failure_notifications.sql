-- Reverses 0073_task_failure_notifications.sql. Run only by the metadata
-- migrator (--revert 73), in maintenance, as the schema owner. The targets and
-- the failure events kept for them are dropped; runs themselves are untouched.
DROP TRIGGER config_task_graph_runs_failure_events ON nova_meta.config_task_graph_runs;
DROP FUNCTION nova_meta.task_run_failure_events();
DROP TABLE nova_meta.audit_task_failure_events;
DROP TABLE nova_meta.config_task_notifications;
DROP FUNCTION nova_meta.task_notification_guard();
