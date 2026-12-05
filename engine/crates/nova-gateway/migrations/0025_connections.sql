-- Connections (grammar/ddl.md §5, NSQL-DDL-021): account-level objects that
-- name an external source by type and endpoint, and the secret that
-- authenticates to it by reference only.
--
-- `secret_ref` is a reference into the secret store the control plane
-- already resolves storage and catalog connections through: `aws://...`
-- (and its aliases), an AWS Secrets Manager ARN, or `nova://<connection>`
-- for a credential entered through Nova and kept encrypted there. The
-- engine never stores, resolves or returns a secret value; the CHECK below
-- refuses a row whose reference is not one of those forms, so a credential
-- cannot be written here even by a caller that skips the planner's check.
--
-- A connection is owned by the role that created it. Every change is a
-- compare-and-swap on `revision`. Read and written by the engine's
-- application login only (default privileges of the schema).
CREATE TABLE nova_engine.engine_connections (
    connection_id   uuid        PRIMARY KEY,
    connection_name text        NOT NULL UNIQUE
                                CHECK (connection_name <> '' AND length(connection_name) <= 255),
    connector_type  text        NOT NULL
                                CHECK (connector_type IN ('POSTGRES', 'STARROCKS', 'SNOWFLAKE', 'S3', 'GCS', 'AZURE')),
    endpoint        text        NOT NULL
                                CHECK (endpoint <> '' AND endpoint !~ '[[:space:]?#]'),
    secret_ref      text        NOT NULL
                                -- PostgreSQL bounds a regex repetition at 255, so
                                -- the length is checked on its own.
                                CHECK (length(secret_ref) <= 1100 AND (
                                    secret_ref ~ '^(aws|aws-sm|secretsmanager|aws_secrets_manager)://[A-Za-z0-9_/+=.@:-]+$'
                                    OR secret_ref ~ '^nova://[A-Za-z_][A-Za-z0-9_]{0,127}$'
                                    OR secret_ref ~ '^arn:aws[a-z-]*:secretsmanager:[a-z0-9-]+:[0-9]{12}:secret:[A-Za-z0-9_/+=.@-]+$')),
    owner_role      text        CHECK (owner_role <> ''),
    comment         text,
    created_at      timestamptz NOT NULL DEFAULT now(),
    altered_at      timestamptz NOT NULL DEFAULT now(),
    revision        bigint      NOT NULL DEFAULT 1 CHECK (revision > 0)
);
