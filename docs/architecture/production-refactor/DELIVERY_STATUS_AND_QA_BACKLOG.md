# Migration, scaling and remaining QA

Updated 2026-11-13 (Asia/Jakarta), through the stopped-worktree integration
and importer/Agent repair work ([current evidence](../../reports/production-refactor/importer-agent-cutover/README.md)).
The owner requested this checkpoint before further work: finish migration and
application scaling first, then resume the remaining whole-feature QA. Tests
needed to validate an architecture change still run with that change.

The stopped worktree ports were integrated and published in checkpoint
`01209dbbd58bf6690fb865169aa85244a6a9647b` on `feat/production-control-plane`.
See the [takeover checkpoint](../../reports/production-refactor/worktree-takeover/README.md)
for baseline results, failed integration attempts and remaining work. The source
now has a validated final import and active schema 0045 epoch. The shared dotenv
repair passed all eight CI jobs; normal dev processes are running. Runtime QA
found Notebook, Agent deletion and telemetry defects; their repairs passed all eight
CI jobs and schema 0045 is active. Live cleanup and caller-bound telemetry checks
passed after upgrade. Source metadata and payloads remain in place.

## Completion decision

**Final metadata import, epoch activation and normal dev startup are complete.
The observed runtime defects are repaired; application scaling and the full
production refactor are not ready for release.**

| Area | Verified state | Remaining implementation |
| --- | --- | --- |
| Metadata authority | Both schema 0044 rehearsals and the final frozen import matched 1,009,174 rows and 453 payload references. PG epoch is active; normal dev readiness and bounded API/SQL/Notebook/live AI smoke tests pass | Complete the remaining feature/fault acceptance |
| Ownership inventory | 163 source-table entries and 875 reviewed system call sites | The matrix now records activation, retained/import-only and source-absent states from the final receipt, with actual direct table/column grants; dynamic whole-feature caller coverage remains |
| PG schema | Revisions 0001–0045 define deployment state, preferences, password flags, AI registry/aliases/definitions, jobs/outbox, scheduler fencing, audit, retained history, Stages, Workspace ownership/shares, Workspace file entries/version receipts per-person Notebook runtime/execution/package metadata, Task definitions/edges/runs with version CAS and lease fencing, Stream control claims/receipt chains, and ML jobs/models/versions with leased jobs and immutable versions; Catalog inventory with sync-generation fencing and ciphertext-only credentials, business Ontology with append-only revisions, Agent definitions with CAS and a fenced run journal, Intelligence (Semantic Views, revision stores, Search, entities and feature store), cutover-operation journals and Task graph job links, Query autopilot approvals, leases and fenced results, and assistant threads, access-control policies, BI/Dataviz publications, migration jobs and LLM usage metering | Schema 0045 is active and repairs atomic memory/definition/audit cleanup. Whole-feature authorization/refusal and fault acceptance remain separate |
| Durable jobs | Queue, outbox, leases/fencing and receipts pass real-PG fixture tests; AI function registration is wired to maintenance; the standalone outbox publisher commits claims before Redis notifications and fenced acknowledgment, with recovery cases tested on PG | Remaining producers/consumers, participant verification and recovery; Redis must cease being authoritative for work |
| Agent runtime | Conversations and fenced run/event journals are ported to PG; approvals bind principal, login, active role and security version, and approval requests are durable in PG (metadata 0133, 12 December 2026): recorded before the card shows, decided by compare-and-swap from pending, consumed once by the holding process, woken across web processes by Redis with a PG poll, expired when the stream or its holder lease ends; secure input and uploads stay in memory and are refused, with the reason recorded, at a process that does not hold the turn. Registry/version/release, research, rule proposals, candidates and sharing callers use PG and pass facade/concurrency fixtures; Quality Lab and owner-scoped usage/session observability use PG and pass facade tests. Artifact/tile readers and BI pointer updates use PG/CAS; shared dashboards use a bounded member projection. Shared conversations use a restricted projection under the viewer identity | Memory, Missions and automation facades now use PG. Durable occurrences, exact MCP delivery intent/receipt, scheduled Quality grants and tombstone/relearning are implemented and tested on PG; read grants, durable human-input questions (still process-local), cross-host or post-restart resumption of a paused turn, standalone interactive agent process and reconnect/restart acceptance remain |
| Workload processes | API supports `all`, `web`, `query`; eight workload roles now have separate processes and supervised default startup; maintenance owns Search builds, Catalog/News refresh, ML retention, durable AI function registration and Workspace orphan-object reconciliation (schema 60); a starting role now waits up to 180 s for an unavailable engine, Redis or held metrics port instead of exiting and taking every sibling down with it, and supervised roles stop when their launcher exits | Remaining interactive agent separation; per-role admission, dependency readiness, fenced claims, isolation and validated limits across the full deployment |
| Execution security | Existing delegated SQL and Ranger path retained | Isolated ML execution/provenance, notebook/Python/MCP credential and network isolation, atomic role changes and revocation boundaries |
| Native engine policy store | Object ownership is prepared in PG (schema 0066, [POLICY_STORE.md](../native-engine/POLICY_STORE.md)). It is granted to the `nova-object-ownership` service actor on `lakespace_meta_maintenance`, and real-PG tests cover refusals, compare-and-swap, concurrency, audit and revert. The engine side is built: the ownership reconciler (`nova-policy`), and in `lakespace-gateway` the PG client (metadata transaction protocol, verified TLS) and the reconciler started with an optional `policy_store` setting. Real-PG17 tests of the client (grant/page/retire/audit, maintenance, foreign epoch, host-name verification, a reconciler pass) run on a disposable migrated deployment through `engine/scripts/policy-store-pg17.py`, locally and in the CI job "Engine policy store (PostgreSQL 17)". Since #669 the gateway also reads roles, the hierarchy, privileges and users' roles from the store, runs `GRANT`, `REVOKE` and `SHOW GRANTS TO ROLE` on it, and grants the creating role on `CREATE`; the users and roles administration uses it on LakeSpace (W5 R2). The owner decided on 2026-12-07 that the store is active at W5 | On feat/w5-engine-all: the gateway's own `lakespace_meta_engine` login (0080) with the bootstrap's upgrade path and `init-secrets.sh` adding its password, and the store active in the production template (`check-compose.py`); its PG17 tests run in CI. W5 open: row access and masking policies in the store; the remaining `ALL`/`FUTURE` kinds; retiring the governance script's roles and privileges |
| Native engine workload pools (M6-003) | `lakespace-gateway` admits each statement through its user's workload pool (`pools` setting, built-in `default` otherwise): bounded concurrency and queue with a queue timeout, a per-pool DataFusion memory pool and spill cap, and a statement timeout. Refusals and overruns are structured `LAKESPACE_RESOURCE_EXHAUSTED` / `LAKESPACE_QUERY_CANCELLED`; pool gauges and counters are on the metrics endpoint and the pool is in each audit record. Flight SQL tests cover queueing, queue timeout and full queue, statement timeout, a spilling sort, spill disabled and the spill cap; the gateway binary test covers configured pools, metrics and audit. Cancellation: Flight SQL `CancelFlightInfo` and `CancelQuery` from any session of the same principal, session close and a client going away stop a statement's rows, free its place and are audited `statement`/`cancelled` with a reason; Flight SQL tests cover each path and another principal's refusal. Query records and drain (M6-002): with `coordinator`, each statement is recorded in the engine PG (`gateway_queries`, migration 0018) under the query ID clients see; a start of an instance name fences earlier live instances (epoch), closing their open reads as `failed` and writes as `interrupted` (never replayed); a fenced instance is refused and exits; `GET /ready` reports listening, draining, fencing, record and policy-store reachability; SIGTERM drains up to `drain_secs`, then cancels (`shutdown`) and closes records (`gateway_stopped`). Tests on PG17 (per-branch database) cover restart fencing, concurrent starts, begin racing a fence, stop/purge, schema grants and migration reversal, gateway-recorded outcomes, and the binary's kill-and-restart and fencing of a running instance; binary tests cover drain readiness, refusal, a kept result read during drain and cancellation after `drain_secs`. Query inspector (M6-004): `SHOW QUERIES`, `DESCRIBE QUERY` and `CANCEL QUERY` show a user's own statements and stop them from any of their sessions; `accountadmin` sees and stops any (audited reason `accountadmin`); a statement not visible or not running is `LAKESPACE_OBJECT_NOT_FOUND`; the statements take per-pool control places so they run while the pool is full. nova-sql tests cover visibility, scopes and refusals; Flight SQL tests cover cancel by SQL beside a full pool, `CANCEL QUERY` of a statement still planning (rows and update paths) and a queued statement stopped by session close and drain; a PG test reads records through the gateway; a binary test checks the audit and metric. The native Flight gateway can reuse a fully consumed small result for the same session, identity, policy revision, bound parameters, settings and exact Iceberg snapshots. Each lookup binds and authorizes again. Mutable providers, open transactions and volatile expressions bypass reuse. The pre-W5 gateway runs separately from the product | `SHOW QUERIES` lists a statement only once its pool admits it, so a queued statement's ID is not discoverable there (session close, disconnect and drain still stop it); replicas and cross-host HA are out of scope; DataFusion's final sort merge does not spill, so memory sizing per host partition count is still an operator decision; no load or multi-host evidence |
| Native engine recovery drill (M6-005) | The operator tool checkpoints the engine and catalog databases under exported PG snapshots and checks reachable Iceberg objects in place. The gateway refuses unknown engine migrations before startup. Version 2 checkpoints add per-object SHA-256 digests, the recovery point, confirmed table snapshots and a credential-reference inventory. Restore validates both dumps in scratch databases and reports RTO and the verified recovery window. Incompatible migrations, open writes, unreadable objects, changed contents and retired reader credentials result in `SAFE_HOLD`. Version 1 checkpoints lack content hashes and also remain held. DR-004 also verifies live stream revisions and ranges against consuming receipts and sink commit markers. The catalog-stack drill pairs real backups from both sides of a consuming commit and checks for a hold in both directions. `lakespace-dr copy` and `fetch` keep a verified checkpoint and its objects on an S3-compatible store on another host, read every piece back, and bring it back for restore. See [the drill and rollback procedure](../../../engine/README.md#run-a-recovery-drill) | Full site-loss recovery still needs the decided 90-day off-host retention configured in production, a timed restore at production size, historical KMS key recovery where applicable, external writer fencing, production connector replay, and DR-006. The owner decided RPO/RTO on 2026-12-06 (W5 R13) |
| Production deployment | Existing engine/development/split Compose files remain | One production Compose with all required services active, scoped inline environment anchors, stable private secrets, pinned images, TLS/private management ports and adjustable resources |
| Recovery | Local PG base backup/WAL and file verification passed. A logical restore drill (`backend/scripts/verify_metadata_restore_drill.py`, 2026-11-18) recovered the development `lakespace_control` dump onto a disposable PG17 server. Roles came from the normal bootstrap; grants, RLS, row counts, FKs, Dataviz digests and Workspace object digests were verified, and the copy was migrated forward. No production recovery acceptance established | Off-host copy, coordinated external recovery manifest, restore/PITR and dependency recovery tests |

Source evidence: [ownership](METADATA_OWNERSHIP.csv),
[call inventory](SYSTEM_CALLS.csv), [entrypoints](ENTRYPOINTS.csv),
[dependencies](DEPENDENCIES.md), [traceability](TRACEABILITY.md).
`backend/app/core/config.py` still restricts API roles to `all/web/query`;
`backend/app/worker/__main__.py` now owns one selected workload, while its default
launcher supervises eight child processes. Prepared PG
repositories are not proof that their runtime callers use PostgreSQL.

## Native engine M6 exit review

Since W5 (owner decision 2026-12-07) the Rust gateway is the only engine; the W5 readiness report (`scripts/w5_readiness.py`) has every prerequisite done or cancelled except the signed benchmark (R14), which waits for the owner's delegate. The [M6 acceptance contract](../native-engine/source/IMPLEMENTATION_HANDOFF.md#h8-m6---production-hardening-and-migration) requires the hard safety gates, a signed capacity report and demonstrated recovery runbooks. The single-host checks cover individual gates; M6 remains open.

The app reaches no StarRocks server except through the external StarRocks catalog connector. The [Engine Port cutover audit](ENGINE_PORT_CUTOVER_AUDIT.md) lists each engine call in the Python app and its state on the LakeSpace gateway.

| Gate | Current evidence | Remaining evidence |
| --- | --- | --- |
| M6-001 | Gateway identity assertions, planner filters and masks, and table-scoped vended credentials have native integration tests. | Final private deployment and UDF sandbox acceptance. |
| M6-002 and M6-003 | Gateway restart fencing, interrupted write records, workload pool limits, result cancellation and session-scoped cache reuse run in CI. | Scheduler failover and external writer fencing. Cancellation while a statement waits in a pool queue or plans is built and tested (`flight_sql.rs`: `a_client_that_gives_up_in_the_queue_leaves_it`, `a_queued_statement_stops_when_its_session_closes_or_the_gateway_stops`, `cancel_query_stops_a_statement_while_it_plans`). |
| M6-004 | Flight SQL query inspection, audit and Prometheus counters run through the native gateway. | End-to-end trace export and an operator dashboard against the deployed topology. |
| M6-005 | Scratch restore checks checkpoint digests, schema compatibility, credential revocation and consuming stream outcomes. The ingestion fixture replays an interrupted sink commit. The independent-copy drill removes the original checkpoint and one table’s inventoried objects, checks a damaged transfer, then reads the repaired snapshot with native SQL on the same CI host. A separate CI drill stops PostgreSQL and Polaris, restores both databases into a new PG17 cluster, and checks a native read through the restored catalog. The warehouse drill restores the full two-table prefix from runner disk into a new empty MinIO instance and reads both snapshots of each table with the source offline. The off-host copy drill copies a verified checkpoint to a separate MinIO server, loses the local checkpoint and objects, then fetches, reloads, restores to `VERIFIED` and reads natively. Measured times and proposed targets are in the [W5 R13 record](../native-engine/W5_CUTOVER_PLAN.md#recovery-drills-r13). | RPO 24 h, RTO 4 h after host loss and 1 h when the host survives, and 90-day object-locked off-host retention, decided by the owner on 2026-12-06. Still open after W5, once production holds data: a timed site-loss restore at production size, retention configured in production, and production connector replay (the rehearsal window, R15, is cancelled). |
| M6-006 and M6-007 | The benchmark protocol and cutover ADR define the required evidence. M6-006: TPC-H SF1 runs on the gateway in CI (W5 R14, 22 of 22 queries checked against DuckDB, numbers in the native-engine BASELINE.md), waiting for the coordinator's sign-off. | Signed capacity and benchmark results, an approved migration window, a canary and rehearsed production rollback. |
| M6-008 | Engine CI runs dependency, license and SBOM checks. The native operator guide covers draining and scratch restore. | Operational and security signoff against the production topology. |

## Native SQL dialect delivery order

Item 45 covers the Rust engine under ADR-002. Of the five candidates reviewed
on December 2, governed SQL `MERGE` needs the most implementation work.
The four read features already have native implementations.
The [dialect research and acceptance cases](../native-engine/analytical-sql.md)
identify the source revision, relevant PRs, example rows and error codes.

The [MERGE writer acceptance tests](../../../engine/crates/lakespace-iceberg-write/tests/it/merge/recovery.rs)
exercise an absent-key race, dropped requests, lost replies and recovery after
another writer advances the table. The [Flight recovery test](../../../engine/crates/lakespace-gateway/tests/it/binary/merge_recovery.rs)
holds a catalog response across the pool deadline or a dropped client connection.
It checks cancellation before dispatch, SQLSTATE `40001` on a changed target,
and SQLSTATE `08007` after the catalog accepts the commit. Query inspection
after a restart verifies the original intent and snapshot count.

W4/W5 below is the proposed integration and verification window. The
[conformance registry](../../../engine/crates/lakespace-sql/conformance/registry.tsv)
records NSQL-DML-010 (`ALL BY NAME`, gateway catalog-stack test) and
NSQL-DML-014 (v3 row lineage after UPDATE and MERGE, write gate with the
Iceberg Java read-back) as passing on 12 December 2026. NSQL-DML-008/009 and
NSQL-TT-004/008 have Flight SQL and Iceberg snapshot evidence.

| Priority and integration window | Work and prerequisite | Delivery owner and exit |
|---|---|---|
| P0, v1, W4/W5 | Close session `MERGE` (NSQL-DML-008/009/010 and TT-008). Start with authorization, source and target snapshots, duplicate matches and one atomic commit. General predicates, ordered actions, by-name defaults and explicit transactions need separate coverage. | A owns binding and session dispatch, B owns write actions, intent and reconciliation, C owns policy and client evidence. Close each registry case only when SQL through the gateway produces its specified rows or error and durable state. |
| P1, v1, W4/W5 | TT-004 resolves a visible query ID to its recorded read or write snapshot. Complete TT-008 for pinned `MERGE` sources. Reuse snapshot reads and authorize historical data under the current role. | A owns query-ID resolution, B owns retained history, C verifies role isolation. Expired history must fail without a newer result. |
| P1, v1, W5 conformance | Retain `QUALIFY`, `TRY_CAST`, star projection and both `FLATTEN` forms. Focus remaining work on role-aware window results, set-quantifier admission, distributed policy parity and the scope of `FLATTEN.SEQ`. | A owns session and Ballista parity, C owns role and client checks. Reuse the existing registry and PR evidence before adding tests. |
| Existing M5 work, v1.x | Deliver `CHANGES` against the change reader and full refresh at a recorded source snapshot vector. Consider incremental refresh per proven operator only after full-refresh equivalence. | A owns SQL and refresh planning, B owns change ranges and sink commits, C owns caller and recovery checks. Track under M5-001 through M5-008 in the [implementation handoff](../native-engine/source/IMPLEMENTATION_HANDOFF.md). |
| Deferred, outside W5 | Strict `UNION ALL BY NAME` would change the accepted missing-column result. Keep the existing null-filling operator. | A can revisit strict schema checking after a concrete workload and a separate ADR decision. No syntax or registry reservation. |

The native SQL session binds equality-key MERGE and sends its governed source
rows and target UUID, schema and snapshot to the Iceberg writer. The session
suite covers projection under a mask and filter, per-action authorization and
refusals. The gateway catalog-stack test exercises Flight affected-row counts,
a historical source, duplicate matches, snapshot counts and unchanged rows
after refusal. `UPDATE SET` values are expressions over the matched target
row and its source row (target and source columns, scalar functions,
`DEFAULT`), which the writer evaluates on the rows it matches. The session
suite (`dml/merge_values.rs`, `row_change.rs`) covers such values, NOT NULL,
casts, subquery and volatile refusals; the writer stack test covers a computed
update with a wider source; `binary.rs` covers an expression and a failing
cast through Flight, and `binary/transaction_rows.rs` restores
`SET qty = s.qty + 1` inside `BEGIN`. Conditional actions, general
predicates, omitted INSERT values, `ALL BY NAME` and consuming streams remain
open.

The session also binds single-table `UPDATE` and `DELETE` (no `FROM`, `USING`
or subqueries) as row functions over the bound table version, with the same
unfiltered-target rule, durable query receipt and `DESCRIBE QUERY`
verification as `MERGE`. The nova-sql suite covers privileges, policy
refusals, NULL conditions, casts, `DEFAULT` and NOT NULL; the gateway
catalog-stack test (`binary/row_change.rs`) covers Flight counts, an empty
match, a filtered role and an unknown commit verified by query ID.

Inside `BEGIN`, `INSERT ... SELECT`, `UPDATE` and `DELETE` change the
transaction's private view of its one target (NSQL-TXN-012): changes to staged
rows apply at once, changes to pinned base rows are kept as ordered row
functions that reads apply, and `COMMIT` reapplies the same functions to the
pinned version as one copy-on-write or merge-on-read snapshot with the staged
rows appended. Volatile functions and a stream combined with row changes are
refused. The nova-sql suite covers ordering over staged and base rows,
rollback, per-privilege commit checks, masked/filtered refusals, NOT NULL,
`RANDOM()` and a moved base; the writer stack test covers one-snapshot CoW and
MoR commits and a stale base; the gateway catalog-stack test
(`binary/transaction_rows.rs`) covers private reads, one snapshot, rollback, a
concurrent writer (`40001`) and an unknown commit verified by query ID. These
stack tests run in CI only. Equality-key `MERGE` inside `BEGIN`
(NSQL-TXN-013) reads its source once, stages its matched rows as one row
change keyed by that source and its not-matched rows as inserts; the session
suite covers matches against staged and pinned rows, cardinality, NOT NULL,
a masked target and a moved base, and `binary/transaction_rows.rs` covers a
transactional MERGE through Flight. `UPDATE ... FROM` and
`DELETE ... USING` (NSQL-DML-005/006/007) run the join once, number the
target rows to refuse an `UPDATE` row with two matches, and apply the change
by whole-row value in autocommit and inside `BEGIN`; the session suite covers
matches with `NULL`s, aliases, nondeterminism, self-joins, transactional
copies of pinned rows and policy refusals, and `binary/joined_change.rs`
covers Iceberg updates, the refusal, a transactional join and merge-on-read
delete files. Open: subqueries without `FROM`/`USING`.

## Rebrand to LakeSpace

The owner decided on 4 December 2026 to rename Nova to LakeSpace across the <!-- rebrand-r6e: keep, rebrand-r8e1: keep, rebrand-r8: keep -->
whole repository; the rules are in the root `AGENTS.md` ("Naming: LakeSpace").

- R0: CI's rebrand guard counts, per area, the lines that still carry a name of
  a finished phase (`.github/rebrand-guard/phases.toml`); counts and baseline
  may only go down, and names of later phases stay allowed.
- R1: engine contracts that were not live yet changed without aliases: the
  error codes (`LAKESPACE_*`), the Flight error metadata (`lakespace-*`), the
  MySQL errno map (`app/proxy/engine_errors.py`), gateway metrics, DR scratch
  databases (`lakespace_dr_*`), identity assertion `iss`/`aud`/`typ`, engine
  env (`LAKESPACE_ENGINE_*`, `LAKESPACE_CATALOG_*`, `LAKESPACE_GATEWAY_*`,
  `LAKESPACE_DR_*`, `LAKESPACE_PROXY_E2E_*`) and the proxy's error text.
  The LakeSpace-prefixed `STREAM_HAS_DATA` was removed. R1 is marked done in the
  guard's phases. Engine tools refuse to start while an
  old engine env name is set; `scripts/rebrand/r1-engine-contracts.sh` renames
  branches and env files. Open: the `/docs` error example for dynamic-table
  time travel runs only on the gateway, which reaches the product path at W5;
  scratch databases restored under the old LakeSpace prefix are no longer
  discarded by `nova-dr` and need a manual drop on local stacks.
- R7a: the control-metadata schema and its roles are `lakespace_meta` and
  `lakespace_meta_*` (`scripts/rebrand/r7a-metadata-schema.py`). Applied
  revisions keep their bytes and are installed with their earlier prefix read
  as the new one. On an existing deployment the bootstrap renames the roles and
  the migrator, in maintenance, renames the schema and rewrites the stored SQL
  that names them ([PG_MIGRATIONS.md](PG_MIGRATIONS.md)). Unit tests cover the
  install-time reading. A PG17 test turns a fresh install into one with the
  earlier names, upgrades it and compares the catalogs; it runs in CI. Open:
  an upgrade of a real earlier-release deployment (prod-local) has not been
  run, and a release rollback after the rename needs a restore.
- R7b: the engine schema and its logins are `lakespace_engine`,
  `lakespace_engine_owner` and `lakespace_engine_app`
  (`scripts/rebrand/r7b-engine-schema.py`). A new install's engine database is
  `lakespace_engine`; an existing one keeps its name, since the running gateway
  holds connections to it. Applied engine migrations keep their bytes and both
  bootstraps apply them with the earlier names read as the new ones. The engine
  bootstrap renames an existing deployment's logins and schema and rewrites the
  lineage function's body ([engine database names](../../../docker/lakespace-engine/README.md#engine-database-names)).
  CI's engine Compose profile job turns a fresh install into one with the
  earlier names, upgrades it, compares the schema dump and the migration ledger
  with the fresh install's, and signs in to the upgraded gateway. The full-stack
  job now runs with the default metadata database name. Open: an upgrade of
  prod-local has not been run; the Polaris realm, principals, role ARN and
  catalog name are R7c.
- R7c: the Polaris engine principals are `lakespace_planner`,
  `lakespace_executor`, `lakespace_writer`, `lakespace_maintenance` and
  `lakespace_policy_admin`, their catalog-stack credential settings
  `LAKESPACE_<PRINCIPAL>_CLIENT_ID/SECRET`, and the lake's role ARN
  `role/lakespace-lake` (`scripts/rebrand/r7c-polaris-names.py`). The realm
  is the setting `LAKESPACE_POLARIS_REALM` (a Compose anchor in production,
  rendered by prod-local from its state) and the lake catalog is found by the
  engine bootstrap; both are `lakespace` on a new install and keep `nova` on
  an existing one, since Polaris renames neither. The engine and catalog-stack
  bootstraps grant the current principals every catalog role the earlier ones
  held, in every catalog, then remove the earlier principals and their
  credentials ([Polaris names](../../../docker/lakespace-engine/README.md#polaris-names)).
  CI's engine Compose profile job starts with the earlier realm and catalog,
  writes rows, installs the earlier release's principals with that release's
  own bootstrap and engine database names, upgrades and reads the rows back.
  Unit tests cover catalog detection, the realm setting and the principal
  move, including internal database catalogs. Open: prod-local has not been
  upgraded; the dev profile's default bucket and the notebook runtime's
  catalog alias keep the earlier name.
- R7d: the notebook kernel attaches LakeSpace's own tables as `lakespace`
  (`lakespace.<database>.<table>`, `mysql_query('lakespace', ...)`, the
  database search path and the default for two-part names in `con.write`).
  The earlier name `nova` stays attached read-only from the same credential,
  so notebooks saved before still read their tables; `con.write` and
  `con.merge_into` refuse it with the new name, and **Add to Dataviz** maps
  either name to `default_catalog`. The notebook docs, the notebook skill and
  tool text, exported notebooks and the tour notebook use `lakespace`. The
  allowlist keeps the read-only name until R8 decides its removal. R7 is done:
  test and example connection strings name `lakespace_control`, and lines that
  describe a deployment's kept `nova_control` carry `rebrand-r7: keep`. The
  kernel tests in the notebook runtime image cover both names. Open: the dev
  profile's default bucket keeps the earlier name; prod-local has not been
  upgraded.
- R8a: the names the backend's tests own lose nova and neva
  (`scripts/rebrand/r8a-backend-tests.py`): 14 test modules move
  (`test_lakespace_gateway_e2e.py` and the rest, with CI and the architecture
  docs that cite them), and test functions, fixtures, helpers and test data
  follow. A name the tests share with the application, the engine, Docker or
  the frontend, or one the code builds from a prefix (`nova_q{i}`,
  `__nova_`), moves with its owner in R8b to R8f; service principals follow
  the application's `nova_*` convention (R8b); the metadata store's tables
  are R8f; StarRocks names stay until W5 B2; ticket IDs stay. The guard's
  phase R8a blocks `test_nova_*` names under `backend/tests`. Backend unit and
  eval suites pass locally; integration suites run in CI.
- R8f: the policy store's objects in `lakespace_meta` are `lakespace_*`
  (migration 0130, `scripts/rebrand/r8f-metadata-tables.py`): the user store
  (`lakespace_users`, `lakespace_user_roles`), roles, grants, ownership,
  privileges, data policies, impersonation and the store revision, with their
  indexes, constraints, row policies, triggers and functions, and the audit
  object types the triggers write. The migration rewrites function bodies and
  refuses to apply while any stored SQL names an old object; its rollback
  restores the earlier names. The app, the gateway and the tests use the new
  names. The first CI run (8 December) failed at setup in every PG job:
  the engine login's audit insert policy (migration 0080) lists the audit
  object types, so the refusal check fired. The migration (first numbered
  0129, now 0130 after main's 0129) and its rollback rewrite row policy
  expressions too; apply, revert and re-apply were run on a disposable PG17.
  The second and third runs passed setup; eight tests that migrate to an
  earlier revision (0065, 0066, 0068, 0069, 0079, 0080, 0118, 0120) and
  revert it had been renamed to the new names, which exist only from 0130 on. They now name the objects as
  they are at that revision. Open: the `nova.*` session settings the store's
  functions read and the `nova.*` preference keys are R8f2.
- R8f2: the names the metadata store keeps are `lakespace*` (migration 0132,
  `scripts/rebrand/r8f2-persisted-names.py`): the session settings
  (`lakespace.principal` and the rest) and preference keys, the service actors
  (`lakespace-*`, `LAKESPACE_WORKER`, `LAKESPACE_SERVICE`, `__lakespace__`),
  skill-body pointers, catalog sources, managed connection references
  (`lakespace://`), new managed stage prefixes and the audit column
  `lakespace_execution_id`. Function bodies, row policies, defaults, views
  and check constraints are rewritten, and live actor rows move with them;
  audit and history rows keep the names they recorded. The rollback restores
  the earlier names. Connection references, model artifacts and the
  bootstrap marker written before are read through one compat module each
  (`legacy_connections.py`, `legacy_artifacts.py`, the bootstrap's
  `LEGACY_MARKER_PREFIX`); a managed stage registered before keeps its
  prefix. Local: unit suite, changed-file Ruff and mypy. Open: the PG17
  apply/revert/re-apply test and the bootstrap marker test run in CI only;
  the backend writes `lakespace://` to the engine, so it merges after the
  engine's reader (#760).
- R8e part 2: the names left in the backend's tests, fixtures and workspace
  demos are renamed (`scripts/rebrand/r8e2-backend-tests.py`); tests that check
  an old name is refused or still read keep it on a marked line, and the
  identity assertion vectors are re-signed. The StarRocks-era names R8
  allowlisted until B2 (the system and demo databases, the bootstrap
  administrator, the Ranger service and the stream journal prefix) take the
  `lakespace` prefix (`scripts/rebrand/r8g-starrocks-names.py`); an
  administrator account created under the earlier name stays protected
  through `app/common/legacy_principals.py`.
  The Studio benchmark's v3 ground truth is rekeyed by the renamed SQL.
  Guard after this change: backend, docker and engine 0; docs, frontend and
  root files are left to the docs pull request (#762). Local: unit and eval
  suites (only the 5 known macOS scipy failures), changed-file Ruff, mypy,
  `cargo fmt --check`. Integration, engine and PG17 suites run in CI.
- R8 guard: once only R8 and R9 are pending, the rebrand guard counts every
  old name outside the allowlist (R9's repository name excepted) instead of
  the names of finished phases. The change that activates it records the
  measured counts as a blocking baseline (10 December, on main at `f7ed4b531`:
  backend 1772, docker 383, docs 875, engine 518, frontend 86, other 73,
  paths 24); each area may then only go down, so other pull requests are not
  blocked by names they do not add. Open: R8a to R8f lower the counts; the
  guard reaches zero only when R8 is done.
- R8c (engine workspace, `scripts/rebrand/r8c-engine.py`): the Iceberg table
  properties and snapshot summary keys the engine writes are `lakespace.*`
  (`lakespace.txn-id`, `lakespace.declared-types`, `lakespace.change-tracking`
  and the rest), with staged table names, write prefixes, the dynamic-table
  policy digest domain, the managed credential scheme `lakespace://`, wire
  magic, the Spark Connect error domain, the migration report format and the
  Flight listing keys `lakespace.table_uuid` and `lakespace.schema_id` (the
  backend reader moved with them). Tables, snapshots, connections and dynamic
  tables written before stay readable through two compat modules
  (`lakespace-iceberg/src/legacy.rs`, `lakespace-sql/src/legacy.rs`) that
  only read the earlier names, with unit tests. The R1/R2 refusal of old
  engine settings is gone. ADR-002 is `ADR-002-lakespace-sql-dialect.md`.
  Tested locally: workspace `cargo check` and `clippy -D warnings`, the
  compat unit tests and the rebrand guard; the engine suites run in CI.
  Open: the backend still writes `nova://` connection references (R8b), and
  the policy store's session settings and actor names wait for R8f2.
- R8e part 1 (`scripts/rebrand/r8e1-docs-frontend.py`, guard phase R8e1):
  the prose of the current docs names LakeSpace and Astro;
  `arch-20-lakespace-notebook.md`, `sql_docs/13-lakespace-streams.md`,
  `arch-09-astro-application-assistant.md` and the support asset are
  renamed with their links; example hosts, buckets and secrets say
  lakespace; the frontend's table drag MIME constant, attach action id,
  connection placeholder and test fixtures lose nova, and the session token
  cookie is `lakespace_access_token` (a signed-in browser signs in once
  more). Tested: lint, typecheck and the affected frontend tests, the guard.
  Open (part 2, in one pull request with R8f2): doc references to backend
  modules, settings, tests, Compose paths, PG tables, API fields and the
  notebook format, and the shared frontend fields R8b renames.

## Implementation order from this checkpoint

1. Complete domain DDL, provenance and transaction ports against the reviewed
   ownership matrix. Preserve IDs, owners, ciphertext and historical rows; do not
   substitute a generic SQL dialect-rewrite proxy or production dual-write.
2. Connect durable job/outbox/receipt and consent mechanisms to real producers
   and workers. Uncertain external outcomes enter verification; lease loss must
   not replay a mutation. Keep analytical Stream journals in their data commit.
3. Finish workload separation and supervision, per-role admission/readiness,
   sandbox/ML boundaries and one-Compose production wiring. Raising resource
   limits or replica counts alone does not complete scaling.
4. Finish backup/restore and migration tooling. Perform both rehearsals,
   including interrupted import, then verified one-way cutover. After new PG
   writes, recovery uses PG and receipts, never stale StarRocks metadata.
5. Resume the full QA matrix below against the migrated runtime. Re-run affected
   checks after every subsequent code or deployment change.

## Remaining implementation with concrete owners

The original checkout runs the active schema-0044 epoch. Candidate schema 0045
and the deletion/telemetry repair are isolated until their checks pass.
The table distinguishes completed caller ports from remaining runtime boundaries:

| Component | Verified port and remaining change | Owning source |
| --- | --- | --- |
| Agent memory and learning | Implemented with actor-bound transactions, historical restoration, scoped shared projection and PG concurrency tests; verify the migrated UI/live flow | `backend/app/modules/agents/memory.py`, `knowledge_router.py`, `metadata_repository.py` |
| Missions | Implemented with atomic audit and separate storage/public revisions; PG concurrent cursor and stale revision tests pass; verify the migrated runtime | `backend/app/modules/agents/mission.py` |
| Automations and scheduled Quality | Implemented with immutable occurrences, PG jobs, fencing, exact MCP delivery intent/receipt and scoped grants; complete live delivery and interruption acceptance | `backend/app/modules/agents/automations.py`, `backend/app/modules/task_orchestration/internal_handlers.py` |
| Historical Agent helpers | Removed obsolete StarRocks writers. Import preserves original IDs and bindings, including explicit empty bindings; historical delegation remains a bounded PG read | `backend/app/modules/agents/repository.py`, `resource_delegation.py` |
| Durable runtime ownership | Standalone interactive agent using the existing loop; PG read grants (PG consent requests and decisions: done in metadata 0133, see the Agent runtime row); Notebook queue replacement; durable workspace cleanup and remaining consumers | `backend/app/worker/`, `backend/app/modules/assistant/consent.py`, Notebook/workspace owners |
| Import/cutover | Contract/provenance package, resumable chunks, full row/key validation, payload receipts and import-bound epoch publication are implemented. Two final interrupted/resumed rehearsals passed. Final import, receipt-bound epoch activation and dev startup passed; follow-up runtime repair is tracked in the delivery report. Owner decision 2026-12-07: LakeSpace starts fresh, the StarRocks exporter is removed, and a fresh install publishes its first epoch with `metadata_cutover initialize-epoch` (metadata 0119; PG17 test in CI's metadata job) | `backend/app/core/metadata_import*.py`, `metadata_cutover.py`, `backend/metadata_import/` |
| Production operations | One complete production Compose, scoped stable secrets, separate Redis workloads, TLS/private ports, ML/sandbox isolation and provenance, coordinated off-host backup/restore | `docker/`, ML/Notebook/backup owners |
| Integration harness | Replace pre-cutover metadata setup/cleanup and bind actual PG processes without reseeding development; validate final CI, live providers and governed engine | `.github/workflows/ci.yml`, `backend/tests/integration/` |

Memory restoration now retains the deterministic ID, tombstone and prior evidence,
then advances the revision when the fact is learned again. Migration 0031 and
real-PG facade tests cover this path. The active source has cut over; broader memory and learning UI acceptance
remains distinct from the bounded chat/tool smoke tests.

## Whole-feature QA still outstanding

The [759-row feature matrix](FEATURE_QA.csv) remains the detailed worklist.
Its current results are separate from unit-test counts:

The matrix records 33 bounded cutover smoke entries and the retained Agent
deletion failure separately. These partial results cover only their listed
fixtures; they are not full feature passes. The remaining NOT_RUN counts are
happy_path 697, invalid_input 752, authorization 129, dependency_failure 752.
Anonymous-route refusal does not establish cross-user or role isolation.

| QA area | Required remaining evidence |
| --- | --- |
| Identity/governance | Login/logout and concurrent role changes; users/roles; Ranger enforcement, masks/filters, shares, audit/refusal, revocation and cross-user access on the migrated runtime |
| Data/SQL | Explorer, DDL/DML, views, stages/file query/load, catalogs/connections, migration, Pipes and MySQL proxy; permission and dependency-failure cases |
| Tasks/Streams | SQL/Python tasks, schedules, DAG/finalizer, overlap, cancel/retry, every schedule/WHEN combination, offsets on skip, receipts and crash recovery |
| Workspace/Notebook | File revisions/shares, concurrent edits, SQL/Python cells, lakespace, packages, output limits, interrupt/restart/reconnect and runtime isolation |
| Studio/Dataviz | History and replay, artifacts/charts, publication repair, dashboard permissions, assistant behavior, cancellation and dependency failures |
| AI/ML | Provider/model configuration, aliases, AI SQL, search, agents, tools/MCP, skills, semantic views, ontology, feature store, training/prediction, error/timeout/rate-limit/malformed-response and prompt-injection contracts |
| Operations | Settings/monitoring/usage, maintenance refusal, fresh install/upgrade, backup/restore, restart, quotas and controlled shutdown |
| UI/docs | Desktop/mobile, keyboard/focus and loading/error states; all applicable SQL/Python examples executed against the final migrated runtime |
| Concurrency/faults | Revision CAS, duplicate submissions, fencing, role switching, consent replay, notebook edits, worker death around external commit, Redis loss, PG restart, object storage failure and quota exhaustion |
| Sandbox/security | Host files/socket, database/Redis/internal network/metadata endpoint/other runtime access; canary scans across logs, responses, queues and artifacts |

## Defects and incomplete evidence to retain

The [risk register](RISK_REGISTER.md) remains authoritative for individual
findings. In particular:

- The earlier two-login approval probe failed and remains in the
  [baseline](../../reports/production-refactor/proposal-identity/pending-context-baseline.json).
  The integrated broker now binds principal/login/role/version; controlled
  unit/eval cases pass for decisions and secure uploads. Live acceptance on the
  final runtime is still required.
- Durable consent (12 December 2026, metadata 0133,
  `backend/app/modules/assistant/consent.py` and `consent_ledger.py`):
  implemented and active for Astro, LakeStudio agent and business-action
  approvals. Each request is recorded in `lakespace_meta.assistant_tool_consents`
  with its login stamp before the card shows; a decision is a compare-and-swap
  from pending (same answer repeated returns the recorded state, a different
  one or an expired request is 409, another login/role/security version gets
  404 through row security); the holder consumes an approval in the statement
  that lets the call run, so it runs at most once; a decision taken in another
  web process wakes the holder through the Redis stream
  `lakespace:assistant:consent:wakeup`, with a 2 s PG poll as fallback; the
  holder renews a 30 s lease, so after a restart a pending request reads as
  expired and `GET /api/v1/assistant/tool-calls/{id}` reports its state. Secure
  input and uploads are never persisted: such a decision reaching a process
  without the turn is refused (409) and `refusal_reason` is recorded.
  Tested: unit (`test_assistant_durable_consent.py`, ledger double: CAS,
  idempotency, stamp refusal, cross-process wakeup and poll, concurrent
  approve/deny, at-most-once claim, secrets not stored, expiry/restart, record
  failure fails closed) and real PG17 (`test_metadata_assistant_tool_consents.py`:
  CAS, eight concurrent claims, ten concurrent decisions over two pools, RLS
  by principal/role/version/session, direct-SQL grant refusal for web and
  other logins, transition guards, lapsed lease, two brokers sharing PG,
  audit without values, revert/reapply), run locally on a disposable PG17
  fixture. Still open: a paused turn does not survive a restart of its own
  process (it expires; the person asks again), human-input questions stay
  process-local, mid-turn remote revocation, retention of settled rows,
  the panel does not yet read the state endpoint on reconnect, a decision
  sent in the few milliseconds before the request is committed answers 404
  on another process, and no multi-replica or live AI acceptance was run.
- User store follow-ups (12 December 2026, metadata 0134,
  [USER_STORE.md](../native-engine/USER_STORE.md)): implemented and active.
  Password history: a new password may not be one of the user's last three
  (creation, administrative set/reset, own change and the forced change at
  sign-in); only Argon2id verifiers are kept, at most three, in
  `lakespace_user_password_history` (forced RLS, no login privilege, read
  through `user_password_history` by the web login for the user or an
  administrator); the comparison always verifies three entries and refuses
  with one generic answer; the write is revision CAS. Profile and the forced
  change show the rule, and /docs describe it. Revoked roles: revoking a role
  from a user, removing a role member (user or role) and dropping a role that
  others inherit fence the affected users' role epoch before commit and,
  after it, advance the security context version of each open web session; a
  session whose active role was revoked has none and chooses again, others
  continue; a session that missed the publication reports no active role
  and re-reads the store as the user at its next request. Notebook/task data
  tokens stop at their next command. Tested: unit (`test_password_history.py`,
  `test_session_role_changes.py`, `test_lakespace_sign_in.py`) and real PG17
  on a disposable fixture (`test_metadata_password_history.py`: retention,
  refusals, rehash, concurrent CAS, store-side refusal, function
  authorization, no table privilege for any login, no verifier in audit,
  revert/reapply; `test_metadata_session_role_changes.py`: user revoke,
  member revoke, hierarchy revoke, drop of an inherited role, lost
  publication, sign-in racing the change). Still open: a MySQL proxy
  connection signed in with a password keeps its pinned role until it
  reconnects (the gateway checks the grant per session, not per statement:
  engine work); dropping or locking a user does not end their open web
  sessions; a statement or delegated scheduled run already in flight
  finishes; no live browser or multi-replica acceptance was run.
- SQL role definition and internal database drop (12 December 2026,
  metadata 0139, engine 0039,
  [POLICY_STORE.md](../native-engine/POLICY_STORE.md#roles-created-in-sql-0139)):
  implemented in the gateway, not yet run against PG17 or the catalog
  stack. `CREATE ROLE`, `DROP ROLE` and `SHOW ROLES` run on the policy
  store as the signed-in user (administrator roles only for changes; the
  app's visibility rule for `SHOW ROLES`); `DROP DATABASE [CASCADE |
  RESTRICT]` drops an internal database (its creator's role), removing its
  grants by name first, then marking it `dropping`, its schemas, its
  Polaris catalog and its record. The analysis reports role statements in
  `detail.role` so the app can fence web sessions. Tested locally: lakespace-sql
  (lib 60, it 415 passed), lakespace-gateway (lib 112, it 55 passed, 74
  ignored), clippy and fmt clean, backend `test_gateway_analysis.py` 44
  passed. Open: the PG17 suites (`test_metadata_policy_sql_roles.py`, the
  gateway's ignored policy-store test) and the catalog-stack drop test run in
  CI only; live worksheet and docs evidence.
- Worksheet role statements reach open sessions (12 December 2026, found by
  the prod-local QA round `scripts/qa/prod_local_qa.py` at 2373f980b):
  after `GRANT ROLE r TO USER u` in SQL, `USE ROLE r` was refused ("Role is
  not granted to this user") in u's open sessions indefinitely, because the
  gateway's grant never refreshed the web session's role list. The worksheet
  now fences the affected users before a statement the gateway reports in
  `detail.role` and publishes after it (`query/worksheet_roles.py`, the
  Access Control `role_change`). Dropping a role a user holds through Access
  Control now names the holders instead of a raw constraint error. Unit
  tests pass; live proof is the next QA round.
- Flight sockets without TCP_NODELAY (12 December 2026, measured on
  prod-local at 2373f980b): every worksheet statement cost about 230 ms, also
  `SELECT 1`, while the gateway spent 0–4 ms per call; the gateway's audit
  timeline showed a stall of about 45 ms between consecutive Flight calls
  of one request (Nagle's algorithm against the client's delayed ACK). The
  gateway accepts sockets through its own incoming stream, where tonic's
  `tcp_nodelay` does not apply; `FlightSocket::new` now sets it. The effect is
  measured in the next QA round; until then it is a fix for a measured stall,
  not a measured speedup.
- SQL role revoke fence (12 December 2026, metadata 0137,
  [POLICY_STORE.md](../native-engine/POLICY_STORE.md#roles-granted-in-sql-0136)):
  implemented and active. `REVOKE ROLE ... FROM USER` and `... FROM ROLE`
  run on the gateway write a `lakespace_session_role_fences` event in the
  revoke's transaction naming the affected users (the user; every holder of
  the grantee role or a role inheriting it); grants and no-op or refused
  revokes write none. The outbox worker claims events with lease and
  fencing token, sets each user's role epoch to an event-derived token
  (idempotent; a pending app-side change keeps its mark) and records an
  immutable receipt; failures defer with backoff (at most 30 s) and retry.
  Sessions then fail closed (no active role) and re-read the store as the
  user at the next request. Decisions (delegated, recommended option):
  table-backed outbox with in-row receipt on the existing outbox worker and
  login, affected users computed in SQL under the role-change lock, a fence
  only (no proactive store read by the outbox login, so it gets no user-store
  grant), no per-request PG revision check in the web. Tested: unit
  (`test_session_role_fences.py` 13, with `test_outbox_publisher.py` and
  `test_session_role_changes.py`: 34 passed) and real PG17 on a disposable
  fixture (`test_metadata_session_role_fences.py` 8 passed; related
  `test_metadata_policy_sql_role_grants.py`, `test_metadata_session_role_changes.py`,
  `test_metadata_jobs.py`, `test_metadata_bootstrap.py`,
  `test_metadata_policy_roles.py`, users/roles admin: 121 passed; migrator
  and password history: 31 passed). Still open: the window between the
  revoke's commit and the worker's claim (about 1 s; as long as the outbox
  worker is down), during which the app's own checks see cached roles;
  open MySQL/Flight SQL gateway sessions keep their role until they
  reconnect or `USE ROLE`; applied events are not pruned; no gateway
  end-to-end run (a SQL `REVOKE ROLE` through a built gateway, then the
  consumer) was made locally: the local release gateway predates
  NSQL-GOV-004 and a rebuild did not fit the disk floor. CI's "Engine policy
  store" job runs the gateway's revoke against the migrated schema.
- Autopilot suggestion cards, frame 51c (12 December 2026, metadata 0138,
  [arch-14](../../arch-14-query-autopilot.md#api-and-monitoring)):
  implemented, not yet active on prod-local (it runs the previous backend).
  The suggestion list takes a repeated `state` filter and the overview
  counts suggestions per state, so Open, Applied and Dismissed and the
  Queries tab badge (open only) count every suggestion. Each suggestion
  carries its family's canonical text (as `/families` returns it, same
  reader and redaction), baseline run count, median (new
  `historical_p50`, written from the next aggregation) and p95, last
  observation, the measured sandbox gain and its recorded send. ACCOUNTADMIN
  sends an open suggestion to the principal it runs as
  (`query_autopilot_handoffs`: trigger-filled recipient and stamp, forced
  RLS, once per suggestion, idempotent operation id, audited in the same
  transaction; refusals audited by the service); the recipient's bell shows
  an `autopilot` item with **View suggestion** for roles that read
  Autopilot. Tested locally: unit (`test_suggestion_cards.py`,
  `test_notifications_service.py`, all of `tests/unit/query_autopilot`),
  mypy, changed-file ruff, eval report, frontend tsc, eslint and the
  monitoring, layout and docs vitest suites with mocked data. Still open:
  `test_metadata_autopilot_handoffs.py` (PG17, CI shard 1) has not run: no
  disposable PostgreSQL 17 exists locally, so it is left to CI; no live UI check against the new
  backend; families recorded before the gateway returned `canonical`
  (the literal-free query text, gateway test
  `autopilot_structure_uses_the_session_and_confines_the_snapshot_mapping`)
  show no SQL until the query runs again; no record holds per-query CPU
  time, storage or scanned bytes (recorded deviation in DESIGN.md §2.8);
  sends are not pruned. The route manifest is regenerated for the send
  route.
- Earlier live AI/MCP/Studio timeouts, a stalled run and one creation failure
  after commit remain recorded. New passing attempts do not erase them.
- Workspace CAS, notebook package identity, Task orphan reconciliation,
  migration execution identity, cache isolation, historical timestamp/namespace
  provenance and uncertain usage commits remain in the risk register.
- `AI_EMBED` has an unresolved registration-template contract gap. The live
  embedding waiver does not establish implementation correctness.
- UI QA on 2026-11-12 (see [the checkpoint](../../reports/production-refactor/workspace-caller-port/README.md)
  and [the open-findings record](../../reports/production-refactor/open-findings/README.md)):
  the CDN editor dependency, pipe listing, sandbox start timeout, UDF create/drop
  and docs, and four slow endpoints are fixed. The engine shows its recycle bin
  only to root, so LakeSpace refuses that listing explicitly. With the owner-approved
  60-second per-role visibility cache, `ontology/metrics` takes 5.5–8 s warm
  (16 s cold) and `ontology/lint` 1.7 s warm; one page reload did not recur.
- Historical Agent runs with missing events remain preserved; their provenance
  is unresolved. Do not fabricate events or silently discard history.
- Live recheck on prod-local, 10 December 2026 (main c19a6ef35) found six
  defects. Lineage by name (#769) and CREATE VIEW ownership (#770) have
  their own pull requests. One combined change fixes the rest:
  - The database pickers list `catalog.database` from every catalog.
  - A worksheet `CALL` creates a semantic view through migration 0131's
    function; the query login stays SELECT-only. The gateway alone decides
    CREATE SEMANTIC VIEW. The PR's first version also checked schema grants
    in the store, which refused every role but ACCOUNTADMIN (schema grants
    are keyed by engine object ID), and the Intelligence write guard refused
    the function's own writes. CI showed both; the PR now drops the store
    check and lets the guard admit the function's writes.
  - Internal databases' stages take the template's stage vendor, and the
    storage user's policy covers `databases/*/_stages/`.
  - `REMOVE @s/file` removes that file.
  - The stage Files tab shows the server's reason.
  - The stage header refreshes after an upload.
  - Top queries match the full name.
  - Ossie validation names a missing schema.

  Local checks were unit tests, ruff, mypy and frontend tests. Engine
  builds and the PG17 suite ran in CI only, because the disk was below the
  floor. The live recheck after the merge is still open.

## Existing validation to reuse only when applicable

The Workspace files checkpoint passes 571 real-PG tests (40 new Workspace file
cases), 10,909 unit/coverage tests, 358 evals, the scorecard (54/54 scenarios, 189/189 checks), mypy,
changed-file Ruff and the user-data boundary check. It prepares two more stores;
Workspace/Notebook runtime callers still use StarRocks. Today's PG log window is
clean, but the full fixture log retains 26 credential-canary matches from
2026-11-11 whose source test is not yet identified.

The Workspace sharing checkpoint passes 531 real-PG tests (42 Workspace cases),
10,909 unit/coverage tests, 358 evals, the scorecard (54/54 scenarios, 189/189 checks), mypy, changed-file
Ruff and the user-data boundary check. The initial eval failure and its corrected
text-versus-UUID assertion are retained in the linked evidence. This prepares
two additional stores; it does not migrate Workspace/Notebook runtime callers.

The maintenance checkpoint passes 10,909 unit/coverage tests (zero skips),
358 evals, the scorecard (54/54 scenarios, 189/189 checks), 84 focused tests, mypy, Ruff on 129 changed
Python files and 12 monitoring tests. Local metrics confirm Search polling in
maintenance and none in the API. Seven worker roles each report one fresh
instance; API readiness/frontend return 200 and the proxy listens. The first
probe's missing host-service prerequisite and its restoration remain recorded.
See the maintenance evidence linked above. Delivered-commit CI is still required.

The workload-separation checkpoint passes 10,895 unit/coverage tests (zero
skips), 358 evals, the scorecard (54/54 scenarios, 189/189 checks), mypy, Ruff on 125 changed Python paths,
55 focused lifecycle tests and 12 monitoring checks. Six dedicated host worker
processes each report one healthy instance on the existing stack. Both affected
Compose configurations validate. Container image startup, complete dependency
readiness and replica safety remain unverified; this is not final scaling
acceptance. The earlier sandbox-constrained unit attempt is retained alongside
the complete passing rerun in the linked evidence.

At `97012355`, local backend checks pass 10,859 unit/coverage tests, 358 agent
trajectories, the 54-scenario/189-check scorecard, mypy and Ruff on 115 changed
Python files. Eleven offline benchmarks pass; one engine benchmark is skipped
because its fixture expects a disposable-stack label. The skip is not a pass.

The latest protocol/approval fixture passes six real-provider SQL-tool turns,
three per configured model, with explicit approval, known SQL result, output
schema and persisted history. Four controlled API flows also pass. These cover
those flows only. See [proposal identity evidence](../../reports/production-refactor/proposal-identity/README.md).

The preceding 489-case real-PG result remains applicable to unchanged PG code;
the 1,609-case frontend result applies to unchanged frontend application code.
Updated docs independently pass 15 browser tests and were viewed at `/docs`.
These are pre-cutover results and must not be reported as final migrated-feature
acceptance.

CI for `c71ba4b1` passed eight jobs: 486 PG tests and 217 engine passes, with
24 engine skips retained. CI for `2b441d80` and `3f6b3789` also passed all eight jobs,
with 489 PG passes and 217 engine passes / 24 skips each:
[latest verified result](../../reports/production-refactor/ci-3f6b3789.json).
The subsequent maintenance and both Workspace checkpoints still need their own
delivered-commit CI results. The
ordinary CI engine is unpatched and does not establish governed acceptance.

## Owner-approved exceptions and safe execution

- Live embedding-provider QA is `OWNER_WAIVED`, not `PASS`. Do not configure a
  new embedding provider for QA. Retrieval paths requiring embeddings retain
  their missing live prerequisite.
- The original medium-PoC concurrency target and 24-hour external-host soak are
  waived. Test on this device, record actual load/capacity, and make production
  resources adjustable without claiming unmeasured capacity.
- One-host Docker OpenSandbox is accepted. Multi-host HA and host isolation
  certification are not claimed; boundary tests remain mandatory.
- Reuse the existing development stack. No local reseed, dependency chaos or
  duplicate supporting stack. Destructive integration/fault tests belong in
  the already-authorized disposable CI environment.

Release completion requires the remaining architecture, migration and applicable
QA gates to be satisfied. This document is a continuation checkpoint, not a
release approval or a claim of zero unknown bugs.
