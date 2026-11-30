# ADR-003: Access, protocol and platform for the Nova engine

- Status: **accepted.** The owner decided all five questions on 2026-11-30.
  This ADR records target decisions for the Nova (Rust) engine. Nothing in it
  is active product behavior yet. StarRocks, its authentication and the
  patched FE with Ranger stay the product path until the cutover (roadmap wave
  W5). Until then, the root engineering contract (`AGENTS.md`) still governs
  the running product.
- Date: 2026-11-30.
- Scope: how users authenticate, how authorization is decided and enforced,
  which client protocols Nova serves, what happens to existing StarRocks data,
  and the production topology, once the Rust engine replaces StarRocks.
- Related:
  - [ADR-001](ADR-001-engine-strategy.md): engine strategy. This ADR decides ADR-001 Q5, Q6, Q7 and Q9.
  - [ADR-002](ADR-002-nova-sql-dialect.md): Nova SQL dialect. This ADR changes where ADR-002's policies are enforced.

## Decisions

| # | Question | Decision |
|---|---|---|
| D1 | Authorization (ADR-001 Q7) | **A Nova policy engine in Rust plus Polaris RBAC replaces Ranger.** Snowflake-style `GRANT`/`ROLE` metadata lives in Nova PostgreSQL. Row access and masking policies (ADR-002) are enforced by the Nova planner. Decisions and refusals are written to Nova's `audit_log`. Polaris RBAC with credential vending is the second layer on storage. **Existing Ranger policies are migrated.** Ranger stays until the StarRocks cutover (W5). |
| D2 | Client protocol (ADR-001 Q5) | **The MySQL wire protocol stays** (the proxy on port 4406), and **Flight SQL is added.** After cutover the proxy talks to the Rust gateway instead of StarRocks. |
| D3 | Authentication after StarRocks (ADR-001 Q6) | **Nova's own user store in PostgreSQL.** OIDC is optional later. |
| D4 | Existing data | **All existing StarRocks tables are migrated to Iceberg v3** in W5. |
| D5 | Production topology (ADR-001 Q9) | **Single-host Compose, as today.** |

## Consequences

### D1: Nova policy engine

1. **Privilege model.** Roles, role hierarchy, users' role grants and object privileges are Nova control metadata in PostgreSQL (`nova_control.nova_meta`). They change through the `GRANT`/`REVOKE` and role statements of the Nova dialect (ADR-002 v1). Each session keeps exactly one named active role, as in today's contract. Role activation fails closed on stale or ambiguous identity.
2. **Enforcement point.** The Nova planner resolves every object reference and checks privileges for the active role before execution. It applies row access policies as filters and masking policies as projections inside the plan, so no path through the engine reads unfiltered or unmasked data. Unauthorized or unbindable access fails closed.
3. **Policy form.** The ADR-002 Q5 form stays: a `CASE` on `CURRENT_ROLE()`. Its target changes from "compiled to Ranger" to "evaluated by the Nova policy engine". ADR-002 is amended to point here.
4. **Second layer.** Polaris RBAC and short-lived, scope-limited storage credentials (credential vending) limit what the engine can touch on object storage. Engine processes never hold broad storage keys.
5. **Audit.** Every governed decision writes to Nova's `audit_log` with the same redaction rules as today: allow, refusal, the policy applied and the active role. Decisions are not written to Ranger audit.
6. **Policy migration tool.** A tool reads the Ranger policies for Nova's service and writes Nova grants and policies. It covers:
   - resource matching: catalog, database, table and column, including wildcards and excludes;
   - allow and deny items with their exceptions;
   - row filters;
   - data masks, by mask type;
   - user and role attributes used in conditions.
   Every policy it cannot express exactly is **reported, never dropped or approximated**. The report names the policy, the item and the reason. A migration whose report is not empty needs an owner decision before cutover.
7. **Equivalence.** Before cutover, the policy engine has to produce the same decisions as Ranger with the patched FE on the governed test corpus (permissions, row filters, masks, roles and attributes). Any difference blocks cutover or needs a recorded decision.
8. **Transition.** Ranger and the patched FE keep governing the StarRocks path until W5. No production path uses both decision points for the same object (ADR-001 Q8 still applies), and no Ranger-disabled bypass is added.

### D2: Protocols

1. **MySQL wire.** BI tools, JDBC and the notebook `novaduck` path keep working against port 4406. After cutover the proxy authenticates the client against the Nova user store (D3), opens a gateway session as that user with one active role, and runs statements through the same Nova pipeline (guard, frontend, policy, audit). The relayed-StarRocks-challenge login (`StarRocksLogin`) is retired at cutover.
2. **Flight SQL.** A Flight SQL endpoint serves Arrow-native clients (ADBC, Python, BI connectors). It authenticates against the same user store, exchanges credentials for a short-lived bearer token, and runs every statement through the same pipeline and policy engine as the other entry points. It is not a privileged side door.
3. Both protocols are entry points to the same Engine Port session model: caller identity, exactly one active role, and the security context version.

### D3: Authentication

1. **User store.** Users, credential hashes, password state (including forced change on first login) and lock state live in Nova PostgreSQL, owned by the metadata migration rules (actor-bound transactions, grants and RLS). Application processes never use the owner/migrator login.
2. **Password hashing.** Passwords are stored only as salted hashes from a memory-hard password hash: Argon2id, with parameters recorded in the row so they can be raised later. Plaintext and reversible encryption are never stored. The parameter values and library are fixed in the implementation pull request, with a test that measures their cost.
3. **Sessions.** Sign-in keeps the existing session contract:
   - a short-lived signed access token (today HS256 with the deployment's signing key);
   - a Redis session that holds identity, assigned roles, the active role and the security context version.
   Once the engine trusts Nova sessions instead of engine passwords, a session no longer needs the encrypted engine password that it holds today. Removing it is a cutover task and must not leave any path that still needs it.
4. **App → engine identity.** The Python app calls the Rust gateway through the Engine Port with an identity assertion it creates and the gateway verifies: principal, active role, security context version and session. It never sends the user's password, and the gateway rejects stale or unsigned assertions. Service principals keep their own named identities.
5. **OIDC.** Optional later, mapped onto the same user and role model. Not part of this delivery.
6. **Migration of users.** StarRocks password hashes cannot be carried over. Migrated users get a forced password reset or a one-time setup flow. Role assignments and default roles are carried over. `ACCOUNTADMIN` protections are kept.

### D4: Data migration

All StarRocks tables are copied to Iceberg v3 tables managed by Nova (Polaris catalog, object storage) in W5. The migration verifies row counts and content checksums per table, keeps the source until verification passes, and reports tables it cannot convert. That includes types without an exact Iceberg v3 mapping and table models whose semantics need a decision, such as aggregate keys. It never converts them silently. ADR-001 consequence 7 (no SQL migration path) is unchanged: this decision moves data, not saved SQL.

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
   Nova policy engine; Nova roles are not synchronized into Polaris.
2. **Executors load their own vended credentials.** Each executor
   authenticates as the executor principal and loads short-lived,
   table-scoped storage credentials from Polaris, cached until they expire.
   Plans and tasks never carry credentials, and engine processes hold no
   static storage keys. A test asserts that no credential appears in a
   serialized plan or task.

   Implemented by vended storage profiles in `nova-iceberg`
   (`StorageProfile::vended`). A process names a profile and holds only the
   catalog credential of its principal; the scan executor, the write task, the
   planner and the write coordinator each load a table's credential when they
   first touch that table and reuse it until five minutes before it expires.
   A vended profile refuses a static storage key, and the keyed calls
   (`file_io_for`, `list_prefix`) fail closed on it. Write tasks run as the
   writer principal through the profile their write binding names; the binding
   carries the table name, never a credential. The gate is
   `nova-iceberg-write/tests/vended.rs` against the catalog stack: a
   distributed `INSERT ... SELECT` and scan on three executors, a scan of every
   plan and task payload for principal secrets, stack secrets, vended keys and
   credential property names, a cross-table read and a write with an
   executor's credential (both denied), and the refresh margin.

## Changes to existing contracts at cutover

These root-contract statements change when the cutover lands (W5), and the root `AGENTS.md` and scoped guides are updated in that same change:

- "StarRocks authenticates Nova users": becomes the Nova PostgreSQL user store (D3).
- "Ranger and the patched StarRocks FE govern user data": becomes the Nova policy engine plus Polaris RBAC (D1).
- The state-owner table: user authentication moves to PostgreSQL, and governed analytical data to Iceberg v3 with Polaris.

Until then they stand as written.

## Lane C delivery order

| Wave | Delivery |
|---|---|
| W2 | Nova implementation of the Engine Port (the app calls the Rust gateway) with the identity assertion (D3.4); the first `SELECT` from Studio and Dataviz end to end |
| W3 | Nova policy engine: grants and roles in PostgreSQL, row access and masking in the planner, audit, and the Ranger→Nova migration tool with its report (D1); the PostgreSQL user store and Flight SQL authentication (D2, D3) |
| W4 | Workload pools, monitoring and HA on the single host (D5) |
| W5 | Cutover: user migration, policy migration with an empty or decided report, table migration (D4), proxy on the gateway, StarRocks and Ranger removed |
