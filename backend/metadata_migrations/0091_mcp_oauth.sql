-- Per-person OAuth sign-in for MCP servers (LakeSpace frame 13b, "Sign in").
--
-- An administrator chooses how a server is signed in to: no sign-in, one
-- shared token (the encrypted auth headers from 0062) or OAuth, where each
-- person signs in and a tool call acts as the person who approved it.
--
-- config_mcp_servers
--   auth_mode            'none', 'token' or 'oauth'. Existing rows keep their
--                        meaning: 'token' with or without saved headers.
--   oauth_config         Non-secret OAuth metadata: issuer, authorization and
--                        token endpoints, client id, scopes and whether the
--                        client was registered dynamically (RFC 7591).
--   oauth_client_secret  Fernet ciphertext ('enc:') of a confidential client's
--                        secret, written like auth_headers and never returned.
--
-- config_mcp_oauth_pending holds one sign-in between its start and its
-- callback: the random state, the PKCE verifier (encrypted) and the nonce.
-- It belongs to the person who started it, lives ten minutes and is used once.
--
-- config_mcp_oauth_tokens holds each person's tokens for a server, encrypted
-- with the same key as other stored secrets. Only that person reads, writes
-- or deletes their row; an agent run under that person reads and refreshes it.
-- Signing out deletes the person's rows; removing a user deletes theirs
-- through mcp_oauth_forget_user, called by the administrator who removes them.
-- Tokens never leave the server: the API returns whether a person is signed
-- in and until when, never a token.

ALTER TABLE nova_meta.config_mcp_servers
    ADD COLUMN auth_mode varchar(8) NOT NULL DEFAULT 'token'
        CHECK (auth_mode IN ('none','token','oauth')),
    ADD COLUMN oauth_config jsonb
        CHECK (oauth_config IS NULL OR (jsonb_typeof(oauth_config)='object'
            AND octet_length(oauth_config::text)<=8192)),
    ADD COLUMN oauth_client_secret text
        CHECK (oauth_client_secret IS NULL OR (oauth_client_secret LIKE 'enc:%'
            AND octet_length(oauth_client_secret)<=8192));
GRANT INSERT (auth_mode,oauth_config,oauth_client_secret),
    UPDATE (auth_mode,oauth_config,oauth_client_secret)
    ON nova_meta.config_mcp_servers TO nova_meta_web;

CREATE TABLE nova_meta.config_mcp_oauth_pending (
    state varchar(128) PRIMARY KEY CHECK (state ~ '^[A-Za-z0-9_-]{32,128}$'),
    server_id varchar(64) NOT NULL CHECK (octet_length(server_id)<=64),
    user_name varchar(128) NOT NULL CHECK (octet_length(user_name)<=128),
    code_verifier text NOT NULL CHECK (code_verifier LIKE 'enc:%' AND octet_length(code_verifier)<=4096),
    nonce varchar(128) NOT NULL CHECK (nonce ~ '^[A-Za-z0-9_-]{16,128}$'),
    redirect_uri varchar(1024) NOT NULL CHECK (octet_length(redirect_uri)<=1024),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '10 minutes',
    provenance varchar(16) NOT NULL DEFAULT 'runtime' CHECK (provenance IN ('runtime','imported'))
);
CREATE INDEX config_mcp_oauth_pending_user ON nova_meta.config_mcp_oauth_pending (user_name);

CREATE TABLE nova_meta.config_mcp_oauth_tokens (
    server_id varchar(64) NOT NULL CHECK (octet_length(server_id)<=64),
    user_name varchar(128) NOT NULL CHECK (octet_length(user_name)<=128),
    access_token text NOT NULL CHECK (access_token LIKE 'enc:%' AND octet_length(access_token)<=32768),
    refresh_token text CHECK (refresh_token IS NULL OR (refresh_token LIKE 'enc:%'
        AND octet_length(refresh_token)<=32768)),
    expires_at timestamptz,
    scope varchar(1024) CHECK (octet_length(scope)<=1024),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    provenance varchar(16) NOT NULL DEFAULT 'runtime' CHECK (provenance IN ('runtime','imported')),
    PRIMARY KEY (server_id,user_name)
);
CREATE INDEX config_mcp_oauth_tokens_user ON nova_meta.config_mcp_oauth_tokens (user_name);

-- The agent write guard (0021, 0087), plus one branch: mcp_oauth_forget_user
-- deletes a removed person's rows as the owner, inside the web process.
CREATE FUNCTION nova_meta.mcp_oauth_write_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $body$
BEGIN
    IF current_user='nova_meta_owner' AND session_user='nova_meta_migrator' THEN
        PERFORM pg_advisory_xact_lock(5642823696587772993);
        IF NOT coalesce((SELECT maintenance FROM nova_meta.deployment_state WHERE singleton),false)
        THEN RAISE EXCEPTION 'Agent import requires maintenance' USING ERRCODE='55000'; END IF;
    ELSIF (current_user IN ('nova_meta_web','nova_meta_agent','nova_meta_automation')
            AND TG_OP IN ('INSERT','UPDATE','DELETE'))
        OR (current_user='nova_meta_owner' AND session_user='nova_meta_web' AND TG_OP='DELETE'
            AND coalesce(current_setting('nova.mcp_oauth_forget',true),'')<>''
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
REVOKE ALL ON FUNCTION nova_meta.mcp_oauth_write_guard() FROM PUBLIC;

DO $own$
DECLARE tbl text;
BEGIN
    FOREACH tbl IN ARRAY ARRAY['config_mcp_oauth_pending','config_mcp_oauth_tokens'] LOOP
        EXECUTE format('ALTER TABLE nova_meta.%I ENABLE ROW LEVEL SECURITY', tbl);
        EXECUTE format('ALTER TABLE nova_meta.%I FORCE ROW LEVEL SECURITY', tbl);
        EXECUTE format('CREATE POLICY %I ON nova_meta.%I FOR ALL TO nova_meta_owner '
            'USING ((SELECT maintenance FROM nova_meta.deployment_state WHERE singleton)) '
            'WITH CHECK ((SELECT maintenance FROM nova_meta.deployment_state WHERE singleton))',
            tbl||'_owner', tbl);
        EXECUTE format('CREATE TRIGGER %I BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE '
            'ON nova_meta.%I FOR EACH STATEMENT EXECUTE FUNCTION nova_meta.mcp_oauth_write_guard()',
            tbl||'_write_guard', tbl);
    END LOOP;
END
$own$;

-- A sign-in in progress is the web process's, for the person who started it.
CREATE POLICY config_mcp_oauth_pending_self ON nova_meta.config_mcp_oauth_pending FOR ALL
    TO nova_meta_web
    USING (nova_meta.agent_is_principal(user_name))
    WITH CHECK (nova_meta.agent_is_principal(user_name));
GRANT SELECT, DELETE ON nova_meta.config_mcp_oauth_pending TO nova_meta_web;
GRANT INSERT (state,server_id,user_name,code_verifier,nonce,redirect_uri)
    ON nova_meta.config_mcp_oauth_pending TO nova_meta_web;

-- A person's tokens are theirs alone: read and refreshed by runs under them,
-- written and deleted by them in the web process.
CREATE POLICY config_mcp_oauth_tokens_read ON nova_meta.config_mcp_oauth_tokens FOR SELECT
    TO nova_meta_web,nova_meta_agent,nova_meta_automation
    USING (nova_meta.agent_is_principal(user_name));
CREATE POLICY config_mcp_oauth_tokens_insert ON nova_meta.config_mcp_oauth_tokens FOR INSERT
    TO nova_meta_web WITH CHECK (nova_meta.agent_is_principal(user_name));
CREATE POLICY config_mcp_oauth_tokens_update ON nova_meta.config_mcp_oauth_tokens FOR UPDATE
    TO nova_meta_web,nova_meta_agent,nova_meta_automation
    USING (nova_meta.agent_is_principal(user_name))
    WITH CHECK (nova_meta.agent_is_principal(user_name));
CREATE POLICY config_mcp_oauth_tokens_delete ON nova_meta.config_mcp_oauth_tokens FOR DELETE
    TO nova_meta_web USING (nova_meta.agent_is_principal(user_name));
GRANT SELECT ON nova_meta.config_mcp_oauth_tokens TO nova_meta_web,nova_meta_agent,nova_meta_automation;
GRANT INSERT (server_id,user_name,access_token,refresh_token,expires_at,scope)
    ON nova_meta.config_mcp_oauth_tokens TO nova_meta_web;
GRANT UPDATE (access_token,refresh_token,expires_at,scope,updated_at)
    ON nova_meta.config_mcp_oauth_tokens TO nova_meta_web,nova_meta_agent,nova_meta_automation;
GRANT DELETE ON nova_meta.config_mcp_oauth_tokens TO nova_meta_web;

-- Removing a user removes their tokens and sign-ins in progress. Only the
-- people who may remove users (an active ACCOUNTADMIN, SECURITYADMIN,
-- user_admin or security_admin, in the web process) may call it. It deletes,
-- never returns, the rows, and says how many token rows it removed.
CREATE POLICY config_mcp_oauth_tokens_forget ON nova_meta.config_mcp_oauth_tokens FOR ALL
    TO nova_meta_owner USING (session_user='nova_meta_web'
        AND current_setting('nova.mcp_oauth_forget',true)=user_name);
CREATE POLICY config_mcp_oauth_pending_forget ON nova_meta.config_mcp_oauth_pending FOR ALL
    TO nova_meta_owner USING (session_user='nova_meta_web'
        AND current_setting('nova.mcp_oauth_forget',true)=user_name);
CREATE FUNCTION nova_meta.mcp_oauth_forget_user(forgotten varchar) RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
DECLARE removed integer;
BEGIN
    IF session_user<>'nova_meta_web' OR NOT nova_meta.agent_actor_bound()
       OR current_setting('nova.principal_type',true) IS DISTINCT FROM 'USER'
       OR current_setting('nova.active_role',true) NOT IN
            ('ACCOUNTADMIN','SECURITYADMIN','user_admin','security_admin')
       OR coalesce(forgotten,'')='' THEN
        RAISE EXCEPTION 'Only a user administrator removes a person''s sign-ins'
            USING ERRCODE='42501';
    END IF;
    PERFORM set_config('nova.mcp_oauth_forget',forgotten,true);
    DELETE FROM nova_meta.config_mcp_oauth_tokens t WHERE t.user_name=forgotten;
    GET DIAGNOSTICS removed = ROW_COUNT;
    DELETE FROM nova_meta.config_mcp_oauth_pending p WHERE p.user_name=forgotten;
    PERFORM set_config('nova.mcp_oauth_forget','',true);
    RETURN removed;
END
$body$;
REVOKE ALL ON FUNCTION nova_meta.mcp_oauth_forget_user(varchar) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION nova_meta.mcp_oauth_forget_user(varchar) TO nova_meta_web;
