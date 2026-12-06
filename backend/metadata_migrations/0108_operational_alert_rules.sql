CREATE TABLE nova_meta.operational_alert_revisions (
    rule_id uuid NOT NULL,
    revision bigint NOT NULL CHECK (revision>0),
    action text NOT NULL CHECK (action IN ('create','change','delete','restore')),
    definition jsonb,
    previous_definition jsonb,
    user_name text NOT NULL DEFAULT current_setting('nova.principal'),
    active_role text NOT NULL DEFAULT current_setting('nova.active_role'),
    session_id text NOT NULL DEFAULT current_setting('nova.session_id'),
    changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (rule_id,revision),
    CHECK ((definition IS NULL) = (action='delete')),
    CHECK (definition IS NULL OR (
        jsonb_typeof(definition)='object' AND definition ?& ARRAY['name','signal','direction','threshold','severity']
        AND definition-'name'-'signal'-'direction'-'threshold'-'severity'-'duration_minutes'='{}'::jsonb
        AND jsonb_typeof(definition->'name')='string' AND length(trim(definition->>'name')) BETWEEN 1 AND 128
        AND definition->>'signal' IN ('be.disk_used_pct','query.latency_p95_ms','query.error_ratio','job.compaction_failures')
        AND definition->>'direction' IN ('above','below') AND definition->>'severity' IN ('warning','critical')
        AND jsonb_typeof(definition->'threshold')='number'
        AND (definition->>'threshold')::numeric BETWEEN 0 AND 1000000000
        AND (definition->>'signal'<>'be.disk_used_pct' OR (definition->>'threshold')::numeric<=100)
        AND (definition->>'signal'<>'query.error_ratio' OR (definition->>'threshold')::numeric<=1)
        AND (NOT definition ? 'duration_minutes' OR
             (jsonb_typeof(definition->'duration_minutes')='number' AND
              definition->>'duration_minutes' IN ('0','5','10','15','30','60')))
        AND NOT jsonb_path_exists(definition,'$.* ? (@ == null)')
    ))
);
INSERT INTO nova_meta.operational_alert_revisions
    (rule_id,revision,action,definition,user_name,active_role,session_id)
VALUES ('6f6345b8-27d9-478b-a0d4-6890139264fa',1,'create',
    '{"name":"Backend disk usage","signal":"be.disk_used_pct","direction":"above","threshold":85,"duration_minutes":10,"severity":"warning"}',
    'migration','nova_meta_owner','0108');
ALTER TABLE nova_meta.operational_alert_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE nova_meta.operational_alert_revisions FORCE ROW LEVEL SECURITY;
CREATE POLICY operations_alert_access ON nova_meta.operational_alert_revisions TO nova_meta_web
    USING (nova_meta.apb_actor_bound() AND current_setting('nova.principal_type',true)='USER'
        AND current_setting('nova.active_role',true) IN ('OPS_ADMIN','ACCOUNTADMIN','SECURITYADMIN'))
    WITH CHECK (nova_meta.apb_actor_bound() AND current_setting('nova.principal_type',true)='USER'
        AND current_setting('nova.active_role',true) IN ('OPS_ADMIN','ACCOUNTADMIN','SECURITYADMIN')
        AND user_name=current_setting('nova.principal') AND active_role=current_setting('nova.active_role'));
CREATE POLICY operations_alert_monitor_read ON nova_meta.operational_alert_revisions FOR SELECT TO nova_meta_web
    USING (nova_meta.apb_actor_bound() AND current_setting('nova.principal_type',true)='USER'
        AND current_setting('nova.active_role',true) IN ('user_admin','security_admin'));
GRANT SELECT ON nova_meta.operational_alert_revisions TO nova_meta_web;
GRANT INSERT(rule_id,revision,action,definition) ON nova_meta.operational_alert_revisions TO nova_meta_web;

CREATE FUNCTION nova_meta.operational_alert_before_change() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $body$
DECLARE previous nova_meta.operational_alert_revisions;
BEGIN
    -- Refuse a caller the policy refuses before reading revisions it cannot see.
    IF NOT (nova_meta.apb_actor_bound() AND current_setting('nova.principal_type',true)='USER'
        AND current_setting('nova.active_role',true) IN ('OPS_ADMIN','ACCOUNTADMIN','SECURITYADMIN')) THEN
        RAISE EXCEPTION 'Alert rule changes are not authorized' USING ERRCODE='42501';
    END IF;
    SELECT * INTO previous FROM nova_meta.operational_alert_revisions WHERE rule_id=NEW.rule_id
        ORDER BY revision DESC LIMIT 1;
    IF NEW.revision<>coalesce(previous.revision,0)+1 OR
        (NEW.action='create')<>(previous.revision IS NULL) OR
        (previous.revision IS NOT NULL AND (NEW.action='restore')<>(previous.definition IS NULL)) THEN
        RAISE EXCEPTION 'Alert rule revision changed' USING ERRCODE='40001';
    END IF;
    NEW.previous_definition:=previous.definition;
    IF NEW.action='restore' THEN NEW.definition:=previous.previous_definition; END IF;
    RETURN NEW;
END
$body$;
REVOKE ALL ON FUNCTION nova_meta.operational_alert_before_change() FROM PUBLIC;
CREATE TRIGGER operational_alert_before_change BEFORE INSERT ON nova_meta.operational_alert_revisions
    FOR EACH ROW EXECUTE FUNCTION nova_meta.operational_alert_before_change();

CREATE FUNCTION nova_meta.operational_alert_audit() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $body$
BEGIN
    INSERT INTO nova_meta.audit_log(event_type,action,object_type,object_name,status,metadata_table,
        metadata_key,metadata_revision,session_id)
    VALUES ('metadata','ALERT_RULE_'||upper(NEW.action),'OPERATIONAL_ALERT_RULE',NEW.rule_id::text,
        'SUCCESS','operational_alert_revisions',jsonb_build_object('rule_id',NEW.rule_id),NEW.revision,
        NEW.session_id);
    RETURN NEW;
END
$body$;
REVOKE ALL ON FUNCTION nova_meta.operational_alert_audit() FROM PUBLIC;
CREATE TRIGGER operational_alert_audit AFTER INSERT ON nova_meta.operational_alert_revisions
    FOR EACH ROW EXECUTE FUNCTION nova_meta.operational_alert_audit();

CREATE TABLE nova_meta.operational_health_samples (
    minute timestamptz PRIMARY KEY DEFAULT date_trunc('minute',clock_timestamp()),
    disk_used_pct double precision,
    query_latency_ms double precision,
    query_error_ratio double precision,
    compaction_failures bigint
);
ALTER TABLE nova_meta.operational_health_samples ENABLE ROW LEVEL SECURITY;
ALTER TABLE nova_meta.operational_health_samples FORCE ROW LEVEL SECURITY;
CREATE POLICY operations_probe ON nova_meta.operational_health_samples TO nova_meta_maintenance
    USING (nova_meta.actor_context_valid() AND current_setting('nova.principal_type',true)='SERVICE'
        AND current_setting('nova.principal',true)='operational-health-sampler'
        AND current_setting('nova.active_role',true)='OPS_ADMIN')
    WITH CHECK (nova_meta.actor_context_valid() AND current_setting('nova.principal_type',true)='SERVICE'
        AND current_setting('nova.principal',true)='operational-health-sampler'
        AND current_setting('nova.active_role',true)='OPS_ADMIN');
CREATE POLICY operations_sample_read ON nova_meta.operational_health_samples FOR SELECT TO nova_meta_web
    USING (nova_meta.apb_actor_bound() AND current_setting('nova.principal_type',true)='USER'
        AND current_setting('nova.active_role',true) IN ('OPS_ADMIN','ACCOUNTADMIN','SECURITYADMIN','security_admin','user_admin'));
GRANT SELECT ON nova_meta.operational_health_samples TO nova_meta_web,nova_meta_maintenance;
GRANT INSERT(disk_used_pct,query_latency_ms,query_error_ratio,compaction_failures),
    DELETE ON nova_meta.operational_health_samples TO nova_meta_maintenance;
