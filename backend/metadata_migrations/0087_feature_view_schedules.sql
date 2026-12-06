-- Frames 19, 19a, 19b and 19c (Feature Store): who owns a Feature View, when it
-- refreshes, and what each run did.
--
-- config_feature_views gains:
--   owner_role  the role that created the view (frame 19 "Owner"); set once.
--   schedule    when the maintenance worker refreshes it, or NULL for manual
--               refreshes only: {"every_minutes": 15}, {"every_minutes": 60}
--               or {"daily_at": "02:00"} in the deployment's display timezone.
-- config_feature_view_versions (each version is one run) gains:
--   run_trigger   create, manual or schedule; set once.
--   error         a short, value-free reason when the run failed; set only
--                 when a building version fails.
--   column_stats  per feature column, its engine type and share of nulls,
--                 measured on the built table; set only when a run succeeds.
--
-- Scheduled runs belong to the maintenance worker, which already owns Search
-- builds. It reads views, allocates the next building version (the persisted
-- intent, before any engine effect), finishes it and activates it. A building
-- version whose worker stopped is verified against the engine before it is
-- finished; it is never rebuilt blindly. Reads of the built values keep the
-- caller's source access check in the service.

ALTER TABLE nova_meta.config_feature_views
    ADD COLUMN owner_role varchar(128) CHECK (octet_length(owner_role)<=128),
    ADD COLUMN schedule jsonb;

ALTER TABLE nova_meta.config_feature_view_versions
    ADD COLUMN run_trigger varchar(16) NOT NULL DEFAULT 'manual'
        CHECK (run_trigger IN ('create','manual','schedule')),
    ADD COLUMN error varchar(500) CHECK (char_length(error)<=500),
    ADD COLUMN column_stats jsonb;

CREATE FUNCTION nova_meta.feature_schedule_valid(schedule jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $body$
    SELECT schedule IS NULL OR (
        jsonb_typeof(schedule)='object' AND (
            (schedule ?& ARRAY['every_minutes'] AND NOT schedule ? 'daily_at'
             AND jsonb_typeof(schedule->'every_minutes')='number'
             AND (schedule->>'every_minutes')::numeric IN (15,30,60,360,720))
            OR (schedule ?& ARRAY['daily_at'] AND NOT schedule ? 'every_minutes'
             AND jsonb_typeof(schedule->'daily_at')='string'
             AND schedule->>'daily_at' ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$')))
$body$;
REVOKE ALL ON FUNCTION nova_meta.feature_schedule_valid(jsonb) FROM PUBLIC;
-- The run guard runs as the writer; only the logins that write views call it.
GRANT EXECUTE ON FUNCTION nova_meta.feature_schedule_valid(jsonb)
    TO nova_meta_web, nova_meta_maintenance;

CREATE FUNCTION nova_meta.feature_run_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $body$
BEGIN
    IF current_user='nova_meta_owner' AND session_user='nova_meta_migrator' THEN
        RETURN NEW;
    END IF;
    IF TG_TABLE_NAME='config_feature_views' THEN
        IF NOT nova_meta.feature_schedule_valid(NEW.schedule) THEN
            RAISE EXCEPTION 'Invalid refresh schedule' USING ERRCODE='23514';
        END IF;
        IF TG_OP='UPDATE' AND NEW.owner_role IS DISTINCT FROM OLD.owner_role THEN
            RAISE EXCEPTION 'A Feature View keeps its owner role' USING ERRCODE='23514';
        END IF;
        RETURN NEW;
    END IF;
    -- config_feature_view_versions
    IF TG_OP='INSERT' THEN
        IF NEW.error IS NOT NULL OR NEW.column_stats IS NOT NULL THEN
            RAISE EXCEPTION 'A run starts without an outcome' USING ERRCODE='23514';
        END IF;
        RETURN NEW;
    END IF;
    IF NEW.run_trigger IS DISTINCT FROM OLD.run_trigger THEN
        RAISE EXCEPTION 'A run keeps its trigger' USING ERRCODE='23514';
    END IF;
    IF NEW.error IS DISTINCT FROM OLD.error
       AND NOT (OLD.status='BUILDING' AND NEW.status='FAILED' AND OLD.error IS NULL) THEN
        RAISE EXCEPTION 'Only a failing run records an error' USING ERRCODE='23514';
    END IF;
    IF NEW.column_stats IS DISTINCT FROM OLD.column_stats
       AND NOT (OLD.status='BUILDING' AND NEW.status='READY' AND OLD.column_stats IS NULL
                AND jsonb_typeof(NEW.column_stats)='object') THEN
        RAISE EXCEPTION 'Only a finishing run records column statistics' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END
$body$;
REVOKE ALL ON FUNCTION nova_meta.feature_run_guard() FROM PUBLIC;
CREATE TRIGGER config_feature_views_run_guard BEFORE INSERT OR UPDATE
    ON nova_meta.config_feature_views FOR EACH ROW EXECUTE FUNCTION nova_meta.feature_run_guard();
CREATE TRIGGER config_feature_view_versions_run_guard BEFORE INSERT OR UPDATE
    ON nova_meta.config_feature_view_versions FOR EACH ROW EXECUTE FUNCTION nova_meta.feature_run_guard();

GRANT INSERT (owner_role,schedule), UPDATE (schedule)
    ON nova_meta.config_feature_views TO nova_meta_web;
GRANT INSERT (run_trigger), UPDATE (error,column_stats)
    ON nova_meta.config_feature_view_versions TO nova_meta_web;

-- The maintenance worker's scheduled runs, audited like the web login's
-- changes to the same two tables (0025's audit accepted only the web login).
CREATE OR REPLACE FUNCTION nova_meta.audit_intelligence_feature_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
DECLARE identity text; revision bigint;
BEGIN
    IF session_user='nova_meta_migrator' THEN RETURN NULL; END IF;
    IF session_user NOT IN ('nova_meta_web','nova_meta_maintenance')
       OR (session_user='nova_meta_maintenance'
           AND TG_TABLE_NAME NOT IN ('config_feature_views','config_feature_view_versions'))
       OR NOT nova_meta.actor_context_valid()
       OR TG_TABLE_SCHEMA<>'nova_meta'
       OR TG_TABLE_NAME NOT IN ('config_entities','config_feature_views',
            'config_feature_view_versions','config_feature_groups','config_feature_group_versions',
            'config_feature_training_sets','config_feature_ml_links') THEN
        RAISE EXCEPTION 'Invalid Intelligence audit source' USING ERRCODE='42501';
    END IF;
    IF TG_TABLE_NAME='config_entities' THEN
        identity:=NEW.id; revision:=NEW.metadata_revision;
    ELSIF TG_TABLE_NAME='config_feature_views' THEN
        IF TG_OP='DELETE' THEN identity:=OLD.name; revision:=OLD.metadata_revision;
        ELSE identity:=NEW.name; revision:=NEW.metadata_revision; END IF;
    ELSIF TG_TABLE_NAME='config_feature_groups' THEN
        IF TG_OP='DELETE' THEN identity:=OLD.name; revision:=OLD.metadata_revision;
        ELSE identity:=NEW.name; revision:=NEW.metadata_revision; END IF;
    ELSIF TG_TABLE_NAME='config_feature_view_versions' THEN
        IF TG_OP='UPDATE' AND NOT (NEW.status IN ('ACTIVE','DEPRECATED')
                                   AND NEW.status IS DISTINCT FROM OLD.status) THEN
            RETURN NULL;  -- build results are execution, not governance
        END IF;
        IF TG_OP='DELETE' THEN identity:=OLD.view_name||':'||OLD.version; revision:=OLD.version;
        ELSE identity:=NEW.view_name||':'||NEW.version; revision:=NEW.version; END IF;
    ELSIF TG_TABLE_NAME='config_feature_group_versions' THEN
        IF TG_OP='DELETE' THEN identity:=OLD.group_name||':'||OLD.version; revision:=OLD.version;
        ELSE identity:=NEW.group_name||':'||NEW.version; revision:=NEW.version; END IF;
    ELSE
        identity:=NEW.id; revision:=1;
    END IF;
    INSERT INTO nova_meta.audit_log (query_id,event_type,object_type,object_name,action,status,
        decision,metadata_table,metadata_key,metadata_revision)
    VALUES (gen_random_uuid()::text,'metadata',TG_TABLE_NAME,identity,
        CASE TG_OP WHEN 'INSERT' THEN 'CREATE' WHEN 'DELETE' THEN 'DELETE' ELSE 'UPDATE' END,
        'SUCCESS','ALLOW',TG_TABLE_NAME,jsonb_build_object('id',identity),coalesce(revision,1));
    RETURN NULL;
END
$body$;

CREATE POLICY config_feature_views_maintenance_read ON nova_meta.config_feature_views
    FOR SELECT TO nova_meta_maintenance USING (nova_meta.intelligence_actor_bound());
CREATE POLICY config_feature_views_maintenance_update ON nova_meta.config_feature_views
    FOR UPDATE TO nova_meta_maintenance
    USING (nova_meta.intelligence_actor_bound()) WITH CHECK (nova_meta.intelligence_actor_bound());
CREATE POLICY config_feature_view_versions_maintenance_read ON nova_meta.config_feature_view_versions
    FOR SELECT TO nova_meta_maintenance USING (nova_meta.intelligence_actor_bound());
CREATE POLICY config_feature_view_versions_maintenance_insert ON nova_meta.config_feature_view_versions
    FOR INSERT TO nova_meta_maintenance WITH CHECK (nova_meta.intelligence_actor_bound()
        AND run_trigger='schedule');
CREATE POLICY config_feature_view_versions_maintenance_update ON nova_meta.config_feature_view_versions
    FOR UPDATE TO nova_meta_maintenance
    USING (nova_meta.intelligence_actor_bound()) WITH CHECK (nova_meta.intelligence_actor_bound());
GRANT SELECT ON nova_meta.config_feature_views, nova_meta.config_feature_view_versions
    TO nova_meta_maintenance;
GRANT UPDATE (active_version,status,metadata_revision)
    ON nova_meta.config_feature_views TO nova_meta_maintenance;
GRANT INSERT (view_name,version,relation_name,definition,status,run_trigger),
    UPDATE (status,row_count,error,column_stats)
    ON nova_meta.config_feature_view_versions TO nova_meta_maintenance;
