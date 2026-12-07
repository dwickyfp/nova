-- Reverses 0124_ai_configuration_without_registration_intent.sql. Run only by
-- the metadata migrator (--revert 124), in maintenance, as the schema owner.
CREATE CONSTRAINT TRIGGER ai_alias_configuration_complete AFTER INSERT OR UPDATE
    ON nova_meta.config_model_aliases DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION nova_meta.ai_configuration_complete();
CREATE CONSTRAINT TRIGGER ai_provider_configuration_complete AFTER INSERT OR UPDATE
    ON nova_meta.config_ai_providers DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION nova_meta.ai_configuration_complete();
CREATE CONSTRAINT TRIGGER ai_model_configuration_complete AFTER INSERT OR UPDATE
    ON nova_meta.config_ai_models DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION nova_meta.ai_configuration_complete();
