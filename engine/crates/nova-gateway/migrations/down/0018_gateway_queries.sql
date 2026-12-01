-- Reverses migrations/0018_gateway_queries.sql. Run as the schema owner, in
-- one transaction, then delete its row from nova_engine.schema_migrations.
-- Removes every query record and gateway instance.
DROP TABLE nova_engine.gateway_queries;
DROP TABLE nova_engine.gateway_instances;
