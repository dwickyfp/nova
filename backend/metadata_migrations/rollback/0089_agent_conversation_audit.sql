DROP FUNCTION IF EXISTS nova_meta.agent_conversation_messages(varchar);
DROP FUNCTION IF EXISTS nova_meta.agent_conversation_list(varchar,integer);
DROP POLICY IF EXISTS config_assistant_messages_conversation_read ON nova_meta.config_assistant_messages;
DROP POLICY IF EXISTS config_assistant_threads_conversation_read ON nova_meta.config_assistant_threads;
DROP FUNCTION IF EXISTS nova_meta.agent_conversation_auditor();
