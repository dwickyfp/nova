DROP POLICY stage_search_source_read ON nova_meta.config_stages;
REVOKE SELECT ON nova_meta.config_stages FROM nova_meta_maintenance;
REVOKE EXECUTE ON FUNCTION nova_meta.stage_scope_allows(text,text),
    nova_meta.discover_stages(text,text,text,text) FROM nova_meta_maintenance;
ALTER TABLE nova_meta.config_ai_search_indexes DROP COLUMN stage_source;
CREATE OR REPLACE FUNCTION nova_meta.discover_stages(identity text,stage_name text,database_filter text,
    schema_filter text)
RETURNS TABLE(id varchar,name varchar,database_name varchar,schema_name varchar)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
BEGIN
    IF session_user NOT IN ('nova_meta_web','nova_meta_query','nova_meta_proxy','nova_meta_agent',
        'nova_meta_task','nova_meta_ml','nova_meta_notebook','nova_meta_automation')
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
