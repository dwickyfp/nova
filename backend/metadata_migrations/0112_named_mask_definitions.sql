ALTER TABLE nova_meta.config_security_policies
    ADD COLUMN mask_definition jsonb CHECK (
        jsonb_typeof(mask_definition) = 'object'
        AND jsonb_typeof(mask_definition->'roles') = 'array'
        AND jsonb_typeof(mask_definition->'except_roles') = 'array');
GRANT INSERT (mask_definition), UPDATE (mask_definition)
    ON nova_meta.config_security_policies TO nova_meta_web;
