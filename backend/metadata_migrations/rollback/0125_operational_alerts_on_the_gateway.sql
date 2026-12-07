-- Reverses 0125_operational_alerts_on_the_gateway.sql. Run only by the
-- metadata migrator (--revert 125), in maintenance, as the schema owner.
-- Restores the disk and compaction signals, the sample columns and the
-- "Backend disk usage" rule 0110 seeded; samples taken since keep no disk
-- or compaction value. The monitoring role stays and becomes an ordinary
-- role an administrator may drop.
ALTER TABLE nova_meta.nova_roles DISABLE TRIGGER nova_roles_audit;
UPDATE nova_meta.nova_roles SET built_in=false WHERE role_name='monitoring';
ALTER TABLE nova_meta.nova_roles ENABLE TRIGGER nova_roles_audit;
PERFORM nova_meta.policy_store_bump();

ALTER TABLE nova_meta.operational_health_samples
    DROP COLUMN gateway_ready,
    ADD COLUMN disk_used_pct double precision,
    ADD COLUMN compaction_failures bigint;
GRANT INSERT(disk_used_pct,compaction_failures) ON nova_meta.operational_health_samples
    TO nova_meta_maintenance;

ALTER TABLE nova_meta.operational_alert_revisions
    DROP CONSTRAINT operational_alert_revisions_definition_valid;
ALTER TABLE nova_meta.operational_alert_revisions
    ADD CONSTRAINT operational_alert_revisions_definition_check CHECK (definition IS NULL OR (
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
    ));

ALTER TABLE nova_meta.operational_alert_revisions NO FORCE ROW LEVEL SECURITY;
ALTER TABLE nova_meta.operational_alert_revisions DISABLE TRIGGER operational_alert_before_change;
ALTER TABLE nova_meta.operational_alert_revisions DISABLE TRIGGER operational_alert_audit;
INSERT INTO nova_meta.operational_alert_revisions
    (rule_id,revision,action,definition,user_name,active_role,session_id)
SELECT '6f6345b8-27d9-478b-a0d4-6890139264fa',1,'create',
    '{"name":"Backend disk usage","signal":"be.disk_used_pct","direction":"above","threshold":85,"duration_minutes":10,"severity":"warning"}',
    'migration','nova_meta_owner','0110'
WHERE NOT EXISTS (SELECT 1 FROM nova_meta.operational_alert_revisions
    WHERE rule_id='6f6345b8-27d9-478b-a0d4-6890139264fa');
ALTER TABLE nova_meta.operational_alert_revisions ENABLE TRIGGER operational_alert_audit;
ALTER TABLE nova_meta.operational_alert_revisions ENABLE TRIGGER operational_alert_before_change;
ALTER TABLE nova_meta.operational_alert_revisions FORCE ROW LEVEL SECURITY;
