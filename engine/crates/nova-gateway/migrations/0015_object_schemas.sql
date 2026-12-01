-- Schemas in the engine object catalog (grammar/ddl.md §2): a schema made
-- with CREATE SCHEMA is a row of kind 'schema' whose object_name is its own
-- schema_name, with the creating role as owner, comment and retention. A
-- schema made outside Nova has no row.
--
-- Schemas have a namespace of their own: a schema and a table or view of
-- the same name in it do not collide. At most one live schema holds a
-- name.
ALTER TABLE nova_engine.engine_objects
    DROP CONSTRAINT engine_objects_kind_check,
    ADD CONSTRAINT engine_objects_kind_check CHECK (kind IN ('table', 'view', 'schema')),
    ADD CONSTRAINT engine_objects_schema_name_is_own
        CHECK (kind <> 'schema' OR object_name = schema_name);

DROP INDEX nova_engine.engine_objects_live_name;
CREATE UNIQUE INDEX engine_objects_live_name
    ON nova_engine.engine_objects (database_name, schema_name, object_name, (kind = 'schema'))
    WHERE dropped_at IS NULL;
