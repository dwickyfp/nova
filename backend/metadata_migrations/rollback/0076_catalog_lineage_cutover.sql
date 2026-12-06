DO $guard$
BEGIN
    IF EXISTS (SELECT FROM nova_meta.catalog_lineage_drain) THEN
        RAISE EXCEPTION 'Retain the lineage drain and identity evidence';
    END IF;
END
$guard$;
DROP FUNCTION nova_meta.catalog_lineage_statements(timestamptz,integer);
ALTER FUNCTION nova_meta.catalog_lineage_0039_rows(timestamptz,integer)
    RENAME TO catalog_lineage_statements;
GRANT EXECUTE ON FUNCTION nova_meta.catalog_lineage_statements(timestamptz,integer)
    TO nova_meta_maintenance;
DROP FUNCTION nova_meta.catalog_lineage_pinned_id(text);
DROP FUNCTION nova_meta.catalog_lineage_unmapped_edges();
DROP FUNCTION nova_meta.catalog_lineage_history(uuid);
DROP POLICY lineage_history_projection ON nova_meta.catalog_lineage;
DROP POLICY lineage_pin_live_endpoints ON nova_meta.catalog_securables;
DROP FUNCTION nova_meta.catalog_lineage_finish_drain(timestamptz,bigint,timestamptz,uuid);
DROP FUNCTION nova_meta.catalog_lineage_resume_time();
DROP FUNCTION nova_meta.catalog_lineage_drain_rows(timestamptz,timestamptz,uuid,integer);
DROP FUNCTION nova_meta.catalog_lineage_drain_start();
DROP FUNCTION nova_meta.catalog_lineage_is_drained();
DROP TRIGGER catalog_lineage_late_arrival ON nova_meta.audit_log;
DROP FUNCTION nova_meta.catalog_lineage_late_arrival();
DROP TABLE nova_meta.catalog_lineage_late_audit;
DROP TABLE nova_meta.catalog_lineage_identity_map;
DROP FUNCTION nova_meta.catalog_lineage_map_open();
DROP TABLE nova_meta.catalog_lineage_cutover;
DROP TABLE nova_meta.catalog_lineage_frozen_edges;
DROP TABLE nova_meta.catalog_lineage_drain;
DROP TABLE nova_meta.catalog_lineage_epochs;
