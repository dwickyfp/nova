# StarRocks dependencies before the W5 cutover

Status: **inventory, 2026-12-05, at `main` 6537e2a6.** StarRocks (with the
patched FE and Ranger) is still the product engine. This page lists what
depends on it outside the Python app's engine calls, groups each dependency
by the lane that removes it, and says whether it can go before cutover
without breaking the StarRocks path. The app's engine calls, path by path,
are in Lane C's [Engine Port cutover audit](../production-refactor/ENGINE_PORT_CUTOVER_AUDIT.md);
they are summarized here, not repeated.

Removing StarRocks and Ranger stays the owner's W5 decision (ADR-003, wave
W5). Nothing below is a removal; a dependency is gone only when its PR
merges with its checks.

## How to read the tables

- **Owner:** the lane that removes or replaces the dependency. *W5* means
  the cutover itself (Compose, images, CI jobs), after every product path
  runs on the gateway. *Unassigned* needs a coordinator decision.
- **Before cutover:** whether it can be removed or bypassed behind the
  engine setting (`LAKESPACE_ENGINE=nova`, Lane C, #470) while `starrocks` stays
  the default and keeps working. "No" means it is needed by the StarRocks
  path until W5.

## Runtime and Compose

Source: `docker/docker-compose-engine.yml` (development topology),
`docker/docker-compose.split.yml`, `docker/docker-compose.dev.yml`,
`docker/lakespace.yaml`.

| Dependency | Where | Owner | Before cutover |
|---|---|---|---|
| `starrocks-fe`, `starrocks-be`, `starrocks-init` services; `fe_meta`, `fe_log`, `be_storage`, `be_log` volumes | `docker-compose-engine.yml`; `starrocks-dev` in `docker-compose.dev.yml` | W5 | No |
| Patched FE image and BE image | `docker/ranger/starrocks-fe.Dockerfile`, `docker/starrocks-be.Dockerfile`, `patches/starrocks/` (six 4.1.4 patches, `verify.sh`) | W5 | No |
| FE and BE configuration, bootstrap SQL | `docker/fe.conf`, `docker/be.conf`, `docker/init-nova.sql`, `docker/init-entrypoint.sh` | W5 | No |
| Ranger services: `ranger-solr`, `ranger-db`, `ranger-admin`, `ranger-policy-proxy`, `ranger-bootstrap` | `docker-compose-engine.yml`, `docker/ranger/` (`bootstrap.py`, `ranger-starrocks-security.xml`) | W5, after the policy store holds roles and privileges (Lane C) | No |
| App services wait for `starrocks-init` and `ranger-bootstrap` and get `STARROCKS_*` and `RANGER_*` settings | `lakespace-backend`, `lakespace-query`, workers in `docker-compose-engine.yml` and `docker-compose.split.yml` | W5 | No: the default engine needs them |
| `starrocks:` block (root user for system work) | `docker/lakespace.yaml` | W5 with Lane C (System rows of the cutover audit) | No |
| StarRocks compat fixtures: `kafka`, `iceberg-rest`, `iceberg-minio-init` (profile `starrocks-compat`) | `docker-compose-engine.yml`, [starrocks-compat/INFRA.md](../starrocks-compat/INFRA.md) | W5 | Only by profile; they never start by default |
| Gateway side already present: `lakespace-gateway`, `lakespace-polaris`, `lakespace-lake`, `lakespace-catalog-db`, `lakespace-engine-bootstrap` | `docker-compose-engine.yml` | Lane A / Lane C | Stays |

## Identity, governance and metadata

| Dependency | Where | Owner | Before cutover |
|---|---|---|---|
| Users sign in as StarRocks users; `SHOW GRANTS` role discovery | `modules/auth`, `modules/users`, `access_control/role_activation.py`, proxy `StarRocksLogin` | Lane C (PG user store, ADR-003 D3; cutover audit) | Behind `LAKESPACE_ENGINE=nova`, path by path (Lane C) |
| Ranger decides filters, masks and privileges; Ranger REST client and policy sync | `backend/app/integrations/ranger/`, `modules/access_control/service.py` | Lane C (policy store roles and privileges, D1.1) | No until the policy store governs; equivalence (D1.7) must pass first |
| ML training needs no model privilege: any role that can read the training data trains a model | `modules/ml_engine/service.py` on the StarRocks path | Lane C: on the gateway, `CREATE MODEL` on the schema, checked by the policy engine ([CREATE MODEL grants](#create-model-grants-at-cutover)) | Yes, behind `LAKESPACE_ENGINE=nova` |
| Ranger policy equivalence oracle | `engine/fixtures/ranger-java/`, `engine/fixtures/ranger-oracle.sh`, CI "Policy equivalence" step | W5 | No: it is the D1.7 cutover evidence |
| `NOVA_SYSTEM` control metadata | See [METADATA_OWNERSHIP.csv](../production-refactor/METADATA_OWNERSHIP.csv) for each source table’s runtime disposition, owner and import evidence | Production refactor (metadata owners) | Each domain at its verified PG cutover; `admin("system_metadata")` reads stay until then |
| Existing analytical tables and other objects only in `default_catalog` | StarRocks storage ([by kind](#objects-only-in-starrocks-default_catalog)) | Lane A (`lakespace-migrate`, [TABLE_MIGRATION.md](TABLE_MIGRATION.md)): plan, load, verify | Tooling ready for tables; data moves in the migration window |

### `CREATE MODEL` grants at cutover

On the gateway engine, training asks the policy engine for `CREATE MODEL`
on the model's schema in the caller's own session, before any data is read,
and the gateway audits the answer (`authorize_create_model`). StarRocks and
Ranger have no such privilege, so the Ranger policy migration maps it
(decided 2026-12-05,
[RANGER_POLICY_MIGRATION.md](RANGER_POLICY_MIGRATION.md#create-model-follows-create-table)):

| Ranger access on a database | Grants in `nova_grants.sql` |
|---|---|
| `create table` | `GRANT CREATE TABLE, CREATE MODEL ON SCHEMA <database>.<schema> TO ROLE <role>;` |
| `create table` and `create view` | `GRANT CREATE TABLE, CREATE MODEL, CREATE VIEW ON SCHEMA <database>.<schema> TO ROLE <role>;` |
| `create view` only, or table access only (`select`, `insert`, …) | No `CREATE MODEL` |

The resulting grant list is every `CREATE MODEL` line of the plan the tool
writes from the deployment's Ranger snapshot at cutover; it is exactly the
roles and schemas holding `CREATE TABLE`. The development Ranger bootstrap
(`docker/ranger/bootstrap.py`) grants only `select`, so its plan grants no
`CREATE MODEL`. A role that trains today with only read access must be
granted `CREATE MODEL` explicitly after cutover; that is a decision per role
for the owner of each schema.

## SQL and app engine calls

| Dependency | Where | Owner | Before cutover |
|---|---|---|---|
| Engine calls of the app (sign-in, sessions, worksheet, Studio, Dataviz, Explorer, tasks, streams, proxy, Autopilot, objects, ML reads) | [Engine Port cutover audit](../production-refactor/ENGINE_PORT_CUTOVER_AUDIT.md) | Lane C (named paths); others per that audit | Yes, behind `LAKESPACE_ENGINE=nova`, one path per PR (Lane C) |
| StarRocks ANTLR grammar and StarRocks binding/capabilities in the Python SQL frontend | `backend/app/sql_dialect/grammar/` (`StarRocks.g4`, generated parser), `sql_frontend/binding/starrocks.py`, `sql_frontend/capabilities/starrocks.py` | Unassigned: depends on whether the app keeps parsing before the gateway (ADR-002) | No: every statement still parses through it |
| Native StarRocks ingestion: routine load, pipes, stages (`FILES()`) | `modules/routine_load/`, `modules/pipes/`, `modules/stages/`, `sql_frontend/routine_load.py`, `pipes.py`, `stage_parser.py` | Unassigned (M4/M5 ingestion) | No LakeSpace equivalent yet |
| Stream journal committed with StarRocks data | `modules/streams/`, `sql_frontend/streams.py` | Lane B (transactions and streams) | Yes on the gateway: a stream's changes are its source's own commits, so no separate journal exists; the app's journal and stream writer refuse on LakeSpace (`streams/gateway.py`). The StarRocks journal stays until cutover |
| AI functions registered as StarRocks UDFs with a root connection | `modules/llm_functions/` | Lane A (M6-001, W5 R9) | Yes on the gateway: the seven AI functions call the app's internal API (`llm_functions/engine_api.py`) under the caller ([AI functions](grammar/ai_functions.md)). The StarRocks registration stays until cutover |
| Engine lifecycle: FE start, time zone check, stop | `main.py`, `proxy/__main__.py`, `worker/__main__.py`, `scheduler/__main__.py` | Lane C audit, "Other callers" | Candidate: a LakeSpace process checks gateway readiness instead (see below) |
| FE monitoring | `modules/monitoring/repository.py`, `routine_load/reconciler.py` | Lane C audit, "Other callers"; gateway metrics are Lane A | Candidate (see below) |

## Objects only in StarRocks `default_catalog`

Objects created in StarRocks' internal catalog live in StarRocks storage and
metadata, not in the gateway's Iceberg catalog. On the gateway engine
(`LAKESPACE_ENGINE=nova`) Explorer and Studio list the caller's gateway catalog
(#489), so these objects are not shown there. That is not a gateway gap:
they move to Iceberg v3 with `lakespace-migrate` in the W5 migration window
(Lane A, [TABLE_MIGRATION.md](TABLE_MIGRATION.md)) and appear once they are
loaded. Explorer is not changed to read StarRocks on the gateway engine
(coordinator decision, 2026-12-05).

Kinds, as Explorer lists them today (`backend/app/modules/explorer/repository.py`
on the StarRocks path), and what `lakespace-migrate` does with each:

| Kind | Where StarRocks lists it | Owner | `lakespace-migrate` today |
|---|---|---|---|
| Native table (duplicate, aggregate, unique or primary key model), its partitions and buckets | `SHOW FULL TABLES`, `information_schema.tables_config`, `partitions_meta` | Lane A (`lakespace-migrate`, W5) | Export, load and verify into an empty Iceberg v3 table. Key models and defaults are owner decisions per table (`aggregate_key`, `unique_key`, `primary_key`, `column_default`, `auto_increment`, `generated_column`). Partition layout and sort order of the target are physical and not verified |
| View | `information_schema.views`, `SHOW CREATE VIEW` | Lane A (W5) | `not_a_table` for the table steps (a view is SQL, not data; ADR-001 consequence 7). `plan-views` translates it to a LakeSpace `CREATE VIEW` or reports manual items, and `apply-views` creates it as its owner (TABLE_MIGRATION.md, "Views and materialized views") |
| Asynchronous materialized view | `information_schema.materialized_views`, `SHOW CREATE MATERIALIZED VIEW` | Lane A (W5) | `not_a_table` for the table steps. `plan-views` translates it to a LakeSpace dynamic table (`EVERY` becomes `TARGET_LAG`) or reports manual items, and `apply-views` creates it. A synchronous (rollup) materialized view is always a manual item |
| Table in `default_catalog` whose data is outside StarRocks (external table, resource) | `SHOW FULL TABLES` | Lane A (W5) | Reported as `external_table`, not acceptable: the data lives outside StarRocks; needs an owner decision per table |
| User-defined function, including AI functions registered as UDFs | `SHOW FULL FUNCTIONS` | Lane A (UDF sandbox, M6-001) | Not covered: functions are not data. They wait for the LakeSpace UDF sandbox (see "SQL and app engine calls") |

Not in this list: LakeSpace's own tasks, streams, stages and pipes, whose
definitions are LakeSpace control metadata (`METADATA_OWNERSHIP.csv`), and
objects in external catalogs, which the gateway serves through its own
catalogs.

## Observability, DR and operations

| Dependency | Where | Owner | Before cutover |
|---|---|---|---|
| Prometheus scrapes `starrocks-fe:8030` and `starrocks-be:8040`; Ranger health probe | `docker/observability/prometheus/prometheus.yml`, `prometheus.split.yml`, `alerts.yml` | W5 | No: they watch the default engine. The gateway has its own metrics endpoint |
| StarRocks Grafana dashboard and panels in other dashboards | `docker/observability/grafana/dashboards/nova-starrocks.json`, `nova-dependencies.json`, `nova-overview.json`, `nova-api-sql.json`, `nova-jobs-agents.json`, `nova-host-system.json`; `build_dashboards.py`, `check_stack.py` | W5 | No |
| StarRocks backup and restore | User docs `administration/04-backup-and-restore.md`, `docs/21-backup-recovery.md`, `backend/scripts/starrocks_compat/backup_restore_live.py` | W5; engine DR is `lakespace-dr` (M6-005, Lane A) | No: today's data lives in StarRocks |
| StarRocks compat lane scripts | `backend/scripts/starrocks_compat/`, `docs/architecture/starrocks-compat/` | W5 | No |
| Seed and verification scripts that write through StarRocks or Ranger | `backend/scripts/seed_*.py`, `verify_ranger_e2e.py`, `verify_autopilot_ranger.py`, `_ranger_fixture.py` | W5 | No |

## Tests and CI

| Dependency | Where | Owner | Before cutover |
|---|---|---|---|
| "Backend integration (L3, real engine)": StarRocks FE/BE, MinIO, Redis and Ranger in CI | `.github/workflows/ci.yml` (`docker compose up ... starrocks-fe starrocks-be ... ranger-admin`) | W5 | No: it is the default engine's gate |
| Backend tests naming StarRocks | 215 files under `backend/tests/` (unit, integration, benchmark, policy equivalence) | Per owning domain at its cutover | No |

## Documentation and UI

| Dependency | Where | Owner | Before cutover |
|---|---|---|---|
| User docs that describe StarRocks behavior | 11 pages in `frontend/src/features/docs/content/` (backup and restore, connections and catalogs, migration, Iceberg catalogs, production health, SQL workspace, SQL reference, unload, pipes, broker load, tasks reference) | Each page with the path it documents | No: they describe the default engine |
| Engineering docs naming StarRocks | 201 files in `docs/*.md` (product guides, `arch-*` pages); `HOW_TO_RUN.md`, `README.md` and the `AGENTS.md` guides | W5 | No |
| UI that names StarRocks or a StarRocks source type | 20 files under `frontend/src/` (connections, database explorer, admin settings, agents, assistant, ontology, task orchestration, time zone) | UI owners (LakeSpace work is out of this inventory's scope) | No |

`engine/` has no runtime StarRocks dependency: `lakespace-sql` implements ADR-002
only and mentions StarRocks only where a Ranger mask or cast keeps the
pinned service's result shape; `lakespace-migrate` reads StarRocks exports
offline.

## What can go before cutover

Removal before W5 is possible only where the process already knows it runs
on the gateway (`LAKESPACE_ENGINE=nova`) and the default path is left as it is:

1. **App engine paths** (Lane C): one PR per path in the cutover audit,
   each with a gateway test.
2. **Engine lifecycle** (cutover audit, "Other callers"): under
   `LAKESPACE_ENGINE=nova` a process still waits for the FE and checks its time
   zone. It could check gateway readiness instead.
3. **FE monitoring** (cutover audit, "Other callers"): under
   `LAKESPACE_ENGINE=nova`, **Running now** lists the caller's `SHOW QUERIES`
   (running statements only, never their text), **Kill** runs
   `CANCEL QUERY '<query id>'`, and the frontend health summary reads the
   gateway's `Metrics` Flight action, all in the caller's own gateway
   session (`modules/monitoring/gateway.py`). Only `ACCOUNTADMIN` reads the
   metrics; other roles get an empty summary. Task runs, loads, alerts,
   readiness and the node lists stay on StarRocks. The user guide
   (`/docs` monitoring pages) changes at the W5 cutover, when the LakeSpace
   engine becomes what users run. Per-query statistics for Workspaces SQL
   (rows scanned, data read, peak memory, progress) are a separate
   Lane A change to the gateway's query records.

Everything else (Compose services, images and patches, Ranger, the CI real
engine job, observability, DR, docs) is needed by the default engine and is
removed by W5 in one cutover change, after the owner's decision.

## Open decisions

- Owner of the Python StarRocks grammar after cutover (ADR-002): keep a
  LakeSpace-dialect parser in the app, or let the gateway parse.
- Owner of native ingestion (routine load, pipes, stages) on the gateway.
- Whether items 2 and 3 above belong to Lane C, which listed them, or to
  Lane A, which owns gateway readiness and metrics.
