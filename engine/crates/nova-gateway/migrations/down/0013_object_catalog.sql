-- Reverses migrations/0013_object_catalog.sql. Run as the schema owner, in
-- one transaction, then delete its row from nova_engine.schema_migrations.
-- Removes the Nova metadata of every table and view (owners, comments,
-- views, dropped objects kept for UNDROP); Iceberg tables are untouched.
DROP TABLE nova_engine.engine_view_dependencies;
DROP TABLE nova_engine.engine_objects;
