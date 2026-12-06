DO $guard$
BEGIN
    IF EXISTS (SELECT FROM nova_engine.query_write_lineage) THEN
        RAISE EXCEPTION 'Retain the committed query lineage receipts';
    END IF;
END
$guard$;
DROP TRIGGER publish_query_lineage ON nova_engine.gateway_queries;
DROP FUNCTION nova_engine.publish_query_lineage();
DROP TABLE nova_engine.external_lineage_approvals;
DROP TABLE nova_engine.query_write_lineage;
ALTER TABLE nova_engine.gateway_queries DROP COLUMN lineage;
