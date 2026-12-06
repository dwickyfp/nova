-- A provider may receive stage file text only for an explicitly allowed role.
CREATE TABLE nova_meta.stage_embedding_grants (
    provider_id varchar(64) NOT NULL REFERENCES nova_meta.config_ai_providers(id),
    role_name varchar(128) NOT NULL CHECK (role_name ~ '^[A-Za-z_][A-Za-z0-9_$]*$'
        AND upper(role_name) NOT IN ('ALL','NONE','DEFAULT')),
    PRIMARY KEY (provider_id,role_name)
);
ALTER TABLE nova_meta.stage_embedding_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE nova_meta.stage_embedding_grants FORCE ROW LEVEL SECURITY;

CREATE POLICY stage_embedding_read ON nova_meta.stage_embedding_grants FOR SELECT
    TO nova_meta_web,nova_meta_maintenance,nova_meta_task
    USING (nova_meta.actor_context_valid()
        AND current_setting('nova.service_identity',true)=current_user
        AND current_setting('nova.principal_type',true)='USER'
        AND (role_name=current_setting('nova.active_role',true)
            OR (current_user='nova_meta_web' AND nova_meta.actor_is_administrator())));
CREATE POLICY stage_embedding_grant ON nova_meta.stage_embedding_grants FOR INSERT TO nova_meta_web
    WITH CHECK (nova_meta.actor_context_valid() AND nova_meta.actor_is_administrator()
        AND current_setting('nova.service_identity',true)=current_user
        AND current_setting('nova.principal_type',true)='USER');
CREATE POLICY stage_embedding_revoke ON nova_meta.stage_embedding_grants FOR DELETE TO nova_meta_web
    USING (nova_meta.actor_context_valid() AND nova_meta.actor_is_administrator()
        AND current_setting('nova.service_identity',true)=current_user
        AND current_setting('nova.principal_type',true)='USER');
GRANT SELECT ON nova_meta.stage_embedding_grants TO nova_meta_web,nova_meta_task,nova_meta_maintenance;
GRANT INSERT(provider_id,role_name),DELETE ON nova_meta.stage_embedding_grants TO nova_meta_web;
CREATE TRIGGER stage_embedding_write_guard BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE
    ON nova_meta.stage_embedding_grants FOR EACH STATEMENT
    EXECUTE FUNCTION nova_meta.intelligence_write_guard();
