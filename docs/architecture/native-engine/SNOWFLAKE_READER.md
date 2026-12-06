# Native Snowflake reader: design note (after W5)

Status: design accepted, implementation postponed until after W5 (owner
decision, 2026-12-06). Production does not need Snowflake at W5, so this
reader is not a W5 prerequisite and R18 closes with PostgreSQL alone. When
the StarRocks JDBC catalogs are removed at W5, LakeSpace serves no Snowflake
catalog until this reader is delivered. Nothing here is implemented. It
follows the PostgreSQL reader (NSQL-DDL-020, #589), which is the reference
for every boundary below unless a section says otherwise. Section 9 records
the owner's decisions, which replace the alternatives discussed in earlier
sections.

## 1. Problem

Snowflake data reaches LakeSpace today through a StarRocks JDBC catalog
(`backend/app/modules/catalog/sources/snowflake.py`). R18 removes the
StarRocks JDBC catalogs at W5, so after W5 Snowflake needs a native,
read-only reader in the gateway. PostgreSQL already has one: a linked database
created with `CREATE DATABASE ... FROM CONNECTION` reads through a
credential the control plane vends per query
([W5 plan, PostgreSQL reader credential boundary](W5_CUTOVER_PLAN.md#postgresql-reader-credential-boundary)).

## 2. Scope

In scope:

- `CREATE DATABASE name FROM CONNECTION source` for a connection of type
  `SNOWFLAKE`, read as `name.schema.table`.
- Scans of tables and views with projection, simple filter and `LIMIT`
  pushdown, as the PostgreSQL reader does.
- The same refusals as PostgreSQL: every DML on a linked table fails
  before the source is opened (NSQL-DML-013), and a role without `USAGE` on
  the linked database or its connection is refused first.

Out of scope for the first change: writes (notebook write-back keeps its
own path), `VARIANT`/`OBJECT`/`ARRAY`/`GEOGRAPHY`/`VECTOR` columns (section
6), query pushdown beyond one table, and private-link host names
(section 9).

## 3. Shape: reuse the PostgreSQL path

| Part | PostgreSQL (built) | Snowflake (proposed) |
|---|---|---|
| Engine object | `engine_connections` row, `TYPE=POSTGRES`, `ENDPOINT='host:port/db'` | Same table, `TYPE=SNOWFLAKE`, `ENDPOINT='account/DATABASE?warehouse=WH&role=ROLE'`, the format the catalog source already uses |
| Link | `linked_databases` row bound to `connection_id`, created only at the connection's current `endpoint_revision` | Same table. `create_link` in `lakespace-sql` and the insert in `source_connections.rs` stop refusing the `SNOWFLAKE` type |
| Session check | `LinkedCatalog` in `lakespace-sql`: authorize link, refuse writes, register per-query providers | Unchanged. The trait is not connector-specific |
| Credential | Ed25519-signed vend to the control plane, 15 s lifetime, single-use nonce, audited | Same token shape with a Snowflake operation and binding (section 5) |
| Transport | `tokio-postgres` over verified TLS | Snowflake SQL API v2 over `reqwest` with verified TLS (section 4) |
| Scan | `PostgresTable`: `SELECT` built by the gateway, never user SQL | `SnowflakeTable`, same rule |

The gateway dispatches on `connector_type` in `source_connections.rs`
(`LinkedCatalog::table`): `POSTGRES` opens the PostgreSQL reader and
`SNOWFLAKE` the new one. Any other type keeps failing with
`LAKESPACE_FEATURE_UNSUPPORTED`.

## 4. Transport: Snowflake SQL API v2

Recommendation: call the documented SQL API (`POST /api/v2/statements`) from
the gateway with `reqwest`, which the gateway already uses for the
PostgreSQL broker.

- It accepts a programmatic access token (PAT) as a bearer token, with
  `X-Snowflake-Authorization-Token-Type: PROGRAMMATIC_ACCESS_TOKEN`, and a
  key-pair JWT with `KEYPAIR_JWT`
  ([SQL API authentication](https://docs.snowflake.com/en/developer-guide/sql-api/authenticating)).
- The request body carries `database`, `schema`, `warehouse` and `role`, so
  the session context comes from the bound endpoint, not from SQL text.
  `parameters` set `TIMEZONE` to `UTC`, `MULTI_STATEMENT_COUNT` to `1` and
  `QUERY_TAG` to the LakeSpace query ID, so a Snowflake query can be traced
  to its LakeSpace audit record without sending the principal's name.
- Results come back as `jsonv2`: column metadata in
  `resultSetMetaData.rowType` and the rows in partitions, the first inline
  and the rest from `GET /api/v2/statements/{handle}?partition=n`
  ([handling responses](https://docs.snowflake.com/en/developer-guide/sql-api/handling-responses)).
  The scan streams partitions in order and converts each to one Arrow
  batch, so memory stays bounded by one partition.
- A statement still running after the synchronous wait returns `202` with a
  handle. The reader polls that handle, and cancellation of the LakeSpace
  query calls `POST /api/v2/statements/{handle}/cancel`. The request sets the
  statement `timeout` from the gateway's query deadline.

Alternatives considered:

- **ADBC Snowflake driver.** It returns Arrow directly and is faster for wide
  scans. It is a Go shared library loaded through FFI. It brings its own TLS
  and proxy handling, so the gateway's controls (pinned roots, no proxy, no
  redirects, bounded timeouts) would no longer cover the connection. It also
  adds a native artifact to the gateway image, `cargo deny` and the SBOM.
  Rejected for the first version. Revisit if the JSON conversion cost is
  measured as the bottleneck.
- **Community Rust connectors.** They use the drivers' undocumented login
  and query endpoints. Rejected.

## 5. Credential and binding

The control plane vends the source credential per query, as it does for
PostgreSQL. The gateway keeps no credential cache.

- New operation `vend_snowflake_reader`, audience
  `lakespace-control/catalog/snowflake-reader`, route `/snowflake-reader` on
  the same private HTTPS listener. The token is signed with the existing
  gateway callback key and carries the same claims (principal, active role,
  session, security-context version, nonce, 15 s lifetime). In place of
  `host`, `port` and `database` it carries `account`, `database`,
  `warehouse` and `role`, all taken from the engine connection.
- `SnowflakeBinding` mirrors `PostgresBinding`. When an administrator enters
  the credential in **Manage connections**, the control plane reads the
  engine connection with `DESCRIBE CONNECTION` and records its
  `connection_id`, `endpoint_revision`, account, database, warehouse and
  role next to the ciphertext. A metadata migration adds
  `bound_warehouse` and `bound_role` to `catalog_connection_credentials`
  (both null for PostgreSQL rows) and widens the binding `CHECK`. The
  endpoint-change trigger also clears the binding when `options_json`
  changes, so a changed warehouse or role needs the credential entered
  again.
- The vend checks the saved binding against every claim, consumes the
  nonce, writes a redacted audit record (`VEND_SNOWFLAKE_READER`), and
  returns the user name and token in the same length-prefixed body.

Credential type is an owner decision:

- **PAT (current decision, 2026-11-06).** Snowflake connections authenticate
  with a user name and a PAT entered as the password, so no new entry flow
  is needed. The gateway holds a long-lived bearer token for the length of
  one query. Deployment requires the PAT to be created with
  `ROLE_RESTRICTION` set to the reader role, with an expiry
  (`DAYS_TO_EXPIRY`), and, as Snowflake requires by default, for a user under
  a network policy that admits the gateway's egress address
  ([PAT prerequisites](https://docs.snowflake.com/en/user-guide/programmatic-access-tokens)).
- **Key pair, with the JWT minted by the control plane (proposed
  alternative).** The control plane keeps the private key and returns a
  `KEYPAIR_JWT` that expires shortly after the query deadline. The gateway
  then never holds a reusable secret. This needs a key-pair entry flow in
  **Manage connections** and a decision to reverse the PAT choice.

Zeroization covers the gateway's own buffers, as it does for PostgreSQL.
`reqwest` and `hyper` copy the `Authorization` header internally and offer
no API to erase it. The W5 plan records this as an accepted limit.

## 6. Types

The schema comes from `DESC TABLE` on the qualified name, which reads
metadata without resuming the warehouse. A relation with a column outside
this table is refused with `LAKESPACE_FEATURE_UNSUPPORTED`, which is how the
PostgreSQL reader handles types it does not read yet.

| Snowflake | Arrow | Notes |
|---|---|---|
| `NUMBER(p,0)`, p ≤ 18 | `Int64` | |
| `NUMBER(p,s)` otherwise | `Decimal128(p,s)` | Parsed from the decimal string, never through a float |
| `FLOAT` | `Float64` | `inf`, `-inf` and `NaN` strings mapped |
| `VARCHAR`, `CHAR`, `STRING`, `TEXT` | `Utf8` | |
| `BOOLEAN` | `Boolean` | |
| `BINARY` | `Binary` | Hex in `jsonv2` |
| `DATE` | `Date32` | Days since the epoch in `jsonv2` |
| `TIME(n)` | `Time64(ns)` | Seconds with fraction |
| `TIMESTAMP_NTZ(n)` | `Timestamp(ns, None)` | |
| `TIMESTAMP_LTZ(n)`, `TIMESTAMP_TZ(n)` | `Timestamp(ns, "UTC")` | `TIMESTAMP_TZ` arrives with an offset. It is converted to UTC and the offset is not kept |

`VARIANT`, `OBJECT` and `ARRAY` can map to LakeSpace `VARIANT` now that it
exists (NSQL-TYPE-009). They follow in a second change with their own
round-trip tests.

## 7. Pushdown and names

- The gateway builds `SELECT <projected columns> FROM "DB"."SCHEMA"."TABLE"
  WHERE <pushed filters> LIMIT n`. It pushes the same filter forms as the
  PostgreSQL reader (comparisons of a column with a literal, combined with
  `AND`) and quotes every identifier and literal. User SQL is never sent to
  Snowflake.
- Snowflake folds unquoted names to upper case, while LakeSpace names are
  usually lower case. The reader resolves a schema or table name by exact
  match first, then by a single case-insensitive match from `SHOW SCHEMAS` or
  `SHOW TABLES`/`SHOW VIEWS`, and refuses an ambiguous name. This rule needs
  confirmation before implementation.
- Every scan resumes the connection's warehouse and spends credits. Metadata
  reads (`SHOW`, `DESC`) do not. The user docs say this.

## 8. Failure and recovery

- The broker refuses or is unreachable: the query fails with
  `LAKESPACE_PERMISSION_DENIED` or `LAKESPACE_RESOURCE_EXHAUSTED`. The error
  never contains the endpoint, user name or token.
- Snowflake returns an error: the reader maps authentication failures to
  permission denied and other SQL API errors to a generic read failure. It
  logs the Snowflake query ID, never the statement text.
- A statement exceeds the deadline: it is cancelled through the API, and
  the query fails as timed out. Retrying is safe because the reader only reads.

## 9. Decisions (owner, 2026-12-06)

1. **Credential: key pair, not a stored PAT.** The control plane holds the
   private key and, through the credential broker, mints a short-lived
   `KEYPAIR_JWT` for each authorized scan. The token is bound to the caller
   and the connection by the vend claims (section 5). The gateway never
   receives a reusable secret. This replaces the PAT choice of 2026-11-06
   for the reader. The StarRocks JDBC catalog keeps its PAT until it is
   removed.
2. **Names.** An unquoted identifier resolves to Snowflake upper case. A
   quoted identifier is used exactly as written. When an unquoted name has
   no upper-case object but objects differing only in case exist, the
   statement fails with `LAKESPACE_AMBIGUOUS_NAME` and a hint to quote the
   name as written in Snowflake.
3. **Private link.** A private-link host is allowed only when the
   `CONNECTION` names it explicitly. The gateway checks it against an
   allowlist in its configuration and verifies its TLS certificate. Without
   an explicit host, the reader uses the account's public host.
4. **Semi-structured types.** `VARIANT`, `OBJECT` and `ARRAY` map to
   LakeSpace `VARIANT` (NSQL-TYPE-009) in the first change, with round-trip
   tests. `GEOGRAPHY` and `VECTOR` stay refused.

The contract test runs in CI against a recorded or mocked SQL API v2
server. Live acceptance waits for a Snowflake account from the owner.

## 10. Acceptance

- Unit tests: endpoint and binding validation, `DESC TABLE` type parsing,
  `jsonv2` conversion for every type in section 6, SQL generation and
  quoting, and refusal of unsupported types.
- Gateway integration test in CI with a local TLS server that implements
  the SQL API calls the reader makes (submit, poll, partition, cancel). It
  checks session context, `QUERY_TAG`, partition order, cancellation, and
  that writes are refused before any request is sent.
- Control-plane tests for the vend: claims bound to the saved binding,
  single-use nonce, audit on success and refusal, and invalidation when the
  endpoint or options change.
- Live acceptance against a Snowflake account with a read-only role, run by
  the deployment owner. It needs an account, because the earlier trial
  fixture has expired.
- Before release, for each Snowflake source a deployment wants to link,
  compare reads through the linked database with the same query run in
  Snowflake under the same role. The W5 copy has no Snowflake catalog to
  compare, because the JDBC catalogs are gone by then.
- Conformance: Snowflake links are evidence for NSQL-DDL-020 and
  NSQL-DML-013. A new ID is added only if the grammar changes.
