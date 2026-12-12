-- Reverses migrations/0039_internal_database_drop.sql. Run as the schema
-- owner, in one transaction, then delete its row from the schema's
-- schema_migrations. Refused while a database is being dropped: finish
-- those drops (run DROP DATABASE again) first.
ALTER TABLE lakespace_engine.internal_databases
    DROP CONSTRAINT internal_databases_state_check,
    ADD CONSTRAINT internal_databases_state_check
        CHECK (state IN ('creating', 'ready'));
