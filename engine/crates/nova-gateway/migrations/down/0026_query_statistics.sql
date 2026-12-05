ALTER TABLE nova_engine.gateway_queries
    DROP COLUMN peak_memory_bytes,
    DROP COLUMN estimated_rows,
    DROP COLUMN bytes_read,
    DROP COLUMN rows_scanned;
