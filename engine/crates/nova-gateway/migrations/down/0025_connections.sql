-- Reverses migrations/0025_connections.sql. Run as the schema owner, in one
-- transaction, then delete its row from nova_engine.schema_migrations.
-- Removes every connection; no secret is stored here, so none is lost.
DROP TABLE nova_engine.engine_connections;
