ALTER TABLE nova_meta.audit_log ADD COLUMN membership_host varchar(255);
GRANT INSERT (membership_host) ON nova_meta.audit_log TO nova_meta_app;
