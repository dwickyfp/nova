ALTER TABLE nova_meta.audit_log
    ADD COLUMN client_category text CHECK (client_category IN ('console','studio','notebook','sql')),
    ADD COLUMN deny_reason varchar(512);
GRANT INSERT (client_category,deny_reason) ON nova_meta.audit_log TO nova_meta_app;
