-- CREATE SEMANTIC VIEW is a schema privilege (grammar/ddl.md section 12).
-- SYSTEM$CREATE_SEMANTIC_VIEW_FROM_OSSIE_YAML stores a semantic view after
-- the gateway's AuthorizeCreateSemanticView finds the active role holds
-- CREATE SEMANTIC VIEW on the schema, granted or through the schema's
-- ownership. The store accepted no such grant: this adds it to the schema
-- privileges policy_store_privilege_valid allows (0069). Nothing else
-- changes; existing grants are kept.
--
-- Reversal: rollback/0129_create_semantic_view_privilege.sql (metadata migrator --revert 129).

CREATE OR REPLACE FUNCTION lakespace_meta.policy_store_privilege_valid(p_kind text, p_privilege text)
RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $body$
    SELECT p_privilege='ALL' OR CASE p_kind
        WHEN 'account' THEN p_privilege IN ('MONITOR','CREATE DATABASE','CREATE ROLE',
                                            'CREATE USER','CREATE CONNECTION')
        WHEN 'database' THEN p_privilege IN ('USAGE','MONITOR','CREATE SCHEMA')
        WHEN 'schema' THEN p_privilege IN ('USAGE','MONITOR','CREATE TABLE','CREATE VIEW',
            'CREATE DYNAMIC TABLE','CREATE STREAM','CREATE TASK','CREATE STAGE','CREATE PIPE',
            'CREATE MODEL','CREATE SEMANTIC VIEW','CREATE ROW ACCESS POLICY',
            'CREATE MASKING POLICY')
        WHEN 'table' THEN p_privilege IN ('SELECT','INSERT','UPDATE','DELETE')
        WHEN 'view' THEN p_privilege='SELECT'
        WHEN 'stream' THEN p_privilege='SELECT'
        WHEN 'semantic_view' THEN p_privilege='SELECT'
        WHEN 'secure_view' THEN p_privilege='SELECT'
        WHEN 'dynamic_table' THEN p_privilege IN ('SELECT','OPERATE','MONITOR')
        WHEN 'stage' THEN p_privilege IN ('READ','WRITE','USAGE')
        WHEN 'task' THEN p_privilege IN ('OPERATE','MONITOR')
        WHEN 'pipe' THEN p_privilege IN ('OPERATE','MONITOR')
        WHEN 'connection' THEN p_privilege='USAGE'
        WHEN 'model' THEN p_privilege='USAGE'
        WHEN 'row_access_policy' THEN p_privilege='APPLY'
        WHEN 'masking_policy' THEN p_privilege='APPLY'
        ELSE false
    END
$body$;
