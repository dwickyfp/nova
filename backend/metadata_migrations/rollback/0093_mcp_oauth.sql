DROP FUNCTION IF EXISTS nova_meta.mcp_oauth_forget_user(varchar);
DROP TABLE IF EXISTS nova_meta.config_mcp_oauth_tokens;
DROP TABLE IF EXISTS nova_meta.config_mcp_oauth_pending;
ALTER TABLE nova_meta.config_mcp_servers
    DROP COLUMN IF EXISTS oauth_client_secret,
    DROP COLUMN IF EXISTS oauth_config,
    DROP COLUMN IF EXISTS auth_mode;
DROP FUNCTION IF EXISTS nova_meta.mcp_oauth_write_guard();
