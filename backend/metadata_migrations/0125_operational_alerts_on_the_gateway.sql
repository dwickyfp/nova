-- Operational alert rules observe the LakeSpace gateway.
--
-- The gateway has no backend disks and runs no compaction jobs, so the
-- be.disk_used_pct and job.compaction_failures signals are removed. Every
-- rule that ever named one of them, including the "Backend disk usage" rule
-- 0110 seeded, is deleted with all its revisions; the audit log keeps the
-- record of each change. Rule definitions may then name only the gateway's
-- signals (query.latency_p95_ms, query.error_ratio). The minute samples
-- record whether the gateway was ready instead of disk usage and compaction
-- failures. The migrator runs this in maintenance, as the schema owner; the
-- owner is subject to the tables' forced row security, so it is lifted for
-- the delete only.
--
-- The sampler reads the gateway's metrics as the monitoring service
-- (svc_monitoring, purpose monitoring), whose session may read the Metrics
-- action and nothing else. Its role, monitoring, holds no privilege and is
-- built in to the policy store, as 0118 made the other service roles; the
-- seed writes no audit event and bumps the store revision.
--
-- Reversal: rollback/0125_operational_alerts_on_the_gateway.sql (metadata
-- migrator --revert 125). It restores the signals, the sample columns and
-- the seeded rule (other deleted rules are not restored), and the monitoring
-- role becomes an ordinary role.

ALTER TABLE nova_meta.operational_alert_revisions NO FORCE ROW LEVEL SECURITY;
DELETE FROM nova_meta.operational_alert_revisions WHERE rule_id IN (
    SELECT rule_id FROM nova_meta.operational_alert_revisions
    WHERE definition->>'signal' IN ('be.disk_used_pct','job.compaction_failures')
       OR previous_definition->>'signal' IN ('be.disk_used_pct','job.compaction_failures'));
ALTER TABLE nova_meta.operational_alert_revisions FORCE ROW LEVEL SECURITY;

DO $definition$
DECLARE check_name text;
BEGIN
    SELECT conname INTO STRICT check_name FROM pg_constraint
    WHERE conrelid='nova_meta.operational_alert_revisions'::regclass AND contype='c'
      AND pg_get_constraintdef(oid) LIKE '%be.disk_used_pct%';
    EXECUTE format('ALTER TABLE nova_meta.operational_alert_revisions DROP CONSTRAINT %I',
        check_name);
END
$definition$;
ALTER TABLE nova_meta.operational_alert_revisions
    ADD CONSTRAINT operational_alert_revisions_definition_valid CHECK (definition IS NULL OR (
        jsonb_typeof(definition)='object' AND definition ?& ARRAY['name','signal','direction','threshold','severity']
        AND definition-'name'-'signal'-'direction'-'threshold'-'severity'-'duration_minutes'='{}'::jsonb
        AND jsonb_typeof(definition->'name')='string' AND length(trim(definition->>'name')) BETWEEN 1 AND 128
        AND definition->>'signal' IN ('query.latency_p95_ms','query.error_ratio')
        AND definition->>'direction' IN ('above','below') AND definition->>'severity' IN ('warning','critical')
        AND jsonb_typeof(definition->'threshold')='number'
        AND (definition->>'threshold')::numeric BETWEEN 0 AND 1000000000
        AND (definition->>'signal'<>'query.error_ratio' OR (definition->>'threshold')::numeric<=1)
        AND (NOT definition ? 'duration_minutes' OR
             (jsonb_typeof(definition->'duration_minutes')='number' AND
              definition->>'duration_minutes' IN ('0','5','10','15','30','60')))
        AND NOT jsonb_path_exists(definition,'$.* ? (@ == null)')
    ));

ALTER TABLE nova_meta.operational_health_samples
    DROP COLUMN disk_used_pct,
    DROP COLUMN compaction_failures,
    ADD COLUMN gateway_ready boolean;
GRANT INSERT(gateway_ready) ON nova_meta.operational_health_samples TO nova_meta_maintenance;

ALTER TABLE nova_meta.nova_roles DISABLE TRIGGER nova_roles_audit;
INSERT INTO nova_meta.nova_roles (role_name,built_in,created_by,updated_by)
VALUES ('monitoring',true,'nova-migration','nova-migration')
ON CONFLICT (role_name) DO UPDATE SET built_in=true;
ALTER TABLE nova_meta.nova_roles ENABLE TRIGGER nova_roles_audit;
PERFORM nova_meta.policy_store_bump();
