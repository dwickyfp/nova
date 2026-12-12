-- Internal databases are dropped (grammar/ddl.md §2): `DROP DATABASE d` sets
-- the row of d `dropping` before anything in it goes, drops its schemas,
-- then removes its catalog and the row. A drop that stopped half way leaves
-- the row `dropping`: the database is served until the next `DROP DATABASE`
-- of that name finishes it, and a create of that name is refused meanwhile.
ALTER TABLE lakespace_engine.internal_databases
    DROP CONSTRAINT internal_databases_state_check,
    ADD CONSTRAINT internal_databases_state_check
        CHECK (state IN ('creating', 'ready', 'dropping'));
