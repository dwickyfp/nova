-- Reverses 0077_workspace_people_and_editors.sql. Run only by the metadata
-- migrator (--revert 77), in maintenance, as the schema owner. User shares
-- cannot be represented by the previous schema, so they are removed; their
-- grant and removal history stays in nova_meta.audit_log. Version editors are
-- dropped with their columns. The 0013, 0014 and 0002 function bodies return.
-- The workspace event feed and the member-name function are dropped.
DROP TRIGGER workspace_entry_event ON nova_meta.config_workspace_entries;
DROP TRIGGER workspace_share_event ON nova_meta.config_workspace_shares;
DROP FUNCTION nova_meta.record_workspace_event();
DROP POLICY workspace_version_owner_read ON nova_meta.config_workspace_file_versions;
DROP TABLE nova_meta.config_workspace_events;
DROP FUNCTION nova_meta.workspace_member_names(text);
DROP POLICY preference_member_name_read ON nova_meta.config_user_preferences;
DELETE FROM nova_meta.config_workspace_shares WHERE principal_kind='user';
ALTER TABLE nova_meta.config_workspace_shares
    DROP CONSTRAINT config_workspace_shares_pkey,
    ADD CONSTRAINT config_workspace_shares_pkey PRIMARY KEY (workspace_id,role_name);

CREATE OR REPLACE FUNCTION nova_meta.workspace_permission(identity text) RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
DECLARE actor text; roles jsonb; workspace_owner text; result text;
BEGIN
    IF session_user NOT IN ('nova_meta_web','nova_meta_query','nova_meta_agent','nova_meta_notebook')
       OR nova_meta.actor_context_valid() IS DISTINCT FROM true
       OR current_setting('nova.service_identity',true) IS DISTINCT FROM session_user THEN
        RETURN NULL;
    END IF;
    actor:=current_setting('nova.principal',true);
    roles:=nullif(current_setting('nova.workspace_roles',true),'')::jsonb;
    IF jsonb_typeof(roles) IS DISTINCT FROM 'array'
       OR NOT roles ? current_setting('nova.active_role',true) THEN RETURN NULL; END IF;
    SELECT w.owner INTO workspace_owner FROM nova_meta.config_workspaces w
        WHERE w.id=identity AND w.is_deleted=false;
    IF workspace_owner IS NULL THEN RETURN NULL; END IF;
    IF workspace_owner=actor THEN RETURN 'owner'; END IF;
    SELECT CASE WHEN bool_or(s.permission='edit') THEN 'edit' ELSE 'view' END INTO result
        FROM nova_meta.config_workspace_shares s
        WHERE s.workspace_id=identity AND NOT s.is_deleted AND roles ? s.role_name
        HAVING count(*)>0;
    RETURN result;
END
$body$;
CREATE OR REPLACE FUNCTION nova_meta.workspace_revision_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $body$
BEGIN
    IF current_user='nova_meta_owner' AND session_user='nova_meta_migrator' THEN RETURN NEW; END IF;
    IF TG_TABLE_NAME='config_workspaces' THEN
        IF TG_OP='INSERT' THEN
            IF NEW.id !~ '^[0-9a-f]{32}$' OR btrim(NEW.name)='' OR char_length(NEW.name)>120
               OR position('/' IN NEW.name)>0 OR NEW.owner IS DISTINCT FROM
                    current_setting('nova.principal',true)
               OR NEW.metadata_revision<>1 OR NEW.is_deleted IS DISTINCT FROM false THEN
                RAISE EXCEPTION 'Invalid workspace' USING ERRCODE='23514';
            END IF;
            NEW.created_at:=clock_timestamp();
        ELSIF ROW(NEW.id,NEW.owner,NEW.created_at)
            IS DISTINCT FROM ROW(OLD.id,OLD.owner,OLD.created_at)
            OR NEW.metadata_revision<>OLD.metadata_revision+1 OR OLD.is_deleted
            OR NEW.is_deleted IS NULL OR btrim(NEW.name)='' OR char_length(NEW.name)>120
            OR position('/' IN NEW.name)>0 THEN
            RAISE EXCEPTION 'Invalid workspace revision' USING ERRCODE='23514';
        END IF;
        NEW.updated_at:=clock_timestamp();
    ELSE
        IF btrim(NEW.role_name)='' OR NEW.role_name<>btrim(NEW.role_name) THEN
            RAISE EXCEPTION 'Invalid workspace role' USING ERRCODE='23514';
        END IF;
        IF TG_OP='INSERT' THEN
            IF NEW.metadata_revision<>1 OR NEW.is_deleted THEN
                RAISE EXCEPTION 'Invalid workspace share' USING ERRCODE='23514';
            END IF;
        ELSIF ROW(NEW.workspace_id,NEW.role_name)
            IS DISTINCT FROM ROW(OLD.workspace_id,OLD.role_name)
            OR NEW.metadata_revision<>OLD.metadata_revision+1 THEN
            RAISE EXCEPTION 'Invalid workspace share revision' USING ERRCODE='23514';
        END IF;
        NEW.granted_by:=current_setting('nova.principal',true);
        NEW.granted_at:=clock_timestamp();
    END IF;
    RETURN NEW;
END
$body$;
CREATE OR REPLACE FUNCTION nova_meta.audit_workspace_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
DECLARE object_key jsonb; object_identity text;
BEGIN
    IF session_user='nova_meta_migrator' THEN RETURN NULL; END IF;
    IF session_user<>'nova_meta_web' OR NOT nova_meta.actor_context_valid()
       OR TG_TABLE_SCHEMA<>'nova_meta' OR TG_TABLE_NAME NOT IN
            ('config_workspaces','config_workspace_shares') OR TG_OP NOT IN ('INSERT','UPDATE') THEN
        RAISE EXCEPTION 'Invalid workspace audit source' USING ERRCODE='42501';
    END IF;
    IF TG_TABLE_NAME='config_workspaces' THEN
        object_key:=jsonb_build_object('id',NEW.id); object_identity:=NEW.id;
    ELSE
        object_key:=jsonb_build_object('workspace_id',NEW.workspace_id,'role_name',NEW.role_name);
        object_identity:=NEW.workspace_id||'/'||NEW.role_name;
    END IF;
    INSERT INTO nova_meta.audit_log (query_id,event_type,object_type,object_name,action,status,
        decision,metadata_table,metadata_key,metadata_revision)
    VALUES (gen_random_uuid()::text,'metadata',TG_TABLE_NAME,object_identity,
        CASE WHEN NEW.is_deleted THEN 'DELETE' WHEN TG_OP='INSERT' THEN 'CREATE' ELSE 'UPDATE' END,
        'SUCCESS','ALLOW',TG_TABLE_NAME,object_key,NEW.metadata_revision);
    RETURN NULL;
END
$body$;
ALTER TABLE nova_meta.config_workspace_shares DROP COLUMN principal_kind;
CREATE OR REPLACE FUNCTION nova_meta.workspace_version_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $body$
DECLARE entry record; found_entry boolean; highest bigint;
BEGIN
    IF current_user='nova_meta_owner' AND session_user='nova_meta_migrator' THEN
        IF TG_OP='INSERT' THEN NEW.provenance:='imported'; NEW.state:='published'; END IF;
        RETURN NEW;
    END IF;
    IF TG_OP='INSERT' THEN
        SELECT e.user_name,e.entry_type,e.is_deleted INTO entry
            FROM nova_meta.config_workspace_entries e WHERE e.id=NEW.entry_id;
        found_entry:=FOUND;
        SELECT max(v.version) INTO highest
            FROM nova_meta.config_workspace_file_versions v WHERE v.entry_id=NEW.entry_id;
        IF NOT found_entry OR entry.is_deleted IS TRUE OR entry.entry_type<>'file'
           OR entry.user_name<>NEW.user_name
           OR NEW.version<>coalesce(highest,0)+1 OR btrim(NEW.object_key)=''
           OR NEW.id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           OR NEW.metadata_revision<>1 OR NEW.is_deleted THEN
            RAISE EXCEPTION 'Invalid workspace file version' USING ERRCODE='23514';
        END IF;
        NEW.provenance:='runtime'; NEW.state:='reserved';
        NEW.size_bytes:=NULL; NEW.etag:=NULL; NEW.content_sha256:=NULL;
        NEW.created_at:=clock_timestamp();
        RETURN NEW;
    END IF;
    IF ROW(NEW.id,NEW.entry_id,NEW.user_name,NEW.version,NEW.object_key,NEW.created_at,
           NEW.provenance)
       IS DISTINCT FROM ROW(OLD.id,OLD.entry_id,OLD.user_name,OLD.version,OLD.object_key,
           OLD.created_at,OLD.provenance)
       OR NEW.metadata_revision<>OLD.metadata_revision+1 OR OLD.is_deleted THEN
        RAISE EXCEPTION 'Invalid workspace file version revision' USING ERRCODE='23514';
    END IF;
    IF NEW.is_deleted THEN
        -- Retirement hides a version without rewriting its receipt.
        IF ROW(NEW.state,NEW.size_bytes,NEW.etag,NEW.content_sha256)
           IS DISTINCT FROM ROW(OLD.state,OLD.size_bytes,OLD.etag,OLD.content_sha256) THEN
            RAISE EXCEPTION 'Invalid workspace file version retirement' USING ERRCODE='23514';
        END IF;
    ELSIF OLD.state='reserved' AND NEW.state='published' THEN
        IF NEW.size_bytes IS NULL OR NEW.size_bytes<0 OR NEW.etag IS NULL OR btrim(NEW.etag)=''
           OR NEW.content_sha256 IS NULL THEN
            RAISE EXCEPTION 'A published version requires its object receipt' USING ERRCODE='23514';
        END IF;
    ELSIF OLD.state='reserved' AND NEW.state='abandoned' THEN
        IF ROW(NEW.size_bytes,NEW.etag,NEW.content_sha256) IS DISTINCT FROM ROW(NULL,NULL,NULL) THEN
            RAISE EXCEPTION 'An abandoned version has no receipt' USING ERRCODE='23514';
        END IF;
    ELSE
        RAISE EXCEPTION 'Workspace file versions are immutable' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END
$body$;
ALTER TABLE nova_meta.config_workspace_file_versions
    DROP COLUMN edited_by,
    DROP COLUMN edited_role,
    DROP COLUMN edit_source;
CREATE OR REPLACE FUNCTION nova_meta.preference_is_personal(key text) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog AS $body$
    SELECT key IN (
        'account.profile', 'studio.theme', 'studio.language',
        'studio.preferred_name', 'studio.role', 'studio.warehouse',
        'studio.extended_thinking', 'workspace.open_tabs', 'workspace.active_tab',
        'workspace.sidebar_state', 'workspace.assistant_state',
        'workspace.last_database', 'workspace.last_schema', 'workspace.last_role'
    )
$body$;
