-- Agents can be paused, and the Agents page shows how each agent is used
-- (LakeSpace frame 10).
--
-- config_agents.paused: a paused agent stays configured but takes no new
-- questions; Studio leaves it out and the message route refuses it. Only the
-- owner changes it (the existing update policy and definition guard apply, so
-- every change also publishes a new configuration revision).
--
-- Transfer ownership (frame 10d): the owner, or a security admin, gives an
-- agent to another person. The web process checks first that the recipient's
-- roles already reach every source and tool of the agent, so a transfer never
-- widens access; agent_transfer then moves the agent, its role grants,
-- versions and release manifests in one statement set, from the revision that
-- was checked. transferred_from and transferred_at stay on the agent, so the
-- recipient's notification feed can tell them (it reads their own agents).
-- Threads, runs, memories, automations and quality history stay with the
-- people they belong to. The row audit trigger records the change.
--
-- agent_usage_figures(agent_ids) returns counts only, never a question, an
-- answer or a person, for the agents the caller may open: their own agents and
-- agents shared with the active role (agent_memory_agent_visible, 0031). Run
-- rows stay personal under their row policy; the figures are the one read
-- past it, the way an agent's owner sees how much the agent is used.
--   questions, questions_prior: runs started in the last 30 days and the 30 before
--   rated, helpful: answers rated in the last 30 days and those rated helpful
--   rated_prior, helpful_prior: the same for the 30 days before
--   p50_seconds, p50_seconds_prior: median completed answer time, last 7 days
--   and the 7 before
-- A last row with a NULL agent_id holds the same figures for all of them
-- together (a median across agents is not a median of medians).
ALTER TABLE nova_meta.config_agents ADD COLUMN paused boolean NOT NULL DEFAULT false;
GRANT INSERT (paused), UPDATE (paused) ON nova_meta.config_agents TO nova_meta_web;
ALTER TABLE nova_meta.config_agents
    ADD COLUMN transferred_from varchar(128) CHECK (octet_length(transferred_from)<=128),
    ADD COLUMN transferred_at timestamptz;

CREATE OR REPLACE FUNCTION nova_meta.agent_definition_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $body$
DECLARE pointer text[]; parts integer;
BEGIN
    IF current_user='nova_meta_owner' AND session_user='nova_meta_migrator' THEN
        IF TG_OP='INSERT' THEN NEW.provenance:='imported'; END IF;
        RETURN NEW;
    END IF;
    -- An ownership transfer (agent_transfer below) changes only who owns the
    -- agent, its grants, versions and release manifests, never what they say.
    -- The agent id is read through jsonb: this guard also runs on tables
    -- without that column (skills, tools), where NEW.agent_id cannot be named.
    IF TG_OP='UPDATE' AND current_user='nova_meta_owner' AND session_user='nova_meta_web'
       AND TG_TABLE_NAME IN ('config_agents','config_agent_roles','config_agent_versions',
                             'config_agent_release_manifests')
       AND current_setting('nova.agent_transfer',true) IS NOT DISTINCT FROM to_jsonb(NEW)->>'agent_id' THEN
        IF (to_jsonb(NEW) - ARRAY['owner_name','metadata_revision','updated_at','config_revision',
                                  'transferred_from','transferred_at'])
           IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['owner_name','metadata_revision','updated_at',
                                  'config_revision','transferred_from','transferred_at']) THEN
            RAISE EXCEPTION 'A transfer changes only the owner' USING ERRCODE='23514';
        END IF;
        RETURN NEW;
    END IF;
    IF TG_OP='UPDATE' AND NEW.provenance IS DISTINCT FROM OLD.provenance THEN
        RAISE EXCEPTION 'Provenance is fixed' USING ERRCODE='23514';
    END IF;
    -- One branch per table: a record field that a table lacks cannot appear
    -- in an expression evaluated for that table.
    IF TG_TABLE_NAME='config_agents' THEN
        IF btrim(NEW.name)='' OR coalesce(NEW.visibility,'private') NOT IN ('private','shared')
           OR coalesce(NEW.policy,'auto_read_only') NOT IN ('auto_read_only','ask_every_tool')
           OR coalesce(NEW.tool_not_accessible,'accept') NOT IN ('accept','reject')
           OR coalesce(NEW.harness_mode,'auto') NOT IN ('auto','fast','guided','strict')
           OR coalesce(NEW.budget_profile,'analyst') NOT IN ('fast','analyst','deep')
           OR coalesce(NEW.budget_seconds,1)<=0 OR coalesce(NEW.budget_tokens,1)<=0 THEN
            RAISE EXCEPTION 'Invalid agent' USING ERRCODE='23514';
        END IF;
        IF TG_OP='INSERT' THEN
            NEW.provenance:='runtime'; NEW.metadata_revision:=1;
            NEW.created_at:=clock_timestamp(); NEW.updated_at:=NEW.created_at;
        ELSIF ROW(NEW.agent_id,NEW.owner_name,NEW.created_at)
                IS DISTINCT FROM ROW(OLD.agent_id,OLD.owner_name,OLD.created_at)
              OR NEW.metadata_revision<>OLD.metadata_revision+1
              OR NEW.config_revision IS NULL
              OR NEW.config_revision IS NOT DISTINCT FROM OLD.config_revision THEN
            -- Every saved change publishes a new configuration revision.
            RAISE EXCEPTION 'Invalid agent change' USING ERRCODE='23514';
        ELSE
            NEW.updated_at:=clock_timestamp();
        END IF;
    ELSIF TG_TABLE_NAME='config_agent_roles' THEN
        IF NEW.grant_type NOT IN ('USAGE','OWNERSHIP') OR btrim(NEW.role_name)=''
           OR NEW.role_name='ACCOUNTADMIN' THEN
            RAISE EXCEPTION 'Invalid agent role' USING ERRCODE='23514';
        END IF;
        IF NOT EXISTS (SELECT 1 FROM nova_meta.config_agents a WHERE a.agent_id=NEW.agent_id
                AND a.owner_name=NEW.owner_name) THEN
            RAISE EXCEPTION 'Only the agent owner grants access' USING ERRCODE='42501';
        END IF;
        IF TG_OP='INSERT' THEN
            NEW.provenance:='runtime'; NEW.metadata_revision:=1;
            NEW.verified_fingerprint:=NULL; NEW.verified_at:=NULL;
            NEW.created_at:=clock_timestamp(); NEW.updated_at:=NEW.created_at;
        ELSIF ROW(NEW.agent_id,NEW.role_name,NEW.owner_name,NEW.created_at)
                IS DISTINCT FROM ROW(OLD.agent_id,OLD.role_name,OLD.owner_name,OLD.created_at)
              OR NEW.metadata_revision<>OLD.metadata_revision+1 THEN
            RAISE EXCEPTION 'Invalid agent role change' USING ERRCODE='23514';
        ELSE
            IF NEW.verified_fingerprint IS DISTINCT FROM OLD.verified_fingerprint THEN
                NEW.verified_at:=CASE WHEN NEW.verified_fingerprint IS NULL THEN NULL
                                      ELSE clock_timestamp() END;
            ELSE
                NEW.verified_at:=OLD.verified_at;
            END IF;
            NEW.updated_at:=clock_timestamp();
        END IF;
    ELSIF TG_TABLE_NAME='config_agent_skills' THEN
        IF btrim(NEW.name)='' OR coalesce(NEW.scope,'user') NOT IN ('user','global') THEN
            RAISE EXCEPTION 'Invalid skill' USING ERRCODE='23514';
        END IF;
        -- A long body is published only as a pointer to a complete part set.
        IF NEW.body LIKE 'nova-skill-body:v1:%' THEN
            pointer:=regexp_match(NEW.body,'^nova-skill-body:v1:([^:]{1,64}):([1-9][0-9]{0,3})$');
            IF pointer IS NULL THEN
                RAISE EXCEPTION 'Invalid skill body pointer' USING ERRCODE='23514';
            END IF;
            SELECT count(*) INTO parts FROM nova_meta.config_skill_body_chunks c
                WHERE c.skill_id=NEW.skill_id AND c.owner_name=NEW.owner_name
                  AND c.revision=pointer[1] AND c.part_index<pointer[2]::integer;
            IF parts<>pointer[2]::integer THEN
                RAISE EXCEPTION 'The skill body is incomplete' USING ERRCODE='23514';
            END IF;
        END IF;
        IF TG_OP='INSERT' THEN
            NEW.provenance:='runtime'; NEW.metadata_revision:=1;
            NEW.created_at:=clock_timestamp(); NEW.updated_at:=NEW.created_at;
        ELSIF ROW(NEW.skill_id,NEW.owner_name,NEW.created_at)
                IS DISTINCT FROM ROW(OLD.skill_id,OLD.owner_name,OLD.created_at)
              OR NEW.metadata_revision<>OLD.metadata_revision+1 THEN
            RAISE EXCEPTION 'Invalid skill change' USING ERRCODE='23514';
        ELSE
            NEW.updated_at:=clock_timestamp();
        END IF;
    ELSIF TG_TABLE_NAME='config_skill_body_chunks' THEN
        NEW.provenance:='runtime';
    ELSIF TG_TABLE_NAME='config_mcp_servers' THEN
        -- Registrations are inert configuration; a credential never belongs in
        -- the endpoint (userinfo) of a stored registration.
        IF btrim(NEW.name)='' OR NEW.transport NOT IN ('http','sse','stdio')
           OR (NEW.transport='stdio' AND coalesce(btrim(NEW.command),'')='')
           OR (NEW.transport<>'stdio' AND coalesce(NEW.endpoint,'') !~ '^https?://[^/@?#]+(/[^@]*)?$')
           OR (NEW.args IS NOT NULL AND jsonb_typeof(NEW.args)<>'array') THEN
            RAISE EXCEPTION 'Invalid MCP server' USING ERRCODE='23514';
        END IF;
        IF TG_OP='INSERT' THEN
            NEW.provenance:='runtime'; NEW.metadata_revision:=1; NEW.last_status:=NULL;
            NEW.created_at:=clock_timestamp(); NEW.updated_at:=NEW.created_at;
        ELSIF ROW(NEW.server_id,NEW.owner_name,NEW.created_at)
                IS DISTINCT FROM ROW(OLD.server_id,OLD.owner_name,OLD.created_at) THEN
            RAISE EXCEPTION 'Invalid MCP server change' USING ERRCODE='23514';
        ELSIF NEW.metadata_revision IS DISTINCT FROM OLD.metadata_revision THEN
            IF NEW.metadata_revision<>OLD.metadata_revision+1 THEN
                RAISE EXCEPTION 'Invalid MCP server revision' USING ERRCODE='23514';
            END IF;
            NEW.updated_at:=clock_timestamp();
        ELSIF ROW(NEW.name,NEW.description,NEW.transport,NEW.endpoint,NEW.command,NEW.args,NEW.is_active)
              IS DISTINCT FROM ROW(OLD.name,OLD.description,OLD.transport,OLD.endpoint,OLD.command,
                  OLD.args,OLD.is_active) THEN
            RAISE EXCEPTION 'An MCP server change needs a new revision' USING ERRCODE='23514';
        END IF;
    ELSIF TG_TABLE_NAME='config_tools' THEN
        IF btrim(NEW.name)='' OR (NEW.source<>'builtin' AND NEW.source<>'user'
                AND NEW.source !~ '^mcp:[^:]{1,64}$')
           OR (NEW.input_schema IS NOT NULL AND jsonb_typeof(NEW.input_schema)<>'object') THEN
            RAISE EXCEPTION 'Invalid tool' USING ERRCODE='23514';
        END IF;
        IF TG_OP='INSERT' THEN
            NEW.provenance:='runtime'; NEW.metadata_revision:=1;
            NEW.created_at:=clock_timestamp(); NEW.updated_at:=NEW.created_at;
        ELSIF ROW(NEW.tool_id,NEW.owner_name,NEW.name,NEW.source,NEW.created_at)
                IS DISTINCT FROM ROW(OLD.tool_id,OLD.owner_name,OLD.name,OLD.source,OLD.created_at)
              OR NEW.metadata_revision<>OLD.metadata_revision+1 THEN
            RAISE EXCEPTION 'Invalid tool change' USING ERRCODE='23514';
        ELSE
            NEW.updated_at:=clock_timestamp();
        END IF;
    ELSIF TG_TABLE_NAME='config_custom_tools' THEN
        IF btrim(NEW.name)='' OR NEW.kind NOT IN ('function','procedure')
           OR (NEW.definition IS NOT NULL AND jsonb_typeof(NEW.definition)<>'object') THEN
            RAISE EXCEPTION 'Invalid custom tool' USING ERRCODE='23514';
        END IF;
        IF TG_OP='INSERT' THEN
            NEW.provenance:='runtime'; NEW.metadata_revision:=1;
            NEW.created_at:=clock_timestamp(); NEW.updated_at:=NEW.created_at;
        ELSIF ROW(NEW.tool_id,NEW.owner_name,NEW.created_at)
                IS DISTINCT FROM ROW(OLD.tool_id,OLD.owner_name,OLD.created_at)
              OR NEW.metadata_revision<>OLD.metadata_revision+1 THEN
            RAISE EXCEPTION 'Invalid custom tool change' USING ERRCODE='23514';
        ELSE
            NEW.updated_at:=clock_timestamp();
        END IF;
    ELSIF TG_TABLE_NAME='config_agent_versions' THEN
        IF btrim(NEW.label)='' OR json_typeof(NEW.configuration::json)<>'object' THEN
            RAISE EXCEPTION 'Invalid agent version' USING ERRCODE='23514';
        END IF;
        NEW.provenance:='runtime'; NEW.created_at:=clock_timestamp();
    ELSIF TG_TABLE_NAME='config_agent_release_manifests' THEN
        IF json_typeof(NEW.payload::json)<>'object' THEN
            RAISE EXCEPTION 'Invalid release manifest' USING ERRCODE='23514';
        END IF;
        IF NOT EXISTS (SELECT 1 FROM nova_meta.config_agent_versions v
                WHERE v.version_id=NEW.version_id AND v.agent_id=NEW.agent_id
                  AND v.owner_name=NEW.owner_name) THEN
            RAISE EXCEPTION 'A release manifest needs its saved configuration' USING ERRCODE='23514';
        END IF;
        NEW.provenance:='runtime'; NEW.created_at:=clock_timestamp();
    ELSIF TG_TABLE_NAME='config_studio_shares' THEN
        IF NEW.object_type NOT IN ('thread','dashboard','decision')
           OR NEW.target_type NOT IN ('user','role') OR btrim(NEW.target_name)=''
           OR (NEW.target_type='user' AND NEW.target_name=NEW.owner_name) THEN
            RAISE EXCEPTION 'Invalid share' USING ERRCODE='23514';
        END IF;
        NEW.provenance:='runtime'; NEW.created_at:=clock_timestamp();
    END IF;
    RETURN NEW;
END
$body$;

CREATE OR REPLACE FUNCTION nova_meta.agent_write_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $body$
BEGIN
    IF current_user='nova_meta_owner' AND session_user='nova_meta_migrator' THEN
        PERFORM pg_advisory_xact_lock(5642823696587772993);
        IF NOT coalesce((SELECT maintenance FROM nova_meta.deployment_state WHERE singleton),false)
        THEN RAISE EXCEPTION 'Agent import requires maintenance' USING ERRCODE='55000'; END IF;
    ELSIF (current_user IN ('nova_meta_web','nova_meta_agent','nova_meta_automation','nova_meta_task')
            AND TG_OP IN ('INSERT','UPDATE','DELETE'))
        OR (current_user='nova_meta_owner' AND session_user='nova_meta_web'
            AND TG_TABLE_NAME='config_agent_memories' AND TG_OP='DELETE'
            AND nova_meta.agent_actor_bound())
        -- agent_transfer (0076) moves one named agent's definition rows.
        OR (current_user='nova_meta_owner' AND session_user='nova_meta_web' AND TG_OP='UPDATE'
            AND TG_TABLE_NAME IN ('config_agents','config_agent_roles','config_agent_versions',
                                  'config_agent_release_manifests')
            AND coalesce(current_setting('nova.agent_transfer',true),'')<>''
            AND nova_meta.agent_actor_bound()) THEN
        PERFORM pg_advisory_xact_lock_shared(5642823696587772993);
        IF coalesce((SELECT maintenance FROM nova_meta.deployment_state WHERE singleton),true)
        THEN RAISE EXCEPTION 'Metadata writes require an active epoch' USING ERRCODE='25006'; END IF;
    ELSE
        RAISE EXCEPTION 'Agent metadata mutation is not authorized' USING ERRCODE='42501';
    END IF;
    RETURN NULL;
END
$body$;

-- The transfer reads and moves rows past the owner-only policies through
-- these, only while agent_transfer has named the agent for this transaction.
DO $transfer_policies$
DECLARE tbl text;
BEGIN
    FOREACH tbl IN ARRAY ARRAY['config_agents','config_agent_roles','config_agent_versions',
            'config_agent_release_manifests'] LOOP
        EXECUTE format('CREATE POLICY %I ON nova_meta.%I FOR SELECT TO nova_meta_owner USING '
            '(session_user=''nova_meta_web'' AND current_setting(''nova.agent_transfer'',true)=agent_id)',
            tbl||'_transfer_read', tbl);
        EXECUTE format('CREATE POLICY %I ON nova_meta.%I FOR UPDATE TO nova_meta_owner USING '
            '(session_user=''nova_meta_web'' AND current_setting(''nova.agent_transfer'',true)=agent_id) '
            'WITH CHECK (current_setting(''nova.agent_transfer'',true)=agent_id)',
            tbl||'_transfer_update', tbl);
    END LOOP;
END
$transfer_policies$;

-- The agent as stored, for the owner or a security admin to check a transfer.
CREATE FUNCTION nova_meta.agent_transfer_subject(requested_agent varchar) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
DECLARE subject jsonb;
BEGIN
    IF session_user<>'nova_meta_web' OR NOT nova_meta.agent_actor_bound()
       OR current_setting('nova.principal_type',true) IS DISTINCT FROM 'USER' THEN
        RAISE EXCEPTION 'Agent transfer unavailable' USING ERRCODE='42501';
    END IF;
    PERFORM set_config('nova.agent_transfer',requested_agent,true);
    SELECT to_jsonb(a) INTO subject FROM nova_meta.config_agents a WHERE a.agent_id=requested_agent
        AND (a.owner_name=current_setting('nova.principal',true) OR nova_meta.apb_security_admin());
    PERFORM set_config('nova.agent_transfer','',true);
    RETURN subject;
END
$body$;
REVOKE ALL ON FUNCTION nova_meta.agent_transfer_subject(varchar) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION nova_meta.agent_transfer_subject(varchar) TO nova_meta_web;

-- Moves the agent to the recipient when it is still at the checked revision.
-- Returns the new configuration revision; a changed or unknown agent refuses.
CREATE FUNCTION nova_meta.agent_transfer(requested_agent varchar, recipient varchar,
                                         expected_revision varchar, next_revision varchar)
RETURNS varchar
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
DECLARE prior varchar;
BEGIN
    IF session_user<>'nova_meta_web' OR NOT nova_meta.agent_actor_bound()
       OR current_setting('nova.principal_type',true) IS DISTINCT FROM 'USER' THEN
        RAISE EXCEPTION 'Agent transfer unavailable' USING ERRCODE='42501';
    END IF;
    IF btrim(coalesce(recipient,''))='' OR octet_length(recipient)>128
       OR btrim(coalesce(next_revision,''))='' THEN
        RAISE EXCEPTION 'Name the person who receives the agent' USING ERRCODE='22023';
    END IF;
    PERFORM set_config('nova.agent_transfer',requested_agent,true);
    SELECT a.owner_name INTO prior FROM nova_meta.config_agents a WHERE a.agent_id=requested_agent
        AND (a.owner_name=current_setting('nova.principal',true) OR nova_meta.apb_security_admin())
        FOR UPDATE;
    IF prior IS NULL THEN
        RAISE EXCEPTION 'Only the owner or a security admin can transfer this agent'
            USING ERRCODE='42501';
    END IF;
    IF prior=recipient THEN
        RAISE EXCEPTION 'That person already owns the agent' USING ERRCODE='22023';
    END IF;
    UPDATE nova_meta.config_agents SET owner_name=recipient, transferred_from=prior,
        transferred_at=clock_timestamp(), metadata_revision=metadata_revision+1,
        config_revision=next_revision, updated_at=clock_timestamp()
        WHERE agent_id=requested_agent AND config_revision IS NOT DISTINCT FROM expected_revision;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'The agent changed. Check the transfer again.' USING ERRCODE='40001';
    END IF;
    UPDATE nova_meta.config_agent_roles SET owner_name=recipient,
        metadata_revision=metadata_revision+1 WHERE agent_id=requested_agent;
    UPDATE nova_meta.config_agent_versions SET owner_name=recipient WHERE agent_id=requested_agent;
    UPDATE nova_meta.config_agent_release_manifests SET owner_name=recipient
        WHERE agent_id=requested_agent;
    PERFORM set_config('nova.agent_transfer','',true);
    RETURN next_revision;
END
$body$;
REVOKE ALL ON FUNCTION nova_meta.agent_transfer(varchar,varchar,varchar,varchar) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION nova_meta.agent_transfer(varchar,varchar,varchar,varchar) TO nova_meta_web;

-- The function reads past the personal row policies through these two
-- owner-only policies. They match only while the function itself has turned
-- nova.agent_usage_read on for an actor-bound web session, and only rows of
-- agents that actor may open; no workload login runs as the schema owner.
CREATE POLICY config_agent_runs_usage_figures ON nova_meta.config_agent_runs FOR SELECT
    TO nova_meta_owner USING (session_user='nova_meta_web'
        AND current_setting('nova.agent_usage_read',true)='on'
        AND nova_meta.agent_memory_agent_visible(agent_id));
CREATE POLICY config_assistant_messages_usage_figures ON nova_meta.config_assistant_messages
    FOR SELECT TO nova_meta_owner USING (session_user='nova_meta_web'
        AND current_setting('nova.agent_usage_read',true)='on'
        AND nova_meta.agent_memory_agent_visible(agent_id));

CREATE FUNCTION nova_meta.agent_usage_figures(agent_ids varchar[])
RETURNS TABLE(agent_id varchar, questions bigint, questions_prior bigint, rated bigint,
              helpful bigint, rated_prior bigint, helpful_prior bigint,
              p50_seconds double precision, p50_seconds_prior double precision)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
#variable_conflict use_column
DECLARE visible varchar[]; now_at timestamptz := clock_timestamp();
BEGIN
    IF session_user<>'nova_meta_web' OR NOT nova_meta.agent_actor_bound() THEN
        RAISE EXCEPTION 'Agent usage unavailable' USING ERRCODE='42501';
    END IF;
    IF cardinality(agent_ids)>500 THEN
        RAISE EXCEPTION 'Too many agents' USING ERRCODE='22023';
    END IF;
    PERFORM set_config('nova.agent_usage_read','on',true);
    SELECT coalesce(array_agg(DISTINCT a),'{}') INTO visible FROM unnest(agent_ids) a
        WHERE nova_meta.agent_memory_agent_visible(a);
    RETURN QUERY
    SELECT v.id,
        (SELECT count(*) FROM nova_meta.config_agent_runs r WHERE r.agent_id=ANY(v.ids)
            AND r.started_at>=now_at-interval '30 days'),
        (SELECT count(*) FROM nova_meta.config_agent_runs r WHERE r.agent_id=ANY(v.ids)
            AND r.started_at>=now_at-interval '60 days' AND r.started_at<now_at-interval '30 days'),
        (SELECT count(*) FROM nova_meta.config_assistant_messages m WHERE m.agent_id=ANY(v.ids)
            AND m.feedback IN ('like','dislike') AND m.created_at>=now_at-interval '30 days'),
        (SELECT count(*) FROM nova_meta.config_assistant_messages m WHERE m.agent_id=ANY(v.ids)
            AND m.feedback='like' AND m.created_at>=now_at-interval '30 days'),
        (SELECT count(*) FROM nova_meta.config_assistant_messages m WHERE m.agent_id=ANY(v.ids)
            AND m.feedback IN ('like','dislike') AND m.created_at>=now_at-interval '60 days'
            AND m.created_at<now_at-interval '30 days'),
        (SELECT count(*) FROM nova_meta.config_assistant_messages m WHERE m.agent_id=ANY(v.ids)
            AND m.feedback='like' AND m.created_at>=now_at-interval '60 days'
            AND m.created_at<now_at-interval '30 days'),
        (SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM r.updated_at-r.started_at))
            FROM nova_meta.config_agent_runs r WHERE r.agent_id=ANY(v.ids) AND r.status='completed'
            AND r.started_at>=now_at-interval '7 days'),
        (SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM r.updated_at-r.started_at))
            FROM nova_meta.config_agent_runs r WHERE r.agent_id=ANY(v.ids) AND r.status='completed'
            AND r.started_at>=now_at-interval '14 days' AND r.started_at<now_at-interval '7 days')
    -- One row per agent, then one with no agent id for all of them together.
    FROM (SELECT one AS id, ARRAY[one] AS ids FROM unnest(visible) AS one
          UNION ALL SELECT NULL, visible) AS v;
    PERFORM set_config('nova.agent_usage_read','off',true);
END
$body$;
REVOKE ALL ON FUNCTION nova_meta.agent_usage_figures(varchar[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION nova_meta.agent_usage_figures(varchar[]) TO nova_meta_web;
