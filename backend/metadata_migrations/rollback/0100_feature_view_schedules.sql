-- Reverses 0100_feature_view_schedules.sql. Run only by the metadata migrator
-- (--revert 100), in maintenance, as the schema owner. Schedules, run outcomes
-- and owner roles are dropped; the views and their built versions stay.
REVOKE INSERT (view_name,version,relation_name,definition,status,run_trigger),
    UPDATE (status,row_count,error,column_stats)
    ON nova_meta.config_feature_view_versions FROM nova_meta_maintenance;
REVOKE UPDATE (active_version,status,metadata_revision)
    ON nova_meta.config_feature_views FROM nova_meta_maintenance;
REVOKE SELECT ON nova_meta.config_feature_views, nova_meta.config_feature_view_versions
    FROM nova_meta_maintenance;
DROP POLICY config_feature_view_versions_maintenance_update ON nova_meta.config_feature_view_versions;
DROP POLICY config_feature_view_versions_maintenance_insert ON nova_meta.config_feature_view_versions;
DROP POLICY config_feature_view_versions_maintenance_read ON nova_meta.config_feature_view_versions;
DROP POLICY config_feature_views_maintenance_update ON nova_meta.config_feature_views;
DROP POLICY config_feature_views_maintenance_read ON nova_meta.config_feature_views;
-- 0025's audit, which accepts only the web login.
CREATE OR REPLACE FUNCTION nova_meta.audit_intelligence_feature_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $body$
DECLARE identity text; revision bigint;
BEGIN
    IF session_user='nova_meta_migrator' THEN RETURN NULL; END IF;
    IF session_user<>'nova_meta_web' OR NOT nova_meta.actor_context_valid()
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
REVOKE INSERT (run_trigger), UPDATE (error,column_stats)
    ON nova_meta.config_feature_view_versions FROM nova_meta_web;
REVOKE INSERT (owner_role,schedule), UPDATE (schedule)
    ON nova_meta.config_feature_views FROM nova_meta_web;
DROP TRIGGER config_feature_view_versions_run_guard ON nova_meta.config_feature_view_versions;
DROP TRIGGER config_feature_views_run_guard ON nova_meta.config_feature_views;
DROP FUNCTION nova_meta.feature_run_guard();
REVOKE EXECUTE ON FUNCTION nova_meta.feature_schedule_valid(jsonb)
    FROM nova_meta_web, nova_meta_maintenance;
DROP FUNCTION nova_meta.feature_schedule_valid(jsonb);
ALTER TABLE nova_meta.config_feature_view_versions
    DROP COLUMN column_stats,
    DROP COLUMN error,
    DROP COLUMN run_trigger;
ALTER TABLE nova_meta.config_feature_views
    DROP COLUMN schedule,
    DROP COLUMN owner_role;
