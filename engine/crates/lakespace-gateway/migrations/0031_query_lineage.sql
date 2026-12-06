-- Pending intent expires with its query. Committed receipts survive query-log retention.
ALTER TABLE nova_engine.gateway_queries ADD COLUMN lineage jsonb;
CREATE TABLE nova_engine.query_write_lineage (
    query_id uuid PRIMARY KEY,
    target_id uuid NOT NULL,
    statement_kind text NOT NULL,
    sources jsonb NOT NULL CHECK (jsonb_typeof(sources)='array'),
    principal text NOT NULL,
    active_role text NOT NULL,
    session_id text NOT NULL,
    committed_at timestamptz NOT NULL
);
CREATE TABLE nova_engine.external_lineage_approvals (
    catalog_identity text NOT NULL CHECK (length(trim(catalog_identity)) > 0),
    iceberg_uuid uuid NOT NULL,
    engine_id uuid NOT NULL,
    operator_name text NOT NULL CHECK (length(trim(operator_name)) > 0),
    approved_login name NOT NULL DEFAULT session_user,
    approved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (catalog_identity, iceberg_uuid)
);
REVOKE INSERT, UPDATE, DELETE ON nova_engine.external_lineage_approvals FROM nova_engine_app;
CREATE INDEX query_lineage_target ON nova_engine.query_write_lineage(target_id,committed_at DESC);
CREATE INDEX query_lineage_sources ON nova_engine.query_write_lineage USING gin(sources jsonb_path_ops);
REVOKE INSERT, UPDATE, DELETE ON nova_engine.query_write_lineage FROM nova_engine_app;
CREATE FUNCTION nova_engine.publish_query_lineage() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $body$
BEGIN
    INSERT INTO nova_engine.query_write_lineage
        (query_id,target_id,statement_kind,sources,principal,active_role,session_id,committed_at)
    VALUES (NEW.query_id,(NEW.lineage->>'target_id')::uuid,NEW.lineage->>'statement_kind',
        NEW.lineage->'sources',NEW.principal,NEW.role,NEW.session_id,NEW.finished_at);
    RETURN NULL;
END
$body$;
REVOKE ALL ON FUNCTION nova_engine.publish_query_lineage() FROM PUBLIC, nova_engine_app;
CREATE TRIGGER publish_query_lineage AFTER UPDATE OF state ON nova_engine.gateway_queries
    FOR EACH ROW WHEN (NEW.state='succeeded' AND OLD.state<>'succeeded' AND NEW.lineage IS NOT NULL)
    EXECUTE FUNCTION nova_engine.publish_query_lineage();
