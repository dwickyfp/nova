-- SQL functions (grammar/ddl.md §10): a function is an object of kind
-- 'function' in the engine object catalog, so it shares the name space of
-- its schema and has an owner, comment, DROP and a revision like the
-- others. What only a function has is one row in engine_functions: its
-- arguments, return type and body.
--
-- The body is kept as written, one SQL expression of the arguments. The
-- gateway parses and plans it again at every call under the caller's
-- active role, so a function never carries its creator's rights, and the
-- functions it calls are resolved by name when it runs. No secret is held
-- here. Read and written by the engine's application login only (default
-- privileges of the schema).
ALTER TABLE nova_engine.engine_objects DROP CONSTRAINT engine_objects_kind_check,
    ADD CONSTRAINT engine_objects_kind_check
        CHECK (kind IN ('table','view','schema','stream','task','dynamic_table','stage','pipe','function'));

CREATE TABLE nova_engine.engine_functions (
    function_id     uuid    PRIMARY KEY
                            REFERENCES nova_engine.engine_objects (object_id) ON DELETE CASCADE,
    -- Folded argument names and their LakeSpace types, in order.
    parameter_names text[]  NOT NULL CHECK (cardinality(parameter_names) <= 64),
    parameter_types text[]  NOT NULL
                            CHECK (cardinality(parameter_types) = cardinality(parameter_names)),
    return_type     text    NOT NULL CHECK (return_type <> ''),
    body            text    NOT NULL CHECK (btrim(body) <> '' AND length(body) <= 65536)
);
