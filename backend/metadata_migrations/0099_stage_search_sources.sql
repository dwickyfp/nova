-- NULL keeps existing table indexes on their existing source contract.
ALTER TABLE nova_meta.config_ai_search_indexes
    ADD COLUMN stage_source jsonb CHECK (stage_source IS NULL OR (
        jsonb_typeof(stage_source)='object'
        AND stage_source ?& ARRAY['stage_id','prefix','execution_role','file_types']
        AND length(stage_source->>'stage_id') BETWEEN 1 AND 64
        AND length(stage_source->>'execution_role') BETWEEN 1 AND 128
        AND jsonb_typeof(stage_source->'file_types')='array'));
GRANT INSERT(stage_source) ON nova_meta.config_ai_search_indexes TO nova_meta_web;

-- The maintenance login resolves stage metadata only for an impersonated USER.
GRANT EXECUTE ON FUNCTION nova_meta.stage_scope_allows(text,text),
    nova_meta.discover_stages(text,text,text,text) TO nova_meta_maintenance;
GRANT SELECT ON nova_meta.config_stages TO nova_meta_maintenance;
CREATE POLICY stage_search_source_read ON nova_meta.config_stages FOR SELECT
    TO nova_meta_maintenance USING (nova_meta.stage_scope_allows(database_name,schema_name)
        AND current_setting('nova.principal_type',true)='USER'
        AND current_setting('nova.stage_action',true)='read'
        AND EXISTS (SELECT 1 FROM nova_meta.config_ai_search_indexes i WHERE
            i.owner_name=current_setting('nova.principal',true)
            AND i.stage_source->>'execution_role'=current_setting('nova.active_role',true)
            AND i.stage_source->>'stage_id'=config_stages.id AND i.status<>'DEPRECATED'));
CREATE OR REPLACE FUNCTION nova_meta.discover_stages(identity text,stage_name text,database_filter text,
    schema_filter text)
RETURNS TABLE(id varchar,name varchar,database_name varchar,schema_name varchar)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
BEGIN
    IF session_user NOT IN ('nova_meta_web','nova_meta_query','nova_meta_proxy','nova_meta_agent',
        'nova_meta_task','nova_meta_ml','nova_meta_notebook','nova_meta_automation','nova_meta_maintenance')
       OR (session_user='nova_meta_maintenance' AND (identity IS NULL
           OR current_setting('nova.principal_type',true) IS DISTINCT FROM 'USER'))
       OR nova_meta.actor_context_valid() IS DISTINCT FROM true
       OR current_setting('nova.service_identity',true) IS DISTINCT FROM session_user THEN
        RAISE EXCEPTION 'Stage discovery is not authorized' USING ERRCODE='42501';
    END IF;
    RETURN QUERY SELECT s.id,s.name,s.database_name,s.schema_name FROM nova_meta.config_stages s
        WHERE NOT s.is_deleted AND (identity IS NULL OR s.id=identity)
            AND (stage_name IS NULL OR s.name=stage_name)
            AND (database_filter IS NULL OR s.database_name=database_filter)
            AND (schema_filter IS NULL OR s.schema_name=schema_filter)
        ORDER BY s.database_name,s.schema_name,s.name,s.id;
END
$body$;
