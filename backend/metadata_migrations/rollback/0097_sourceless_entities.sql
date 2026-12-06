-- Reverses 0097_sourceless_entities.sql. Run only by the metadata migrator
-- (--revert 97), in maintenance, as the schema owner. Refuses while a
-- sourceless entity exists, because relation_name cannot be NOT NULL again.
DO $check$
BEGIN
    IF EXISTS (SELECT 1 FROM nova_meta.config_entities WHERE relation_name IS NULL) THEN
        RAISE EXCEPTION 'Sourceless entities exist; deprecate and remove them first';
    END IF;
END
$check$;
DROP TRIGGER config_entities_source_guard ON nova_meta.config_entities;
DROP FUNCTION nova_meta.entity_source_guard();
REVOKE INSERT (key_types,owner_role) ON nova_meta.config_entities FROM nova_meta_web;
ALTER TABLE nova_meta.config_entities
    DROP COLUMN owner_role,
    DROP COLUMN key_types,
    ALTER COLUMN relation_name SET NOT NULL;
