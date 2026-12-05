-- Workspace sharing with people, version editors and pinned tabs.
--
-- * A workspace can be shared with a person as well as a role. A share row
--   records its principal kind; role_name keeps its column name and holds the
--   role or the user name. Existing rows are role shares. A user share applies
--   to that principal whichever of their roles is active; the active role still
--   governs every query they run there.
-- * A file version records who replaced its content and the role active at
--   that save. The trigger sets both from the actor context, so a caller cannot
--   claim another editor. Imported versions keep no editor (NULL).
-- * workspace.pinned_tabs joins the personal preference keys.
-- * Members of a workspace see the preferred names of its owner, of the
--   people it is shared with and of the people in its history, through
--   workspace_member_names(). Nothing else
--   of another person's preferences becomes readable, and a non-member gets no
--   rows.
-- * A version records whether its content came from an Astro suggestion the
--   person accepted (edit_source). The editor is still the person.
-- * config_workspace_events lists what happened in a workspace besides content
--   saves: files created, renamed, moved or deleted, and shares added, changed
--   or removed, with the actor and their active role. Triggers write it from
--   the actor context; only members of that workspace read it.
--
-- Nothing is removed or rewritten: the new columns have defaults or are NULL,
-- and the reversal script drops only what this migration adds, after removing
-- the user shares that the previous schema cannot represent.

ALTER TABLE nova_meta.config_workspace_shares
    ADD COLUMN principal_kind varchar(8) NOT NULL DEFAULT 'role'
        CHECK (principal_kind IN ('role','user'));
ALTER TABLE nova_meta.config_workspace_shares
    DROP CONSTRAINT config_workspace_shares_pkey,
    ADD CONSTRAINT config_workspace_shares_pkey PRIMARY KEY (workspace_id,principal_kind,role_name);
GRANT INSERT (principal_kind) ON nova_meta.config_workspace_shares TO nova_meta_web;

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
        WHERE s.workspace_id=identity AND NOT s.is_deleted
          AND ((s.principal_kind='role' AND roles ? s.role_name)
            OR (s.principal_kind='user' AND s.role_name=actor))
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
        -- The owner already holds the workspace; a share with them is meaningless.
        IF NEW.principal_kind='user' AND NOT NEW.is_deleted AND NEW.role_name=(
                SELECT w.owner FROM nova_meta.config_workspaces w WHERE w.id=NEW.workspace_id) THEN
            RAISE EXCEPTION 'Invalid workspace share' USING ERRCODE='23514';
        END IF;
        IF TG_OP='INSERT' THEN
            IF NEW.metadata_revision<>1 OR NEW.is_deleted THEN
                RAISE EXCEPTION 'Invalid workspace share' USING ERRCODE='23514';
            END IF;
        ELSIF ROW(NEW.workspace_id,NEW.principal_kind,NEW.role_name)
            IS DISTINCT FROM ROW(OLD.workspace_id,OLD.principal_kind,OLD.role_name)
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
        object_key:=jsonb_build_object('workspace_id',NEW.workspace_id,
            'principal_kind',NEW.principal_kind,'role_name',NEW.role_name);
        object_identity:=NEW.workspace_id||'/'||CASE WHEN NEW.principal_kind='user'
            THEN 'user:' ELSE '' END||NEW.role_name;
    END IF;
    INSERT INTO nova_meta.audit_log (query_id,event_type,object_type,object_name,action,status,
        decision,metadata_table,metadata_key,metadata_revision)
    VALUES (gen_random_uuid()::text,'metadata',TG_TABLE_NAME,object_identity,
        CASE WHEN NEW.is_deleted THEN 'DELETE' WHEN TG_OP='INSERT' THEN 'CREATE' ELSE 'UPDATE' END,
        'SUCCESS','ALLOW',TG_TABLE_NAME,object_key,NEW.metadata_revision);
    RETURN NULL;
END
$body$;

ALTER TABLE nova_meta.config_workspace_file_versions
    ADD COLUMN edited_by varchar(128) CHECK (octet_length(edited_by)<=128),
    ADD COLUMN edited_role varchar(128) CHECK (octet_length(edited_role)<=128),
    ADD COLUMN edit_source varchar(8) NOT NULL DEFAULT 'person'
        CHECK (edit_source IN ('person','astro'));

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
        -- The save that replaced this content, as the actor context records it.
        NEW.edited_by:=current_setting('nova.principal',true);
        NEW.edited_role:=current_setting('nova.active_role',true);
        -- The save marks an accepted Astro suggestion for this transaction only.
        NEW.edit_source:=CASE WHEN current_setting('nova.edit_source',true)='astro'
            THEN 'astro' ELSE 'person' END;
        RETURN NEW;
    END IF;
    IF ROW(NEW.id,NEW.entry_id,NEW.user_name,NEW.version,NEW.object_key,NEW.created_at,
           NEW.provenance,NEW.edited_by,NEW.edited_role,NEW.edit_source)
       IS DISTINCT FROM ROW(OLD.id,OLD.entry_id,OLD.user_name,OLD.version,OLD.object_key,
           OLD.created_at,OLD.provenance,OLD.edited_by,OLD.edited_role,OLD.edit_source)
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

CREATE OR REPLACE FUNCTION nova_meta.preference_is_personal(key text) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog AS $body$
    SELECT key IN (
        'account.profile', 'studio.theme', 'studio.language',
        'studio.preferred_name', 'studio.role', 'studio.warehouse',
        'studio.extended_thinking', 'workspace.open_tabs', 'workspace.active_tab',
        'workspace.pinned_tabs',
        'workspace.sidebar_state', 'workspace.assistant_state',
        'workspace.last_database', 'workspace.last_schema', 'workspace.last_role'
    )
$body$;

-- Preferred names of a workspace's owner and of the people it is shared with,
-- for its members only. The function reads one preference key as the schema
-- owner; the policy below gives the owner that key and nothing else.
CREATE POLICY preference_member_name_read ON nova_meta.config_user_preferences
    FOR SELECT TO nova_meta_owner
    USING (pref_key='studio.preferred_name' AND user_name<>'__system__' AND NOT is_deleted);

CREATE FUNCTION nova_meta.workspace_member_names(identity text)
RETURNS TABLE (user_name text, display_name text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
BEGIN
    IF session_user<>'nova_meta_web' OR nova_meta.workspace_permission(identity) IS NULL THEN
        RETURN;
    END IF;
    RETURN QUERY
        WITH members AS (
            SELECT w.owner::text AS name FROM nova_meta.config_workspaces w
                WHERE w.id=identity AND NOT w.is_deleted
            UNION
            SELECT s.role_name::text FROM nova_meta.config_workspace_shares s
                WHERE s.workspace_id=identity AND NOT s.is_deleted AND s.principal_kind='user'
            -- People who changed something here, through a role share, appear in its history.
            UNION
            SELECT v.edited_by::text FROM nova_meta.config_workspace_file_versions v
                WHERE v.user_name='~ws/'||identity AND v.edited_by IS NOT NULL
            UNION
            SELECT e.actor::text FROM nova_meta.config_workspace_events e
                WHERE e.namespace='~ws/'||identity)
        SELECT m.name, nullif(btrim(p.pref_value),'')::text
        FROM members m
        LEFT JOIN nova_meta.config_user_preferences p
            ON p.user_name=m.name AND p.pref_key='studio.preferred_name' AND NOT p.is_deleted
        ORDER BY m.name;
END
$body$;
REVOKE ALL ON FUNCTION nova_meta.workspace_member_names(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION nova_meta.workspace_member_names(text) TO nova_meta_web;

CREATE TABLE nova_meta.config_workspace_events (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    namespace varchar(128) NOT NULL CHECK (octet_length(namespace)<=128),
    entry_id varchar(64) CHECK (octet_length(entry_id)<=64),
    event_type varchar(16) NOT NULL
        CHECK (event_type IN ('created','renamed','moved','deleted','shared','access','unshared')),
    actor varchar(128) NOT NULL CHECK (octet_length(actor)<=128),
    actor_role varchar(128) CHECK (octet_length(actor_role)<=128),
    detail jsonb NOT NULL DEFAULT '{}'::jsonb
        CHECK (jsonb_typeof(detail)='object' AND octet_length(detail::text)<=4096),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX config_workspace_events_namespace
    ON nova_meta.config_workspace_events (namespace,created_at DESC);
ALTER TABLE nova_meta.config_workspace_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE nova_meta.config_workspace_events FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_event_read ON nova_meta.config_workspace_events FOR SELECT
    TO nova_meta_web
    USING (nova_meta.workspace_namespace_permission(namespace) IS NOT NULL);
-- workspace_member_names() reads editors and actors as the owner (as 0013 does for shares).
CREATE POLICY workspace_event_owner_read ON nova_meta.config_workspace_events FOR SELECT
    TO nova_meta_owner USING (true);
CREATE POLICY workspace_version_owner_read ON nova_meta.config_workspace_file_versions
    FOR SELECT TO nova_meta_owner USING (true);
-- Only the recording trigger (running as the owner for a web actor) adds rows.
CREATE POLICY workspace_event_record ON nova_meta.config_workspace_events FOR INSERT
    TO nova_meta_owner
    WITH CHECK (session_user='nova_meta_web'
        AND actor=current_setting('nova.principal',true));
GRANT SELECT ON nova_meta.config_workspace_events TO nova_meta_web;

CREATE FUNCTION nova_meta.record_workspace_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
DECLARE kind text; space text; entry text; info jsonb;
BEGIN
    IF session_user<>'nova_meta_web' OR nova_meta.actor_context_valid() IS DISTINCT FROM true THEN
        RETURN NULL;
    END IF;
    IF TG_TABLE_NAME='config_workspace_entries' THEN
        space:=NEW.user_name; entry:=NEW.id;
        info:=jsonb_build_object('name',NEW.name,'path',NEW.parent_path,'type',NEW.entry_type);
        IF TG_OP='INSERT' THEN
            kind:='created';
        ELSIF NEW.is_deleted IS TRUE AND OLD.is_deleted IS NOT TRUE THEN
            kind:='deleted';
        ELSIF NEW.name IS DISTINCT FROM OLD.name THEN
            kind:='renamed'; info:=info||jsonb_build_object('from',OLD.name);
        ELSIF ROW(NEW.parent_path,NEW.user_name) IS DISTINCT FROM ROW(OLD.parent_path,OLD.user_name) THEN
            kind:='moved'; info:=info||jsonb_build_object('from_path',OLD.parent_path);
        ELSE
            RETURN NULL;
        END IF;
    ELSIF TG_TABLE_NAME='config_workspace_shares' THEN
        space:='~ws/'||NEW.workspace_id; entry:=NULL;
        info:=jsonb_build_object('kind',NEW.principal_kind,'principal',NEW.role_name,
            'permission',NEW.permission);
        IF TG_OP='INSERT' OR (OLD.is_deleted AND NOT NEW.is_deleted) THEN
            kind:='shared';
        ELSIF NEW.is_deleted AND NOT OLD.is_deleted THEN
            kind:='unshared';
        ELSIF NEW.permission IS DISTINCT FROM OLD.permission THEN
            kind:='access'; info:=info||jsonb_build_object('from',OLD.permission);
        ELSE
            RETURN NULL;
        END IF;
    ELSE
        RAISE EXCEPTION 'Invalid workspace event source' USING ERRCODE='42501';
    END IF;
    INSERT INTO nova_meta.config_workspace_events
        (namespace,entry_id,event_type,actor,actor_role,detail)
    VALUES (space,entry,kind,current_setting('nova.principal',true),
        nullif(current_setting('nova.active_role',true),''),info);
    RETURN NULL;
END
$body$;
REVOKE ALL ON FUNCTION nova_meta.record_workspace_event() FROM PUBLIC;
CREATE TRIGGER workspace_entry_event AFTER INSERT OR UPDATE
ON nova_meta.config_workspace_entries FOR EACH ROW
EXECUTE FUNCTION nova_meta.record_workspace_event();
CREATE TRIGGER workspace_share_event AFTER INSERT OR UPDATE
ON nova_meta.config_workspace_shares FOR EACH ROW
EXECUTE FUNCTION nova_meta.record_workspace_event();
