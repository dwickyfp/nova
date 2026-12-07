-- Internal databases (grammar/ddl.md §2): `CREATE DATABASE d` makes a
-- database the deployment's own Iceberg catalog serves, as a catalog of its
-- own (`warehouse`) under its own lake folder. A row holds no address,
-- storage setting or credential: the gateway takes those from its
-- configuration.
--
-- A row is written in state `creating` before the catalog is made, and set
-- `ready` once it is served, so a create that stopped half way is finished
-- by the next `CREATE DATABASE` of that name rather than left behind.
-- Read and written by the engine's application login only (default
-- privileges of the schema).
CREATE TABLE nova_engine.internal_databases (
    database_name text        PRIMARY KEY
                              CHECK (database_name ~ '^[a-z][a-z0-9_]{0,62}$'),
    warehouse     text        NOT NULL UNIQUE
                              CHECK (warehouse ~ '^[a-z][a-z0-9_]{0,254}$'),
    owner_role    text        NOT NULL CHECK (owner_role <> ''),
    state         text        NOT NULL DEFAULT 'creating'
                              CHECK (state IN ('creating', 'ready')),
    created_at    timestamptz NOT NULL DEFAULT now()
);
