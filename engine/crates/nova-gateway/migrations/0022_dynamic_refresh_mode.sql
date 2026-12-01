ALTER TABLE nova_engine.engine_dynamic_refreshes ADD COLUMN refresh_mode text
    CHECK (refresh_mode IN ('full','incremental'));
UPDATE nova_engine.engine_dynamic_refreshes SET refresh_mode='full' WHERE target_uuid IS NOT NULL;
