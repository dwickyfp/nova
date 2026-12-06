-- A statement's CPU time (accepted UI deviation 51b, the Cost page): the
-- milliseconds its plan's operators spent computing, summed over operators
-- and partitions. Written with the other counts when the record is closed;
-- NULL for a statement without rows, closed by another instance or recorded
-- before this column. A count only: never statement text or a value read.
ALTER TABLE nova_engine.gateway_queries
    ADD COLUMN cpu_time_ms bigint CHECK (cpu_time_ms >= 0);
