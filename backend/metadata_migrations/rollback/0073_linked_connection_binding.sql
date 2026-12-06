DROP TRIGGER catalog_connection_endpoint_change ON nova_meta.catalog_connections;
DROP FUNCTION nova_meta.invalidate_gateway_connection_binding();
ALTER TABLE nova_meta.catalog_connection_credentials
    DROP CONSTRAINT catalog_read_binding_complete,
    DROP COLUMN gateway_connection_id, DROP COLUMN gateway_endpoint_revision,
    DROP COLUMN bound_host, DROP COLUMN bound_port, DROP COLUMN bound_database;
