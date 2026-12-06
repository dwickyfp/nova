# Engine Port cutover audit (Lane C, M6/W5)

Status: **inventory, 2026-12-04, at `main` 51d55624.** The product still
runs every engine call on StarRocks. This page lists each place the Python
app reaches an engine, whether that place already goes through the Engine
Port in a way the LakeSpace gateway serves, and what blocks it. It is the work
list for moving the app onto the Rust gateway path by path. It does not
change the W5 decision: removing StarRocks and Ranger, and making LakeSpace the
production default, stays with the owner after every path is green.

Sources: `backend/app/sql_frontend/engine/` (the port, `StarRocksEngine`,
`NovaEngine`, the gateway client), [ADR-001](../native-engine/ADR-001-engine-strategy.md)
S4, [ADR-003](../native-engine/ADR-003-access-protocol-platform.md) D1–D3 and its
proxy addendum, [IDENTITY_ASSERTION.md](../native-engine/IDENTITY_ASSERTION.md),
[USER_STORE.md](../native-engine/USER_STORE.md),
[POLICY_STORE.md](../native-engine/POLICY_STORE.md) and
[RANGER_POLICY_MIGRATION.md](../native-engine/RANGER_POLICY_MIGRATION.md).

## How the app picks an engine today

- `current_engine()` (`sql_frontend/engine/starrocks.py`) returns one module
  constant, `StarRocksEngine()`. There is no setting; every process (API,
  query tier, workers, scheduler, proxy) runs on StarRocks.
- `NovaEngine` (`sql_frontend/engine/nova.py`) implements the port over the
  Flight SQL gateway client (`gateway.py`) with signed identity assertions
  (`assertion.py`). Only tests construct it: `test_nova_gateway_e2e.py` and,
  with PR #465, `test_nova_dataset_inspection.py` replace the engine inside
  the test.
- Compose (`docker/docker-compose-engine.yml`) has no `lakespace-gateway`
  service, no Polaris and no engine PG database. The engine catalog stack
  (`engine/catalog-stack/compose.yaml`) runs Polaris, PostgreSQL and MinIO
  for engine CI only. (The nginx edge of
  `docker-compose.split.yml` is `lakespace-edge`, not the Rust gateway.)

## Status key

| Status | Meaning |
|---|---|
| **Port, LakeSpace-tested** | Goes through the port; a gateway test runs this path on `NovaEngine` |
| **Port, untested** | Goes through the port and `NovaEngine` implements the call, but no gateway test covers this path; behavior on LakeSpace is unproven |
| **Port, refused** | Goes through the port; `NovaEngine` refuses it explicitly until a dependency lands |
| **Port, StarRocks SQL** | Goes through the port, but the owner sends StarRocks-only session SQL (`SET ROLE`, `SET`, user variables, `SHOW GRANTS`) that LakeSpace refuses or does not have |
| **Bypass** | Opens its own MySQL connection to StarRocks outside the port |
| **System** | `admin(purpose)` work on StarRocks itself or on `NOVA_SYSTEM`; `NovaEngine.admin` delegates to the StarRocks system engine |

## Product paths named for Lane C

| Path | Entry points | Engine calls | Status | What blocks it |
|---|---|---|---|---|
| HTTP sign-in | `modules/auth/service.py` `login`, `change_password`, `setup` | On LakeSpace, the PG user store checks the password (`LakeSpaceSignIn`) and the gateway confirms the identity by assertion; on StarRocks, `verify_credentials` and `get_user_roles` still open `asyncmy` connections to the FE | **Port, LakeSpace-tested** (`test_nova_sign_in_e2e.py`: password change, sign-in, unknown user, wrong password, role lists) | None on LakeSpace: the Redis session holds no engine password (D3.3). The StarRocks FE path is removed with StarRocks at W5 |
| Role switch | `auth/service.py` `switch_role` | On LakeSpace, the gateway confirms the requested role by assertion, then the session store advances the security context version | **Port, LakeSpace-tested** (`test_a_granted_switch_moves_reads_to_the_new_role_and_back`, `test_a_role_the_gateway_does_not_grant_is_refused_at_switch`) | None. Reads after a switch open new gateway sessions for the new role and version; a role the gateway does not grant leaves the session unchanged |
| Request sessions | `core/deps.py` `get_user_connection` (explorer "create database") and `get_starrocks_user_connection` (tables, views, indexes, function UDF and tasks routers) | `connect_as_caller` with the request's security context on LakeSpace, with the decrypted password on StarRocks | **Port, LakeSpace-tested** (`test_a_request_session_is_the_callers_own_gateway_session`); the StarRocks-syntax routers are refused on LakeSpace | On LakeSpace the explorer creates `CREATE SCHEMA database.schema` in the tree's gateway database. Until the schema holds a table, the tree does not list it, because the tree comes from `GetTables`. The tables, views, indexes, UDF and tasks routes send backticked StarRocks DDL, `SHOW` forms and `SUBMIT TASK`; they have no frontend caller and answer 501 before any session opens. LakeSpace serves them as SQL in a worksheet and as task graphs |
| Worksheet SQL (one statement) | `modules/query/repository.py` `execute`, `query/service.py` | `connect_as_caller`, then `session.execute` for an engine session | **Port, LakeSpace-tested** (`test_studio_runs_the_first_select_on_nova`) | None. Bound parameters run as gateway prepared statements (`test_bound_dataset_values_and_role_masks`); multi-statement scripts are the next row |
| Worksheet scripts | `modules/query/worksheet.py` `run_worksheet` (LakeSpace), `modules/query/worksheet_session.py` (StarRocks) | On LakeSpace, the caller's gateway session classifies the whole script (`prepare_worksheet`) and the app runs each admitted statement on that session (`execute_worksheet`) | **Port, LakeSpace-tested** (`test_a_script_keeps_its_session_and_commits_one_transaction`, `test_use_role_is_returned_to_the_session_not_run`) | None on LakeSpace: `USE` statements carry to later statements on the same session, and `USE ROLE` is returned to the HTTP session as a role switch instead of being run. `worksheet_session.py` and its `SET ROLE`, `SET` and `SET @var` handling stay StarRocks only. The remaining StarRocks-only worksheet commands are in the W5 plan's R1 worksheet dispatch gate |
| Composite transactions | `modules/query/worksheet.py` (LakeSpace); `sql_frontend/execution/adapters.py` `_transaction_connection`, `transaction_runner` (StarRocks) | On LakeSpace, a worksheet's `BEGIN`...`COMMIT` runs on the caller's gateway session, which holds the transaction | **Port, LakeSpace-tested** (`test_a_script_keeps_its_session_and_commits_one_transaction`, `test_a_transaction_left_open_is_rolled_back_with_a_notice`, `test_a_failed_statement_rolls_back_the_transaction`) | None on LakeSpace: a transaction the script leaves open, or one a statement fails in, is rolled back with a notice. The app's own transaction planner is not used there; `NovaEngine.capabilities()` keeps `sql_transactions` off so it refuses instead of planning one |
| MySQL clients and BI (proxy 4406) | `proxy/auth.py` (`StarRocksLogin`, `adopt_authenticated`), `proxy/__main__.py`, `proxy/executor.py` | Relays StarRocks' `mysql_native_password` challenge, then adopts the authenticated socket | **Bypass** + **Port, refused** | The proxy must sign the client in against the PG user store and open a gateway session per connection (ADR-003 addendum). `mysql_native_password` never gives the proxy the password an Argon2id store needs, and the proxy has no TLS (`CLIENT_SSL` is not advertised). Needs a decided client auth method (for example `caching_sha2_password` full authentication over TLS) before the proxy can move. The error mapping (`proxy/engine_errors.py`) is ready |
| Studio queries | `modules/assistant/tools/query_execute.py` → `query_service.execute_statements` → adapters | `connect_as_caller` per statement | **Port, LakeSpace-tested** for a `SELECT` | Other Studio tools read the catalog through the Explorer (below) |
| Studio and Explorer catalog | `modules/explorer/service.py`, `explorer/repository.py`, `modules/catalog/service.py`, `catalog/sync.py` | `admin("catalog_metadata")` reads `information_schema` as an administrator; `connect_as_caller` for per-user listings | **Port, LakeSpace-tested** for listing and table detail (`test_the_explorer_lists_what_the_role_may_read_from_the_gateway`) | On LakeSpace, `caller_metadata` opens the caller's gateway session by identity and answers catalogs, databases and relations from one `GetTables` listing (`GatewayCallerMetadata`): gateway databases are the tree's catalogs, their schemas its databases. Explorer table detail takes its columns from that listing. `SHOW CREATE CATALOG` is not asked. The StarRocks-only descriptive reads (`explorer_repo` and `catalog/sync.py` on the system pool) are not reached for gateway databases, which are never `default_catalog`; views, functions, pipes and stages of `default_catalog` remain StarRocks objects |
| Dataviz dataset reads | `modules/viz/dataset_service.py` `held_engine_session`, query path | `connect_as_caller`, `output_schema` | **Port, LakeSpace-tested** (`test_dataviz_reads_through_one_held_session_on_nova`) | `held_engine_session` holds nothing without an encrypted password and catches `asyncmy` errors for an expired login |
| Dataviz source inspection | `dataset_service.py` `catalog(...).get_source_schema`, `describe_table_projection` | Port | **Port, LakeSpace-tested** with PR #465 (`test_nova_dataset_inspection.py`) | Merge #465 |
| Binder catalog | `sql_frontend/binding/starrocks.py`, `NovaCatalogProvider` | `catalog(context, password)` | **Port, LakeSpace-tested** (`test_the_binder_sees_only_what_the_role_may_read`) | None. `resolve_table` binds a listed `TABLE` as `BASE TABLE` and a `VIEW` as `VIEW`, the names the binder uses for StarRocks, and refuses a kind it does not know (`test_the_binder_names_gateway_tables_and_views_as_the_catalog_does`). The gateway test's fixture holds tables only, so the view kind is tested against the Flight listing |
| Engine capabilities | `query/service.py` | `capabilities()` | **Retired on LakeSpace** | The flags (`native_merge`, `sql_transactions`, `describe_files`, MERGE and transaction variants) steer the app's StarRocks planner rewrites. Worksheet SQL on LakeSpace runs on the gateway's native planner (#592), which needs none of them. `query_service`'s app planner still reads `NovaEngine`'s fixed all-off set, which only refuses those StarRocks rewrites; no code change |

## Other callers

| Area | Entry points | Engine calls | Status | What blocks it |
|---|---|---|---|---|
| Query Autopilot | `modules/query_autopilot/runtime.py` | `connect_as_caller` | Port, StarRocks SQL | Reads StarRocks profiles and `EXPLAIN` output. Capabilities come from the selected engine (`current_engine().capabilities()`); on LakeSpace every optional feature is off, so evidence that needs a StarRocks feature is not collected and nothing reaches StarRocks for them (`test_autopilot_asks_the_selected_engine_and_never_starrocks`) |
| Objects and DDL | `modules/objects/repository.py`, `objects/service.py` `browse_tree` (the worksheet's database list) | `connect_as_caller` ×2; on LakeSpace the caller's gateway session (`GetTables`) | **Port, LakeSpace-tested** for the database list (`test_the_worksheet_database_list_comes_from_the_callers_gateway_session`); the other object views are refused on LakeSpace | The other `/objects` views send StarRocks `SHOW CREATE`, `SHOW FULL TABLES` and `SET ROLE`; on LakeSpace they answer 501 before a session opens, and the Explorer serves those details. A role other than the session's active role is refused, not switched |
| ML data reads | `modules/ml_engine/data/mysql_fallback.py` (training, prediction and the training and inference workers) | `connect_as_caller` with the caller's identity on LakeSpace; `SET ROLE` only on StarRocks | **Port, LakeSpace-tested** (`test_ml_reads_the_callers_rows_on_the_gateway`, `test_an_ml_read_without_a_grant_is_refused_on_the_gateway`) | The gateway fixes the session's role at sign-in, so a read carries the caller's principal, role, security context version and session; the selected database and schema are set with `USE DATABASE` and `USE SCHEMA`. Rows still pass through Python cursors rather than Arrow batches |
| Tasks | `modules/task_orchestration/execution.py`, `access.py`, `native.py`, `repository.py` | `connect_as_caller`, `connect_as_service_principal("task_worker_impersonation")`, `admin` | **Port, refused** for service principals | `NovaEngine.connect_as_service_principal` refuses until service principals have gateway identities (assertion kind `service`) |
| Streams | `modules/streams/sources.py`, `service.py`, `privileges.py`, `verification.py` | `connect_as_service_principal("stream_writer")`, `admin` | **Port, refused** + System | Same; the stream journal must commit in the same engine transaction as the data |
| Routine load, pipes, stages | `modules/routine_load/*`, `modules/pipes/runner.py`, `modules/stages/access.py`, `sql_frontend/execution/stages.py` | `admin`, StarRocks `FILES()` and routine load | System / StarRocks only | No LakeSpace equivalent; ingestion moves with the M4/M5 lanes |
| Pipes on LakeSpace | `modules/pipes/gateway.py`, `pipes/service.py`, `task_orchestration/scheduler.py`, `worker.py` | `connect_as_caller` with the caller's identity | **Port, unit-tested** (`test_pipes_gateway.py`) | A pipe is the gateway's object: the app issues `CREATE`/`ALTER`/`DROP PIPE` and `SHOW PIPES` in the caller's gateway session and the gateway runs the loads. `pipes/runner.py` stays StarRocks only (removed at W5 step 11): the scheduler skips `pipe.load` tasks and the worker fails one. Worksheet StarRocks pipe statements and `information_schema.pipes` are not served by the app there. The pipe's file history reads `SHOW LOADS IN DATABASE` in the caller's session and keeps the loads of that pipe (matched by `pipe_schema` and `pipe_name`), so the gateway decides who sees it (`test_per_file_history_comes_from_the_pipes_loads`). StarRocks' file size is not recorded and reads as empty |
| Users and roles admin | `modules/users/service.py`, `modules/users/lakespace_roles.py`, `modules/users/lakespace_users.py`, `modules/access_control/service.py`, `access_control/role_activation.py` | On LakeSpace the role endpoints and user endpoints use the caller's metadata transaction on the PG policy and user stores; on StarRocks `admin("access_administration")`, `asyncmy` `SHOW GRANTS` | **Port, PG-tested** (`test_metadata_lakespace_roles_admin.py`, `test_metadata_lakespace_users_admin.py`, `test_users_lakespace_roles.py`) | Same API shapes on both engines. On LakeSpace, users have one default role and no host, connection limit or session properties; requests that set those are refused, and a new or reset password must be changed at the next sign-in. Privileges are listed (`SHOW GRANTS TO ROLE`) and changed (`GRANT`/`REVOKE`) in the caller's engine session, with live object names (`test_users_lakespace_privileges.py`); the engine side is in `lakespace-gateway` `store_grants`. `SHOW GRANTS` role discovery is StarRocks-only |
| Monitoring on LakeSpace: loads and task runs | `modules/monitoring/gateway.py` `loads`, `load_stats`, `task_runs`, `tasks` via `monitoring/service.py` (Data Loads and Task runs pages) | `connect_as_caller` with the caller's identity: `SHOW LOADS`, `SHOW TASK RUNS`, `SHOW TASKS` | **Port, unit-tested** (`test_monitoring_gateway.py`); the gateway views are engine-tested (NSQL-STG-009, NSQL-TASK-010) | Closes the accepted UI deviation 52a: a load shows its rejected rows, the first rejected row and a per-file load log. Two rules (coordinator decision, 2026-12-06): the history records only the file, row number, column and reason of the first rejected row, never a value the load read; and a load is visible to the user who ran it, to `ACCOUNTADMIN`, and for a pipe's load to roles that may monitor the pipe, not to every reader of the target table (`nsql_stg_009_loads_are_listed_to_who_may_see_them`, `loads_are_recorded_once_and_shown_only_to_who_may_see_them`). A page is cut from at most the gateway's `SHOW` limit; load records are kept without a purge until R13 |
| Ranger policies | `integrations/ranger/*`, `access_control/service.py` | Ranger REST | Ranger | `migration.py` writes a LakeSpace plan and report, but `nova-policy` roles, hierarchy and privileges (D1.1) are not built; the policy store holds object ownership only (schema 0066) |
| `NOVA_SYSTEM` metadata | `core/metadata_export.py` (import tooling); `modules/intelligence/*` (feature store, search index and vector backend in `_NOVA_FEATURES` and `_NOVA_AI_SEARCH`, not `NOVA_SYSTEM`) | `admin("metadata_export")`, `admin("system_metadata")` | System | Every `NOVA_SYSTEM` row is PG authority or retired (W5 R10); the StarRocks column migrations, history sort keys and the revision repository were removed. The export reads the frozen source for the import only |
| Engine lifecycle | `main.py`, `proxy/__main__.py`, `worker/__main__.py`, `scheduler/__main__.py`, seed scripts | `admin("engine_lifecycle")` start, time zone, stop | **Port, LakeSpace-tested** for startup and readiness (`test_the_app_starts_and_serves_a_query_without_starrocks`) | On LakeSpace, start waits for the gateway and opens no StarRocks pool; capabilities come from the engine and the readiness `SELECT 1` is answered by the gateway. The StarRocks administrative pool opens on first use, so a StarRocks-only surface fails on its own request while StarRocks is absent instead of stopping the process |
| Monitoring: running statements and metrics | `modules/monitoring/gateway.py` via `monitoring/service.py` (Active queries and Cluster pages) | `connect_as_caller` with the caller's identity: `SHOW QUERIES`, `CANCEL QUERY`, the `Metrics` action | **Port, LakeSpace-tested** (`test_monitoring_reads_the_gateway_as_the_caller`, `test_nova_monitoring_stack.py`) | The gateway decides whose statements a caller sees or stops; only `ACCOUNTADMIN` reads metrics, anyone else gets an empty summary. A malformed query ID is refused before a session opens. The test cannot catch a statement while it is running, so the list is checked empty |
| Monitoring: alerts | `monitoring/gateway.py` `alert_metrics`, `monitoring/alerts.py` `LAKESPACE_ALERT_RULES` (Health page) | The gateway's `Ready` action, then its `Metrics` action on the caller's own session | **Port, LakeSpace-tested** (`test_alerts_on_lakespace_are_the_gateways_own_rules`) | On LakeSpace the rules are `lakespace_gateway_unreachable`, `lakespace_query_error_rate_high` and `lakespace_query_latency_high`. The StarRocks FE, BE, journal, heap and compaction rules have no gateway counterpart and are not shown (coordinator decision, 2026-12-06). Only `ACCOUNTADMIN` reads metrics, so for anyone else the metric rules are unknown, never ok. A p95 in the open-ended histogram bucket is unknown |
| Monitoring on StarRocks: loads and task runs | `modules/monitoring/repository.py`, `routine_load/reconciler.py` | `admin("engine_monitoring")`, direct FE settings | System / StarRocks only | `information_schema.loads` and `task_runs` read StarRocks; on LakeSpace the Data Loads and Task runs pages use the gateway rows above. The readiness audit still reads `SHOW FRONTENDS`/`BACKENDS` |
| AI functions | `modules/llm_functions/*` | `admin("ai_functions")`, root connection | System | StarRocks UDF registration; no LakeSpace UDF sandbox yet (M6-001) |
| Migration target | `modules/migration/` | `admin("migration_target")` | **Retired at W5** (owner decision, 2026-12-06) | None. The module copies tables from one StarRocks cluster into another and has no LakeSpace meaning, so it is not ported. `lakespace-migrate` replaces it: it exports from StarRocks and loads Iceberg v3 tables on the gateway (D4, R15) |
| Functions | `modules/functions/service.py` (StarRocks); on LakeSpace `modules/functions/gateway.py` via `functions/router.py` (Functions page) | StarRocks: `admin("object_lifecycle")` and the caller's StarRocks session; LakeSpace: `connect_as_caller` with the caller's identity: `SHOW USER FUNCTIONS`, `CREATE FUNCTION`, `DROP FUNCTION` | **Port, LakeSpace-tested** (`test_user_functions_are_asked_of_the_gateway_as_the_caller`, `test_functions_gateway.py`, `test_a_role_with_usage_lists_the_function_and_one_without_does_not`) | The gateway decides who may create, call, list or drop a function (grammar/ddl.md §10). It serves SQL functions only, each in a schema: a Java or Python function or a global function is refused before any session. The built-in function reference stays a static list. The end-to-end gateway keeps no function store, so the test proves the caller's session and the gateway's own refusal; creating and calling a function are engine-tested (NSQL conformance for §10) |

## Gaps to close, in order

1. **Engine selection.** Make the engine a deployment setting, StarRocks by
   default, with a fail-closed check that a LakeSpace engine has a gateway
   location, an assertion key and TLS off loopback. The gateway tests then
   select it through the setting instead of replacing a module constant.
2. **HTTP sign-in on the PG user store.** Done: with the LakeSpace engine,
   `login` authenticates through `LakeSpaceSignIn`, builds the session from
   `StoredUser`, and the Redis session holds no engine password. Role switch
   raises the security context version (`test_nova_sign_in_e2e.py`).
3. **Worksheet scripts.** Drive the held session through `activate_role`
   instead of `SET ROLE`, and refuse remembered settings and variables the
   gateway does not serve with a clear notice instead of an engine error.
4. **Studio.** Explorer and Studio grounding list the caller's tables through
   the gateway (`GetTables`), not through `admin("catalog_metadata")`. Done
   for the Explorer tree, table detail and the catalog service's visibility
   (`explorer.repository.GatewayCallerMetadata`).
5. **Dataviz.** Merge #465; make `held_engine_session` hold a LakeSpace session
   without an engine password.
6. **Proxy 4406.** Decide the client authentication method, add TLS, then
   sign in against the user store and run statements over Flight SQL.
7. **Compose.** A separate profile with the gateway, Polaris, MinIO and the
   engine PG database. StarRocks and Ranger stay; the default stays StarRocks.

Service principals (Tasks, Streams), ingestion, UDFs, monitoring and
`NOVA_SYSTEM` domains are outside these paths and stay on StarRocks until
their own lanes move them.
