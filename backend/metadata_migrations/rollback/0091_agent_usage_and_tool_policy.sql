DROP FUNCTION IF EXISTS nova_meta.tool_usage_stats();
DROP POLICY IF EXISTS config_agents_tool_stats ON nova_meta.config_agents;
DROP POLICY IF EXISTS config_assistant_messages_tool_stats ON nova_meta.config_assistant_messages;
DROP TABLE IF EXISTS nova_meta.config_tool_policies;
DROP FUNCTION IF EXISTS nova_meta.tool_policy_guard();
DROP FUNCTION IF EXISTS nova_meta.agent_usage_detail(varchar,integer);
DROP POLICY IF EXISTS config_assistant_messages_usage_detail ON nova_meta.config_assistant_messages;
DROP POLICY IF EXISTS config_agent_runs_usage_detail ON nova_meta.config_agent_runs;
DROP POLICY IF EXISTS config_agents_usage_detail ON nova_meta.config_agents;
ALTER TABLE nova_meta.config_ai_models
    DROP COLUMN IF EXISTS output_price_per_mtok,
    DROP COLUMN IF EXISTS input_price_per_mtok,
    DROP COLUMN IF EXISTS description;
