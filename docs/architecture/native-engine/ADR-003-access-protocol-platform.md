# ADR-003: Access, protocol and platform for the LakeSpace engine

- Status: **accepted.** The owner decided all five questions on 2026-11-30.
  This ADR records target decisions for the LakeSpace (Rust) engine. Nothing in it
  is active product behavior yet. StarRocks, its authentication and the
  patched FE with Ranger stay the product path until the cutover (roadmap wave
  W5). Until then, the root engineering contract (`AGENTS.md`) still governs
  the running product.
- Date: 2026-11-30.
- Scope: how users authenticate, how authorization is decided and enforced,
  which client protocols LakeSpace serves, what happens to existing StarRocks data,
  and the production topology, once the Rust engine replaces StarRocks.
- Related:
  - [ADR-001](ADR-001-engine-strategy.md): engine strategy. This ADR decides ADR-001 Q5, Q6, Q7 and Q9.
  - [ADR-002](ADR-002-lakespace-sql-dialect.md): LakeSpace SQL dialect. This ADR changes where ADR-002's policies are enforced.

## Decisions

| # | Question | Decision |
|---|---|---|
| D1 | Authorization (ADR-001 Q7) | **A LakeSpace policy engine in Rust plus Polaris RBAC replaces Ranger.** Snowflake-style `GRANT`/`ROLE` metadata lives in LakeSpace PostgreSQL. Row access and masking policies (ADR-002) are enforced by the LakeSpace planner. Decisions and refusals are written to LakeSpace's `audit_log`. Polaris RBAC with credential vending is the second layer on storage. **Existing Ranger policies are migrated.** Ranger stays until the StarRocks cutover (W5). |
| D2 | Client protocol (ADR-001 Q5) | **The MySQL wire protocol stays** (the proxy on port 4406), and **Flight SQL is added.** After cutover the proxy talks to the Rust gateway instead of StarRocks. |
| D3 | Authentication after StarRocks (ADR-001 Q6) | **LakeSpace's own user store in PostgreSQL.** OIDC is optional later. |
| D4 | Existing data | **All existing StarRocks tables are migrated to Iceberg v3** in W5. |
| D5 | Production topology (ADR-001 Q9) | **Single-host Compose, as today.** |

## Consequences

### D1: LakeSpace policy engine

1. **Privilege model.** Roles, role hierarchy, users' role grants and object privileges are LakeSpace control metadata in PostgreSQL (`lakespace_control.lakespace_meta`). They change through the `GRANT`/`REVOKE` and role statements of the LakeSpace dialect (ADR-002 v1). Each session keeps exactly one named active role, as in today's contract. Role activation fails closed on stale or ambiguous identity.
2. **Enforcement point.** The LakeSpace planner resolves every object reference and checks privileges for the active role before execution. It applies row access policies as filters and masking policies as projections inside the plan, so no path through the engine reads unfiltered or unmasked data. Unauthorized or unbindable access fails closed.
3. **Policy form.** The ADR-002 Q5 form stays: a `CASE` on `CURRENT_ROLE()`. Its target changes from "compiled to Ranger" to "evaluated by the LakeSpace policy engine". ADR-002 is amended to point here.
4. **Second layer.** Polaris RBAC and short-lived, scope-limited storage credentials (credential vending) limit what the engine can touch on object storage. Engine processes never hold broad storage keys.
5. **Audit.** Every governed decision writes to LakeSpace's `audit_log` with the same redaction rules as today: allow, refusal, the policy applied and the active role. Decisions are not written to Ranger audit.
6. **Policy migration tool.** A tool reads the Ranger policies for LakeSpace's service and writes LakeSpace grants and policies. It covers:
   - resource matching: catalog, database, table and column, including wildcards and excludes;
   - allow and deny items with their exceptions;
   - row filters;
   - data masks, by mask type;
   - user and role attributes used in conditions.
   Every policy it cannot express exactly is **reported, never dropped or approximated**. The report names the policy, the item and the reason. A migration whose report is not empty needs an owner decision before cutover.
7. **Equivalence.** Before cutover, the policy engine has to produce the same decisions as Ranger with the patched FE on the governed test corpus (permissions, row filters, masks, roles and attributes). Any difference blocks cutover or needs a recorded decision.
8. **Transition.** Ranger and the patched FE keep governing the StarRocks path until W5. No production path uses both decision points for the same object (ADR-001 Q8 still applies), and no Ranger-disabled bypass is added.

Status: object ownership (migration 0066), roles and the role hierarchy (migration 0068), and privileges (migration 0069) are prepared in the policy store (part of D1.1); see [POLICY_STORE.md](POLICY_STORE.md). Object privileges are keyed by engine object ID, and the account, database, `ALL` and `FUTURE` scopes by name (decided 2026-12-05). The Ranger plan's apply and the engine reading the store are still to come; nothing governs the product through this store before W5.

### D2: Protocols

1. **MySQL wire.** BI tools, JDBC and the notebook `lakespace` path keep working against port 4406. After cutover the proxy authenticates the client against the LakeSpace user store (D3), opens a gateway session as that user with one active role, and runs statements through the same LakeSpace pipeline (guard, frontend, policy, audit). The relayed-StarRocks-challenge login (`StarRocksLogin`) is retired at cutover.
2. **Flight SQL.** A Flight SQL endpoint serves Arrow-native clients (ADBC, Python, BI connectors). It authenticates against the same user store, exchanges credentials for a short-lived bearer token, and runs every statement through the same pipeline and policy engine as the other entry points. It is not a privileged side door.
3. Both protocols are entry points to the same Engine Port session model: caller identity, exactly one active role, and the security context version.

### D3: Authentication

1. **User store.** Users, credential hashes, password state (including forced change on first login) and lock state live in LakeSpace PostgreSQL, owned by the metadata migration rules (actor-bound transactions, grants and RLS). Application processes never use the owner/migrator login.
2. **Password hashing.** Passwords are stored only as salted hashes from a memory-hard password hash: Argon2id, with parameters recorded in the row so they can be raised later. Plaintext and reversible encryption are never stored. The parameter values and library are fixed in the implementation pull request, with a test that measures their cost.
3. **Sessions.** Sign-in keeps the existing session contract:
   - a short-lived signed access token (today HS256 with the deployment's signing key);
   - a Redis session that holds identity, assigned roles, the active role and the security context version.
   Once the engine trusts LakeSpace sessions instead of engine passwords, a session no longer needs the encrypted engine password that it holds today. Removing it is a cutover task and must not leave any path that still needs it.
4. **App → engine identity.** The Python app calls the Rust gateway through the Engine Port with an identity assertion it creates and the gateway verifies: principal, active role, security context version and session. It never sends the user's password, and the gateway rejects stale or unsigned assertions. Service principals keep their own named identities.
5. **OIDC.** Optional later, mapped onto the same user and role model. Not part of this delivery.
6. **Migration of users.** StarRocks password hashes cannot be carried over. Migrated users get a forced password reset or a one-time setup flow. Role assignments and default roles are carried over. `ACCOUNTADMIN` protections are kept.

Status: the user store (D3.1, D3.2) and sign-in into an asserted identity are prepared in [USER_STORE.md](USER_STORE.md) (migration 0065); product sign-in moves at the W5 cutover.

### D4: Data migration

All StarRocks tables are copied to Iceberg v3 tables managed by LakeSpace (Polaris catalog, object storage) in W5. The migration verifies row counts and content checksums per table, keeps the source until verification passes, and reports tables it cannot convert. That includes types without an exact Iceberg v3 mapping and table models whose semantics need a decision, such as aggregate keys. It never converts them silently. ADR-001 consequence 7 (no SQL migration path) is unchanged: this decision moves data, not saved SQL.

### D5: Topology

Production stays one single-host Compose file, as in the accepted production target. The Rust gateway, scheduler, executors, Polaris and object storage run as services in that file. High availability in roadmap wave W4 means process-level supervision and recovery on that host, not cross-host failover.

## Addendum: storage layer for M1 (2026-11-30)

Two decisions refine D1.4 (the Polaris second layer). The team lead decided
both on 2026-11-30. The production-shaped catalog stack in
[`engine/catalog-stack/`](../../../engine/catalog-stack/README.md) implements
the Polaris side.

1. **One Polaris principal per engine function.** Planner, executor, writer
   and maintenance each authenticate as their own principal, with a catalog
   role granted per catalog or namespace. Polaris bounds what each engine
   process can touch on storage. Per-user and per-role decisions stay in the
   LakeSpace policy engine; LakeSpace roles are not synchronized into Polaris.
2. **Executors load their own vended credentials.** Each executor
   authenticates as the executor principal and loads short-lived,
   table-scoped storage credentials from Polaris, cached until they expire.
   Plans and tasks never carry credentials, and engine processes hold no
   static storage keys. A test asserts that no credential appears in a
   serialized plan or task.

   Implemented by vended storage profiles in `lakespace-iceberg`
   (`StorageProfile::vended`). A process names a profile and holds only the
   catalog credential of its principal; the scan executor, the write task, the
   planner and the write coordinator each load a table's credential when they
   first touch that table and reuse it until five minutes before it expires.
   A vended profile refuses a static storage key, and the keyed calls
   (`file_io_for`, `list_prefix`) fail closed on it. Write tasks run as the
   writer principal through the profile their write binding names; the binding
   carries the table name, never a credential. The gate is
   `lakespace-iceberg-write/tests/it/vended.rs` against the catalog stack: a
   distributed `INSERT ... SELECT` and scan on three executors, a scan of every
   plan and task payload for principal secrets, stack secrets, vended keys and
   credential property names, a cross-table read and a write with an
   executor's credential (both denied), and the refresh margin.

## Changes to existing contracts at cutover

These root-contract statements change when the cutover lands (W5), and the root `AGENTS.md` and scoped guides are updated in that same change:

- "StarRocks authenticates LakeSpace users": becomes the LakeSpace PostgreSQL user store (D3).
- "Ranger and the patched StarRocks FE govern user data": becomes the LakeSpace policy engine plus Polaris RBAC (D1).
- The state-owner table: user authentication moves to PostgreSQL, and governed analytical data to Iceberg v3 with Polaris.

Until then they stand as written.

## Lane C delivery order

| Wave | Delivery |
|---|---|
| W2 | LakeSpace implementation of the Engine Port (the app calls the Rust gateway) with the identity assertion (D3.4); the first `SELECT` from Studio and Dataviz end to end |
| W3 | LakeSpace policy engine: grants and roles in PostgreSQL, row access and masking in the planner, audit, and the Ranger→LakeSpace migration tool with its report (D1); the PostgreSQL user store and Flight SQL authentication (D2, D3) |
| W4 | Workload pools, monitoring and HA on the single host (D5) |
| W5 | Cutover: user migration, policy migration with an empty or decided report, table migration (D4), proxy on the gateway, StarRocks and Ranger removed |

## Addendum (2026-11-30): MySQL wire through the proxy over Flight SQL

Decision (coordinator, 2026-11-30, option A): the Rust gateway does **not**
serve MySQL wire. The proxy on port 4406 keeps the MySQL protocol and reaches
the gateway over Flight SQL, as D2.1 and D2.2 already allow: one wire
implementation and no new dependency. Lane C owns the proxy side; Lane A
owns the gateway side (`engine/crates/lakespace-gateway`). Nothing here is active
product behavior before the W5 cutover.

### Proxy Flight SQL client contract

1. **Transport.** The proxy talks to the gateway's Flight SQL endpoint on the
   Compose-internal network, with TLS. The endpoint is never published on a
   host port.
2. **Identity.** Each MySQL client connection opens **one** gateway session.
   The proxy signs the client in against the LakeSpace user store (D3). It then
   opens the gateway session with Lane C's identity assertion (D3.4):
   principal, active role, security context version and session. It never
   relays the client's password. The handshake carries it as
   `authorization: LakeSpace-Assertion <jws>`; Basic sign-in through the
   gateway's `Authenticator` is test-only.
3. **Statements.** A query goes through `GetFlightInfo` (statement) and then
   `DoGet` with the returned ticket. A statement without rows (`USE`,
   `ALTER SESSION`, later `USE ROLE`, DML and DDL) goes through `DoPut`
   (statement update), which returns the affected row count. Statements of one
   connection run in order, one at a time, as on MySQL. A MySQL prepared
   statement maps to a Flight SQL prepared statement. `CreatePreparedStatement`
   returns the result schema and a `$1..$n` parameter schema. `DoPut` binds
   one row of values, and `GetFlightInfo` or a prepared update runs it. A
   statement uses `?` or `$n`. Values are always bound into the plan and never
   spliced into SQL text (NSQL-LEX-008). A handle belongs to its gateway
   session.
4. **Session end.** When the MySQL connection closes, the proxy closes the
   gateway session with Flight's `CloseSession` action. An open transaction
   rolls back (NSQL-TXN-010). The isolated [MySQL client test](../../../backend/tests/integration/test_mysql_gateway_transactions.py)
   selects the native engine in its fixture and checks the rows and Iceberg
   snapshot history after commit, rollback and physical socket loss. Production
   proxy authentication remains on the W5 schedule. If the gateway session
   expires, subsequent writes on the same MySQL socket fail. The client can
   authenticate again on a new connection.
5. **Query ID.** Every result carries its query ID: `app_metadata` on the
   `FlightInfo`, and `lakespace-query-id` on errors. The proxy writes it to its
   audit and log records.

### Result streaming

Results travel as Arrow record batches. The proxy converts each batch to
MySQL text or binary rows as it arrives and **never materializes a whole
result**. Its memory per connection is bounded by one batch. The gateway
streams the same way. `GetFlightInfo` plans the statement and returns its
schema, with the row count unknown (`total_records` = -1). `DoGet` runs the
query and sends batches as execution produces them. Planning errors fail
`GetFlightInfo`. An error while the rows run ends the `DoGet` stream with a
status that carries the same `lakespace-*` fields, so the proxy sends a MySQL
error packet after the rows it has already sent. A query planned and never
read stays pending until the session closes, which drops it.

### Error mapping

An engine error reaches the proxy as a gRPC status. Its message is the
engine message, and `lakespace-code`, `lakespace-sqlstate`, `lakespace-line`,
`lakespace-column`, `lakespace-statement-index`, `lakespace-query-id`,
`lakespace-retryable`, `lakespace-commit-outcome`, `lakespace-feature-id` and
`lakespace-hint` are in the status metadata. A value that is not printable
ASCII, such as a hint quoting the name `café`, is sent as gRPC binary metadata
under the same key with `-bin` (`lakespace-hint-bin`), in UTF-8; the code and
SQLSTATE are always ASCII. The codes and keys were renamed from their Nova <!-- rebrand-r6e: keep, rebrand-r8e1: keep, rebrand-r8: keep -->
prefixes before the gateway reached the product path, so there are no aliases
(rebrand R1, 4 December 2026). The
gateway sends every code in ADR-002 §5 with its own SQLSTATE and retry class
(`lakespace-gateway` `status` tests). The proxy builds the MySQL `ERR` packet as
follows:

- The **SQLSTATE** is the engine SQLSTATE, unchanged, so clients see the same
  SQLSTATE on every protocol (NSQL-ERR-004).
- The **errno** comes from the table below: the closest MySQL server error, or
  1105 (`ER_UNKNOWN_ERROR`) where MySQL has none.
- The **message** is the engine message, then the hint as `Hint: <hint>` when
  there is one (a MySQL `ERR` packet has no hint field), then
  `[<code>, query <query id>]` last. The hint comes from `lakespace-hint` or
  `lakespace-hint-bin`. Names stay quoted as written, and no data values, secrets
  or policy bodies appear (NSQL-ERR-002).
- A failed sign-in is errno 1045 (`ER_ACCESS_DENIED_ERROR`) with SQLSTATE
  `28000`. It never says whether the user exists.

| LakeSpace code | SQLSTATE | MySQL errno | Retry |
|---|---|---|---|
| `LAKESPACE_SYNTAX_ERROR` | `42601` | 1064 (`ER_PARSE_ERROR`) | no |
| `LAKESPACE_FEATURE_UNSUPPORTED` | `0A000` | 1235 (`ER_NOT_SUPPORTED_YET`) | no |
| `LAKESPACE_COLUMN_NOT_FOUND` | `42703` | 1054 (`ER_BAD_FIELD_ERROR`) | no |
| `LAKESPACE_TYPE_MISMATCH` | `42804` | 1210 (`ER_WRONG_ARGUMENTS`) | no |
| `LAKESPACE_PERMISSION_DENIED` | `42501` | 1142 (`ER_TABLEACCESS_DENIED_ERROR`) | no |
| `LAKESPACE_RESOURCE_EXHAUSTED` | `53000` | 1041 (`ER_OUT_OF_RESOURCES`) | yes |
| `LAKESPACE_QUERY_CANCELLED` | `57014` | 1317 (`ER_QUERY_INTERRUPTED`) | no |
| `LAKESPACE_STORAGE_UNAVAILABLE` | `58030` | 1030 (`ER_GET_ERRNO`) | yes |
| `LAKESPACE_CATALOG_CONFLICT` | `40001` | 1213 (`ER_LOCK_DEADLOCK`) | yes |
| `LAKESPACE_COMMIT_OUTCOME_UNKNOWN` | `08007` | 1180 (`ER_ERROR_DURING_COMMIT`) | never automatically |
| `LAKESPACE_STREAM_STALE` | `55000` | 1105 (`ER_UNKNOWN_ERROR`) | no |
| `LAKESPACE_SNAPSHOT_EXPIRED` | `22023` | 1105 (`ER_UNKNOWN_ERROR`) | no |
| `LAKESPACE_UNSUPPORTED_ICEBERG_VERSION` | `0A000` | 1235 (`ER_NOT_SUPPORTED_YET`) | no |
| `LAKESPACE_OBJECT_NOT_FOUND` | `42P01` | 1146 (`ER_NO_SUCH_TABLE`) | no |
| `LAKESPACE_OBJECT_EXISTS` | `42P07` | 1050 (`ER_TABLE_EXISTS_ERROR`) | no |
| `LAKESPACE_AMBIGUOUS_NAME` | `42702` | 1052 (`ER_NON_UNIQ_ERROR`) | no |
| `LAKESPACE_DEPENDENT_OBJECTS` | `2BP01` | 1105 (`ER_UNKNOWN_ERROR`) | no |
| `LAKESPACE_SYNONYM_NOT_ALLOWED` | `42601` | 1064 (`ER_PARSE_ERROR`) | no |
| `LAKESPACE_INVALID_PROPERTY` | `22023` | 1231 (`ER_WRONG_VALUE_FOR_VAR`) | no |
| `LAKESPACE_PROPERTY_CONFLICT` | `42601` | 1064 (`ER_PARSE_ERROR`) | no |
| `LAKESPACE_DML_NONDETERMINISTIC` | `21000` | 1105 (`ER_UNKNOWN_ERROR`) | no |
| `LAKESPACE_DDL_IN_TRANSACTION` | `25001` | 1105 (`ER_UNKNOWN_ERROR`) | no |
| `LAKESPACE_TRANSACTION_ABORTED` | `25P02` | 1105 (`ER_UNKNOWN_ERROR`) | no |
| `LAKESPACE_SERIALIZATION_CONFLICT` | `40001` | 1213 (`ER_LOCK_DEADLOCK`) | whole transaction |
| `LAKESPACE_NUMERIC_OUT_OF_RANGE` | `22003` | 1690 (`ER_DATA_OUT_OF_RANGE`) | no |
| `LAKESPACE_DIVISION_BY_ZERO` | `22012` | 1365 (`ER_DIVISION_BY_ZERO`) | no |
| `LAKESPACE_INVALID_CAST` | `22018` | 1292 (`ER_TRUNCATED_WRONG_VALUE`) | no |
| `LAKESPACE_CONSTRAINT_VIOLATION` | `23502` | 1105 (`ER_UNKNOWN_ERROR`) | no |
| `LAKESPACE_VALUE_TOO_LONG` | `22001` | 1406 (`ER_DATA_TOO_LONG`) | no |
| `LAKESPACE_INTERNAL_ERROR` | `XX000` | 1105 (`ER_UNKNOWN_ERROR`) | no |

The table is generated from the error catalog (`engine/crates/lakespace-sql/src/error.rs`).
A new code needs a row here before the proxy can map it; until then it maps
to 1105.

### W2 gate items

- **Proxy hop cost.** On the small-query set of the
  [workload inventory](WORKLOAD_INVENTORY.md), measure latency through the
  proxy over Flight SQL against direct Flight SQL to the gateway. Report p50
  and p95 with confidence intervals, so the cost of the Python hop is known
  early. Lane C runs the proxy side with the benchmark harness in
  `backend/tests/benchmark/engine/`. The owner sets any threshold from the
  measured numbers.
- **Streaming results** (above): done in the gateway; the proxy side follows
  with Lane C.
- **Session close**: the `CloseSession` action is served. Transaction
  rollback on close follows with gateway transactions.
- **Gateway process**: `lakespace-gateway --config <file>` runs the Flight SQL
  endpoint with Parquet and Iceberg tables, a static fail-closed policy
  (grants, row filters, masks) and TLS off loopback (`engine/README.md`,
  "Run the gateway"), for Lane C's integration tests. Iceberg tables are
  read through Polaris as one read-only principal with vended, table-scoped
  credentials and no storage key for tables (stage files use a separate
  storage user limited to `_stages/`, whose keys the gateway issues per
  stage and access); each query binds the current snapshot,
  and a snapshot whose columns differ from those at start fails the query.
  Tested against the catalog stack (Polaris on PostgreSQL, MinIO with STS)
  in the engine's stack gates. The LakeSpace policy and user stores (W3) replace
  the static ones; no Compose service runs it yet.
- **Fixed roles**: a gateway session opened for an identity assertion
  ([IDENTITY_ASSERTION.md](IDENTITY_ASSERTION.md)) fixes its role. `USE ROLE`
  on it is `LAKESPACE_PERMISSION_DENIED`, even for a granted role, because the
  role is bound to the caller's security context version; the app switches
  roles by opening a new session. Done in the gateway
  (`Sessions::open_fixed_role`).
- **Assertion verifier**: the gateway verifies identity assertions in the
  contract's order (`lakespace_gateway::assertion::AssertionVerifier`): Ed25519
  key by `kid`, exact claims, lifetime, `iat` not before the gateway
  started, `jti` spent until `exp`, enabled principal of the asserted kind
  and purpose, then the role grant. Every refusal is the same
  `Unauthenticated` "invalid identity assertion"; the reason goes to the
  structured audit record (a `sign_in` record with outcome `refused`) with
  `kid`, and with `sub` (as `principal`), `jti` and `sid` (as
  `lakespace_session`) only once the signature holds, never the token. It passes the shared vectors
  (`backend/tests/fixtures/identity_assertion/vectors.json`) and the
  process accepts assertions when its configuration has `assertion_keys`.
- **Metrics and audit (M6)**: with `metrics_listen` (loopback only) the
  gateway serves Prometheus metrics: statements and failed statements by
  active role and error code, statement latency by role, sign-ins by method
  and outcome, and active sessions. Every sign-in, statement and session
  close writes one JSON audit record (`engine/README.md`). Neither carries a
  credential, a token or statement text.
- **Catalog listings**: Flight SQL `GetCatalogs`, `GetDbSchemas` and
  `GetTables` (with `include_schema`) list what the session's active role
  may read, computed when the ticket is read. A table the policy refuses is
  not listed; a database or schema is listed only when it holds a listed
  table. With `include_schema`, a table's Arrow schema is the one a
  `SELECT *` returns under the role's policy (a masked column can become
  nullable). A provider failure or a session without an active role fails
  the listing instead of returning a partial one
  (`LakeSpaceSession::readable_tables`).
