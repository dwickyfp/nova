-- Reverses 0131_semantic_view_import_function.sql. Run only by the metadata
-- migrator (--revert 131), in maintenance, as the schema owner. Semantic views
-- the function created stay: they are ordinary views their owners keep. The
-- author and audit triggers go back to the web, agent and maintenance logins,
-- and the Intelligence write guard to the workload logins writing as
-- themselves (0022).
DROP POLICY config_semantic_views_import_call ON lakespace_meta.config_semantic_views;
DROP POLICY config_semantic_view_versions_import_call
    ON lakespace_meta.config_semantic_view_versions;
DROP FUNCTION lakespace_meta.create_semantic_view_from_import(
    text,text,text,text,jsonb,text,jsonb);

CREATE OR REPLACE FUNCTION lakespace_meta.intelligence_write_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $body$
BEGIN
    IF current_user='lakespace_meta_owner' AND session_user='lakespace_meta_migrator' THEN
        PERFORM pg_advisory_xact_lock(5642823696587772993);
        IF NOT coalesce((SELECT maintenance FROM lakespace_meta.deployment_state WHERE singleton),false)
        THEN RAISE EXCEPTION 'Intelligence import requires maintenance' USING ERRCODE='55000'; END IF;
    ELSIF current_user IN ('lakespace_meta_web','lakespace_meta_agent','lakespace_meta_automation',
                           'lakespace_meta_task','lakespace_meta_maintenance')
          AND TG_OP IN ('INSERT','UPDATE','DELETE') THEN
        IF TG_OP<>'INSERT' AND TG_ARGV[0]='append_only' THEN
            RAISE EXCEPTION 'Intelligence history is append-only' USING ERRCODE='42501';
        END IF;
        PERFORM pg_advisory_xact_lock_shared(5642823696587772993);
        IF coalesce((SELECT maintenance FROM lakespace_meta.deployment_state WHERE singleton),true)
        THEN RAISE EXCEPTION 'Metadata writes require an active epoch' USING ERRCODE='25006'; END IF;
    ELSE
        RAISE EXCEPTION 'Intelligence metadata mutation is not authorized' USING ERRCODE='42501';
    END IF;
    RETURN NULL;
END
$body$;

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
    IF session_user IN ('lakespace_meta_web','lakespace_meta_agent') THEN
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

CREATE OR REPLACE FUNCTION lakespace_meta.audit_intelligence_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
DECLARE identity text; revision bigint;
BEGIN
    IF session_user='lakespace_meta_migrator' THEN RETURN NULL; END IF;
    IF session_user NOT IN ('lakespace_meta_web','lakespace_meta_agent','lakespace_meta_maintenance')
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
