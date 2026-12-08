-- Routine load and Kafka connections are retired (W5 R19): pipes load files
-- into LakeSpace tables, and nothing creates, reconciles or reads a routine
-- load job any more. The job table and its policies go. Kafka connections no
-- longer carry the roles that may load from them; catalog_connection_roles
-- stays for its other rows, as do the Kafka connection rows themselves, which
-- the app no longer offers or uses.
DROP TABLE lakespace_meta.routine_load_jobs;
DROP FUNCTION lakespace_meta.routine_load_visible(text);
DROP FUNCTION lakespace_meta.routine_load_reconciler();

DELETE FROM lakespace_meta.catalog_connection_roles r
    USING lakespace_meta.catalog_connections c
    WHERE c.name = r.connection_name AND c.connector_type = 'kafka';
