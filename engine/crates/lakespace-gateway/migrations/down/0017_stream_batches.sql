-- Reverses migrations/0017_stream_batches.sql. Run as the schema owner, in
-- one transaction, then delete its row from nova_engine.schema_migrations.
-- Removes the batch records; stream offsets and sink tables are untouched.
-- Run it only while no consuming statement is in flight: a CLAIMED batch
-- whose sink commit is unresolved loses the record that resolves it.
DROP TABLE nova_engine.engine_stream_batches;
