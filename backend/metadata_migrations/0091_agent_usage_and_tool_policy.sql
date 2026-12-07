-- Agent configuration figures and tool consent (LakeSpace frames 11d, 11e, 13).
--
-- config_ai_models gains three admin-set columns: a one-line description that
-- the agent model picker shows (11e), and input/output prices per million
-- tokens, so an agent's usage can show what its tokens cost (11d). They are
-- written through the existing administrator-only model policies.
--
-- agent_usage_detail(agent, days) returns one agent's usage over the last
-- 1–90 days for its owner or a security admin, nobody else: question and
-- people counts, ratings, average answer time, tokens and their cost, answered
-- and unanswered runs per day, questions per role and the questions asked most
-- often (the same wording, case and spacing ignored). It reads past the
-- personal run and message rows through its own owner policies, switched on
-- for that one agent inside the call, and returns no answer text and no person.
--
-- config_tool_policies and tool_usage_stats() are described where they are
-- created, below.

ALTER TABLE nova_meta.config_ai_models
    ADD COLUMN description varchar(256) CHECK (char_length(description)<=256),
    ADD COLUMN input_price_per_mtok numeric(12,4) CHECK (input_price_per_mtok>=0),
    ADD COLUMN output_price_per_mtok numeric(12,4) CHECK (output_price_per_mtok>=0);
GRANT INSERT (description, input_price_per_mtok, output_price_per_mtok),
    UPDATE (description, input_price_per_mtok, output_price_per_mtok)
    ON nova_meta.config_ai_models TO nova_meta_web;

-- The function reads one agent's row, runs and messages through these
-- owner-only policies, which match only while it has set
-- nova.agent_usage_detail to that agent for an actor-bound web session.
CREATE POLICY config_agents_usage_detail ON nova_meta.config_agents FOR SELECT
    TO nova_meta_owner USING (session_user='nova_meta_web'
        AND current_setting('nova.agent_usage_detail',true)=agent_id);
CREATE POLICY config_agent_runs_usage_detail ON nova_meta.config_agent_runs FOR SELECT
    TO nova_meta_owner USING (session_user='nova_meta_web'
        AND current_setting('nova.agent_usage_detail',true)=agent_id);
CREATE POLICY config_assistant_messages_usage_detail ON nova_meta.config_assistant_messages
    FOR SELECT TO nova_meta_owner USING (session_user='nova_meta_web'
        AND current_setting('nova.agent_usage_detail',true)=agent_id);

CREATE FUNCTION nova_meta.agent_usage_detail(requested_agent varchar, days integer)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
DECLARE
    now_at timestamptz := clock_timestamp();
    since timestamptz;
    prior timestamptz;
    owner varchar;
    result jsonb;
BEGIN
    IF session_user<>'nova_meta_web' OR NOT nova_meta.agent_actor_bound()
       OR current_setting('nova.principal_type',true) IS DISTINCT FROM 'USER' THEN
        RAISE EXCEPTION 'Agent usage unavailable' USING ERRCODE='42501';
    END IF;
    IF days IS NULL OR days<1 OR days>90 THEN
        RAISE EXCEPTION 'Usage window must be between one and 90 days' USING ERRCODE='22023';
    END IF;
    PERFORM set_config('nova.agent_usage_detail',requested_agent,true);
    SELECT a.owner_name INTO owner FROM nova_meta.config_agents a WHERE a.agent_id=requested_agent;
    IF owner IS NULL OR NOT (owner=current_setting('nova.principal',true)
                             OR nova_meta.apb_security_admin()) THEN
        PERFORM set_config('nova.agent_usage_detail','',true);
        RAISE EXCEPTION 'Agent usage unavailable' USING ERRCODE='42501';
    END IF;
    since := date_trunc('day', now_at) - make_interval(days => days-1);
    prior := since - make_interval(days => days);
    WITH runs AS (
        SELECT r.owner_name, r.role_name, r.status, r.started_at, r.updated_at
        FROM nova_meta.config_agent_runs r
        WHERE r.agent_id=requested_agent AND r.started_at>=prior
    ), msgs AS (
        SELECT m.thread_id, m.seq, m.role, m.content, m.created_at, m.feedback,
               m.model_name, m.prompt_tokens, m.completion_tokens, m.total_tokens
        FROM nova_meta.config_assistant_messages m
        WHERE m.agent_id=requested_agent AND m.created_at>=since
    ), asked AS (
        -- Each question with the rating of the answer that followed it.
        SELECT lower(regexp_replace(btrim(q.content),'\s+',' ','g')) AS question,
               btrim(q.content) AS wording, q.created_at,
               (SELECT a.feedback FROM msgs a WHERE a.thread_id=q.thread_id AND a.role='assistant'
                    AND a.seq>q.seq ORDER BY a.seq LIMIT 1) AS feedback
        FROM msgs q WHERE q.role='user' AND q.content IS NOT NULL AND btrim(q.content)<>''
    ), priced AS (
        SELECT m.*, (SELECT max(x.input_price_per_mtok) FROM nova_meta.config_ai_models x
                        WHERE x.name=m.model_name AND x.type='llm') AS in_price,
                    (SELECT max(x.output_price_per_mtok) FROM nova_meta.config_ai_models x
                        WHERE x.name=m.model_name AND x.type='llm') AS out_price
        FROM msgs m WHERE m.role='assistant'
    )
    SELECT jsonb_build_object(
        'days', days,
        'questions', (SELECT count(*) FROM runs WHERE started_at>=since),
        'questions_prior', (SELECT count(*) FROM runs WHERE started_at<since),
        'people', (SELECT count(DISTINCT owner_name) FROM runs WHERE started_at>=since),
        'rated', (SELECT count(*) FROM msgs WHERE role='assistant' AND feedback IN ('like','dislike')),
        'helpful', (SELECT count(*) FROM msgs WHERE role='assistant' AND feedback='like'),
        'avg_seconds', (SELECT avg(extract(epoch FROM updated_at-started_at)) FROM runs
                        WHERE started_at>=since AND status='completed'),
        'tokens', (SELECT coalesce(sum(total_tokens),0) FROM msgs WHERE role='assistant'),
        -- NULL when no answer's model has a price: the cost is unknown, not zero.
        'cost', (SELECT CASE WHEN count(in_price)+count(out_price)=0 THEN NULL ELSE
                    round(sum(coalesce(prompt_tokens,0)*coalesce(in_price,0)
                              +coalesce(completion_tokens,0)*coalesce(out_price,0))/1000000.0, 2) END
                 FROM priced),
        'per_day', (SELECT coalesce(jsonb_agg(jsonb_build_object('date', d::date,
                        'answered', (SELECT count(*) FROM runs WHERE started_at>=d
                                     AND started_at<d+interval '1 day' AND status='completed'),
                        'unanswered', (SELECT count(*) FROM runs WHERE started_at>=d
                                       AND started_at<d+interval '1 day'
                                       AND status IN ('failed','interrupted','cancelled')))
                        ORDER BY d),'[]')
                    FROM generate_series(since, date_trunc('day', now_at), interval '1 day') AS d),
        'by_role', (SELECT coalesce(jsonb_agg(jsonb_build_object('role', role_name, 'questions', n)
                        ORDER BY n DESC, role_name),'[]')
                    FROM (SELECT role_name, count(*) AS n FROM runs WHERE started_at>=since
                          GROUP BY role_name) g),
        'most_asked', (SELECT coalesce(jsonb_agg(jsonb_build_object('question', wording, 'times', n,
                           'rated', rated, 'helpful', helpful, 'last_asked', last_asked)
                           ORDER BY n DESC, last_asked DESC),'[]')
                       FROM (SELECT question, (array_agg(wording ORDER BY created_at DESC))[1] AS wording,
                                    count(*) AS n, max(created_at) AS last_asked,
                                    count(*) FILTER (WHERE feedback IN ('like','dislike')) AS rated,
                                    count(*) FILTER (WHERE feedback='like') AS helpful
                             FROM asked GROUP BY question
                             ORDER BY count(*) DESC, max(created_at) DESC LIMIT 10) g)
    ) INTO result;
    PERFORM set_config('nova.agent_usage_detail','',true);
    RETURN result;
END
$body$;
REVOKE ALL ON FUNCTION nova_meta.agent_usage_detail(varchar,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION nova_meta.agent_usage_detail(varchar,integer) TO nova_meta_web;

-- ── Tool consent policy (frames 11b, 13, 13a, 13c) ─────────────────────────
--
-- config_tool_policies holds one platform-wide policy per tool: whether
-- agents may call it at all, how its calls are approved (every time, once per
-- chat, or not asked), and which roles may approve a call (empty: the person
-- asking, whatever their role). Built-in tools are keyed 'builtin:<name>' and
-- MCP tools 'mcp:<tool_id>'. A tool without a row keeps today's behaviour:
-- allowed, read tools run without asking and other tools ask every time.
-- Everyone actor-bound reads the policies, because the consent gate reads them
-- during a run; only a security admin writes them, the row guard stamps who
-- did and when, and the web process audits each change. 'never' does not
-- skip approval for a write tool on a shared agent; the gate enforces that.
CREATE TABLE nova_meta.config_tool_policies (
    tool_key varchar(200) PRIMARY KEY
        CHECK (tool_key ~ '^(builtin:[a-z_][a-z0-9_]{0,63}|mcp:[A-Za-z0-9_-]{1,64})$'),
    allowed boolean NOT NULL DEFAULT true,
    ask_mode varchar(16) NOT NULL DEFAULT 'every_time'
        CHECK (ask_mode IN ('every_time','once_per_chat','never')),
    approver_roles jsonb NOT NULL DEFAULT '[]'::jsonb
        CHECK (jsonb_typeof(approver_roles)='array' AND jsonb_array_length(approver_roles)<=16),
    updated_by varchar(128) CHECK (octet_length(updated_by)<=128),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    provenance varchar(16) NOT NULL DEFAULT 'imported' CHECK (provenance IN ('runtime','imported'))
);
ALTER TABLE nova_meta.config_tool_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE nova_meta.config_tool_policies FORCE ROW LEVEL SECURITY;
CREATE POLICY config_tool_policies_owner ON nova_meta.config_tool_policies FOR ALL TO nova_meta_owner
    USING ((SELECT maintenance FROM nova_meta.deployment_state WHERE singleton))
    WITH CHECK ((SELECT maintenance FROM nova_meta.deployment_state WHERE singleton));
CREATE POLICY config_tool_policies_read ON nova_meta.config_tool_policies FOR SELECT
    TO nova_meta_web,nova_meta_agent,nova_meta_automation USING (nova_meta.agent_actor_bound());
CREATE POLICY config_tool_policies_insert ON nova_meta.config_tool_policies FOR INSERT
    TO nova_meta_web WITH CHECK (nova_meta.apb_security_admin());
CREATE POLICY config_tool_policies_update ON nova_meta.config_tool_policies FOR UPDATE
    TO nova_meta_web USING (nova_meta.apb_security_admin()) WITH CHECK (nova_meta.apb_security_admin());
CREATE POLICY config_tool_policies_delete ON nova_meta.config_tool_policies FOR DELETE
    TO nova_meta_web USING (nova_meta.apb_security_admin());
GRANT SELECT ON nova_meta.config_tool_policies TO nova_meta_web,nova_meta_agent,nova_meta_automation;
GRANT INSERT (tool_key,allowed,ask_mode,approver_roles),
    UPDATE (allowed,ask_mode,approver_roles) ON nova_meta.config_tool_policies TO nova_meta_web;
GRANT DELETE ON nova_meta.config_tool_policies TO nova_meta_web;

CREATE FUNCTION nova_meta.tool_policy_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
BEGIN
    IF session_user='nova_meta_migrator' THEN
        NEW.provenance:='imported';
        RETURN NEW;
    END IF;
    IF session_user<>'nova_meta_web' OR NOT nova_meta.agent_actor_bound()
       OR current_setting('nova.principal_type',true) IS DISTINCT FROM 'USER'
       OR NOT nova_meta.apb_security_admin() THEN
        RAISE EXCEPTION 'Only a security admin sets tool policies' USING ERRCODE='42501';
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(NEW.approver_roles) r
               WHERE jsonb_typeof(r)<>'string'
                  OR (r #>> '{}') !~ '^[A-Za-z_][A-Za-z0-9_]{0,127}$') THEN
        RAISE EXCEPTION 'Approver roles must be role names' USING ERRCODE='22023';
    END IF;
    NEW.updated_by:=current_setting('nova.principal',true);
    NEW.updated_at:=clock_timestamp();
    NEW.provenance:='runtime';
    RETURN NEW;
END
$body$;
REVOKE ALL ON FUNCTION nova_meta.tool_policy_guard() FROM PUBLIC;
CREATE TRIGGER config_tool_policies_write_guard
    BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON nova_meta.config_tool_policies
    FOR EACH STATEMENT EXECUTE FUNCTION nova_meta.agent_write_guard();
CREATE TRIGGER config_tool_policies_row_guard
    BEFORE INSERT OR UPDATE ON nova_meta.config_tool_policies
    FOR EACH ROW EXECUTE FUNCTION nova_meta.tool_policy_guard();

-- ── Tool use over the last 7 days (frames 13, 13a) ─────────────────────────
--
-- tool_usage_stats() returns, for a security admin only, each tool's calls
-- and failed calls over the last 7 days from the tool steps recorded on agent
-- answers, and how many agents have each tool selected. It returns counts by
-- tool name, never a question, an answer or a person, and reads past the
-- personal rows through owner policies switched on only inside the call.
CREATE POLICY config_assistant_messages_tool_stats ON nova_meta.config_assistant_messages
    FOR SELECT TO nova_meta_owner USING (session_user='nova_meta_web'
        AND current_setting('nova.tool_usage_stats',true)='on');
CREATE POLICY config_agents_tool_stats ON nova_meta.config_agents FOR SELECT
    TO nova_meta_owner USING (session_user='nova_meta_web'
        AND current_setting('nova.tool_usage_stats',true)='on');

CREATE FUNCTION nova_meta.tool_usage_stats() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
DECLARE result jsonb;
BEGIN
    IF session_user<>'nova_meta_web' OR NOT nova_meta.agent_actor_bound()
       OR current_setting('nova.principal_type',true) IS DISTINCT FROM 'USER'
       OR NOT nova_meta.apb_security_admin() THEN
        RAISE EXCEPTION 'Tool usage unavailable' USING ERRCODE='42501';
    END IF;
    PERFORM set_config('nova.tool_usage_stats','on',true);
    WITH steps AS (
        SELECT s->>'name' AS tool, s->>'status' AS status
        FROM nova_meta.config_assistant_messages m,
             jsonb_array_elements(CASE WHEN jsonb_typeof(m.steps)='array' THEN m.steps
                                       ELSE '[]'::jsonb END) s
        WHERE m.role='assistant' AND m.created_at>=clock_timestamp()-interval '7 days'
          AND s->>'kind'='tool' AND s->>'name' IS NOT NULL
    ), selected AS (
        SELECT t AS tool, count(DISTINCT a.agent_id) AS agents
        FROM nova_meta.config_agents a,
             jsonb_array_elements_text(CASE WHEN jsonb_typeof(a.default_tools)='array'
                                            THEN a.default_tools ELSE '[]'::jsonb END) t
        GROUP BY t
    )
    SELECT jsonb_build_object(
        'calls', (SELECT coalesce(jsonb_agg(jsonb_build_object('tool', tool, 'calls', n,
                     'errors', e) ORDER BY tool),'[]')
                  FROM (SELECT tool, count(*) AS n,
                               count(*) FILTER (WHERE status IN ('failed','error')) AS e
                        FROM steps GROUP BY tool) g),
        'agents', (SELECT coalesce(jsonb_agg(jsonb_build_object('tool', tool, 'agents', agents)
                      ORDER BY tool),'[]') FROM selected)
    ) INTO result;
    PERFORM set_config('nova.tool_usage_stats','',true);
    RETURN result;
END
$body$;
REVOKE ALL ON FUNCTION nova_meta.tool_usage_stats() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION nova_meta.tool_usage_stats() TO nova_meta_web;
