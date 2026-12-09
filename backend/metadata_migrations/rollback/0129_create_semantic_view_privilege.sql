-- Reverses 0129_create_semantic_view_privilege.sql. Run only by the metadata
-- migrator (--revert 129), in maintenance, as the schema owner. Revoke every
-- CREATE SEMANTIC VIEW grant first: a stored grant the function no longer
-- allows would fail the privilege tables' checks on its next change.
CREATE OR REPLACE FUNCTION lakespace_meta.policy_store_privilege_valid(p_kind text, p_privilege text)
RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $body$
    SELECT p_privilege='ALL' OR CASE p_kind
        WHEN 'account' THEN p_privilege IN ('MONITOR','CREATE DATABASE','CREATE ROLE',
                                            'CREATE USER','CREATE CONNECTION')
        WHEN 'database' THEN p_privilege IN ('USAGE','MONITOR','CREATE SCHEMA')
        WHEN 'schema' THEN p_privilege IN ('USAGE','MONITOR','CREATE TABLE','CREATE VIEW',
            'CREATE DYNAMIC TABLE','CREATE STREAM','CREATE TASK','CREATE STAGE','CREATE PIPE',
            'CREATE MODEL','CREATE ROW ACCESS POLICY','CREATE MASKING POLICY')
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
