ALTER TABLE nova_meta.config_ai_search_sync_state
    ADD COLUMN files_processed_percent smallint CHECK (files_processed_percent BETWEEN 0 AND 100);
GRANT UPDATE (files_processed_percent) ON nova_meta.config_ai_search_sync_state TO nova_meta_maintenance;
