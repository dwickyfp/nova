-- Connections reference a credential entered through LakeSpace as
-- `lakespace://<connection>` (rebrand R8c). A connection created before keeps
-- its earlier reference, which stays valid and is read the same way
-- (`lakespace-sql/src/legacy.rs`); nothing writes it any more. The other
-- reference forms are unchanged (0025_connections.sql).
ALTER TABLE nova_engine.engine_connections
    DROP CONSTRAINT engine_connections_secret_ref_check,
    ADD CONSTRAINT engine_connections_secret_ref_check
        CHECK (length(secret_ref) <= 1100 AND (
            secret_ref ~ '^(aws|aws-sm|secretsmanager|aws_secrets_manager)://[A-Za-z0-9_/+=.@:-]+$'
            OR secret_ref ~ '^lakespace://[A-Za-z_][A-Za-z0-9_]{0,127}$'
            OR secret_ref ~ '^nova://[A-Za-z_][A-Za-z0-9_]{0,127}$'
            OR secret_ref ~ '^arn:aws[a-z-]*:secretsmanager:[a-z0-9-]+:[0-9]{12}:secret:[A-Za-z0-9_/+=.@-]+$'));
