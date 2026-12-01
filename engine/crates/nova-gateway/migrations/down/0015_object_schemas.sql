-- Reverses migrations/0015_object_schemas.sql. Run as the schema owner, in
-- one transaction, then delete its row from nova_engine.schema_migrations.
-- Removes the records of schemas (owner, comment, retention); the Iceberg
-- namespaces and the tables and views in them are untouched.
DELETE FROM nova_engine.engine_objects WHERE kind = 'schema';
DROP INDEX nova_engine.engine_objects_live_name;
CREATE UNIQUE INDEX engine_objects_live_name
    ON nova_engine.engine_objects (database_name, schema_name, object_name)
    WHERE dropped_at IS NULL;
ALTER TABLE nova_engine.engine_objects
    DROP CONSTRAINT engine_objects_schema_name_is_own,
    DROP CONSTRAINT engine_objects_kind_check,
    ADD CONSTRAINT engine_objects_kind_check CHECK (kind IN ('table', 'view'));
