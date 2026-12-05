-- Engine object catalog (ADR-002 objects; NSQL-NAME-004, NSQL-DDL-007..010,
-- NSQL-DDL-019): the Nova metadata of each table and view of a catalog
-- database. Iceberg holds a table's data and schema; this holds what Nova
-- adds: its stable identity, owner role, comment and retention, a view's
-- definition and the objects it reads, and dropped objects kept for UNDROP.
--
-- Objects are bound by `object_id`, never by name: a view keeps reading its
-- source after the source is renamed. Tables and views share one namespace
-- per schema. A dropped object keeps its row with `dropped_at` set until
-- its retention ends; at most one live object holds a name.
--
-- Every change is a compare-and-swap on `revision`. Read and written by the
-- engine's application login only (default privileges of the schema).
CREATE TABLE nova_engine.engine_objects (
    object_id          uuid        PRIMARY KEY,
    database_name      text        NOT NULL CHECK (database_name <> ''),
    schema_name        text        NOT NULL CHECK (schema_name <> ''),
    object_name        text        NOT NULL CHECK (object_name <> ''),
    kind               text        NOT NULL CHECK (kind IN ('table', 'view')),
    -- Tables: the Iceberg table UUID, which survives a rename.
    table_uuid         uuid,
    -- Tables, once dropped: the metadata file UNDROP registers again.
    metadata_location  text,
    -- Views: the query as written and the columns it returned when created.
    definition         text,
    columns            jsonb,
    -- NULL when Nova did not record who created the object (a table created
    -- outside Nova and recorded on its first Nova DDL).
    owner_role         text        CHECK (owner_role <> ''),
    comment            text,
    retention_days     integer     CHECK (retention_days >= 0),
    created_at         timestamptz NOT NULL DEFAULT now(),
    altered_at         timestamptz NOT NULL DEFAULT now(),
    revision           bigint      NOT NULL DEFAULT 1 CHECK (revision > 0),
    dropped_at         timestamptz,
    -- Views: why the view can no longer be read (a source changed type or
    -- was dropped); NULL while it is valid.
    invalid_reason     text,
    CHECK ((kind = 'table') = (table_uuid IS NOT NULL)),
    CHECK ((kind = 'view') = (definition IS NOT NULL AND columns IS NOT NULL)),
    CHECK (kind = 'table' OR metadata_location IS NULL),
    CHECK (kind = 'view' OR invalid_reason IS NULL)
);

CREATE UNIQUE INDEX engine_objects_live_name
    ON nova_engine.engine_objects (database_name, schema_name, object_name)
    WHERE dropped_at IS NULL;

CREATE UNIQUE INDEX engine_objects_live_table
    ON nova_engine.engine_objects (table_uuid)
    WHERE dropped_at IS NULL AND table_uuid IS NOT NULL;

CREATE INDEX engine_objects_dropped
    ON nova_engine.engine_objects (database_name, schema_name, object_name, dropped_at DESC)
    WHERE dropped_at IS NOT NULL;

-- The objects each view reads, by ID. A view's rows go with the view; a
-- source cannot be removed while a view still names it.
CREATE TABLE nova_engine.engine_view_dependencies (
    view_id    uuid NOT NULL REFERENCES nova_engine.engine_objects (object_id) ON DELETE CASCADE,
    source_id  uuid NOT NULL REFERENCES nova_engine.engine_objects (object_id),
    PRIMARY KEY (view_id, source_id),
    CHECK (view_id <> source_id)
);

CREATE INDEX engine_view_dependencies_source
    ON nova_engine.engine_view_dependencies (source_id);
