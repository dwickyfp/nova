# Phase C1 exit report

- Date: 2026-11-30.
- Decision record: [ADR-001](ADR-001-engine-strategy.md). Dialect:
  [ADR-002](ADR-002-lakespace-sql-dialect.md).
- Scope: steps S1 to S5 and the C1 exit gate as amended on 2026-11-30 (no
  StarRocks testing; focus on LakeSpace).

## Exit gate

| Gate item | State | Evidence |
|---|---|---|
| Inventory complete | **Met (code-based).** The owner decided on 2026-11-30 that the code-based inventory is enough. The query-history corpus is dropped, and the extractor stays as optional tooling. The live engine items are not required under the no-StarRocks-testing decision. | [WORKLOAD_INVENTORY](WORKLOAD_INVENTORY.md) |
| Engine Port covers QueryService, the MySQL proxy, the Dataviz dataset service and assistant `query_execute` | **Met** once the PRs listed below are merged. | Coverage table below; `backend/tests/unit/test_engine_port.py` |
| All LakeSpace backend gates green | **Met** for every merged C1 PR: unit, eval scorecard, static (changed-file ruff, `mypy app`), PG17 and the L3 real-engine job. | CI on each PR |
| StarRocks baseline signed off | **Removed from the gate** (owner, 2026-11-30). The harness is merged as tooling and can run through the Engine Port. | [BASELINE](BASELINE.md) |

C1 is complete when the last three administration groups (#296, #302, #306)
are merged with green gates. Everything else in the gate is merged.

## Steps

| Step | State | Pull requests |
|---|---|---|
| S1 ADR and analysis | Merged | #272 |
| S2 Workload inventory | Complete (code-based); query-history corpus dropped, extractor kept as optional tooling | #273, #287 |
| S3 Benchmark harness | Merged as tooling; no StarRocks baseline | #274 |
| S4 Engine Port | Sessions merged; administration groups 1 merged, 2 to 4 in review | #276, #278, #279, #281, #282, #286; administration #291, #296, #302, #306 |
| S5 SQL type and error contract | Merged; it documents today's behavior only | #275 |

## Engine Port coverage

The port (`backend/app/sql_frontend/engine/`) has one implementation,
StarRocks. It offers:
- `connect_as_caller`: the caller's own login;
- `connect_as_service_principal`: LakeSpace's own engine accounts, by named purpose;
- `adopt_authenticated`: the MySQL proxy's relayed session;
- `execute`, `catalog`, `output_schema`, `capabilities` and `transaction_runner`;
- `admin(purpose)`: engine administration (see below).

No module outside the port calls the connection factory's `user_conn`.
`test_engine_port.py` fails if a migrated module opens a session past the port.

### Through the port

| Module group | Sessions | PR |
|---|---|---|
| QueryService: `query/repository.py`, `query/worksheet_session.py`, composite transactions in `sql_frontend/execution/adapters.py` | caller | #276 |
| Assistant `query_execute` | caller, through QueryService (the tool imports no driver) | #276 |
| MySQL proxy: `proxy/auth.py` | relayed caller session | #278 |
| Dataviz dataset service: `viz/dataset_service.py` | caller; catalog and output schema through the port | #279 |
| Catalog browsing: `core/deps.py`, `explorer/repository.py`, `objects/repository.py` | caller | #281 |
| Workloads: `task_orchestration/execution.py` and `access.py`, `ml_engine/data/mysql_fallback.py`, `query_autopilot/runtime.py` | caller | #282 |
| Auth role activation (sign-in and role switch) in `auth/service.py` | caller | #286 |
| Task-worker impersonation in `task_orchestration/execution.py`; stream writer in `streams/sources.py` | service principal | #286 |

### Administration through the port

`admin(purpose)` returns a separate, privileged interface. It is never a
caller's session. The purpose is one of a closed set of eleven:
`engine_lifecycle`, `capability_detection`, `system_metadata`,
`catalog_metadata`, `engine_monitoring`, `access_administration`,
`object_lifecycle`, `query_administration`, `ai_functions`,
`migration_target` and `metadata_export`. Every use is counted in
`nova_engine_admin_uses_total{purpose,operation}`.

`change()` writes a persistent `audit_log` row for state-changing
`access_administration` actions (`security_admin` events) and
`migration_target` writes (`migration` events). The row has the action,
object type and name, and the outcome. It never holds the SQL text, and on
failure only the error type is kept. Reads are counted, not written to
`audit_log` (owner, 2026-11-30).

| Group | Modules | Purposes | PR |
|---|---|---|---|
| 1 | `main.py` (start, time zone, stop, readiness); capability detection; `users/service.py` (seven audited user changes); `llm_functions/service.py`; `migration/repository.py`; `core/metadata_export.py` | `engine_lifecycle`, `capability_detection`, `access_administration`, `ai_functions`, `migration_target`, `metadata_export` | #291 |
| 2 | `monitoring/repository.py`; `explorer/repository.py` and `service.py`; `catalog/service.py` and `sync.py`; `functions/service.py` | `engine_monitoring`, `catalog_metadata`, `object_lifecycle` | #296 |
| 3 | `common/nova_system.py`, `common/history_sort_keys.py`, `ontology/repository.py`, `intelligence/` (feature store, search, vector backend, example seed) | `system_metadata` | #302 |
| 4 | `access_control/service.py` (role and grant changes, with the module's own audit rows); `auth/service.py` (password changes, audited); routine load; streams; task orchestration; the `proxy`, `scheduler` and `worker` entrypoints and the agents demo seed. Removes the unused `QueryRepository.execute_as_system`. | `access_administration`, `catalog_metadata`, `engine_monitoring`, `object_lifecycle`, `system_metadata`, `engine_lifecycle` | #306 |

`test_engine_port.py` lists every migrated module in `ADMIN_MIGRATED`. It
fails if one of them calls the root pool, a root driver connection or the
root password past the port. The only exceptions are the documented ones in
the next table.

### Still outside the port, and why

| Access | Modules | Why it is outside | What would move it |
|---|---|---|---|
| Sign-in credential check and grant read | `auth/service.py` `verify_credentials`, `get_user_roles` | The engine authenticates users. These run before a LakeSpace session exists, with a 5 second timeout and no session time zone pin. Moving them changes behavior. | [ADR-003](ADR-003-access-protocol-platform.md) D3: the LakeSpace PostgreSQL user store replaces them at cutover |
| Example seed user | `intelligence/examples/seed_intelligence.py` | A development CLI that calls the services with the root account as its user. It is not engine administration. | Retired with StarRocks at cutover |
| Security probe | `monitoring/repository.py` (checks that root rejects an empty password) | A health check of the engine's own account settings, not a session | Engine-specific health checks on the port, if a LakeSpace engine needs them |
| External source clusters | `catalog/sources/starrocks.py`, `migration/source.py` | They connect to another cluster named by a connection, not to LakeSpace's engine | Nothing; they are correctly outside the engine boundary |

### Driver access still behind `session.handle`

Some owners drive the live session directly through `EngineSession.handle`:
- worksheet state;
- the MySQL proxy pipeline;
- composite transactions;
- role activation;
- the explorer and objects cursors;
- the ML fallback cursor;
- the task executor.

They do not open connections themselves, but their statements still use the StarRocks driver's cursor API. Before a second engine implementation exists, each needs a port method (`execute` or a narrow equivalent) in place of `handle`. That work belongs to the step that adds the LakeSpace engine. It is not part of C1.

## Open items

1. Merge administration groups 2 to 4 (#296, #302, #306). C1 is then complete.
2. Replace `handle` uses with port methods: in the step that adds the LakeSpace engine (Lane C, wave W2).
