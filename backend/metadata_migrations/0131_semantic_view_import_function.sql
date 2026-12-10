-- A worksheet's CALL SYSTEM$CREATE_SEMANTIC_VIEW_FROM_OSSIE_YAML runs in the
-- query process, whose login reads semantic views and writes none (0022).
-- Rather than give that login write access, one function creates the view.
--
-- * create_semantic_view_from_import(database, schema, name, id, definition,
--   fingerprint, validation) stores a new semantic view, owned by the bound
--   principal, with its first version and the app's check report. A passing
--   report publishes the version at once (status ACTIVE); a failing one
--   leaves a draft. It returns the view's status.
-- * It runs only for a bound USER. The app first asks the gateway's
--   AuthorizeCreateSemanticView on the caller's session, which also accepts
--   the schema's owner. Called by the query login, the function also checks
--   in the store that the active role holds CREATE SEMANTIC VIEW (or ALL) on
--   the schema, directly or through the role hierarchy, or is ACCOUNTADMIN.
--   The store cannot tell who owns an engine schema (that lives in the
--   engine's object catalog), so from a worksheet a schema's owner needs the
--   grant too. The web and agent logins, which may store views directly
--   already, rely on the gateway's answer as before.
-- * The function runs as the owner. Row policies let the owner touch only the
--   one view the function marks in lakespace.semantic_import for the call;
--   the row guard, author and audit triggers apply as for any create.
-- * The query login gets EXECUTE on this function only; its table grants do
--   not change. The web and agent logins, which create views directly
--   already, may call it too, so every Ossie import takes one path.
--
-- Reversal: rollback/0131_semantic_view_import_function.sql (metadata migrator --revert 131).

CREATE FUNCTION lakespace_meta.create_semantic_view_from_import(
    p_database text, p_schema text, p_name text, p_view_id text,
    p_definition jsonb, p_fingerprint text, p_validation jsonb)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
DECLARE
    v_role text:=lower(current_setting('nova.active_role',true));
    v_valid boolean;
BEGIN
    IF NOT (session_user IN ('lakespace_meta_web','lakespace_meta_agent','lakespace_meta_query')
            AND lakespace_meta.actor_context_valid()
            AND current_setting('nova.principal_type',true)='USER'
            AND current_setting('nova.service_identity',true) IS NOT DISTINCT FROM session_user) THEN
        RAISE EXCEPTION 'Semantic view creation is not authorized' USING ERRCODE='42501';
    END IF;
    IF p_database IS NULL OR p_database !~ '^[a-z_][a-z0-9_]{0,127}$'
       OR p_schema IS NULL OR p_schema !~ '^[a-z_][a-z0-9_]{0,127}$'
       OR p_name IS NULL OR p_name !~ '^[A-Za-z_][A-Za-z0-9_]{0,127}$' THEN
        RAISE EXCEPTION 'A semantic view is named <database>.<schema>.<name>' USING ERRCODE='22023';
    END IF;
    IF p_view_id IS NULL OR p_view_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        RAISE EXCEPTION 'A semantic view id is a UUID' USING ERRCODE='22023';
    END IF;
    IF jsonb_typeof(p_validation) IS DISTINCT FROM 'object'
       OR jsonb_typeof(p_validation->'valid') IS DISTINCT FROM 'boolean' THEN
        RAISE EXCEPTION 'A check report is required' USING ERRCODE='22023';
    END IF;
    IF session_user='lakespace_meta_query' AND NOT EXISTS (
        WITH RECURSIVE held(role_name) AS (
            SELECT v_role::varchar
            UNION
            SELECT g.granted_role FROM lakespace_meta.lakespace_role_grants g
              JOIN held h ON g.grantee_role=h.role_name)
        SELECT 1 FROM held h WHERE h.role_name='accountadmin'
        UNION ALL
        SELECT 1 FROM lakespace_meta.lakespace_scope_privileges s
          JOIN held h ON s.grantee_role=h.role_name
         WHERE s.scope='schema' AND s.database_name=p_database AND s.schema_name=p_schema
           AND s.privilege IN ('CREATE SEMANTIC VIEW','ALL')) THEN
        RAISE EXCEPTION 'The active role needs CREATE SEMANTIC VIEW on schema %.%',
            p_database, p_schema USING ERRCODE='42501';
    END IF;
    v_valid:=(p_validation->>'valid')::boolean;
    PERFORM set_config('lakespace.semantic_import',p_view_id,true);
    INSERT INTO lakespace_meta.config_semantic_views
        (catalog_name,database_name,schema_name,name,id,owner_name,visibility,status)
    VALUES ('default_catalog',p_database,p_schema,p_name,p_view_id,
            current_setting('nova.principal',true),'PUBLIC','DRAFT');
    INSERT INTO lakespace_meta.config_semantic_view_versions
        (view_id,version,definition,fingerprint,status)
    VALUES (p_view_id,1,p_definition,p_fingerprint,'DRAFT');
    UPDATE lakespace_meta.config_semantic_view_versions
       SET validation=p_validation, status=CASE WHEN v_valid THEN 'VALIDATED' ELSE 'DRAFT' END
     WHERE view_id=p_view_id AND version=1;
    IF v_valid THEN
        UPDATE lakespace_meta.config_semantic_view_versions SET status='ACTIVE'
         WHERE view_id=p_view_id AND version=1;
        UPDATE lakespace_meta.config_semantic_views
           SET active_version=1, status='ACTIVE', metadata_revision=metadata_revision+1
         WHERE id=p_view_id;
    END IF;
    PERFORM set_config('lakespace.semantic_import','',true);
    RETURN CASE WHEN v_valid THEN 'ACTIVE' ELSE 'DRAFT' END;
END
$body$;

REVOKE ALL ON FUNCTION lakespace_meta.create_semantic_view_from_import(
    text,text,text,text,jsonb,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION lakespace_meta.create_semantic_view_from_import(
    text,text,text,text,jsonb,text,jsonb)
    TO lakespace_meta_web,lakespace_meta_agent,lakespace_meta_query;

-- The owner, inside the function above, reaches only the view it marked.
CREATE POLICY config_semantic_views_import_call ON lakespace_meta.config_semantic_views
    FOR ALL TO lakespace_meta_owner
    USING (session_user IN ('lakespace_meta_web','lakespace_meta_agent','lakespace_meta_query')
           AND id=nullif(current_setting('lakespace.semantic_import',true),''))
    WITH CHECK (session_user IN ('lakespace_meta_web','lakespace_meta_agent','lakespace_meta_query')
           AND id=nullif(current_setting('lakespace.semantic_import',true),''));
CREATE POLICY config_semantic_view_versions_import_call
    ON lakespace_meta.config_semantic_view_versions
    FOR ALL TO lakespace_meta_owner
    USING (session_user IN ('lakespace_meta_web','lakespace_meta_agent','lakespace_meta_query')
           AND view_id=nullif(current_setting('lakespace.semantic_import',true),''))
    WITH CHECK (session_user IN ('lakespace_meta_web','lakespace_meta_agent','lakespace_meta_query')
           AND view_id=nullif(current_setting('lakespace.semantic_import',true),''));

-- A version the function stores records its author, as one the web or agent
-- login stores does (0097).
CREATE OR REPLACE FUNCTION lakespace_meta.semantic_version_author() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $body$
BEGIN
    IF TG_OP='UPDATE' THEN
        IF ROW(NEW.created_by,NEW.change_note,NEW.restored_from)
           IS DISTINCT FROM ROW(OLD.created_by,OLD.change_note,OLD.restored_from) THEN
            RAISE EXCEPTION 'Semantic View versions are immutable' USING ERRCODE='23514';
        END IF;
        RETURN NEW;
    END IF;
    IF session_user IN ('lakespace_meta_web','lakespace_meta_agent','lakespace_meta_query') THEN
        NEW.created_by:=nullif(current_setting('nova.principal',true),'');
        IF NEW.created_by IS NULL THEN
            RAISE EXCEPTION 'Semantic View version author is required' USING ERRCODE='42501';
        END IF;
    END IF;
    IF NEW.restored_from IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM lakespace_meta.config_semantic_view_versions v
        WHERE v.view_id=NEW.view_id AND v.version=NEW.restored_from
          AND v.version<NEW.version AND v.definition=NEW.definition) THEN
        RAISE EXCEPTION 'A restore copies an earlier version unchanged' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END
$body$;

-- The query login's changes are audited too, and only the function's.
CREATE OR REPLACE FUNCTION lakespace_meta.audit_intelligence_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
DECLARE identity text; revision bigint;
BEGIN
    IF session_user='lakespace_meta_migrator' THEN RETURN NULL; END IF;
    IF NOT (session_user IN ('lakespace_meta_web','lakespace_meta_agent','lakespace_meta_maintenance')
            OR (session_user='lakespace_meta_query'
                AND TG_TABLE_NAME IN ('config_semantic_views','config_semantic_view_versions')
                AND nullif(current_setting('lakespace.semantic_import',true),'') IS NOT NULL))
       OR NOT lakespace_meta.actor_context_valid() OR TG_TABLE_SCHEMA<>'lakespace_meta'
       OR TG_TABLE_NAME NOT IN ('config_semantic_views','config_semantic_view_versions',
                                'config_ai_search_indexes','config_ai_search_versions') THEN
        RAISE EXCEPTION 'Invalid Intelligence audit source' USING ERRCODE='42501';
    END IF;
    -- One branch per table: a record field that a table lacks cannot appear in
    -- an expression evaluated for that table.
    IF TG_TABLE_NAME='config_semantic_views' THEN
        IF TG_OP='DELETE' THEN identity:=OLD.id; revision:=OLD.metadata_revision;
        ELSE identity:=NEW.id; revision:=NEW.metadata_revision; END IF;
    ELSIF TG_TABLE_NAME='config_semantic_view_versions' THEN
        IF TG_OP='DELETE' THEN identity:=OLD.view_id||':'||OLD.version; revision:=OLD.version;
        ELSE identity:=NEW.view_id||':'||NEW.version; revision:=NEW.version; END IF;
    ELSIF TG_TABLE_NAME='config_ai_search_indexes' THEN
        IF TG_OP='DELETE' THEN identity:=OLD.name; revision:=OLD.metadata_revision;
        ELSE identity:=NEW.name; revision:=NEW.metadata_revision; END IF;
    ELSE
        IF TG_OP='UPDATE' AND NOT (NEW.build_status IN ('ACTIVE','DEPRECATED')
                                   AND NEW.build_status IS DISTINCT FROM OLD.build_status) THEN
            RETURN NULL;  -- build claims and results are execution, not governance
        END IF;
        IF TG_OP='DELETE' THEN identity:=OLD.index_name||':'||OLD.version; revision:=OLD.version;
        ELSE identity:=NEW.index_name||':'||NEW.version; revision:=NEW.version; END IF;
    END IF;
    INSERT INTO lakespace_meta.audit_log (query_id,event_type,object_type,object_name,action,status,
        decision,metadata_table,metadata_key,metadata_revision)
    VALUES (gen_random_uuid()::text,'metadata',TG_TABLE_NAME,identity,
        CASE TG_OP WHEN 'INSERT' THEN 'CREATE' WHEN 'DELETE' THEN 'DELETE' ELSE 'UPDATE' END,
        'SUCCESS','ALLOW',TG_TABLE_NAME,jsonb_build_object('id',identity),coalesce(revision,1));
    RETURN NULL;
END
$body$;
