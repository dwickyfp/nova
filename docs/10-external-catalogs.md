# Module 10: External Catalogs

> Reach data that lives outside LakeSpace: connections, linked databases and
> the catalog metadata LakeSpace keeps about them.

> **Implementation status.** LakeSpace runs one engine, the LakeSpace gateway.
> Its own data is in **LakeSpace databases**: Iceberg v3 tables in the Polaris
> catalog, created with `CREATE DATABASE` (shown as **LakeSpace (internal)**
> in **Add catalog**). An external source is registered as a **connection**,
> and a PostgreSQL connection can be read as a **linked database**
> (`CREATE DATABASE … FROM CONNECTION`). Connections are managed on the
> **Connections** page (`/connections`).
>
> The engine-side external catalogs of StarRocks (`CREATE EXTERNAL CATALOG`
> for Hive, Iceberg, Hudi, Delta Lake, Paimon, JDBC, Elasticsearch and
> Unified, with their metastore and `aws.s3.*` storage properties) were removed
> with StarRocks at the W5 cutover. The gateway grammar has no
> `CREATE EXTERNAL CATALOG`, `SHOW CATALOGS`, `SHOW CREATE CATALOG` or
> `REFRESH EXTERNAL TABLE`.

---

## Connections

A connection is an account-level object with a one-part name, kept by the
gateway in its coordinator's engine database
(`lakespace_engine.engine_connections`)
([DDL grammar](architecture/native-engine/grammar/ddl.md), section 5).

```sql
CREATE CONNECTION sales_source
  TYPE = POSTGRES
  ENDPOINT = 'pg.example.internal:5432/sales'
  SECRET = 'lakespace://sales_source'
  COMMENT = 'Sales OLTP, read-only account';

SHOW CONNECTIONS;
DESCRIBE CONNECTION sales_source;
ALTER CONNECTION sales_source SET COMMENT = 'Sales OLTP';
DROP CONNECTION sales_source;
```

- `CREATE CONNECTION` needs `CREATE CONNECTION` on the account; the creating
  role owns the connection. `SHOW` and `DESCRIBE` list only connections the
  role owns or holds `USAGE` on; to any other role a connection does not
  exist. `ALTER` and `DROP` need ownership. `TYPE` is fixed at creation.
- `SECRET` is a **reference**, never a value:
  - `aws://<name>` (or `aws-sm://`, `secretsmanager://`,
    `aws_secrets_manager://`) or an AWS Secrets Manager ARN, for a secret
    your administrator stores; the secret holds
    `{"username": ..., "password": ...}`;
  - `lakespace://<connection>`, for credentials entered through LakeSpace
    (the Connections page or
    `PUT /api/v1/catalog/connections/{name}/credentials`). They are stored
    Fernet-encrypted in `lakespace_meta.catalog_connection_credentials` and
    never read back. A connection created before the rebrand may still report
    the earlier managed scheme; LakeSpace reads it as `lakespace://` and never
    writes it (`backend/app/modules/catalog/legacy_connections.py`).

  Anything else is `LAKESPACE_INVALID_PROPERTY`, and so is an `ENDPOINT` with
  user information or a query string; neither error repeats the value.
- `DESCRIBE CONNECTION` returns `name`, `type`, `endpoint`, `secret` (the
  reference), `object_id`, `endpoint_revision`, `owner_role`, `created_at`
  and `comment`.

## Linked databases (PostgreSQL)

```sql
CREATE DATABASE sales FROM CONNECTION sales_source;
SELECT * FROM sales.public.orders LIMIT 10;
```

- Needs account-level `CREATE DATABASE` and access to the PostgreSQL
  connection. Readers need access to the linked database, the connection and
  the table; the gateway's grants, row access policies and masks apply as for
  any table.
- A linked database is read-only: `INSERT`, `INSERT OVERWRITE`, `UPDATE`,
  `DELETE` and `MERGE` into it fail, also inside a transaction, and nothing is
  written to the source. Drop the link before dropping its connection.
- The gateway reads the source with the credential entered for the
  connection. When an administrator enters it, LakeSpace binds it to the
  gateway connection of the same name and endpoint (`DESCRIBE CONNECTION`,
  `catalog/postgres_binding.py`), and only the gateway can fetch it, over TLS
  (`catalog/credential_broker.py`). If the source endpoint changes, enter the
  credentials again.
- The PostgreSQL reader supports boolean, integer, floating-point, text,
  varchar and bytea columns; a relation with another type cannot be read yet.

## Connections page and the catalog store

The app keeps its own registry of connections in
`lakespace_meta.catalog_connections` (`backend/app/modules/catalog/`): type,
host, port, database, non-secret driver options, owner, comment and the
secret reference. Source types are one `CatalogSource` subclass each in
`catalog/sources/` (listed in `SOURCES`):

| Type | Endpoint | Credential |
|------|----------|------------|
| `starrocks` | `host[:port]` of another StarRocks cluster (its FE query port, default 9030) | user + password |
| `postgres` | `host[:port]/database[?sslmode=...]` | user + password |
| `snowflake` | `account/DATABASE?warehouse=WH[&role=ROLE]` | user + programmatic access token |
| `iceberg` | `http[s]://host[:port][/path]?warehouse=...&s3_endpoint=...&s3_region=...` | storage access key pair |

A StarRocks cluster here is an *external source* a user connects to; it is not
part of LakeSpace.

- **Who can manage them.** Every connection operation (create, list,
  describe, enter credentials, drop) requires an active security-admin role
  (`ACCOUNTADMIN`, `SECURITYADMIN`). Refusals are audited. The check runs
  before any credential is resolved.
- **The Connections page** lists each connection by name, type, credential
  status (stored in LakeSpace, secret store, or missing), the catalogs built
  from it, and its owner. No response carries an endpoint, a reference, or a
  credential.
- **REST.** `GET/POST /api/v1/catalog/connections`,
  `GET/DELETE /api/v1/catalog/connections/{name}`,
  `PUT /api/v1/catalog/connections/{name}/credentials`,
  `PUT/DELETE /api/v1/catalog/connections/{name}/write-credentials`,
  `POST /api/v1/catalog/foreign-catalogs`.
- **Foreign catalogs.** `POST /api/v1/catalog/foreign-catalogs` (and **Add
  catalog** for a StarRocks, PostgreSQL, Snowflake or Iceberg source) still
  builds an engine `CREATE EXTERNAL CATALOG` statement from the connection
  and runs it as the caller. The gateway has no such statement, so on
  LakeSpace use a linked database for PostgreSQL.
- **Catalog sync.** For a catalog built from a connection, the sync reads the
  databases, relations and columns from the source itself with the
  connection's credential (`CatalogSource.harvest`) and stores them in
  `lakespace_meta.catalog_objects` / `catalog_columns`, recording each run in
  `catalog_sync_runs`. LakeSpace's own databases are not harvested: Database
  Explorer and search read them live in the caller's gateway session.
  `REFRESH CATALOG <name>` (security admin) syncs one catalog now.
- **Catalog metadata.** Catalog objects can be described, owned, tagged,
  classified, searched, and appear in lineage, the same as LakeSpace tables.
  The store only describes; every user-facing read still lists objects
  through the caller's session first.

## Writing to PostgreSQL and Snowflake from a notebook (write-back)

SQL keeps external data read-only. A LakeSpace Notebook can write with
`con.write(...)` and `con.merge_into(...)`, which LakeSpace carries out itself
([notebook architecture](arch-20-lakespace-notebook.md#catalogs-and-writes-lakespace)):

- a security admin gives the connection a **write credential** (Catalog →
  Connections → ⋯ → Notebook writes, or
  `PUT /api/v1/catalog/connections/{name}/write-credentials`). It is stored
  encrypted in `lakespace_meta.catalog_connection_write_credentials`, separate
  from the read credential, and never returned. Use an account limited to the
  tables notebooks may change;
- each write is checked with the gateway for the caller's active role on the
  exact `catalog.schema.table` before the credential is read: INSERT to
  append, INSERT and UPDATE to merge, DELETE to overwrite or delete matches;
- the write is one transaction on the source and is audited
  (`catalog_writeback`) with its row counts;
- LakeSpace opens this connection itself. When the backend reaches the source
  by another host name than the rest of the stack, `CATALOG_DIRECT_HOSTS` maps
  the host for LakeSpace's own connections (write-back and metadata reads).

To copy external data into LakeSpace tables, use `INSERT … SELECT`,
`CREATE TABLE … AS SELECT` or `MERGE INTO lakespace_table USING
linked_db.schema.table …` ([MERGE INTO](02-sql-worksheet.md#merge-into)).

## Credential security

The invariant (AGENTS.md §2) is that credentials never appear in an API
response, log, metadata row, audit row, or frontend state.

1. **References, not secrets.** A connection row holds only `secret_ref`; a
   bare value such as `user:password` is refused as a reference, and an
   endpoint with `user@`, a URL scheme, or a credential option is refused.
2. **Write-only entry.** Credentials entered through LakeSpace are encrypted
   at rest and never returned; nothing in the API returns an endpoint, a
   reference or a credential.
3. **Redaction.** `redact_sql_credentials` covers the whole credential family
   (`access_key`, `secret_key`, `session_token`, `shared_key`, `private_key`,
   `password`, `credential`, …) for any statement or engine message that
   reaches a response or the audit log; sync errors are redacted before they
   are stored.
4. **Resolved late.** A connection credential is resolved only inside the
   request or sync that needs it, and for linked databases only by the
   gateway through the broker.
