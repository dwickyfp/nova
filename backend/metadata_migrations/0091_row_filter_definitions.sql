ALTER TABLE nova_meta.config_security_policies
    ADD COLUMN row_filter_definitions jsonb CHECK (
        jsonb_typeof(row_filter_definitions) = 'object'
        AND jsonb_typeof(row_filter_definitions->'named') = 'object');
GRANT INSERT (row_filter_definitions), UPDATE (row_filter_definitions)
    ON nova_meta.config_security_policies TO nova_meta_web;
