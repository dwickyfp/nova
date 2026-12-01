-- Streams (grammar/pipelines.md §4; M5-003, NOVA-CDC-002 §3): a stream is
-- an object of kind 'stream' in the engine object catalog, so it shares
-- the table and view name space of its schema and has an owner, comment,
-- DROP and a revision like them. What only a stream has is one row here.
--
-- A stream is bound to its source table by object ID and by the Iceberg
-- table UUID, never by name: when the source is dropped the stream cannot
-- be read (NOVA_STREAM_STALE; SHOW STREAMS says BROKEN_SOURCE) until UNDROP
-- brings that same table back; a new table of the same name is never read
-- instead. A purged source row sets `source_id` to NULL, which reads the
-- same way.
--
-- The offset is the last snapshot the stream has returned (exclusive
-- start of its next read; NULL before the source's first snapshot). Only
-- a consuming statement moves it, as a compare-and-swap on `revision`.
-- Snapshot expiry keeps the offset snapshot and every later snapshot of
-- the source's main branch; staleness is computed when the stream is read.
-- Read and written by the engine's application login only (default
-- privileges of the schema).
ALTER TABLE nova_engine.engine_objects
    DROP CONSTRAINT engine_objects_kind_check,
    ADD CONSTRAINT engine_objects_kind_check
        CHECK (kind IN ('table', 'view', 'schema', 'stream'));

CREATE TABLE nova_engine.engine_streams (
    stream_id          uuid        PRIMARY KEY
                                   REFERENCES nova_engine.engine_objects (object_id) ON DELETE CASCADE,
    source_id          uuid        REFERENCES nova_engine.engine_objects (object_id) ON DELETE SET NULL,
    source_table_uuid  uuid        NOT NULL,
    mode               text        NOT NULL CHECK (mode IN ('all', 'append_only')),
    -- The first read also returns the rows of the offset snapshot.
    initial_rows       boolean     NOT NULL,
    offset_snapshot_id bigint,
    revision           bigint      NOT NULL DEFAULT 1 CHECK (revision > 0),
    advanced_at        timestamptz NOT NULL DEFAULT now(),
    CHECK (source_id IS DISTINCT FROM stream_id)
);

CREATE INDEX engine_streams_source ON nova_engine.engine_streams (source_table_uuid);
