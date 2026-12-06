-- Reverses migrations/0014_object_clock.sql. Run as the schema owner, in one
-- transaction, then delete its row from nova_engine.schema_migrations.
-- Caches keyed on the counter then refresh on their own schedule only.
DROP TABLE nova_engine.engine_object_clock;
