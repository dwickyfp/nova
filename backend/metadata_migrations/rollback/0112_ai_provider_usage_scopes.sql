REVOKE INSERT (agents_enabled, sql_functions_enabled),
    UPDATE (agents_enabled, sql_functions_enabled)
    ON nova_meta.config_ai_providers FROM nova_meta_web;
ALTER TABLE nova_meta.config_ai_providers
    DROP COLUMN sql_functions_enabled,
    DROP COLUMN agents_enabled;
