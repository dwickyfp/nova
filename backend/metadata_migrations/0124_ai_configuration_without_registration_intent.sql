-- AI configuration commits without a StarRocks registration intent.
--
-- LakeSpace serves the AI_* functions in the gateway, which reads the selected
-- model alias for every batch, so there is no engine function to install and
-- the application records no ai_function_definitions/ai_function_heads rows or
-- ai.function.reconcile jobs. The deferred constraint triggers from 0008 still
-- refused any runtime alias, provider or model change whose snapshot had no
-- recorded intent ("AI configuration requires its registration intent"), so
-- they are dropped. The function nova_meta.ai_configuration_complete() and the
-- definition tables stay as history; the reversal restores the triggers.
-- The migrator runs this in maintenance, as the schema owner.
DROP TRIGGER ai_alias_configuration_complete ON nova_meta.config_model_aliases;
DROP TRIGGER ai_provider_configuration_complete ON nova_meta.config_ai_providers;
DROP TRIGGER ai_model_configuration_complete ON nova_meta.config_ai_models;
