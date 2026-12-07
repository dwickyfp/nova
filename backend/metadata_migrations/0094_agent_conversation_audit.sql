-- Agent Observability (frames O1-O5): conversations with one agent.
--
-- Coordinator decision B (5 December 2026). Everyone sees their own
-- conversations with an agent. Only a security administrator (active role
-- ACCOUNTADMIN, SECURITYADMIN or security_admin) reads other
-- people's, read-only, through the two functions below. An agent's owner who
-- is not an administrator gets only their own conversations, plus the content-
-- free figures of agent_usage_figures (0089). The web process writes an
-- AGENT_CONVERSATION_VIEW audit event each time an administrator opens
-- another person's conversation, before it returns any content.
--
--   agent_conversation_list(agent_id, limit)
--       one row per conversation: who, when, the active role of its first
--       question, turns, tool calls, tokens, answer time, attachments, the
--       model of its last answer and a status (running, guard_refused,
--       step_failed, completed)
--   agent_conversation_messages(thread_id)
--       the thread and its messages in order
--
-- Both read past the personal row policies through owner-only SELECT
-- policies that match only while the function has turned
-- nova.agent_conversation_read on for an actor-bound web session, and only
-- rows the caller owns or, for an administrator, any row. Neither function
-- writes; no write grant or policy changes, so an administrator still cannot
-- change another person's conversation.

-- A security administrator, as decision B names them. Narrower than
-- apb_administrator (0024), which also admits user_admin.
CREATE FUNCTION nova_meta.agent_conversation_auditor() RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $body$
    SELECT nova_meta.apb_actor_bound()
        AND current_setting('nova.principal_type',true)='USER'
        AND current_setting('nova.active_role',true) IN ('ACCOUNTADMIN','SECURITYADMIN','security_admin')
$body$;
REVOKE ALL ON FUNCTION nova_meta.agent_conversation_auditor() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION nova_meta.agent_conversation_auditor() TO nova_meta_web;

CREATE POLICY config_assistant_threads_conversation_read ON nova_meta.config_assistant_threads
    FOR SELECT TO nova_meta_owner USING (session_user='nova_meta_web'
        AND current_setting('nova.agent_conversation_read',true)='on'
        AND (nova_meta.apb_actor_is(user_name) OR nova_meta.agent_conversation_auditor()));
CREATE POLICY config_assistant_messages_conversation_read ON nova_meta.config_assistant_messages
    FOR SELECT TO nova_meta_owner USING (session_user='nova_meta_web'
        AND current_setting('nova.agent_conversation_read',true)='on'
        AND (nova_meta.apb_actor_is(user_name) OR nova_meta.agent_conversation_auditor()));

CREATE FUNCTION nova_meta.agent_conversation_list(conversation_agent varchar, row_limit integer)
RETURNS TABLE(thread_id varchar, title varchar, user_name varchar, created_at timestamptz,
              updated_at timestamptz, active_role text, turns bigint, message_count bigint,
              tool_calls bigint, total_tokens bigint, duration_ms bigint, attachments bigint,
              status text, first_input text, model_name varchar)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
#variable_conflict use_column
BEGIN
    IF session_user<>'nova_meta_web' OR NOT nova_meta.apb_actor_bound()
       OR current_setting('nova.principal_type',true) IS DISTINCT FROM 'USER' THEN
        RAISE EXCEPTION 'Agent conversations unavailable' USING ERRCODE='42501';
    END IF;
    IF coalesce(conversation_agent,'')='' OR row_limit IS NULL OR row_limit<1 OR row_limit>500 THEN
        RAISE EXCEPTION 'An agent and a limit between one and 500 are required' USING ERRCODE='22023';
    END IF;
    PERFORM set_config('nova.agent_conversation_read','on',true);
    RETURN QUERY
    WITH threads AS (
        SELECT t.thread_id,t.title,t.user_name,t.created_at,t.updated_at
        FROM nova_meta.config_assistant_threads t
        WHERE t.agent_id=conversation_agent
        ORDER BY t.updated_at DESC NULLS LAST,t.thread_id
        LIMIT row_limit
    ), messages AS (
        SELECT m.thread_id,m.seq,m.message_id,m.role,m.content,m.total_tokens,m.attachments,m.model_name,
               m.security_context,coalesce(m.steps,'[]'::jsonb) AS steps
        FROM nova_meta.config_assistant_messages m
        JOIN threads t ON t.thread_id=m.thread_id AND t.user_name=m.user_name
    ), steps AS (
        SELECT m.thread_id,m.message_id,s.value AS step
        FROM messages m
        CROSS JOIN LATERAL jsonb_array_elements(
            CASE WHEN jsonb_typeof(m.steps)='array' THEN m.steps ELSE '[]'::jsonb END) s
        WHERE m.role='assistant'
    ), answer_time AS (
        SELECT s.thread_id,s.message_id,
               max(coalesce((s.step->>'started_offset_ms')::bigint,0)
                   +coalesce((s.step->>'duration_ms')::bigint,0)) AS ms
        FROM steps s
        WHERE jsonb_typeof(s.step->'duration_ms')='number'
        GROUP BY s.thread_id,s.message_id
    )
    SELECT t.thread_id,t.title,t.user_name,t.created_at,t.updated_at,
        (SELECT m.security_context->>'active_role' FROM messages m
            WHERE m.thread_id=t.thread_id AND m.role='user' ORDER BY m.seq,m.message_id LIMIT 1),
        (SELECT count(*) FROM messages m WHERE m.thread_id=t.thread_id AND m.role='user'),
        (SELECT count(*) FROM messages m WHERE m.thread_id=t.thread_id),
        (SELECT count(*) FROM steps s WHERE s.thread_id=t.thread_id AND s.step->>'kind'='tool'),
        (SELECT coalesce(sum(m.total_tokens),0)::bigint FROM messages m WHERE m.thread_id=t.thread_id),
        (SELECT sum(a.ms)::bigint FROM answer_time a WHERE a.thread_id=t.thread_id),
        (SELECT coalesce(sum(CASE WHEN jsonb_typeof(m.attachments)='array'
                THEN jsonb_array_length(m.attachments) ELSE 0 END),0)::bigint
            FROM messages m WHERE m.thread_id=t.thread_id),
        CASE
            WHEN (SELECT m.role FROM messages m WHERE m.thread_id=t.thread_id
                  ORDER BY m.seq DESC,m.message_id DESC LIMIT 1)='user' THEN 'running'
            WHEN EXISTS (SELECT 1 FROM steps s WHERE s.thread_id=t.thread_id
                  AND s.step->>'kind'='guard' AND s.step->>'action'='blocked') THEN 'guard_refused'
            WHEN EXISTS (SELECT 1 FROM steps s WHERE s.thread_id=t.thread_id
                  AND s.step->>'kind' IN ('tool','provider') AND s.step->>'status'='failed') THEN 'step_failed'
            ELSE 'completed'
        END,
        coalesce((SELECT left(m.content,200) FROM messages m WHERE m.thread_id=t.thread_id
            AND m.role='user' ORDER BY m.seq,m.message_id LIMIT 1),''),
        (SELECT m.model_name FROM messages m WHERE m.thread_id=t.thread_id
            AND m.role='assistant' AND m.model_name IS NOT NULL ORDER BY m.seq DESC,m.message_id DESC LIMIT 1)
    FROM threads t
    ORDER BY t.updated_at DESC NULLS LAST,t.thread_id;
    PERFORM set_config('nova.agent_conversation_read','off',true);
END
$body$;
REVOKE ALL ON FUNCTION nova_meta.agent_conversation_list(varchar,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION nova_meta.agent_conversation_list(varchar,integer) TO nova_meta_web;

CREATE FUNCTION nova_meta.agent_conversation_messages(conversation varchar)
RETURNS TABLE(thread_id varchar, title varchar, user_name varchar, agent_id varchar,
              created_at timestamptz, updated_at timestamptz, message_id varchar, seq integer,
              role varchar, content text, model_name varchar, prompt_tokens integer,
              completion_tokens integer, total_tokens integer, steps jsonb, instructions text,
              message_created_at timestamptz, active_role text, attachments jsonb)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
#variable_conflict use_column
BEGIN
    IF session_user<>'nova_meta_web' OR NOT nova_meta.apb_actor_bound()
       OR current_setting('nova.principal_type',true) IS DISTINCT FROM 'USER' THEN
        RAISE EXCEPTION 'Agent conversations unavailable' USING ERRCODE='42501';
    END IF;
    PERFORM set_config('nova.agent_conversation_read','on',true);
    RETURN QUERY
    SELECT t.thread_id,t.title,t.user_name,t.agent_id,t.created_at,t.updated_at,
        m.message_id,m.seq,m.role,m.content,m.model_name,m.prompt_tokens,m.completion_tokens,
        m.total_tokens,m.steps,m.instructions,m.created_at,m.security_context->>'active_role',
        m.attachments
    FROM nova_meta.config_assistant_threads t
    LEFT JOIN nova_meta.config_assistant_messages m
        ON m.thread_id=t.thread_id AND m.user_name=t.user_name
    WHERE t.thread_id=conversation
    ORDER BY m.seq,m.message_id;
    PERFORM set_config('nova.agent_conversation_read','off',true);
END
$body$;
REVOKE ALL ON FUNCTION nova_meta.agent_conversation_messages(varchar) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION nova_meta.agent_conversation_messages(varchar) TO nova_meta_web;
