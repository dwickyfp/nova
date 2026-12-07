DROP TRIGGER task_transfer_run ON nova_meta.config_task_graph_runs;
DROP TRIGGER task_transfer_edge ON nova_meta.config_task_edges;
DROP TRIGGER task_transfer_node ON nova_meta.config_tasks;
DROP FUNCTION nova_meta.task_transfer_fence();
DROP TABLE nova_meta.task_owner_transfers;
DROP FUNCTION nova_meta.audit_task_transfer();
DROP FUNCTION nova_meta.apply_task_transfer();
DROP FUNCTION nova_meta.validate_task_transfer();
