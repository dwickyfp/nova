# W5 cutover execution plan

Status: **plan, 2026-12-05, at `main` 6c90c7d4; decisions R3, R6, R8 and R11 recorded at e520ed56.**

**Owner decision, 7 December 2026: the StarRocks migration is cancelled.**
LakeSpace starts fresh on the Rust engine. No production data, user, policy,
pipe or task moves from StarRocks or Ranger, so the migration rehearsal (R15)
and the prerequisites that only served the migration (R3, R4, R5) are
cancelled, and [The window](#the-window) is replaced by
[Fresh install](#fresh-install). StarRocks, the patched FE and Ranger leave
the app, the default configuration and the production Compose in the same
change. The rest of this page records the migration plan as it stood; read
its window, rehearsal and rollback sections as history.

Sources:
- [StarRocks dependencies](STARROCKS_DEPENDENCIES.md) (#496): what depends on
  StarRocks, by lane.
- [Table migration](TABLE_MIGRATION.md) (#495): the M6-007 data runbook.
- [Engine Port cutover audit](../production-refactor/ENGINE_PORT_CUTOVER_AUDIT.md):
  the app's engine paths.
- [ADR-003](ADR-003-access-protocol-platform.md) D1, D3, D4 and its
  contract changes at cutover.
- [User store](USER_STORE.md) and [policy store](POLICY_STORE.md).

Those pages hold each item's current state. This page holds the order and
the gates. When a gate's evidence changes, update the source page, not this
one.

## Owners

| Owner | Takes |
|---|---|
| **Owner** | Go/no-go at each decision point, the migration window, table and policy decisions, the final StarRocks removal |
| **Lane A** | Gateway (`lakespace-gateway`, `lakespace-sql`), `lakespace-migrate`, `lakespace-dr`, gateway readiness and monitoring, the UDF sandbox (M6-001) |
| **Lane B** | Iceberg storage and the write path, session transactions, streams storage, stages and `COPY INTO` |
| **Lane C** | Python Engine Port paths, the PG user store, the policy store and Ranger migration, the MySQL proxy |
| **Metadata owners** | Each `LAKESPACE_SYSTEM` domain's verified PG cutover (production refactor) |
| **Operator** | Runs the window: freeze, exports, tool runs, switch, rollback |
| **Unassigned** | Needs a coordinator decision before W5 can be scheduled |

## Principles

1. **The source stays until sign-off.** No step deletes or changes
   StarRocks data or Ranger policies. Until the point of no return (step 9),
   rollback means routing back to StarRocks. Nothing on StarRocks has to be
   restored.
2. **One writer per object.** No product path writes the same object
   through both engines, and no path is decided by both Ranger and the
   LakeSpace policy engine (ADR-003 D1, transition rule 8). Writes stay frozen
   from the export (step 5) until the point of no return.
3. **Every gate has evidence.** A gate passes on kept artifacts (reports,
   CI runs, test output), never on a statement that it was checked.
4. **Repeatable tools.** `lakespace-migrate`, the Ranger migration and the user
   import can run again with the same result. A failed step is fixed and
   rerun, not patched by hand.

## Phase 0: readiness (before any window is scheduled)

Each item is a prerequisite. The window is not scheduled until every row's
gate has passed, or the owner has recorded a decision that takes the item out
of W5.

| # | Prerequisite | Owner | Gate | State at this plan's date |
|---|---|---|---|---|
| R1 | Every app engine path runs on the gateway with `LAKESPACE_ENGINE=nova` | Lane C | Each row of the cutover audit is **Port, LakeSpace-tested**, or the owner decided it out of W5 | Done 2026-12-11: every row of the [cutover audit](../production-refactor/ENGINE_PORT_CUTOVER_AUDIT.md) is LakeSpace-tested or retired; the last row, Ranger policies, is retired with Ranger (#701) |
| R2 | Policy store: roles, role hierarchy and object privileges in PG (D1.1), the `lakespace_meta_engine` login | Lane C | PG17 metadata tests. The gateway governs from the store, not from a loaded script | Decided (owner, 2026-12-07): the policy store is active at W5. On main (#669): the store has ownership (0066), roles and the hierarchy (0068), privileges (0069), impersonation (0070), users' roles (0077), the gateway's grant login (0078) and row access and masking policies (0080); the app's API over them is `LakeSpacePolicyRepository` (`test_metadata_policy_store_api.py`). The gateway reads roles, the hierarchy, privileges and users' roles from the store for DDL, reads and role activation, runs `GRANT`, `REVOKE` and `SHOW GRANTS TO ROLE` on it, and runs row access and masking policy `CREATE`, `DROP` and `ALTER TABLE` statements against it and applies the stored policies ([POLICY_STORE.md](POLICY_STORE.md#engine-side), the CI job "Engine policy store (PostgreSQL 17)"; policies: `test_metadata_policy_data_policies.py`, the gateway stack test and the Ranger applied gate, run in CI). The users and roles administration uses the store on LakeSpace (`test_metadata_lakespace_roles_admin.py`, `test_metadata_lakespace_users_admin.py`, and through the gateway `test_users_lakespace_privileges_stack.py`). On feat/w5-engine-all: the gateway's own `lakespace_meta_engine` login (metadata 0080, `test_metadata_policy_engine_login.py`), which the bootstrap adds to an existing deployment, and the store active in the production template (R12). `ALL` and `FUTURE` grants on tables, views, tasks, stages, pipes, dynamic tables and streams in a schema or a whole database apply, and a scope never grants ownership (gateway `store_grants.rs` tests per kind and scope). Model grants: option B (owner decision 2026-12-11, docs/roadmap/DECISIONS_2026-12-11.md), built 2026-12-12: the app's ML API applies model grants from the store ([POLICY_STORE.md](POLICY_STORE.md#model-grants-in-the-ml-api-0135), metadata 0135); by design of option B the gateway does not read them. Before that (option C, 2026-12-07) models were usable only by the user who created them. The gateway has no model object (CREATE MODEL, FORECAST and PREDICT resolve a model in the app's ML API by owner, database and name), so the decision was between (A) models as gateway catalog objects with `Object::Model` and `ScopedKind::Model` in the policy engine, where the gateway checks `USAGE` before FORECAST or PREDICT; this needs unambiguous model names (owner-qualified, or one name per database) and changes the ML naming contract; and (B) an app-only check where the ML API resolves a model the caller owns, or else one on which the caller's role holds `USAGE` (on the model or through `ALL`/`FUTURE MODELS` in its database or schema), read from the policy store, refusing a name that matches models of several owners. The store is the gateway's only source of grants with `policy_store` (POLICY_STORE.md, "The only source of grants"): the gateway refuses a governance script, configured grants and privileges and users' roles beside it, and serves a read the store grants, or an owner's read with `USAGE` granted in the store, under the store's row access and masking policies; the stack tests seed the store. The built-in `syntax_analysis` and `ai_search` roles are metadata 0118 (`test_metadata_policy_service_roles.py`). The window's step 6 grants are a fresh-install step: `first_admin` grants `accountadmin` and `ai_search` `USAGE` and `CREATE SCHEMA` on the engine database (USER_STORE.md, "The first administrator"; `test_metadata_first_admin.py`), and administrators grant other databases as usual |
| R3 | Member roles in the Ranger migration | Lane C | The migration report on the production snapshot is empty apart from `member_role` entries, which are recorded as decided | Cancelled (owner, 2026-12-07): LakeSpace starts fresh, and no Ranger policy is migrated. Decided before that on 2026-12-05: not translated (see [Decisions](#decisions)) |
| R4 | Policy equivalence on the production snapshot (D1.7) | Lane C | `policy-equivalence.json` from the production Ranger snapshot has no mismatch class | Cancelled (owner, 2026-12-07): LakeSpace starts fresh, and no Ranger snapshot is compared. Before that: generated corpora pass. One command writes the report from a snapshot and its table inventory ([Equivalence on a snapshot](RANGER_POLICY_MIGRATION.md#equivalence-on-a-snapshot-w5-r4)); it is unit-tested and agreed with the pinned runners on the hand-written and two generated corpora. The production snapshot has not been run |
| R5 | User import from StarRocks: role assignments, default roles, no password (D3.6), `ACCOUNTADMIN` kept | Lane A (import), Lane C (user store, roles in #513) | An import tool with tests that refuses to drop or demote `ACCOUNTADMIN`. Counts match on a copy | Cancelled (owner, 2026-12-07): LakeSpace starts fresh, and its first administrator comes from `first_admin`, not from StarRocks. Before that: done on `main` (#518, #520, #525): `app.modules.auth.starrocks_import` exports, plans, applies and verifies. It only creates users, without a password, with their direct roles and one default role; it never removes, demotes or changes a stored user, so `ACCOUNTADMIN` and its holders stay as they are, and only a stored, unlocked `accountadmin` may run it. It skips `root` and the service principals and holds a user whose role is not in the policy store. Tested in unit tests and on PG17 in CI (USER_STORE.md, "Importing StarRocks users"). Counts matched on the 5 December copy ([C4 users](#runbook-on-a-copy-first-run-5-december-2026)). Remains: the production run, in step 4 of the window |
| R6 | MySQL proxy 4406 on the gateway | Lane C | TLS only, `caching_sha2_password` with full authentication, and data tokens for sandboxes (USER_STORE.md, "MySQL proxy sign-in"). Proxy client tests on the gateway. BI and `lakespace` connect. Step 8 lists the production BI tools that connect | Decided 2026-12-05. Done on `main` for the LakeSpace engine: plaintext is refused (3159), `caching_sha2_password` always takes full authentication against the user store, the role is pinned at sign-in, and data tokens sign in only from sandbox networks. CI runs the real clients over TLS against the user store on PG17 and the gateway: the mysql 8 CLI, Connector/J, and the notebook sandbox's own client (DuckDB `mysql` through `lakespace_runtime`) with a notebook token; a scheduled run's token; and refusals for plaintext, a wrong password, a disabled user and a stopped runtime (`test_proxy_gateway_e2e.py`). With no migration window there is no step 8 list: the clients CI runs are the accepted set, and a BI tool that needs another sign-in method is a new request |
| R7 | Service principals for tasks and streams on the gateway | Lane C (identity, and the gateway's task impersonation), Lane B (stream journal in the same transaction: on the gateway the changes are the source's own commits, and the app's stream writer refuses there) | Task run and stream consumption tests on the gateway | Decided 2026-12-05 (option B): the `task_worker` service acts as a task's owner through an `act` claim (owner, role, task), checked against `IMPERSONATE` on the owner, which the gateway reads from the policy store (metadata 0070) and fails closed when it cannot, the owner being enabled and holding the role, with the service and task in the audit. The gateway verifies it, with the shared vectors' negative cases. The app's Engine Port opens them on the LakeSpace engine: the stream writer as itself under its own role, and the scheduled task worker as the owner through `ActingAs` (owner, the task's recorded role, the typed work reference `task:<id>`). The gateway also accepts `feature_view:<view uuid>` for a scheduled Feature View build, audits it as `feature_view` and admits only that view's build statements ([identity assertion](IDENTITY_ASSERTION.md#scheduled-feature-view-build)); the Feature Store's scheduled runs (from #618) sign in through it for the build, the daily empty-source count and the verification of a stalled run, a view that records no owner role fails its run with that reason (`test_feature_runs_on_gateway.py`), and a manual refresh stays in the caller's session. Callers that record no role or work reference are refused on the LakeSpace engine and never given the owner's default role; every caller records both. Query Autopilot passes its job's role and `autopilot:<id>`, the scheduled internal task handlers (`internal_handlers.py`) pass the run's role and `task:<id>`, and Studio agent automations pass the automation's role and `automation:<id>`, which the gateway verifies and audits as `automation` ([identity assertion](IDENTITY_ASSERTION.md#studio-agent-automation)). `delegation.py`, the StarRocks proxy's path for a Python task run's data token, passes the run's role and `delegation:<run>` and refuses on the LakeSpace engine, where the proxy opens the run as its owner through the run's signed grant. The task body's statements no longer use `SET ROLE`, `USE` or `SUBMIT TASK` on the LakeSpace engine: a SQL node runs on the gateway in a session whose role is fixed at sign-in, with its database and schema selected on the session, and the bodies of the SQL tasks the app scheduler keeps are translated to the LakeSpace dialect at cutover (`ownership_migration rewrite-bodies`, TABLE_MIGRATION.md "Task bodies"). Pipes no longer need it: on LakeSpace a pipe is the gateway's (#540), run by the gateway's task runner as its owner, and the app's pipes module only issues `CREATE`/`ALTER`/`DROP PIPE` and `SHOW PIPES` in the caller's session; the scheduler does not start `pipe.load` tasks there (R8) |
| R7 task scheduler ownership | Move complete SQL-only graphs and standalone user SQL tasks to the gateway. PG retains Python/OpenSandbox, internal handlers, entire mixed graphs and all multi-root graphs. SQL nodes of mixed graphs execute on the gateway under the run's caller and role. | Gateway and task orchestration | The idempotent dry run lists every stable task ID, graph ID, target owner and refusal reason. Verify owner, execution role, schedule, dependencies, stream conditions and continuous API history. Drain and fence the source scheduler, including manual runs, before enabling the target. Mark each task that changes from catch-up to coalescing. Pin the scheduled execution account and role, verify the binding for each scheduled run and audit a refusal. Manual runs use the requester and active owner role. Preserve the creator for audit. Native scheduling starts strictly after the PG occurrence watermark and coalesces the cutover window into one due occurrence. On step 9 rollback PG resumes strictly after the native watermark and coalesces the rollback window once. Reapplying a completed transfer preserves its identity and watermark. | Decided 2026-12-06. On main: `EXECUTE TASK` as the requester, `RESUME AFTER`, `SET RUN_AS_USER` and `last_scheduled_at` (#594), task body translation in `lakespace-migrate plan-tasks` (#595), and the app side: the transfer tool, the `config_task_transfers` fence (metadata 0073) and the app scheduler's rollback floor (#598). On main: stream conditions move as the root's native `WHEN STREAM ... HAS DATA` (#608, Migrated tasks, below). Recorded: a root with neither a schedule nor a stream condition (started only by hand) stays on the app scheduler, because a gateway root needs one. The copy rehearsal (C5c) is cancelled with R15: a fresh install has no app-scheduler task to move. PG-side task and pipe services move to Rust after W5. |
| R8 | Ingestion: pipes on the gateway, routine load retired | Lane B (pipes on `COPY INTO` with a scheduled task, STG-001..007; the app's pipes are a control surface on LakeSpace, #554; migrated pipes, below) | No routine load is active. Every pipe runs on the gateway, with tests. Every migrated pipe runs as its original owner under its owner role, and loads no file the app's pipe already loaded | Gateway loads and pipes (#544), ownership transfer and run-as user (metadata 0071, #555), import file keys (#556), stage object IDs (#557) and external stages (#559) are on main. The migration command is covered by the gateway stack test. Routine load is retired on LakeSpace: the app refuses creating or changing one (audited `DENIED`), its reconciler checks nothing there, and the worksheet names the retirement when the gateway refuses `ROUTINE LOAD`. The Pipes API sends only the fields a client gave, so a LakeSpace pipe is no longer refused for the StarRocks properties' defaults. The gateway e2e job lists pipes and sends `CREATE PIPE ... AS COPY INTO` in the caller's session, and refuses a routine load as retired; a pipe that loads files needs a stage and the task runner, which the catalog stack test covers. The W5 copy rehearsal is cancelled with R15. |
| R9 | AI functions without StarRocks UDFs | Lane A (M6-001) | The seven AI functions answered by the app's internal API under the caller, with batch, timeout, concurrency, row and token limits per statement, counted in `function_calls`, with tests. SQL UDFs (`CREATE FUNCTION`) on the gateway. Python UDFs are deferred (K1–K5) | AI functions on the gateway ([AI functions](grammar/ai_functions.md)), refused with the reason when the function's model alias, model or provider is turned off, and audited per batch under the caller; SQL UDFs on the gateway (#539). The gateway binary answers them from the app's internal API end to end in the gateway CI job (`test_ai_functions_are_answered_by_the_app_under_the_caller`, and a turned-off provider refused with its reason). The per-provider switch for SQL AI functions (`sql_functions_enabled`, metadata 0116, from #618) refuses the next batch on the gateway path too, with the same sentence as the StarRocks function gateway, audited under the caller (`test_llm_function_engine_api.py`). The production template sets `ai_functions` and `ml_functions` with explicit, adjustable limits (R12) |
| R10 | `LAKESPACE_SYSTEM` metadata off StarRocks | Metadata owners | Every row of `METADATA_OWNERSHIP.csv` is PG authority or retired | Done: all 166 rows are final, 152 `PG_AUTHORITY_ACTIVE` and 14 `RETIRED` (the 163 source tables checked 7 December 2026, plus the PG-native `assistant_tool_consents`, `lakespace_user_password_history` and `lakespace_session_role_fences` added 12 December 2026), each PG target exists in the `lakespace_meta` migrations and every row is in the import contract. Runtime code reads and writes no `LAKESPACE_SYSTEM` table: startup only probes the PG epoch (`common/setup_state.py`), and the last StarRocks paths (the column migrations and legacy DDL of the former common lakespace_system module and the domain modules, the history sort-key tool, the unused revision repository and the StarRocks exporter) were removed. A fresh install publishes its first epoch with `initialize-epoch`. See the [ownership inventory](../production-refactor/METADATA_OWNERSHIP.csv) for each owner’s disposition |
| R11 | The gateway is the only SQL parser | Lane A (parse, bind and classify API over Flight), then Lane C (app consumers, after roles and views/MVs) | The app parses no SQL. Each consumer in [App users of the SQL parser](#app-users-of-the-sql-parser) calls the gateway API, with tests, or is retired | **Done 2026-12-07 on `feat/w5-engine-all`: the app grammar (`app/sql_dialect`), the ANTLR runtime, the CI grammar drift job and every local parse path are deleted, and LakeSpace is the only engine; `test_app_parser_users.py` guards it ([statement analysis](STATEMENT_ANALYSIS.md#local-parse-paths-removed-at-step-11)).** Decided 2026-12-05. Stage 1 of the API built: [`AnalyzeStatements`](STATEMENT_ANALYSIS.md), `GatewaySession.analyze`, and in the Engine Port `EngineSession.analyze` with the engine capability `analyzes_statements` (StarRocks refuses `analyze` explicitly, with no fallback). Before step 11 a consumer used `analyze` where the engine analysed statements; step 11 removed the other paths. The assistant and Studio use gateway analysis for the consumer paths listed below. The checklist for step 11 is the Status column of [App users of the SQL parser](#app-users-of-the-sql-parser). Semantic expressions: `AnalyzeExpressions`, asked as the syntax analysis service `svc_syntax` (decided 2026-12-06 by the coordinator under the owner's delegation). That principal holds no privilege and no grant beyond its own role, which grants nothing. The gateway allows it only syntax-only actions that read no catalog and no data, and refuses and audits every other request (tested in `the_syntax_analysis_service_may_only_analyse_syntax`). Its answers are cached per process by dialect version and text. Rule: as soon as analysis needs a bind against the catalog (names, types, privileges), it uses the caller's session, never this principal. Autopilot's materialized-view candidates are sandbox dynamic-table trials and owner recommendations; a transparent rewrite onto a dynamic table is a post-cutover item (C in [Autopilot materialized-view candidates on LakeSpace](#autopilot-materialized-view-candidates-on-lakespace)) |
| R12 | Production Compose with the gateway, Polaris, object storage and the engine database | Lane A with the deployment owner | `docker compose config` on the credential-free template. Startup is fail-closed when the gateway is not ready (#499). FE served by its own nginx image: a frontend service separate from the API gateway nginx, which routes `/` to it and `/api` to the backend on one origin | Template in [deploy/production](../../../deploy/production/README.md): secrets from files, `__REQUIRED__` stops startup, only 443 and 4406 published. CI checks the resolved file, a refused start without secrets, and healthy infrastructure from generated secrets. The gateway's AI and ML function limits, default pool and drain time are explicit settings in the template; `check-compose.py` refuses query memory and spill that do not fit the gateway's `mem_limit` and `/tmp`, or a drain longer than its stop grace period. The gateway reads the policy store in the template: `lakespace-engine-bootstrap` writes its `lakespace_meta_engine` DSN and the app's epoch into the gateway's configuration, and `check-compose.py` checks that wiring. Done: the whole template starts locally with generated defaults for the deployment inputs below (`scripts/prod-local-up.sh up`, the deployment at `https://lakespace.localhost:8443`, #745), and CI starts it in the `production-full-stack` job. CI builds and checks the [frontend nginx image](../../../docker/frontend/README.md) |
| R13 | Recovery on the new engine | Lane A (`lakespace-dr`), Owner (RPO/RTO) | Checkpoint, scratch restore and verify drills pass. Off-host copy tested. RPO/RTO recorded | Checkpoint, scratch restore and verify, PostgreSQL loss, warehouse loss, independent copy and off-host copy drills pass in CI (`lakespace-dr copy` and `fetch`, #599). Measured on the CI fixture, see [Recovery drills (R13)](#recovery-drills-r13). Decided (owner, 2026-12-06): RPO 24 hours, RTO 4 hours after host loss and 1 hour when the host survives, off-host copies kept 90 days with object lock. A timed restore at production size is not a prerequisite on a fresh start: a new deployment holds no data, and the CI drills give the measured times |
| R14 | Signed benchmark (M6-006) | Lane A (run), the coordinator (sign-off under the owner's delegation) | TPC-H SF1 on a release gateway in CI over Iceberg, every result checked, with the numbers recorded and signed off (decided 2026-12-07 by the coordinator under the owner's delegation; replaces the Tracks A–D window) | Run in CI: `backend/tests/benchmark/engine/tpch_gateway.py`, job "Engine TPC-H SF1 benchmark (gateway, Iceberg)". Run 47771873869 (4 CPUs, single-host Polaris and MinIO): 22 of 22 queries match DuckDB on Iceberg and on Parquet, none refused or wrong; Iceberg warm median 16.1 s for the 22 queries (geometric mean 647 ms), Parquet 3.4 s (143 ms); lineitem's 6 million rows load in 5.5 s. Numbers in [BASELINE.md](BASELINE.md#tpc-h-sf1-on-the-gateway-w5-r14). The report waits for the sign-off from the owner's delegate (the coordinator) |
| R15 | Migration rehearsal | Lane A | Offline: `lakespace-migrate` `tests/it/rehearsal.rs` in CI (#507). On a copy: the full runbook on an export of production into a scratch catalog, with every table `VERIFIED` or decided. Record the Dataviz pending count, affected owners and review times to size step 8 | Cancelled (owner, 2026-12-07): LakeSpace starts fresh on the Rust engine, so no production export is rehearsed or loaded. The offline rehearsal (#507) ran in CI until then |
| R16 | VARIANT write path for migrated `JSON` columns | Lane B (NSQL-TYPE-009), then Lane A (`lakespace-migrate` load and verify of VARIANT) | The gateway creates and writes VARIANT columns. `lakespace-migrate` loads and verifies a `JSON` export as VARIANT, with tests, and drops the `variant_write_pending` hold | Built. Owner decision 2026-12-05: `JSON` maps to `VARIANT`. The gateway writes VARIANT (#522); `lakespace-migrate` maps `JSON` exactly (info `json_as_variant`), loads each document as a variant and verifies row count and content digest, refusing a document that does not convert exactly as `inexact_value`. The offline rehearsal moves a `JSON` table end to end. The `variant_write_pending` hold is gone |
| R17 | Stage credential vendor in production | Owner (deployment), Lane A (gateway) | The owner creates one object storage user for the gateway whose policy allows only the lake root's `_stages/` folder: get, put, delete and multipart upload on `<lake_root>/_stages/*`, and listing with that prefix. Its secret goes in a file with mode 600 next to the deployment file, and the gateway's `stage_vendor` names it with `secret_key: {"file": ...}`. The secret is never written in the configuration or in Git. Smoke: `LIST @stage` as a role with `READ`, and a role without it gets `LAKESPACE_OBJECT_NOT_FOUND` | Gateway side on the stage credential vending PR, tested on the catalog stack (MinIO STS). With the bundled MinIO, `lakespace-lake-init` creates the stage user from the secret `init-secrets.sh` generates (deployment inputs below); the smoke check runs in the local start of the template (R12) |
| R18 | Move PostgreSQL and Snowflake federation to native gateway readers before removing the StarRocks JDBC catalogs | Lane B (PostgreSQL), deployment owner (source accounts and rehearsal) | On the copy, compare reads for each deployed foreign catalog under the same roles. Verify connection and linked database grants, refused writes, and verified TLS with a read-only source account. | For PostgreSQL the native reader is built (NSQL-DDL-020); a fresh start has no StarRocks JDBC catalog to replace, so there is no copy to compare. Snowflake is not a W5 prerequisite (owner, 2026-12-06): production needs no Snowflake catalog at W5, so the reader is postponed until after W5 and no Snowflake catalog is served between W5 and its delivery. The [design note](SNOWFLAKE_READER.md) keeps the accepted design. |
| R19 | No StarRocks administration in the app | Lane B (B1, Explorer, catalog sync, task orchestration), Lane C (users and sign-in), Lane A (monitoring, functions, streams, vector search on pgvector) | `LakeSpaceEngine.admin()` serves only engine lifecycle; every other read uses a gateway service-principal session or PostgreSQL. `StarRocksAdmin`, the asyncmy system pool and the `STARROCKS_*` settings are deleted once the last area moves | Decided 2026-12-07 by the coordinator: B1 first, then one PR per area, each verified by the CI gateway end-to-end job. Sign-in uses only the PG user store; the cluster panel is replaced by gateway and service health; routine load is removed (pipes replace it); the `LAKESPACE_SYSTEM` vector backend moves to pgvector in the metadata database. B1 removes the StarRocks migration connector (API, `ingestion` worker role, Console page and user doc); the `lakespace_meta_ingestion` login, the `ingestion` queue name and the `config_migration_*` tables stay in the applied metadata migrations  until a later metadata migration drops them. Owner rule (7 December 2026): LakeSpace sends no query to StarRocks except through the external StarRocks catalog connector (**Add catalog**). `backend/tests/unit/test_no_starrocks_access.py` enforces it from B1: outside the connector, no MySQL driver import, StarRocks administration, `STARROCKS_*` setting, non-lifecycle `current_engine().admin()` or system pool, and no MySQL client crate in the engine. Its `TRANSITIONAL` list named each remaining file and its lane and could only shrink. B2 (10 December 2026) emptied and removed it: `StarRocksAdmin`, the asyncmy system pool, `metadata_read_coverage`'s StarRocks owner and the `STARROCKS_*` settings are deleted, and `LakeSpaceEngine.admin()` refuses every purpose but `engine_lifecycle`. The guard's only exceptions are the connector and `MYSQL_PROXY_CLIENTS`, tests of LakeSpace's own MySQL listener |
| Session self-revocation | Authenticated gateway control call for the LakeSpace Profile page (frame 62b) | Gateway and Profile owners, after the current R11 PRs | As the signed-in principal, end all other MySQL proxy (4406) and Flight SQL sessions for that principal, cancel their in-flight queries, preserve the calling session and audit the action. Verify other principals’ sessions remain usable. | Planned. Profile can currently end Console sessions. After W5 it will also call the gateway. |

`DROP CURRENT GRANTS` on ownership transfer is enabled (12 December 2026,
metadata 0136): the store removes the object's grants in the transfer's
transaction and the gateway reads the store again before the next statement
(NSQL-GOV-005, [POLICY_STORE.md](POLICY_STORE.md)). Enable database and
account-connection ownership transfer once these targets have stable catalog
identities and their readers honor the transferred ownership. Until then it
fails explicitly.

A `REVOKE ROLE` run in SQL (NSQL-GOV-004) fences the affected users' open
web sessions since metadata 0137 (12 December 2026): `change_role_grant`
records the users in its transaction and the outbox worker applies the
session-store fence with a receipt. Between the commit and the worker's
claim (about a second) the web session keeps its cached roles; gateway data
access follows the store at its next read. An open MySQL or Flight SQL
session keeps its role until it reconnects or runs `USE ROLE`
([POLICY_STORE.md](POLICY_STORE.md#roles-granted-in-sql-0136)).


R1–R13, R16 and R17 are independent and run in parallel across lanes. R15 is
cancelled.

`python3 scripts/w5_readiness.py` reads this table, the
[cutover audit](../production-refactor/ENGINE_PORT_CUTOVER_AUDIT.md), the
[ownership inventory](../production-refactor/METADATA_OWNERSHIP.csv) and the
evidence each row names. It prints each prerequisite as done, open with the
remaining step, waiting on the owner, or cancelled (a State cell that starts
with "Cancelled"; it does not block). CI runs it as the non-blocking "W5
readiness" report.

### Deployment inputs

What a deployment needs before its first start. Before the owner decision of
7 December these were owner inputs for the window; on a fresh install the
template's defaults and `init-secrets.sh` generate them locally, and an
operator may replace any of them. R12's local start of the whole template
checks that they are enough.

#### R12

1. The release tags of `lakespace-backend`, `lakespace-frontend` and `lakespace-gateway`.
2. `NOTEBOOK_RUNTIME_IMAGE`.
3. `PROXY_PUBLIC_HOST`.
4. `WORKER_IMPERSONATION_USER` and `WORKER_IMPERSONATION_ROLE`, and the secret `worker_impersonation_password`.
5. `LAKESPACE_METADATA_SCHEMA_VERSION` and `LAKESPACE_METADATA_EPOCH`, in both the app and the outbox worker.
6. `LAKESPACE_METADATA_BOOTSTRAP_DEPLOYMENT_ID`, a UUID generated once.
7. `LAKESPACE_RELEASE`.
8. The secrets `edge_tls_cert` and `edge_tls_key` for `PROXY_PUBLIC_HOST`.
9. The other secrets, generated once with `init-secrets.sh` and kept stable.
10. The `lakespace-engine-policy` users and roles.
11. An unused app subnet that keeps the gateway's fixed address inside it.
12. A decision on keeping `host.docker.internal` in `LAKESPACE_PROXY_TLS_NAMES` for notebooks.
13. A review of the gateway limits (AI and ML functions, pool, drain) and the capacity values against the host.
14. Off-host backups with a tested restore.
15. The acceptance run on the production host.
16. The epoch in `lakespace-engine-bootstrap` too (the same value as the app's), so the gateway reads the policy store; on an existing deployment, rerun `init-secrets.sh` to add the `lakespace_meta_engine` login's password.

#### R17

1. With the bundled MinIO: only `stage_vendor_secret_key` from `init-secrets.sh`. `lakespace-lake-init` creates the user `lakespace-stage-vendor`, limited to `warehouse/_stages/`.
2. With external object storage instead: a storage user whose policy allows get, put, delete and multipart upload on `<lake_root>/_stages/*` and listing with that prefix, with its secret in a mode-600 file.
3. The smoke check on the host: `LIST @stage` as a role with `READ`, and `LAKESPACE_OBJECT_NOT_FOUND` for a role without it.

## Fresh install

Replaces the window (owner decision, 7 December 2026). A new deployment
starts with empty stores; nothing is exported, imported, frozen or rolled
back. In order, on the production template ([deploy/production](../../../deploy/production/README.md)):

| Step | Action | Command | Gate |
|---|---|---|---|
| 1 | Generate the deployment inputs | `init-secrets.sh`, the template's defaults (Deployment inputs, below) | `check-compose.py` passes on the resolved file |
| 2 | Logins and schema | `lakespace-metadata-bootstrap`, then `lakespace-metadata-migrate` | The schema is installed and the deployment is in maintenance with no epoch |
| 3 | First metadata epoch | `python -m app.core.metadata_cutover initialize-epoch --epoch <LAKESPACE_METADATA_EPOCH> --app-version <release> --operator <name> --reason "First start"`, as the migrator | Committed only on a store never frozen, published or imported into; it publishes the configured epoch and opens writes in one journalled step (metadata 0119, `test_metadata_fresh_install.py`) |
| 4 | Engine | `lakespace-engine-bootstrap`, then the gateway | Gateway readiness (#499) |
| 5 | First administrator and starting grants | `python -m app.modules.auth.first_admin --user <name> --password-out <file>` | The user holds `accountadmin` with a forced password change; `accountadmin` and `ai_search` hold `USAGE` and `CREATE SCHEMA` on the engine database (USER_STORE.md, "The first administrator") |
| 6 | Everything else | `docker compose up -d --wait` | Every service healthy; sign-in, a worksheet `SELECT`, LakeStudio and a MySQL client through 4406 work as the first administrator |

These steps replace the window's steps 3a (control metadata), 4 (users and
policies) and 6 (the grants); the other window steps move data from
StarRocks and do not apply.

## The window

Historical: the migration window as planned before the owner cancelled the
migration on 7 December 2026. A fresh install follows
[Fresh install](#fresh-install) instead.

Steps 1–8 can be undone. Step 9 cannot. Each step lists who runs it, what
must hold before moving on, and how to go back.

| Step | Action | Runs | Gate to continue | Rollback |
|---|---|---|---|---|
| 1 | **Go.** Confirm R1–R17. Announce the window | Owner | Every readiness gate has evidence | Do not start |
| 2 | **Freeze writes.** Pause tasks, streams, routine loads and pipes. Refuse writes and DDL in the app. Reads stay open | Operator, Lane C | No write committed on StarRocks after the freeze time (audit log, task and load history) | Lift the freeze |
| 3 | **Checkpoint.** StarRocks backup by the existing procedure. `lakespace-dr checkpoint` of the engine stack. Backup of `lakespace_control` | Operator, Lane A | Each backup restores into scratch and verifies (`lakespace-dr restore`) | Nothing changed yet |
| 3a | **Control metadata.** Follow [W5 control metadata](#w5-control-metadata) on the deployment’s PG database | Metadata operator | The published epoch matches the retained validation digest for the complete source inventory | Keep writes frozen and investigate any refusal |
| 4 | **Users and policies.** Create the first `accountadmin` (`python -m app.modules.auth.first_admin`, USER_STORE.md), then import users (R5) as that administrator. The import skips the service accounts (task worker, stream writer); they are recreated as service principals through the run grant mechanism (#497), not as users. Roles and grants start empty in the policy store; administrators create them after cutover (R3 and R4 cancelled 2026-12-07) | Lane A, Lane C | User and role-assignment counts match. `ACCOUNTADMIN` is intact | Remove the imported rows and grants. The store governs nothing yet |
| 4a | **External stages.** For each app stage a migrated pipe reads (Migrated pipes), `accountadmin` creates an `S3` connection whose `ENDPOINT` is the app stage's bucket and prefix, then the gateway stage on it (`CREATE STAGE db.schema.s CONNECTION = c`, grammar/pipelines.md §1), and grants `READ` on it to the pipe's owner role. The `stage_vendor` storage user's policy is widened by the owner to read those locations only. Before the tables are imported (step 6), because a pipe's loaded-file keys name the stage's object ID | Operator, Lane B | `LIST @s` as the owner role shows the app stage's files with the same sizes and ETags | Drop the stages and connections. The files are untouched |
| 5 | **Export and plan tables.** Runbook steps 2–3, one export directory per StarRocks database: `SHOW CREATE TABLE`, counts and Parquet per table, then `lakespace-migrate plan`. A primary key and column defaults are dropped and noted, not decisions (Decisions) | Operator, table owners | Every table is `exact` or has a recorded decision. Tables that stay are listed | Discard the export |
| 6 | **Create and load.** Gateway stages first (a pipe's loaded-file keys name the stage's object ID). `accountadmin` owns migrated objects. An administrator grants it `USAGE` and `CREATE SCHEMA` on each migrated database in the policy store, and `ai_search` `USAGE` and `CREATE SCHEMA` on the engine database. Through the gateway it creates each schema (`CREATE SCHEMA db.public`), grants itself `USAGE` and `CREATE TABLE` on it (owning a schema grants neither), and runs runbook step 4 (`CREATE TABLE`). Then the Ranger plan's grants apply. One targets file per database (one Polaris catalog each), then `lakespace-migrate load` until `LOADED` | Operator, Lane A | Every planned table is `LOADED` | Drop the targets. The source is unchanged |
| 7 | **Verify.** Runbook step 7: `lakespace-migrate verify` pinned to the loaded snapshots | Operator, Lane A | Run result `VERIFIED`. Reports kept as acceptance evidence | As step 6 |
| 7a | **Pipes.** The pipe migration step (Migrated pipes, below), as `accountadmin`: each translated pipe is created suspended, its ownership granted to the original owner role and its run-as user set to the original owner. Untranslatable pipes and files that need a decision are only reported | Operator, Lane B | Every pipe is created and verified (`SHOW PIPES`: owner role and run-as user) or reported. Every pipe's `FINISHED` files have keys, or the pipe stays suspended with a recorded decision | Drop the created pipes. The app's pipes are unchanged |
| 7b | **Tasks.** The task transfer (Migrated tasks, below): `export`, `lakespace-migrate plan-tasks`, `dry-run`, then `apply`. Each moving graph is fenced on the app scheduler, then created suspended on the gateway, owned by its role and pinned to the role's execution account | Operator, Lane B | Every graph is `applied` or stays on the app scheduler with a reason in the dry-run report | `rollback`: the app scheduler takes each graph back after its gateway watermark |
| 7c | Drain the legacy catalog lineage harvester through the write freeze. Record its terminal audit watermark and completed harvest before switching | Operator, Lane C | All eligible legacy audit rows visible at the drain have been processed. Keep historical edges. Route late pre-cutover rows to reconciliation by audit ID, without reparsing them or copying statement text | Hold the switch until the drain is verified |
| 8 | **Switch, read-only.** Set the engine to the gateway (`LAKESPACE_ENGINE=nova`) in the deployment file, with the proxy on the gateway. Restart the app processes. Writes stay frozen | Operator, Lane C | Processes start only after gateway readiness (#499). Smoke checks: sign-in for a migrated user (forced reset), worksheet `SELECT`, Studio, Dataviz, a BI client through 4406, monitoring (#500). The R15 canaries return the same rows. Run the time-boxed [Dataviz owner review](#dataviz-dataset-rebind-review) against the final catalog | Set the engine back to `starrocks` and restart. No write reached LakeSpace |
| 9 | **Point of no return.** Lift the freeze on the gateway: tasks, streams and ingestion resume there. A migrated pipe is resumed only when all its `FINISHED` files have keys. Migrated tasks resume with the task transfer's `resume` | Owner | The Dataviz step 9 command reports zero pending live revisions for the final window and the owner signs off on step 8. Otherwise execute step 8 rollback | Not by routing. After this step, writes exist only on LakeSpace. Going back means a reverse migration, which is not built |
| 10 | **Retire.** Stop StarRocks and Ranger. Keep their volumes and backups for the agreed retention | Operator | A retention period runs on LakeSpace with no incident that needs StarRocks | Start StarRocks again for reads of the frozen state only |
| 11 | **Remove.** One change removes the StarRocks and Ranger services, images, patches, CI real-engine job, observability and DR scripts, and updates docs, `README.md`, `HOW_TO_RUN.md` and the `AGENTS.md` contract statements listed in ADR-003 | W5 change (all lanes review) | All CI gates pass on the gateway. The `/docs` pages that describe StarRocks behavior are updated | Revert the change. Volumes from step 10 are still there |

### Why the switch is read-only first

Before step 9, StarRocks holds every write the product made, and the gateway
holds only verified copies. Routing back loses nothing. Lifting the freeze
on LakeSpace before routing is proven would create writes that exist only on
LakeSpace, and a rollback would lose them. That is why step 8 runs read-only and
step 9 needs the owner's sign-off.

### Tables that stay

A table with an unacceptable code (`external_table`, `not_a_table`, a type
without an exact mapping) is not migrated, and neither is a `JSON` table
whose export holds a document that does not convert exactly to `VARIANT`
(`inexact_value`). Before step 9 the owner decides,
for each one, to recreate it on LakeSpace by another route (a view as LakeSpace SQL, a
reload from its upstream) or to retire it. Step 9 does not start while such
a table still has readers.

## Decisions

Recorded 2026-12-05 by the coordinator for the owner. T1–T4 follow the first rehearsal on a copy.

| # | Decision | Consequence |
|---|---|---|
| R3 | A Ranger member role (`senior` a member of `analyst`) is **not translated**. The report keeps one `member_role` entry per pair, recorded as decided | Access stays exactly as today: the patched FE sends one active role and StarRocks activates only directly granted roles. LakeSpace role inheritance (#513) is used after cutover as a deliberate change |
| R6 | Port 4406 keeps **TLS only, `caching_sha2_password` with full authentication** against the user store, and **data tokens** for sandboxes | Clients without TLS or that know only `mysql_native_password` must be upgraded or reconfigured. `mysql_clear_password` over TLS is added only if step 8 shows a production BI tool that needs it |
| R8 | **Pipes move to `COPY INTO` with a scheduled task** (Lane B). **Routine load is retired** at W5 | The owner confirmed that no production Kafka feed must keep running. Routine loads are stopped at the freeze (step 2) and not recreated |
| R11 | **The gateway is the only SQL parser.** Lane A builds a parse, bind and classify API over Flight first. Lane C moves the app's consumers once roles and views/MVs are done | The app's StarRocks grammar (`app/sql_dialect`) and its parser users are removed at W5. Every user below needs the gateway API or is retired |
| R1 | **The app's StarRocks-to-StarRocks migration module (`modules/migration`) is retired at W5**, not ported (decided 2026-12-06) | `lakespace-migrate` replaces it for moving tables onto the gateway. The module's routes and jobs are removed with StarRocks |
| D4 | StarRocks `JSON` maps to LakeSpace `VARIANT` | See R16 |
| T1 | A **primary key** moves as an informational, unenforced constraint where the grammar allows it in `CREATE TABLE`, which it now does (the table's Iceberg identifier fields); `lakespace-migrate plan` still drops and notes it until the export carries the key columns. A **column default** moves as the Iceberg v3 write-default where `CREATE TABLE` takes `DEFAULT`; until then it is dropped and noted. Neither holds a table (rehearsal, 5 December 2026) | `lakespace-migrate plan` applies both as rules, never `decision_needed`, and always gives `columns_sql` |
| T2 | **`accountadmin` owns migrated objects.** It creates the schemas, then the Ranger plan's grants apply. No rehearsal-only script | Step 6. The policy engine admits `CREATE SCHEMA` granted on a database |
| T3 | **Service accounts are not users.** The task worker and stream writer are recreated as service principals (#497) | The user import skips them (`service_principal`) |
| T4 | **The first `accountadmin`** is created by a backend command: idempotent, no password in arguments, a temporary password in an owner-only file that must be changed at first sign-in | Step 4 |
| R1 | **A stream's consumption history is not served in W5** (decided 2026-12-07 by the coordinator). The Streams API route answers `501 STREAM_NOT_SERVED` with a plain "not available yet" message on the LakeSpace engine | The offset and pending commits come from `SHOW STREAMS`. A gateway statement for past consumption batches is a post-cutover item ([Streams consumption history after cutover](#streams-consumption-history-after-cutover)) |

## App users of the SQL parser

What parses SQL in the app today (`app/sql_dialect`, the StarRocks ANTLR
grammar, and `app/sql_frontend` on top of it), by consumer, at `main`
e520ed56. R11 moves each one to the gateway API or retires it.

| Consumer | Where | Uses the parse for | Status |
|---|---|---|---|
| Worksheet and query service | `modules/query/service.py`, `query/sql_pipeline.py`, `query/repository.py`, `query/dialect/parser.py`, `query/dialect/translator.py` | Splitting scripts into statements, the AST, binding, analysis and validation, planning, StarRocks-only statements (broker load, unload, backup) | Moved for `execute` and `execute_statements`: [worksheet statements](STATEMENT_ANALYSIS.md#worksheet-statements) are analysed with binding and run on the caller's gateway session; user DDL runs through the user store as the caller (decided 2026-12-06). `CREATE MODEL ... AS query` trains from the analysis's `model` detail after `AuthorizeCreateModel`. Predictions and forecasts are the gateway's `TABLE(PREDICT(...))` and `TABLE(FORECAST(...))`, answered by the app's internal ML API as the caller; the app's ML syntax (`CREATE ML_MODEL`, `ML_PREDICT`, `ML_FORECAST`, `ML_MATERIALIZE`) is refused on LakeSpace with a hint to these forms. `explain` runs `EXPLAIN` through the same path, and on LakeSpace the app grammar no longer preflights it; completions and context read the catalog and parse no SQL. The app parser stays only on StarRocks. Native worksheet Execute and Explain use gateway analysis on the caller session; the remaining app-command decisions and contracts are in the [R1 worksheet dispatch gate](#r1-worksheet-dispatch-gate) |
| Guard and routing | `sql_frontend/read_only.py`, `security.py`, `planning/`, `execution/`, `capabilities/` | Read-only and effect classification, confirmation of destructive statements, engine routing and capability checks | Moved for worksheet statements: kinds and effects come from `AnalyzeStatements`, and `confirmation_policy` decides the confirmation. The ACCOUNTADMIN guard and the script splitter stay in the app; they are lexical and use no grammar |
| Studio assistant: SQL check | `modules/assistant/tools/validate_sql.py` | Validating generated SQL | Moved: `analyze` with binding on the LakeSpace engine |
| Studio assistant: tool policy | `assistant/tools/policy.py` | Read-only and effect checks before a tool runs | Moved for `query_execute`: on the LakeSpace engine its consent classification and its run-time check come from `analyze` on the caller's session, and an unanswered check denies. Moved for Studio agents' custom tools (`agents/tools/custom_tool.py`): consent comes from `analyze` on the caller's session in the tool's database; a write asks first, and a statement the engine refuses or cannot check is denied. Custom tool execution also checks each gateway statement before execution and retains the protected-SQL guard. Semantic View verified-query admission and artifact result proofs use the caller's session to require one read. Semantic rule preview checks each version as the caller and requires exactly one read before execution. Studio's semantic tools (`semantic_query`, including its run on the data's own dates, and `semantic_search`) classify their compiled SQL on the caller's session through `policy.classify_as_caller`. Semantic View structural verification calls `VerifySemanticQuery` on LakeSpace and the app parser only on StarRocks; the offline legacy semantic-model import defers models with verified SQL to caller-bound imports on LakeSpace |
| Query Autopilot | `modules/query_autopilot/actions.py`, `service.py`, `telemetry.py`, `payloads.py`, `engine_state.py`, `evidence.py`, `acceptance.py` | Rewrites, query fingerprints and shapes, materialized view shapes | Native structural analysis, snapshot mapping, ordering and aggregate-shape evidence use the source role through AnalyzeAutopilotQuery. Workload shapes and replay samples come from the gateway when `analyzes_autopilot` is set. A materialized-view candidate is trialled as a sandbox dynamic table and recommended to the table owner as `CREATE DYNAMIC TABLE`, never applied (below); refresh-policy changes and `SHOW CREATE` cloning are refused on the native engine. The local parsing (`actions.py`, `sql_frontend/autopilot.py`, `sql_frontend/fingerprint.py`) runs only when `native_structure()` is false and retires at step 11 |
| MySQL proxy | `proxy/session.py`, `proxy/executor.py` | Parsing each client statement, stage views, correlation | Binary prepare syntax checks, read-only transactions, catalog read checks, result description eligibility and multi-statement preflight use the held gateway session. Execution goes through `execute_statements`, so it takes the [worksheet path](STATEMENT_ANALYSIS.md#worksheet-statements) on the held session. User-variable substitution asks the gateway which names are stages. Script splitting and the proxy-managed session commands (`SET`, `USE`, `SET ROLE`) are lexical and use no grammar. The API and the proxy warm the app parser only on StarRocks |
| Dataviz | `modules/viz/dataset_service.py`, `viz/studio_publish.py`, `viz/aggregate.py`, `viz/parameters.py`, `viz/contracts/parameters.py` | Source lineage of a dataset query, binding, bound parameters, identifier quoting | The gateway describes dataset sources on the caller's session. Previews and aggregates bind values through Flight SQL. Studio derives source databases from resolved read relations. Existing publications need the [reviewed rebind](#dataviz-dataset-rebind-review) before reuse when their source identity changes. |
| Catalog lineage | `modules/catalog/lineage.py` | Statement lineage | Native writes record caller-bound object IDs and typed external Iceberg sources. The legacy harvester drains before the switch. See [Catalog lineage at the switch](#catalog-lineage-at-the-switch). |
| Tasks | `modules/task_orchestration/ddl.py`, `lowering.py`, `stream_when.py` | Task DDL, lowering of a task's statement, stream conditions | Moved for the LakeSpace engine: tasks the app scheduler keeps (R7: a Python body, a task after an app task, and `ALTER`, `DROP` or `EXECUTE TASK` of one) are created and changed from the analysis's `task` and `task_alter` details (`gateway_ddl.py`); every other task statement runs on the gateway. `ddl.py` parses only on StarRocks. A mixed graph's SQL nodes run on the gateway (below) |
| Streams | `modules/streams/sql.py` | Stream DDL and names, literal rewrites | Not reached on the LakeSpace engine: stream DDL and consumption run on the gateway (R7), and `streams/sql.py` is called only from the app's StarRocks executor. `streams/namespace.py` checks names without the grammar |
| Pipes | `modules/pipes/definition.py`, `pipes/sql.py`, `pipes/views.py`, `pipes/storage.py` | Pipe definitions and their `INSERT`, stage references (moves with R8) | Owned by R8 ([parser users owned by other phases](#parser-users-owned-by-other-phases)); serves StarRocks until then |
| Ontology and semantic agents | `modules/ontology/derived.py`, `ontology/lint.py`, `ontology/evidence/discovery.py`, `modules/agents/semantic/expressions.py`, `agents/semantic/verification.py` | Parsing metric and concept expressions, join discovery | Verified examples use VerifySemanticQuery under the caller’s role on the native engine. The gateway reads metric and field expressions through [`AnalyzeExpressions`](STATEMENT_ANALYSIS.md#semantic-expressions) (column spans, outermost aggregates, refusals), with `EngineSession.analyze_expressions` in the Engine Port. Decided 2026-12-06 (coordinator, under the owner's delegation): the app asks as the [syntax analysis service](STATEMENT_ANALYSIS.md#the-syntax-analysis-service) `svc_syntax`, whose role holds no privilege, through a process-wide cache keyed by dialect and text; the gateway allows that principal only syntax-only actions that read no catalog and no data and refuses and audits the rest. Analysis that binds against the catalog (names, types, privileges) uses the caller's session, never this principal. On the native engine, the semantic expression helpers and the ontology's metric components and lint read the gateway's answers through that cache ([consumers](STATEMENT_ANALYSIS.md#consumers)); join discovery reads query history through the syntax-only [`AnalyzeJoins`](STATEMENT_ANALYSIS.md#join-discovery) as that service |
| LakeSpace redesign | `modules/agents/tools/table_query.py`, `modules/assistant/chat_grants.py`, `modules/monitoring/audit_projection.py`, `modules/task_orchestration/router.py` (task graph table uses); `modules/agents/resources.py` and `modules/viz/calculated.py` import only a name model and a quoting helper | The bound-table check of an agent's `table_query`, grant names in chat, the literal-free audit statement display, a task graph's read and write tables | Grant names in chat and a task graph's tables: **done**, from `analyze` on the caller's session where the engine analyses statements (`chat_grants.scopes_as_caller`, `router._gateway_table_uses`); an unanalysable statement is never covered and adds no table. `table_query` and `audit_projection`: **done**. `table_query.check_on_engine` asks `AnalyzeStatements` with `bind` and `references` on the caller's session and refuses any table or column outside the binding, any function outside the approved read-only built-ins and window functions (compared by the engine's canonical names, `read_queries.engine_functions_refused`; the `TIMESTAMPTZ` zone helpers only with an approved date function; proved by the gateway end-to-end job), and any query the gateway cannot report (a view, a stage, a table function, an engine-added step, a refusal). `audit_projection.audit_statements` asks `AnalyzeAuditText` as the syntax analysis service and shows **Statement hidden** for text it hides, text it is never sent (over 8,192 bytes or with a credential) and any batch the gateway cannot answer. No LakeSpace path calls the app grammar; the gateway side waits for the Engine job on #685 ([STATEMENT_ANALYSIS.md](STATEMENT_ANALYSIS.md#local-parse-paths-kept-until-step-11)) |
| Other | `integrations/ranger/migration.py` (tokenizer), `modules/monitoring/ai_usage.py` (lexer), `modules/llm_functions/service.py` (R9), `core/config.py` (capability overrides) | Tokenizing policy expressions, counting tokens, AI function DDL, configuration | `ai_usage.py`: on LakeSpace AI calls are counted from the gateway's audited `AI_FUNCTION` events (#651); its lexer serves StarRocks only. `core/config.py` validates StarRocks capability overrides and parses no SQL. The Ranger tokenizer and the AI function UDF comparison retire at step 11 ([parser users owned by other phases](#parser-users-owned-by-other-phases)) |

Checked 7 December 2026 against the source: apart from the open LakeSpace
redesign row above, no app path that runs on the LakeSpace engine calls the
app grammar. Each local parse that remains is behind
an engine capability (`analyzes_statements`, `analyzes_autopilot`,
`native_structure()`, `binds_dataset_queries`, `verifies_semantic_queries`,
`records_catalog_lineage`) or belongs to a StarRocks-only path (the app's own
executor and planner, held worksheet runs, the Migration Connector and
the Ranger policy migration), and stays until the grammar is deleted at
step 11. `tests/unit/test_app_parser_users.py` lists every module outside the
parser that imports a parsing entry point, with the gate or reason for each.
A new importer fails that test until it is recorded. [Local parse paths kept until step 11](STATEMENT_ANALYSIS.md#local-parse-paths-kept-until-step-11) lists them by reason. The API and the MySQL
proxy still load the grammar at import (through the StarRocks engine adapter
and `sql_frontend/parameters.py`), but never call it on LakeSpace. The import
goes with the adapter at step 11.

Before cutover, run the legacy Semantic View import and review
`needs_caller_bound_import`. Each entry identifies a model and its human
owner. The service skips models with verified SQL before writing and keeps the
originals available. Each owner must re-import their model through a
caller-bound import that verifies the SQL with their active role. Reconcile
those imports by model ID and owner. The deferred list must be empty before
cutover.

### Autopilot materialized-view candidates on LakeSpace

Autopilot's materialized-view candidates target dynamic tables on the
LakeSpace engine (decided 2026-12-07 by the coordinator: A, then B; C after
W5). On feat/w5-engine-all, app side only (`query_autopilot/dynamic_tables.py`,
`tests/unit/query_autopilot/test_gateway_dynamic_tables.py`):

- **A, sandbox trial.** The experiment creates a `lakespace_ap_*` dynamic table
  over the family's mapped replay in the enrolled sandbox
  (`TARGET_LAG = DOWNSTREAM`, then `ALTER DYNAMIC TABLE ... REFRESH`), in the
  `autopilot-sandbox:<job>` session of the enrollment's execution principal and
  role, and waits for its first publication in `SHOW DYNAMIC TABLES`. It
  replays the family against the base tables, then reads the dynamic table,
  compares the rows as a set and records both measurements, with the sandbox
  tables' `SHOW TABLE HEALTH` state as the snapshot check. The intent is
  recorded before the `CREATE`, and the table is dropped through the verified
  sandbox cleanup. An interrupted job's reconciliation drops it once its
  publication was recorded; one interrupted before that is reported as
  uncertain and the table is left for review.
  Production apply is refused: LakeSpace has no transparent rewrite onto a
  dynamic table.
- **B, owner recommendation.** The reviewed statement is
  `CREATE DYNAMIC TABLE <first target's schema>.lakespace_ap_* TARGET_LAG = 1 HOUR
  AS <the family's query>`. The gateway analyzes it in the owner-acting
  session before the trial, as for `TABLE_OPTIMIZE` and `SORT_KEY`; the
  experiment binds its digest. The table owner runs it and points the queries
  at the dynamic table.
- **C, post-cutover (not started).** A transparent gateway rewrite of a
  matching query onto a published dynamic table, so Autopilot can apply the
  candidate itself. It is planned after W5 and is not a W5 prerequisite.

Not yet run against a live gateway: the trial's statements, the readiness
row and the cleanup are tested with a fake gateway in unit tests only.
Refresh-schedule changes (`REFRESH_POLICY`) and `SHOW CREATE` cloning stay
refused on the LakeSpace engine.

### Parser users owned by other phases

R11 ends when `app/sql_dialect` has no caller on the LakeSpace engine. Each
user below is assigned to the phase that removes it (coordinator decision,
6 December 2026). Each has an owner lane, a row here, and a criterion that
closes it.

| Parser user | Where | Phase | Owner | Closed when |
|---|---|---|---|---|
| Semantic View structural verification | `agents/semantic/verification.py`, `intelligence/semantic_migration.py` (verified SQL check) | R11 Semantic Views | Lane A (gateway verification API), Lane C (app caller) | Structural checks come from the gateway (`VerifySemanticQuery` or `AnalyzeStatements` on the caller's session), and the LakeSpace path imports nothing from `app/sql_dialect`. Both checks already call the gateway on LakeSpace; #665 removes the load-time grammar imports |
| Offline legacy semantic-model import | `intelligence/semantic_migration.py` | Before cutover (above) | Lane C | The deferred import list is empty and the caller-bound re-imports are reconciled; the import runs against StarRocks and retires at step 11 |
| Pipe definitions and their `INSERT` | `pipes/definition.py`, `pipes/sql.py`, `pipes/views.py`, `pipes/storage.py` | R8 | Lane B | Every pipe runs on the gateway on `COPY INTO` with a scheduled task; the app's pipe surface on LakeSpace reads the gateway's definitions and parses none |
| SQL nodes of the app scheduler's graphs | `task_orchestration/execution.py` (stage check and `SUBMIT TASK`) | R7 task scheduler ownership | Lane C (task impersonation), Lane B | SQL nodes of mixed graphs run on the gateway under the run's caller and role; the app checks no SQL body with its grammar. Done on the LakeSpace engine: a single-statement SQL node runs like a script node (`script_task.py`, no `SUBMIT TASK`) in a gateway session signed in as the manual run's starter (by identity, from their session) or as the owner through the task worker's `act` claim; the task's role is checked, never switched, and its database and schema are selected on the session (`test_task_gateway_execution.py`, `test_an_app_scheduler_sql_node_runs_on_the_gateway_as_the_starter`). A stream the node reads is consumed in the gateway statement's own transaction |
| Stream SQL | `streams/sql.py`, `streams/namespace.py` | R7 | Lane B | Stream DDL and consumption run on the gateway in the statement's transaction; the app's stream SQL serves StarRocks only |
| ML statements | `common/ml_intercept.py`, `query/dialect/ml_model.py` | R11 ML | Lane A (grammar, analysis, table functions), Lane C (app training and scoring) | On LakeSpace, `CREATE MODEL ... AS query` trains through the app after `AuthorizeCreateModel`, `FORECAST` and the predict form are gateway table functions that call the app as the caller, and the app's ML syntax is refused with a hint. Implemented by #661 (`CREATE MODEL`) and #662 (`FORECAST`, `PREDICT`, ML input checked on the gateway, the app syntax refused); **W5 blocker until both merge** |
| Ranger policy tokenizer | `integrations/ranger/migration.py` | Step 11 | Lane C | It reads StarRocks Ranger policies for the migration and is deleted with them |
| AI function UDF bodies | `llm_functions/service.py` (`function_body_matches`) | R9, step 11 | Lane A | It compares StarRocks global UDFs; on LakeSpace the AI functions call the internal API (#597), and the comparison is deleted at step 11 |
| Autopilot local parsing | `query_autopilot/actions.py` | Step 11 | Lane A | It runs only on StarRocks (`native_structure()`); LakeSpace uses `AnalyzeAutopilotQuery` |

### Streams consumption history after cutover

Post-cutover (not started). The gateway keeps each consumption as claimed
batches with the sink transaction and the resolved outcome
(`lakespace-gateway/src/consume.rs`), but no statement lists them. A
statement such as `SHOW STREAM CONSUMPTIONS s [LIMIT n]`, answered under the
caller's role with the batch range, sink, state and time and never the rows,
lets the Streams API serve its consumption history route again. Until then
the route answers `501 STREAM_NOT_SERVED` on the LakeSpace engine.

### Audit follow-up after R11

Record a receipt for each query in the audit log with the IDs of masking and
row-filter policies the gateway actually applied and the columns they affected.
Omit data values. The LakeSpace Audit page can then show **Masked** when the
receipt confirms masking. Until then, it can classify only records that carry
an explicit decision.

### R1 worksheet dispatch gate

The worksheet sends admitted native SQL to its caller's gateway session. Existing
HTTP operations retain their current owners. For every row below, W5 requires
either an implemented typed dispatch with caller, role and refusal tests, or an
explicit retirement decision from the named domain owner. Record that evidence
in the row before cutover.

| R1 worksheet command | Current app owner | Pending decision or contract |
|---|---|---|
| PG catalog connections → native account connections | Catalog connections and gateway | Before W5, migrate PG catalog connections into the single native account namespace used by DDL-020 linked databases. Report every name collision for resolution and never merge same-name entries automatically. On the native worksheet, unqualified `CREATE`, `ALTER`, `DROP`, `DESCRIBE CONNECTION` and `SHOW CONNECTIONS` already refer exclusively to native account connections. The catalog HTTP API remains available. |
| `CREATE FOREIGN CATALOG` | External catalogs | Resolve the configured connection through its owner. |
| `REFRESH CATALOG` | External catalogs | Authorize and record the refresh. |
| `CREATE ML_MODEL` | ML | Create the definition and admit the training job as its owner. |
| `ML_PREDICT` scalar call | ML | Resolve and authorize the model and its input relations. |
| `ML_PREDICT_TABLE` table call | ML | Authorize the prediction materialization and its target. |
| `ML_FORECAST` table call | ML | Resolve the model, input series and caller-visible result. |
| `ALTER USER … REQUIRE PASSWORD CHANGE [OFF or NONE]` | Access control | Preserve the reset requirement and audit the change. |
| `CREATE USER … IDENTIFIED BY '<temporary_password>'` with protected worksheet input | Access control | Bind the separate secret input without writing it to SQL history. |
| `SET ROLE` and default-role spellings | Session authentication | Preserve the authenticated session revision change. The native `USE ROLE` route uses the gateway's typed role result. |
| `SET <name>` and `SET @variable` | Worksheet sessions | Decide the native replacement or retirement of remembered per-file settings and variables. |
| `SUBMIT TASK` | Task orchestration | Resolve the R7 task-body spelling and verify execution as the task owner. |
| `CREATE`, `ALTER`, `PAUSE`, `RESUME`, `STOP ROUTINE LOAD` | Ingestion | Retire each legacy job under R8 and confirm its workload disposition. |
| `SHOW ROUTINE LOAD`, `SHOW CREATE ROUTINE LOAD`, `SHOW ROUTINE LOAD TASK` | Ingestion | Retire with the R8 jobs and retain the required operational records. |

The legacy planner also intercepts streams, tasks, pipes, stage reads and loads,
role and privilege grants, and Kafka routine loads. Their W5 dispositions are in
the R7, R8, access-control and parser inventory rows above. StarRocks broker
loads, repository backup and restore, and legacy file-export spellings require
a recorded replacement or retirement before the worksheet cutover.

### Catalog lineage at the switch

After the source write freeze, run `python -m app.modules.catalog.lineage_drain
--freeze-time <timestamp-with-offset>` with the maintenance workload. Keep the
drained row count and terminal audit ID and time. This drains the full 0039
projection under its writer lock. Late pre-freeze rows go to
`catalog_lineage_late_audit` by audit ID for administrator reconciliation.

While both catalogs are frozen, retain an identity manifest with format
`lakespace-lineage-identity/1`, the drain `epoch`, and `verified_pairs`.
Each pair records the original legacy securable ID, catalog, database, name
and kind, and the verified native object ID, database, schema, name, kind and
revision. Omit uncertain correspondences. Seal it with
`python -m app.modules.catalog.lineage_pin --operator <operator> seal
--engine-service <libpq-service> --manifest <file>`. Keep the manifest with
the W5 evidence. Only exact, one-to-one live identities enter that epoch's
map. Administrators can list unresolved historical edge IDs with
`lakespace_meta.catalog_lineage_unmapped_edges()`. Step 8 requires the current
epoch's drain and sealed mapping receipts. Before switching routes, run
`python -m app.modules.catalog.lineage_pin --operator <operator> verify-cutover --epoch <epoch>`.
Keep its watermark and evidence digest with the rehearsal. A refused check stops the switch.

After native admission of an external table, an operator may run
`python -m app.modules.catalog.lineage_pin --operator <operator> approve-external
--engine-service <catalog-service> --journal-service <query-journal-service>
--catalog <external-catalog> --iceberg-uuid <uuid> --engine-id <object-id>`.
The approval verifies the original receipt and locks the live native table identity.
The API shows the approved link to callers who can see both objects. Historical
upstream receipts keep their external identity. Later writes record the object
identity selected by their session.

On rollback, before resuming StarRocks writes, run
`python -m app.modules.catalog.lineage_pin --operator <operator> rollback
--epoch <frozen-epoch>`. The returned epoch starts at the recorded rollback
time. Its next drain and mapping cover only the resumed interval. Prior
mappings and historical edge IDs remain available for audit.

## Rehearsals

| Rehearsal | Where | What it proves | State |
|---|---|---|---|
| Offline runbook | CI, `engine/crates/lakespace-migrate/tests/it/rehearsal.rs` | A sample export through `plan`, `CREATE TABLE` from the plan's column list in a LakeSpace session, `load`, rerun, `verify`, on local files | In review (#507), with a `JSON` table held at every step. Its first run found `VARCHAR(n)` refused by `CREATE TABLE`, which #508 resolved |
| Runbook on a copy | Scratch catalog stack, export of production | Steps 4–7 at production size, with timings for the window | First run 5 December 2026, results below. Every table `VERIFIED`. It found defects that block an unaided window |
| Switch and roll back | Staging deployment | Step 8 and its rollback, twice | Not run |
| Recovery | Catalog stack (`lakespace-dr`) | Step 3 checkpoints restore and verify | Drills exist. Off-host copy open |

### Migrated pipes

Decided 2026-12-06 (R8). The app's pipes (metadata `config_pipes`, 0056)
become gateway pipes in a runbook step that the cutover operator runs as
`accountadmin`: `python -m app.modules.pipes.migration` (backend). Each
command prints a JSON report and exits 0 when every pipe passes, 2 when a
pipe is held or reported, and 1 on a refusal. Reports name pipes, tables,
stages and files, never a credential. The operator needs an explicit `OPERATE` grant on each destination pipe to inspect and resume it after ownership transfers.

| Command | When | What it does |
|---|---|---|
| `export --actor A --out pipes.json` | After the freeze (step 2) | Writes every app pipe and its `FINISHED` files (path, size, `file_version`) to a file readable by its owner only. The other commands read only this file, the stages file and the gateway, so they run again with the same result |
| `plan --export pipes.json --stages stages.json` | Before step 4a | Translates each pipe, or reports why not |
| `files ... --targets T --out T2 [--decisions D]` | After step 4a, before `lakespace-migrate load` (step 6) | Checks each pipe's `FINISHED` files against its gateway stage and writes their keys into the `lakespace-migrate` targets file |
| `apply ... [--decisions D]` | Step 7a | Creates, hands over and verifies each pipe, then suspends the app's pipe |
| `resume ... --verified verify.json [--decisions D]` | Step 9 | Resumes each verified pipe whose files are all keyed or decided and whose table is `verified` |

The stages file maps each app stage (`database.schema.stage`) to the gateway
stage on the same location (step 4a), with an optional `format` for a CSV
stage whose layout the app detected at each run:
`{"sales.raw.landing": {"stage": "sales.public.landing", "format": "(TYPE = CSV HEADER = TRUE)"}}`.
A pipe on an app stage without an entry is reported as
`waiting_for_external_stage`, not as a failure.

1. **Translate.** A pipe whose `INSERT INTO t [(columns)] SELECT *` reads
   one stage path becomes `CREATE PIPE db.public.p AUTO_INGEST = FALSE AS
   COPY INTO db.public.t [(columns)] FROM @stage/folder PATTERN = '...'
   FORMAT = (...) ON_ERROR = SKIP_FILE`. The folders before the first glob
   are the stage path; `*` and `?` become the regular expression `PATTERN`,
   which matches the whole path below the stage. A file that fails is
   skipped, as the app's pipe skipped it. Only reported, with a code:
   `transformation` (a `SELECT` other than `*`, or a `WHERE`, join or other
   clause), `glob` (`[...]`, `{...}`), `format` (ORC, Avro),
   `format_option` (a `FILES()` option without an equivalent; the CSV
   separator, enclosure and header map to `DELIMITER`, `QUOTE`, `HEADER`)
   and `csv_layout` (a CSV stage without a `format` in the stages file).
   `POLL_INTERVAL`, `BATCH_SIZE` and `BATCH_FILES` do not carry over.
2. **Create, then hand over.** The pipe is created suspended, then
   `GRANT OWNERSHIP ON PIPE p TO ROLE <owner role>` and `ALTER PIPE p SET
   RUN_AS_USER = "<original creator>"`. The pipe then never runs as
   `accountadmin`. Imported users have no password (D3.6), so no step signs
   in as them. `SET RUN_AS_USER` needs `OWNERSHIP` of the pipe and
   `IMPERSONATE` on the user, or `accountadmin`, and the user must be able
   to activate the pipe's role; the gateway checks the user and role again
   before every load. The policy store records a new pipe's owner on the
   ownership reconciler's next pass (`reconcile_secs`); until then the
   transfer is refused, that pipe is reported `failed`, and `apply` runs
   again. A gateway refusal fails only its pipe.
3. **Verify, then suspend the app's pipe.** `SHOW PIPES` must show the
   translated definition, the owner role and the run-as user. Only then is
   the app's pipe suspended (state and task, at the revision read, audited
   as `ALTER_PIPE_SUSPEND`). A pipe that already exists with the same
   definition is not created again; one with another definition is reported
   `exists_differs` and left alone.
4. **No file loads twice.** `COPY INTO` reads what it loaded from the
   target table's snapshots (`lakespace.copy.loaded-files`), keyed by stage
   object ID, path, size and ETag. `files` lists the gateway stage
   (`DESCRIBE STAGE` for its object ID, `LIST` for the files) and compares
   each `FINISHED` file's size and ETag with the app's `file_version`. A
   match becomes a loaded file of the target table in the targets file, and
   `lakespace-migrate load` records it in the import commit; `verify` fails
   `loaded_files_missing` when a key is not in the verified snapshot. A file
   that changed or disappeared gets no key and needs a decision in the
   decisions file: `{"db.pipe": {"skip": [...], "force": [...]}}`. `skip`
   records the file's current version as loaded; `force` leaves it to load
   once. A decision naming a file the app never loaded is refused.
5. **Resume.** `resume` resumes a pipe only when it is verified, every
   `FINISHED` file has a key or a decision, and its target table is
   `verified` in the `lakespace-migrate verify` report. Otherwise the pipe
   stays suspended and the report gives the reasons.

Tests: unit tests for the translation, the file check, the decisions, the
commands and the report (`backend/tests/unit/test_pipes_migration.py`), and
one stack test on the catalog stack with the policy store
(`backend/tests/integration/test_pipe_migration_stack.py`, CI job "Engine
stack gates"): translate, create, hand over to the owner, hold on an ETag
mismatch until decided, then each load runs as the creator under the owner
role, skips the file the table holds and loads the changed and the new file
once. In the stack test a `COPY INTO` of the keyed file stands in for the
import's key, which `lakespace-migrate`'s load tests cover. The copy
rehearsal (R15, C5a) runs this step before W5.

### Migrated tasks

Decided 2026-12-06 (R7). The gateway's scheduler takes every complete
SQL-only graph and standalone SQL task with one root that has a schedule,
a stream condition or both. The app scheduler keeps Python and OpenSandbox
tasks, internal handlers, mixed SQL and Python graphs, graphs with more
than one root and roots with neither a schedule nor a stream condition,
which run only when started by hand: a gateway root needs one of them. The cutover operator runs
`python -m app.modules.task_orchestration.ownership_migration` (backend)
during the freeze. Metadata is read and the fence is written through the
metadata migrator login in maintenance; gateway statements run as
`accountadmin`. Each command prints a JSON report and exits 0 when every
graph passes, 2 when one is held, and 1 on a refusal. Reports never contain
task SQL.

| Command | When | What it does |
|---|---|---|
| `export --out snapshot.json --bodies bodies.json` | After the freeze (step 2) | Reads one frozen snapshot: tasks, edges, role bindings, each root's last app occurrence and graphs with an active run. Writes it and the bodies of the moving tasks (`lakespace-app-tasks/1`), both owner-only |
| `lakespace-migrate plan-tasks --tasks bodies.json --names names.json` | After step 5 | Translates each body by the view rules (TABLE_MIGRATION.md, "Task bodies"); the app parses no SQL (R11) |
| `dry-run --export snapshot.json --translated T` | Before step 7b | Lists every graph ID, task IDs, creators, target owner and why a graph is held: a statement or condition that needs a decision, a `WHEN` without streams (`condition_sql`) or on a member other than the root (`condition_on_child`), a schedule the gateway cannot express (a fixed-offset zone, `EVERY` under 10 seconds, or neither a schedule nor a stream condition), no execution account for the role, or an active run |
| `apply ... --actor A` | Step 7b | Writes the fence first (one `config_task_transfers` row per task (metadata 0073) with the app's watermark), then creates each task suspended (root first, `AFTER` and `FINALIZER_OF` kept), grants ownership to the owner role, pins the role's execution account (`SET RUN_AS_USER`) and verifies them with `SHOW TASKS`. A gateway task of the same name that this tool did not create (its `COMMENT` names the app task) is reported, never taken |
| `resume ... --actor A` | Step 9 | `ALTER TASK root RESUME AFTER '<app watermark>'`: the times the freeze skipped coalesce into one due run. A root the app had suspended stays suspended |
| `rollback ... --actor A` | When a graph goes back | Suspends the gateway root, reads its `last_scheduled_at` and returns the graph to the app scheduler, which records the first skipped time once and then schedules strictly after the last schedule time at the rollback |

From the fence on, the app scheduler plans no occurrence of a moved graph
and the app refuses a manual run of it (409), because every app run is
created in one repository call that checks the fence. Scheduled runs on the
gateway run as the pinned execution account under the owner role, rechecked
before every run; `EXECUTE TASK` runs as the requester under their active
role. The creator is kept in the transfer row for audit. A transfer row is
written only by the migrator in maintenance, is never deleted, and its
app watermark never changes, so running a step again keeps the identity and
watermark. Moving a rolled-back graph again needs a new watermark and is an
owner decision; the tool reports it.

A stream condition moves as the root's native `WHEN`. The export carries
the app's stored condition tree (`and`, `or`, `not` over a stream having
data), never its SQL, and `plan-tasks` writes it as `WHEN STREAM s HAS DATA
[AND | OR ...]`, an `OR` of `AND` groups, because the gateway binds `AND`
tighter than `OR`. Each stream is named by the names file as a table is.
`NOT`, more than 16 groups and an unmapped stream are manual items
(TABLE_MIGRATION.md, "Task bodies"). A stream-triggered root (a condition
and no schedule) is checked by the gateway every minute; a scheduled root
with a condition skips a run whose condition is false, as on the app.
The streams themselves do not move with the task:

- Each stream a moving condition or body names exists on the gateway
  before `apply`, created by the operator on its migrated table after the
  table's import (step 6). `CREATE TASK` binds the names and refuses a
  missing stream, so that graph fails and is applied again once it exists.
- A gateway stream created after the import starts with no changes. The
  changes an app stream had not consumed when the freeze began are not
  replayed, so its consumers run until their streams are empty before
  step 2 completes, or the owner records the loss for that stream.

Tests: `backend/tests/unit/test_task_ownership_migration.py` (graph
statements, held reasons, idempotent apply, resume and rollback against a
recorded gateway), `backend/tests/unit/test_task_scheduler_tick.py` (the
fence and the rollback floor) and `backend/tests/integration/test_metadata_tasks.py`
on PG17 (the transfer row's guard, RLS and the 409 fence). The gateway side
is tested in `lakespace-gateway` and `lakespace-sql` (#594). The copy
rehearsal (C5c) runs this step before W5.

### Runbook on a copy: steps

It starts only with the owner's written permission, which names the source
deployment, the host and how long the copy is kept. Nothing in it writes to
production.

| # | Step | Runs | Evidence kept |
|---|---|---|---|
| C1 | Owner permission, the host and its free disk (export size × 3), and the retention of the copy | Owner, Operator | The permission message |
| C2 | Start a scratch catalog stack on that host under its own Compose project and engine database name, never the shared development one. Gateway, Polaris, object storage and the engine database only | Operator, Lane A | `docker compose ls`, the project name |
| C3 | Export from a StarRocks **replica or backup restore**, not the serving FE: table export per runbook step 2, users (`SHOW USERS`, `SHOW GRANTS FOR`, default roles) and the Ranger snapshot (`migrate --snapshot`) | Operator | Export manifest, users file and snapshot SHA-256 |
| C4 | Users and policies into a scratch PG `lakespace_control`: user import plan, apply, verify (R5). The Ranger plan and equivalence (R3, R4) were cancelled 2026-12-07 | Lane A, Lane C | Import and verify reports |
| C5 | Tables: runbook steps 3–7 against the scratch stack, timing each step per table | Operator, Lane A | Plan, load and `VERIFIED` reports, timings |
| C5a | Pipes: `python -m app.modules.pipes.migration` `export`, `plan`, `files` (before C5's load), `apply` and `resume` against the scratch stack (Migrated pipes). Every `FINISHED` file of a migrated pipe has a key or a recorded decision; after `RESUME` the first load loads no old file, and a pipe with a changed or missing file stayed suspended until decided | Operator, Lane B | The five reports, `SHOW PIPES`, the first load's result |
| C5b | Before enabling the LakeSpace pipe UI, create a stream on the pipe target and a scheduled task that consumes it into a sink. Load two distinguishable batches separately. Let the task consume the first, then restart the gateway after the second load commits and before the task consumes it. Refresh the pipe again without adding files and let the task schedule come due. | Operator, Lane B | Pipe load IDs, task run IDs and states, and source and sink counts per batch. Require one successful task run per committed load, every row delivered once, and no additional successful run for the empty refresh. |
| C5c | Tasks: the task transfer's `export`, `plan-tasks`, `dry-run`, `apply` and `resume` against the scratch stack (Migrated tasks), then `rollback` of one graph. No occurrence runs twice across the cutover or the rollback, a manual run of a moved graph is refused by the app, and scheduled runs run as the pinned execution account. One moved root has a stream condition: its gateway stream is created on the imported table before `apply`, it runs once after a write to that table and not while the stream is empty. Needs: the approved window and copy host of C1, the scratch stack of C2 with the policy store active, the imported users, roles and execution account bindings of C4, the imported tables of C5, a scratch copy of the app's `lakespace_control` with the task tables (the migrator login, in maintenance), and the names file of C5 | Operator, Lane B | The reports, `SHOW TASKS`, the gateway's and the app's run history per graph, and the condition task's runs before and after the write |
| C6 | Canary reads: the agreed query set on the copy and on StarRocks, compared row for row | Lane A, Lane C | Comparison report |
| C7 | Tear down the scratch stack and delete the copy at the end of its retention | Operator | Teardown log |

The copy holds production data: it gets the same access restrictions as
production, and its reports name tables, columns and counts, never values.

### Runbook on a copy: first run (5 December 2026)

Owner permission: 5 December 2026, with a separate stack, read-only source
volumes, a 10 GiB free-disk floor, deletion of the copy afterwards, and
verification by `lakespace-migrate verify` and row counts instead of a StarRocks
comparison (so C6 was not run).

**Source.** The StarRocks FE metadata, BE storage and Ranger database
volumes, copied through read-only mounts into new volumes (13 s). The copy
started under its own projects (`w5-rehearsal`, `w5-rehearsal-meta`,
`w5-rehearsal-catalog`) on loopback ports. Size: FE metadata 104 MB,
BE storage 53 MB of data (200 MB allocated), Ranger database 117 MB. The
user data is small: 12 tables in 4 databases, 107 rows; `LAKESPACE_SYSTEM` (157
tables) belongs to the metadata import, not this runbook. The lake after
the load held 1.7 MB. Free disk stayed at or above 14 GiB.

| Step | Result | Time |
|---|---|---|
| C3 tables | `SHOW CREATE TABLE`, `COUNT(*)` and `INSERT INTO FILES` (Parquet) per table, 12 tables | 11 s |
| C3 users | 6 users, after the export fix below | 1 s |
| C3/C4 Ranger | Snapshot and plan: 38 statements, 21 reported policies (13 `external_catalog`), exit 3 | 1 s |
| C4 users | Plan `READY` (5 ready, `root` skipped); apply created 4 (1 already present); rerun wrote nothing; `VERIFIED` | 1 s each |
| C2 | Catalog stack, 26 engine migrations, one Polaris catalog per StarRocks database | 50 s |
| C5 plan | 12 tables `decision_needed`: `primary_key` on all, `column_default` on 4. No `JSON` columns, so nothing held as `variant_write_pending` | 4 s |
| C5 create | 12 `CREATE TABLE` through the gateway as `accountadmin` | 4 s |
| C5 load | 12 `loaded`; the rerun wrote nothing (`already_loaded`) | ≤ 1 s per database |
| C5 verify | 12 `VERIFIED` at the loaded snapshots; row counts through the gateway equal the export's `COUNT(*)` for 12 of 12 | ≤ 1 s per database |
| C7 | Projects removed with their volumes, copied volumes and export deleted; reports and logs kept | Not timed |

**Found, and what each needs:**

1. The user export could not run. It read last sign-ins from the metadata
   store, and `information_schema.applicable_roles` shows only the session
   user's rows, so other users' default roles came back empty. Fixed with
   this record: the export reads `CURRENT_ROLE()` after `EXECUTE AS` each
   user (USER_STORE.md).
2. There is no command for the first stored `accountadmin`. The import's
   actor must already be in the store, so the rehearsal seeded `lakespace_admin`
   as the PG17 tests do. Decided (T4); the command is `first_admin`.
3. `nova_task_worker` and `nova_stream_writer` are service principals. <!-- rebrand-r8: keep (StarRocks users) -->
   They were imported as users with a forced password change.
   `nova_task_worker_role` has no Ranger policy, so the plan creates no role <!-- rebrand-r8: keep (StarRocks role) -->
   for it. Decided (T3); the import skips them.
4. In governance mode, no role can run `CREATE SCHEMA`. The policy engine
   has no rule for `CREATE` on a database, and the Ranger plan grants no
   `CREATE`. The rehearsal created the `public` namespaces in Polaris as the
   writer principal and granted `CREATE TABLE` to `accountadmin` in a
   rehearsal-only script. Decided (T2): `accountadmin` owns migrated
   objects (step 6), and the policy engine admits `CREATE SCHEMA` granted on
   a database.
5. The role that created and owns a table could not read it until granted
   `SELECT`. Ownership is to imply every privilege on the object (Lane C).
6. The Ranger plan grants on `information_schema.PUBLIC.applicable_roles`,
   which is not a migrated database. It also keeps `LAKESPACE_DEMO` in upper
   case, which the gateway folds to `lakespace_demo`, as it does `PUBLIC` to
   `public`. The namespace must be created in lower case. Name folding and
   `information_schema` are with Lane C.
7. `plan` omits `columns_sql` for a table with a column decision
   (`column_default`). `verify` gives it only once the target exists, so
   step 4 has no column list for those tables. The rehearsal took it from
   `plan` on a copy of the DDL without the `DEFAULT` clauses. Decided (T1):
   `plan` always gives `columns_sql`.
8. A targets file serves one gateway database. With one Polaris catalog per
   StarRocks database, the export is split per database, which the runbook
   should say. The catalog-stack bootstrap gives every catalog the same
   location, so a second catalog is refused until each has its own. Decided:
   one export and targets file per database (step 5), and a location per
   catalog in the catalog-stack bootstrap.
9. The export manifest format is still `nova-starrocks-export/1`, while the
   views file is `lakespace-starrocks-views/1`. Decided: it becomes
   `lakespace-starrocks-export/1`, since it is not live.

## Open decisions

- The retention period in step 10.

### Recovery drills (R13)

Each drill runs in the CI `engine-stack` job on the disposable catalog stack
(PostgreSQL 17, Polaris, MinIO). It uses no production data and no real
credentials. Measured on run 47621695505 (PR #599, 6 December 2026):

| Drill | What it proves | Result |
|---|---|---|
| Checkpoint, scratch restore and verify (`drill::`) | A quiesced checkpoint is `VERIFIED`. The restore into `lakespace_dr_<name>_*` databases checks migrations, row counts, catalog metadata, unfinished writes, stream offsets and every object digest. An unfinished write holds the restore | Pass |
| PostgreSQL service loss | Both databases restore into a new PG17 cluster, and a native read goes through the restored catalog | Pass. Step 29 s, including the build |
| Warehouse service loss | The whole warehouse prefix comes back from a runner copy into a new, empty MinIO, and both snapshots of each table read back | Pass. Step 2 min 41 s, including the build |
| Independent copy | The original checkpoint and the table's objects are lost, and the table comes back from a copy on another filesystem. A damaged transfer holds the restore | Pass |
| Off-host copy (`offhost_copy::`) | `lakespace-dr copy` puts a `VERIFIED` checkpoint and its objects on a separate MinIO server with its own credentials, and reads every piece back. After the local checkpoint and the objects are lost, `fetch`, reload and `restore` give `VERIFIED` and a native read returns all 80 orders. A damaged copy refuses the fetch, and no output contains the copy store's credentials | Pass |

Times measured in the off-host drill, for one table of 80 rows (7 objects, 150,831 bytes copied):

| Measure | Time |
|---|---|
| Checkpoint (quiesced, both dumps, object digests) | 599 ms |
| Copy off the host, with read-back | 147 ms |
| Age of the recovery point when the off-host copy completes | 708 ms |
| Fetch from the copy store | 48 ms |
| Reload the objects into the store | 16 ms |
| Restore and verify (`rto_ms`; loading the dumps took 622 ms of it) | 1,457 ms |
| Recovery from the copy (fetch, reload, restore, verify) | 1,610 ms |

These show that the procedure works end to end. They are not production
figures: times grow with dump size, object count and the network to the copy
store, and site recovery also needs a host, the stack and its secrets.

**Targets.** Decided by the owner on 6 December 2026:

- **RPO 24 hours** for the engine database, Polaris metadata and the
  warehouse. Checkpoints are quiesced: a checkpoint requires the gateways to
  be stopped. One checkpoint and off-host copy are taken each night in the
  maintenance window, and one before every migration or cutover step. A
  shorter RPO would need online checkpoints (PostgreSQL WAL archiving and
  point-in-time recovery, with object versioning), which are not built.
- **RTO 4 hours** after the host is lost: provision the host and the stack
  from the deployment file and secrets, fetch, reload the objects, restore,
  verify, then admit writes. **RTO 1 hour** when the host survives and only
  a database or the store is lost.
- **Off-host retention 90 days with object lock.** Every off-host copy,
  nightly and before a migration, is kept 90 days in a bucket on another host
  or provider, with object lock, written by credentials that can write only
  that bucket.

**After W5:** R15 is cancelled and a fresh deployment holds no data, so a
timed restore at production size is not a W5 prerequisite (R13). Once a
deployment holds production data, a timed restore of it confirms both RTO
targets; the CI figures above do not show them.

### Dataviz dataset rebind review

At R15, inventory every affected dataset revision and the charts and
publications that pin it. Record their IDs and owners, the field mapping from
the caller-bound target inspection, and the number still awaiting review.
Use the R15 counts per owner and measured review times to set a review
deadline and rollback time before the window. Notify each owner of the affected
IDs, their review appointment, and the deadline before the window opens.

During step 8, route to the final gateway read-only and keep the write freeze.
Recompute the inventory against the frozen source and the final object IDs.
Approvals write only audit receipts in control metadata. An unavailable
inspection counts as unreviewed. At the deadline, if any entry remains pending
or the inventory cannot be verified, refuse step 9 and route back to StarRocks
with the freeze still in place. Record the pending IDs and owners before
following the step 8 rollback procedure.

An owner can approve exact field matches in bulk. A change of source name,
type, nullability, or ordinal, an ambiguous match, an addition, or a removal
requires individual review. Record the authenticated owner and revisions for
each approval. A changed revision or inspection invalidates that approval.
Existing publications retain their original pins until the owner explicitly
publishes a reviewed revision.

The gate follows every live draft and every publication of a live resource,
including older publications and their transitive pinned dataset revisions.
Report publications belonging only to deleted resources by ID and owner as
archival. They cannot execute and do not block step 9. Restoring a document
does not rebind its publications: the owner reviews the target source and
explicitly publishes the rebound revision before it can run.

The operator runs `python -m app.modules.viz.rebind_cutover open` with a new
`--window` UUID, an offset-aware ISO timestamp for `--deadline`, and
`--purpose rehearsal` at R15 or `--purpose cutover` during step 8. Save its
JSON inventory and send each owner only their own rows and the window ID.
Count pending dataset revisions with `report --window UUID`. The inventory
identifies the chart or dashboard and each retained publication that pins a
dataset. The separate archival list records deleted-resource publications.

From the backend environment, each owner runs
`python -m app.modules.viz.rebind_owner propose` with `--input` pointing to
their inventory, `--app` set to the HTTPS application URL and `--owner` set to
their username. Their application session token is read at a hidden prompt.
Save the output and inspect the fields. Pass that file as the input to
`approve-exact` to approve all exact matches, or `approve-field` with
`--dataset`, `--revision` and `--field-index` for one individually reviewed
change. Each action binds again as the owner and refuses a changed proposal.
An unavailable dataset stays pending. Protect reports as workspace metadata.

At the deadline, run `python -m app.modules.viz.rebind_cutover step9 --window UUID`
on the final window. A nonzero exit refuses step 9. Follow step 8 rollback
while writes are frozen. At R15 use `gate` for the rehearsal decision and
retain its inventory and pending count with the timings.


### W5 control metadata

Check the deployment's PG metadata epoch and retain the validation receipt that
published it. The November deployment already imported the frozen source and
opened writes on PG. Preserve that PG database and its epoch at W5. The receipt
records 163 source entries, including six absent sources. [Activation record](../../reports/production-refactor/importer-agent-cutover/README.md#active-cutover)

Run the commands from the backend release with the operator's migrator
configuration. Set `RELEASE_SHA` to the deployed commit and `OPERATOR` to
the operator identity. For an existing published epoch, use its archived
validation SHA-256. This read-only command checks the publication journal,
freeze, original migration ledger, import receipt and table digests. The
receipt describes the rows at import time. Workloads may have written newer
rows since publication.

```sh
python -m app.core.metadata_cutover verify-published --app-version "$RELEASE_SHA" \
  --operator "$OPERATOR" --manifest-sha256 "$VALIDATION_SHA256"
```

A fresh install has no StarRocks control metadata to import: it publishes its
first epoch with `initialize-epoch` ([Fresh install](#fresh-install), step 3).
The StarRocks exporter (`app.core.metadata_export`) was removed with
StarRocks (owner decision, 7 December 2026). The importer and
`publish-epoch` remain for an import from a validated manifest.
[Importer](../../../backend/app/core/metadata_importer.py) · [Epoch publication](../../../backend/app/core/metadata_cutover.py)

### PostgreSQL reader credential boundary

Configure the gateway's `postgres_reader` with the private HTTPS `broker_url`,
`broker_ca`, `source_ca`, deployment `tenant`, `signing_key_id` and a file
reference for the Ed25519 `signing_key` (base64 seed). When the deployment's
metadata database is not `lakespace_control`, set `metadata_database` to the
app's `LAKESPACE_METADATA_DATABASE`; the gateway never vends a reader for it.
Configure the matching
public key under that ID in the control plane's `LAKESPACE_GATEWAY_CALLBACK_KEYS`
and the same `LAKESPACE_TENANT`. Use a dedicated gateway signing key. Keep the
Fernet key in the control plane. Keep the broker route on the private network.

Each table binding checks the active role before requesting the source
credential. The signed request expires after 15 seconds and carries the
session, connection identity, endpoint revision and source address. The broker
consumes the nonce, verifies the saved binding and audits the outcome.
The gateway verifies the certificates of both endpoints, bounds the broker
call to ten seconds and source login to five seconds, and keeps no password cache.
It wipes its credential buffer after configuring the login and drops the
driver configuration after connection establishment. The TLS and HTTP libraries
manage their own transport buffers. `tokio-postgres` 0.7.18 and
`postgres-protocol` 0.6.12 make internal password copies and expose no API to
erase them. Revisit this boundary when upstream offers a zeroizing API and
verify the driver-owned copies are cleared on both success and failure.
