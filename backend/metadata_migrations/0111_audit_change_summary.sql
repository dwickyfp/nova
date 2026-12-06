ALTER TABLE nova_meta.audit_log ADD COLUMN change_summary varchar(512);
GRANT INSERT (change_summary) ON nova_meta.audit_log TO nova_meta_app;
