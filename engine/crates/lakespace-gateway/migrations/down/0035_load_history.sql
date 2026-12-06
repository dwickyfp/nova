-- Reverses migrations/0035_load_history.sql. Run as the schema owner, in one
-- transaction, then delete its row from nova_engine.schema_migrations. The
-- load history is removed; loaded data is not touched.
DROP TABLE nova_engine.engine_loads;
