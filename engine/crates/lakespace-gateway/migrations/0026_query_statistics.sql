-- A statement's counts (M6 Workspaces SQL query details): rows its scans
-- produced, bytes they read, the rows they were expected to produce (from
-- table metadata, when known) and the most memory it held at once. Written
-- when the record is closed; NULL for a statement without rows or closed
-- by another instance. Counts only: never statement text or a value read.
ALTER TABLE nova_engine.gateway_queries
    ADD COLUMN rows_scanned bigint CHECK (rows_scanned >= 0),
    ADD COLUMN bytes_read bigint CHECK (bytes_read >= 0),
    ADD COLUMN estimated_rows bigint CHECK (estimated_rows >= 0),
    ADD COLUMN peak_memory_bytes bigint CHECK (peak_memory_bytes >= 0);
