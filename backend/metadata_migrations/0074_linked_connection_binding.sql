-- The credential owner supplies the gateway's connection identity when a
-- PostgreSQL read credential is entered. Older ciphertext has no binding.
ALTER TABLE nova_meta.catalog_connection_credentials
    ADD COLUMN gateway_connection_id uuid,
    ADD COLUMN gateway_endpoint_revision bigint CHECK (gateway_endpoint_revision > 0),
    ADD COLUMN bound_host text,
    ADD COLUMN bound_port integer CHECK (bound_port BETWEEN 1 AND 65535),
    ADD COLUMN bound_database text,
    ADD CONSTRAINT catalog_read_binding_complete CHECK (
        num_nonnulls(gateway_connection_id, gateway_endpoint_revision,
                     bound_host, bound_port, bound_database) IN (0, 5));

-- An endpoint changed away and back still needs a freshly entered credential.
-- Leave the ciphertext for its existing owners. Only federation loses access.
CREATE FUNCTION nova_meta.invalidate_gateway_connection_binding() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, nova_meta AS $$
BEGIN
    UPDATE nova_meta.catalog_connection_credentials SET
        gateway_connection_id=NULL, gateway_endpoint_revision=NULL,
        bound_host=NULL, bound_port=NULL, bound_database=NULL,
        metadata_revision=metadata_revision+1
    WHERE connection_name=OLD.name AND gateway_connection_id IS NOT NULL;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION nova_meta.invalidate_gateway_connection_binding() FROM PUBLIC;

CREATE TRIGGER catalog_connection_endpoint_change
AFTER UPDATE ON nova_meta.catalog_connections FOR EACH ROW
WHEN ((OLD.connector_type, OLD.host, OLD.port, OLD.database_name) IS DISTINCT FROM
      (NEW.connector_type, NEW.host, NEW.port, NEW.database_name))
EXECUTE FUNCTION nova_meta.invalidate_gateway_connection_binding();

GRANT INSERT (gateway_connection_id,gateway_endpoint_revision,bound_host,bound_port,bound_database),
      UPDATE (gateway_connection_id,gateway_endpoint_revision,bound_host,bound_port,bound_database)
ON nova_meta.catalog_connection_credentials TO nova_meta_web,nova_meta_query,nova_meta_proxy;
