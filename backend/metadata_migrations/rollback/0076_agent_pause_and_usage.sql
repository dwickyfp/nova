-- Reverses 0076_agent_pause_and_usage.sql. Run only by the metadata migrator
-- (--revert 76), in maintenance, as the schema owner. Paused agents become
-- active again; no usage is stored, so none is lost. Transferred agents keep
-- their new owner; only the record of who gave them is dropped.
DROP FUNCTION nova_meta.agent_usage_figures(varchar[]);
DROP FUNCTION nova_meta.agent_transfer(varchar,varchar,varchar,varchar);
DROP FUNCTION nova_meta.agent_transfer_subject(varchar);
DO $transfer_policies$
DECLARE tbl text;
BEGIN
    FOREACH tbl IN ARRAY ARRAY['config_agents','config_agent_roles','config_agent_versions',
            'config_agent_release_manifests'] LOOP
        EXECUTE format('DROP POLICY %I ON nova_meta.%I', tbl||'_transfer_read', tbl);
        EXECUTE format('DROP POLICY %I ON nova_meta.%I', tbl||'_transfer_update', tbl);
    END LOOP;
END
$transfer_policies$;
-- The write guard as 0045 left it, and the definition guard as 0021 created it.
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

CREATE OR REPLACE FUNCTION nova_meta.agent_definition_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $body$
DECLARE pointer text[]; parts integer;
BEGIN
    IF current_user='nova_meta_owner' AND session_user='nova_meta_migrator' THEN
        IF TG_OP='INSERT' THEN NEW.provenance:='imported'; END IF;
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

DROP POLICY config_assistant_messages_usage_figures ON nova_meta.config_assistant_messages;
DROP POLICY config_agent_runs_usage_figures ON nova_meta.config_agent_runs;
REVOKE INSERT (paused), UPDATE (paused) ON nova_meta.config_agents FROM nova_meta_web;
ALTER TABLE nova_meta.config_agents DROP COLUMN transferred_at, DROP COLUMN transferred_from,
    DROP COLUMN paused;
