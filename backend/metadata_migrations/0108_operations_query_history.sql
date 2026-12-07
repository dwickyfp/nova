CREATE POLICY audit_operations_query_history ON nova_meta.audit_log
    FOR SELECT TO nova_meta_web USING (
        nova_meta.apb_actor_bound()
        AND current_setting('nova.principal_type',true)='USER'
        AND current_setting('nova.active_role',true)='OPS_ADMIN'
        AND event_type='query'
    );

CREATE POLICY operations_function_usage ON nova_meta.usage_llm_functions
    FOR SELECT TO nova_meta_web USING (
        nova_meta.apb_actor_bound()
        AND current_setting('nova.principal_type',true)='USER'
        AND current_setting('nova.active_role',true)='OPS_ADMIN'
    );

CREATE POLICY operations_counter_messages ON nova_meta.config_assistant_messages
    FOR SELECT TO nova_meta_owner USING (
        session_user='nova_meta_web' AND current_setting('nova.operations_counters',true)='on'
        AND nova_meta.apb_actor_bound() AND current_setting('nova.active_role',true)='OPS_ADMIN'
        AND current_setting('nova.principal_type',true)='USER'
    );
CREATE POLICY operations_counter_threads ON nova_meta.config_assistant_threads
    FOR SELECT TO nova_meta_owner USING (
        session_user='nova_meta_web' AND current_setting('nova.operations_counters',true)='on'
        AND nova_meta.apb_actor_bound() AND current_setting('nova.active_role',true)='OPS_ADMIN'
        AND current_setting('nova.principal_type',true)='USER'
    );

CREATE FUNCTION nova_meta.operations_assistant_usage(start_at timestamptz, end_at timestamptz, row_limit integer)
RETURNS TABLE(message_id varchar, created_at timestamptz, user_name varchar, model_name varchar,
              prompt_tokens integer, completion_tokens integer, total_tokens integer, workspace_file_id varchar,
              agent_id varchar, active_role text)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path=pg_catalog SET row_security=on AS $body$
BEGIN
    IF session_user<>'nova_meta_web' OR nova_meta.apb_actor_bound() IS NOT TRUE
        OR current_setting('nova.principal_type',true) IS DISTINCT FROM 'USER'
        OR current_setting('nova.active_role',true) IS DISTINCT FROM 'OPS_ADMIN' THEN
        RAISE EXCEPTION 'Operations monitoring unavailable' USING ERRCODE='42501';
    END IF;
    PERFORM set_config('nova.operations_counters','on',true);
    RETURN QUERY
        SELECT m.message_id,m.created_at,m.user_name,m.model_name,m.prompt_tokens,m.completion_tokens,
               m.total_tokens,t.workspace_file_id,m.agent_id,m.security_context->>'active_role'
        FROM nova_meta.config_assistant_messages m LEFT JOIN nova_meta.config_assistant_threads t
            ON t.thread_id=m.thread_id AND t.user_name=m.user_name
        WHERE m.role='assistant' AND (m.agent_id IS NULL OR m.agent_id NOT IN ('__smart__','__auto__'))
            AND m.created_at>=start_at AND m.created_at<end_at
        ORDER BY m.created_at DESC,m.message_id DESC LIMIT least(greatest(row_limit,0),10001);
    PERFORM set_config('nova.operations_counters','off',true);
END
$body$;
REVOKE ALL ON FUNCTION nova_meta.operations_assistant_usage(timestamptz,timestamptz,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION nova_meta.operations_assistant_usage(timestamptz,timestamptz,integer) TO nova_meta_web;
