-- Stages (grammar/pipelines.md §1): a stage is an object of kind 'stage' in
-- the engine object catalog, so it shares the name space of its schema and
-- has an owner, comment, DROP and a revision like the others. What only a
-- stage has is one row in engine_stages: its default folder and file
-- format.
--
-- An internal stage keeps its files under a prefix Nova manages beneath
-- the database's storage root, named by the stage's object ID: the prefix
-- is derived, never stored, so a rename never moves files and a stage made
-- again under an old name never sees the old one's files. A stage on an
-- account connection (`connection_name`) is not created yet; the column is
-- here so an external stage needs no further migration.
--
-- A stage's revision is its object's: ALTER and OR REPLACE move it, and a
-- load or unload checks it again before its commit. No secret is held
-- here. Read and written by the engine's application login only (default
-- privileges of the schema).
ALTER TABLE nova_engine.engine_objects DROP CONSTRAINT engine_objects_kind_check,
    ADD CONSTRAINT engine_objects_kind_check
        CHECK (kind IN ('table','view','schema','stream','task','dynamic_table','stage'));

CREATE TABLE nova_engine.engine_stages (
    stage_id          uuid    PRIMARY KEY
                              REFERENCES nova_engine.engine_objects (object_id) ON DELETE CASCADE,
    connection_name   text    CHECK (connection_name <> ''),
    -- Folders below the stage, without '.', '..' or empty parts.
    path              text    CHECK (path <> '' AND path !~ '(^|/)\.{1,2}(/|$)'
                                     AND path !~ '//' AND path !~ '^/' AND path !~ '/$'
                                     AND path !~ '[[:cntrl:]\\]' AND length(path) <= 1024),
    format_type       text    CHECK (format_type IN ('PARQUET', 'CSV', 'JSON', 'AVRO', 'ORC')),
    header            boolean,
    delimiter         text,
    quote             text,
    null_if           text[],
    skip_rows         bigint  CHECK (skip_rows >= 0),
    encoding          text,
    strip_outer_array boolean,
    -- Options belong to a format, and CSV and JSON options to theirs.
    CHECK (format_type IS NOT NULL OR (header IS NULL AND delimiter IS NULL AND quote IS NULL
           AND null_if IS NULL AND skip_rows IS NULL AND encoding IS NULL
           AND strip_outer_array IS NULL)),
    CHECK (format_type = 'CSV' OR (header IS NULL AND delimiter IS NULL AND quote IS NULL
           AND null_if IS NULL AND skip_rows IS NULL AND encoding IS NULL)),
    CHECK (format_type = 'JSON' OR strip_outer_array IS NULL)
);
