-- Reverses migrations/0038_connection_scheme.sql. Run as the schema owner, in
-- one transaction, then delete its row from the schema's schema_migrations.
-- Refused while a connection holds a `lakespace://` reference: change those
-- first.
ALTER TABLE nova_engine.engine_connections
    DROP CONSTRAINT engine_connections_secret_ref_check,
    ADD CONSTRAINT engine_connections_secret_ref_check
        CHECK (length(secret_ref) <= 1100 AND (
            secret_ref ~ '^(aws|aws-sm|secretsmanager|aws_secrets_manager)://[A-Za-z0-9_/+=.@:-]+$'
            OR secret_ref ~ '^nova://[A-Za-z_][A-Za-z0-9_]{0,127}$'
            OR secret_ref ~ '^arn:aws[a-z-]*:secretsmanager:[a-z0-9-]+:[0-9]{12}:secret:[A-Za-z0-9_/+=.@-]+$'));
