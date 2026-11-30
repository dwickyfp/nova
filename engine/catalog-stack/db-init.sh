#!/bin/sh
# First start of catalog-db only (docker-entrypoint-initdb.d): the Polaris
# schema, its owner login (admin tool only) and the server's data-only login.
set -eu
psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
  -v owner_pw="$POLARIS_OWNER_PASSWORD" -v app_pw="$POLARIS_APP_PASSWORD" <<'SQL'
CREATE ROLE polaris_owner LOGIN PASSWORD :'owner_pw';
CREATE ROLE polaris_app LOGIN PASSWORD :'app_pw';
REVOKE ALL ON DATABASE polaris FROM PUBLIC;
GRANT CONNECT ON DATABASE polaris TO polaris_owner, polaris_app;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA polaris_schema AUTHORIZATION polaris_owner;
GRANT USAGE ON SCHEMA polaris_schema TO polaris_app;
ALTER DEFAULT PRIVILEGES FOR ROLE polaris_owner IN SCHEMA polaris_schema
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO polaris_app;
ALTER DEFAULT PRIVILEGES FOR ROLE polaris_owner IN SCHEMA polaris_schema
  GRANT USAGE, SELECT ON SEQUENCES TO polaris_app;
SQL
