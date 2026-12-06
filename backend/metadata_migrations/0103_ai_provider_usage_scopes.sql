-- Frame 60d: an administrator can keep an active provider away from user
-- agents or from SQL AI functions. Global is_active stays absolute.
ALTER TABLE nova_meta.config_ai_providers
    ADD COLUMN agents_enabled boolean NOT NULL DEFAULT true,
    ADD COLUMN sql_functions_enabled boolean NOT NULL DEFAULT true;

GRANT INSERT (agents_enabled, sql_functions_enabled),
    UPDATE (agents_enabled, sql_functions_enabled)
    ON nova_meta.config_ai_providers TO nova_meta_web;
