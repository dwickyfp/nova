-- Reverses migrations/0016_streams.sql. Run as the schema owner, in one
-- transaction, then delete its row from nova_engine.schema_migrations.
-- Removes every stream and its offset; source tables are untouched.
DROP TABLE nova_engine.engine_streams;
DELETE FROM nova_engine.engine_objects WHERE kind = 'stream';
ALTER TABLE nova_engine.engine_objects
    DROP CONSTRAINT engine_objects_kind_check,
    ADD CONSTRAINT engine_objects_kind_check CHECK (kind IN ('table', 'view', 'schema'));
