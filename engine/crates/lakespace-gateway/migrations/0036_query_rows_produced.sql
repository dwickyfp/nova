-- The rows a statement produced (W5 R1: Query Autopilot's scan
-- amplification on LakeSpace compares them with rows_scanned). Written with
-- the other counts when the record is closed; NULL for a statement without
-- rows, closed by another instance or recorded before this column. A count
-- only: never statement text or a value read.
ALTER TABLE nova_engine.gateway_queries
    ADD COLUMN rows_produced bigint CHECK (rows_produced >= 0);
