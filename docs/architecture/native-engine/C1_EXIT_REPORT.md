# Phase C1 exit report

- Date: 2026-11-30.
- Decision record: [ADR-001](ADR-001-engine-strategy.md). Dialect:
  [ADR-002](ADR-002-nova-sql-dialect.md).
- Scope: steps S1 to S5 and the C1 exit gate as amended on 2026-11-30 (no
  StarRocks testing; focus on Nova).

## Exit gate

| Gate item | State | Evidence |
|---|---|---|
| Inventory complete | **Not met.** The code-derived inventory and the redacted extractor are merged. The query-history corpus waits for the owner's extractor run, and the live table, MV, routine-load and client-mix inventory needs a running engine. | [WORKLOAD_INVENTORY](WORKLOAD_INVENTORY.md), [corpus](corpus/README.md) |
| Engine Port covers QueryService, the MySQL proxy, the Dataviz dataset service and assistant `query_execute` | **Met** once the PRs listed below are merged. | Coverage table below; `backend/tests/unit/test_engine_port.py` |
| All Nova backend gates green | **Met** for every merged C1 PR: unit, eval scorecard, static (changed-file ruff, `mypy app`), PG17 and the L3 real-engine job. | CI on each PR |
| StarRocks baseline signed off | **Removed from the gate** (owner, 2026-11-30). The harness is merged as tooling and can run through the Engine Port. | [BASELINE](BASELINE.md) |

C1 is complete when the inventory item is met.

## Steps

| Step | State | Pull requests |
|---|---|---|
| S1 ADR and analysis | Merged | #272 |
| S2 Workload inventory | Code-derived part merged; corpus and live inventory pending | #273 |
| S3 Benchmark harness | Merged as tooling; no StarRocks baseline | #274 |
| S4 Engine Port | See coverage | #276, #278, #279, #281, #282, #286 |
| S5 SQL type and error contract | Merged; it documents today's behavior only | #275 |

## Engine Port coverage

The port (`backend/app/sql_frontend/engine/`) has one implementation,
StarRocks. It offers:
- `connect_as_caller`: the caller's own login;
- `connect_as_service_principal`: Nova's own engine accounts, by named purpose;
- `adopt_authenticated`: the MySQL proxy's relayed session;
- `execute`, `catalog`, `output_schema`, `capabilities` and `transaction_runner`.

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

### Still outside the port, and why

| Access | Modules | Why it is outside | What would move it |
|---|---|---|---|
| Root system pool (`db.system_conn`, `db.execute_system`, `QueryRepository.execute_as_system`) | About 30 modules, for example monitoring, catalog sync, routine load, streams verification, task reconciler, explorer descriptive metadata, `NOVA_SYSTEM` reads, capability detection | Engine administration and Nova system metadata as root, never a caller's data access. The port covers sessions that act for a caller or a named service principal. | An administration surface on the port, or retiring each use as metadata moves to PostgreSQL. This needs a decision, because a Nova engine's administration model is not designed yet. |
| Root driver connections | `llm_functions/service.py` (AI function setup), `users/service.py` (users and roles), `migration/repository.py` (migration target), `core/metadata_export.py` (export CLI) | Same as the system pool: administration as root with connection options of its own | The same administration surface |
| Sign-in credential check and grant read | `auth/service.py` `verify_credentials`, `get_user_roles` | The engine authenticates users. These run before a Nova session exists, with a 5 second timeout and no session time zone pin. Moving them changes behavior. | ADR-001 Q6 (authentication if StarRocks is replaced) |
| Security probe | `monitoring/repository.py` (checks that root rejects an empty password) | A health check of the engine's own account settings, not a session | Engine-specific health checks on the port, if a Nova engine needs them |
| External source clusters | `catalog/sources/starrocks.py`, `migration/source.py` | They connect to another cluster named by a connection, not to Nova's engine | Nothing; they are correctly outside the engine boundary |

### Driver access still behind `session.handle`

Some owners drive the live session directly through `EngineSession.handle`:
- worksheet state;
- the MySQL proxy pipeline;
- composite transactions;
- role activation;
- the explorer and objects cursors;
- the ML fallback cursor;
- the task executor.

They do not open connections themselves, but their statements still use the StarRocks driver's cursor API. Before a second engine implementation exists, each needs a port method (`execute` or a narrow equivalent) in place of `handle`. That work belongs to the step that adds the Nova engine. It is not part of C1.

## Open items

1. The owner runs the query-history extractor. The inventory is then built from its output.
2. Live table, MV, routine-load and client-mix inventory: needs the owner's engine stack. Because of the no-StarRocks-testing decision, this may be scoped to what Nova itself records.
3. Administration surface for the root system pool: needs an owner decision.
4. Replace `handle` uses with port methods: in the step that adds the Nova engine.
