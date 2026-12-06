# Gap: Native Engine spec vs the current LakeSpace codebase

Analysis date: 2026-11-30, at commit `9a6c5749`, read-only. Paths are relative
to the repository root. Counts and line references describe that commit;
re-measure before relying on them.

Legend: **Exists** = present today · **Changes** = must change if the spec is
executed · **Removed** = lost or replaced · **New** = built from scratch.

## 0. Coupling to StarRocks

| Measure | Value | Method |
|---|---|---|
| Python files in `backend/app` (without grammar) | 781 files, about 218k lines | `find app -name '*.py'` |
| Files naming "starrocks" | 184 files, 646 occurrences | `grep -ril starrocks app --include='*.py'` |
| Files opening MySQL (`asyncmy`) connections to the engine | 33 files | `grep -rlE 'aiomysql|pymysql|asyncmy'` |
| StarRocks-specific SQL | `SUBMIT TASK` 50×, `DISTRIBUTED BY HASH` 49×, `PRIMARY KEY` 45×, `SET ROLE` 32×, `task_runs` 26×, `CREATE MATERIALIZED VIEW` 19×, `_statistics_` 13×, `SHOW PIPES/RESOURCE GROUPS/GRANTS/BACKENDS/TASKS/CATALOGS/PROCESSLIST/FRONTENDS` about 60× | pattern grep |
| `information_schema` / `SHOW …` | 308 lines | grep |
| Tests naming StarRocks | 192 of 898 test files | `grep -rl -i starrocks backend/tests` |
| User `/docs` pages naming StarRocks | 12 files in `frontend/src/features/docs/content` | grep |
| LakeSpace StarRocks FE patches | 6 (`patches/starrocks/4.1.4-*.patch`) | ls |
| Grammar | `backend/app/sql_dialect/grammar/StarRocks.g4` (3,926 lines, vendored, LakeSpace extensions in `NOVA-BEGIN/END` blocks) and `StarRocksLex.g4` (737 lines) | wc |

The LakeSpace SQL layer does **not** use sqlglot. The production parser is ANTLR
generated from the vendored StarRocks grammar (`antlr4-python3-runtime`).

StarRocks is not just a driver behind one interface. It is at once the
**user store, policy enforcement point (Ranger), public SQL dialect, client
protocol, data store, transaction manager and task scheduler**.

## 1. Map per spec area

### 1.1 SQL language engine

- **Exists:** LakeSpace's SQL frontend (`backend/app/sql_frontend/`: parser, typed
  AST, analysis/effects, authorized lazy binding, planner registry, rules,
  executor, capability profile, source spans, warmup). LakeSpace owns syntax,
  meaning, policy and routing; StarRocks owns physical planning and execution
  (`docs/arch-13-sql-frontend.md`). LakeSpace statements on the StarRocks grammar:
  `CREATE ML_MODEL`, `@stage`, Streams, Pipes, Task `WHEN`, MERGE, unload,
  broker/routine load handling. Engine capability registry:
  `sql_frontend/capabilities/starrocks.py`.
- **Changes:** the catalog binder reads StarRocks `information_schema`
  (`sql_frontend/binding/starrocks.py`, `StarRocksCatalogProvider`); the
  provider protocol is already injectable. The executor lowers plans to
  StarRocks SQL, `SET ROLE` and engine transactions
  (`sql_frontend/execution/adapters.py`, `execution/transactions.py`).
- **Removed (full spec):** the StarRocks grammar as the public dialect.
- **New:** an explicit LakeSpace type system (decimal, time zone, overflow), a
  StarRocks `compatibility.json`, structured SQLSTATE errors, a feature
  registry with states such as `SUPPORTED_DISTRIBUTED`.

Key risk: every SQL generator (Dataviz, semantic compiler, assistant tools,
views, Autopilot) produces StarRocks backtick SQL.

### 1.2 Gateway, sessions and client protocols

- **Exists:** the HTTP query API with lifecycle, history and metrics
  (`modules/query/service.py`, `QueryService`); the MySQL protocol proxy with
  sessions, prepared statements, authentication and execution as the user
  (`app/proxy/`, `docs/arch-07-mysql-proxy.md`); Redis sessions with encrypted
  passwords and per-request, per-user engine connections
  (`core/database.py`, `StarRocksConnectionFactory`, `user_conn`).
- **Changes:** the proxy and QueryService call the new engine; keeping the
  MySQL protocol means a MySQL gateway on top of DataFusion (not in the spec).
- **New (spec):** `/v1/sessions`, async `/v1/queries`, authenticated Flight
  SQL, encrypted result spool, signed tickets, JDBC/ADBC conformance.

### 1.3 Identity, authentication and roles

- **Exists:** StarRocks is the user store; login is a MySQL connection to
  StarRocks; role assignments come from `SHOW GRANTS`/`applicable_roles`;
  password changes go through StarRocks (`modules/auth/service.py`). Exactly
  one verified active role per session, with `SET ROLE` re-asserted on every
  query (`modules/access_control/role_activation.py`). `ACCOUNTADMIN` guards
  in SQL, services, bootstrap and UI.
- **New:** a user/password store or IdP (OIDC/LDAP), migration of users,
  roles and password hashes, a LakeSpace role model. **Conflicts with
  `AGENTS.md`** (CRITIQUE K1).

### 1.4 Governance: Ranger, row/column security, masking

- **Exists:** Ranger as policy decision point; the StarRocks FE is patched so
  every request carries exactly one active role; row filters and masks are
  evaluated in the FE (`patches/starrocks/4.1.4-ranger-*.patch`,
  `4.1.4-task-active-role.patch`, `docker/ranger/`). LakeSpace-to-Ranger policy
  compiler (`integrations/ranger/compiler.py`). Ranger audit and
  `GovernedExecutionService` (`modules/access_control/governed_execution.py`).
- **Removed:** the Ranger plugin in the FE (JVM).
- **New:** an equivalent Ranger evaluator on the DataFusion path: policy
  download, resource matcher, allow/deny/exceptions, row-filter expressions as
  trusted `LogicalPlan` filters, masks as projections, user attributes, and
  equivalence tests against the patched FE. **Not covered by the spec.**

### 1.5 Catalogs, storage and tables

- **Exists:** StarRocks shared-nothing with data on BE local storage; MinIO
  for stages and payloads; an Iceberg REST catalog and Kafka as development
  compatibility fixtures, **not the product path** (LakeSpace rejects
  `CREATE EXTERNAL CATALOG` for Iceberg in the product path,
  `docs/architecture/starrocks-compat/INFRA.md`); JDBC external catalogs for
  PostgreSQL/Snowflake (`modules/catalog/sources/base.py`,
  `4.1.4-jdbc-snowflake.patch`); view identity through the `TABLE_ID` patch.
- **Changes:** managed tables move to Iceberg v2 on object storage; DDL with
  `DISTRIBUTED BY HASH`/`PRIMARY KEY`/`PROPERTIES` across modules must be
  mapped.
- **Removed:** JDBC external catalogs (no equivalent in the spec).
- **New:** Polaris, `LakeSpaceDistributedIcebergScan`, writer, commit authority,
  table modes `NOVA_PROTECTED`/`SHARED_EXTERNAL`/`EXTERNAL_FILES`, snapshot
  pins.

### 1.6 Distributed SELECT and optimizer

- **Exists:** execution, CBO, runtime filters, MV rewrite and indexes, all in
  StarRocks; query profile, EXPLAIN and `EXPLAIN SCHEMA` (LakeSpace patch);
  resource groups and Autopilot MV/resource-group recommendations.
- **New:** a Ballista cluster, LakeSpace admission and pools, a local/staged
  router, snapshot- and policy-keyed result/metadata caches, per-snapshot
  statistics, a query inspector.

### 1.7 Transactions, DML, constraints

- **Exists:** composite plans with engine transactions (`BEGIN … COMMIT`) and
  handling of a lost COMMIT response
  (`sql_frontend/execution/transactions.py`: "Once COMMIT is sent, a lost
  response cannot prove a rollback"); LakeSpace-owned MERGE; native StarRocks
  UPDATE/DELETE on PK tables; durable jobs, outbox, leases/fencing and
  receipts in PostgreSQL (`backend/metadata_migrations/`, `app/worker/`).
- **Changes:** composite transactions become atomic per table only; every
  multi-statement flow is redesigned.
- **New:** write intents, writer attempt inventory, commit authority,
  `RECONCILING`/`MANUAL_REVIEW`, an overwrite/row-delta snapshot producer (not
  in released iceberg-rust), a constraint engine, enforced PKs.

### 1.8 Maintenance

- **Exists:** compaction managed by StarRocks; the Compaction Manager page and
  alerts; LakeSpace's `maintenance` worker for control jobs.
- **New:** the whole Iceberg maintenance engine: health, policy resolver
  (Polaris), compaction rewrites, expiry, orphan GC with reservations,
  integrity scrub, legal hold.

### 1.9 Streams, Tasks, Dynamic Tables

- **Exists:** **LakeSpace Streams** capture INSERT/UPDATE/DELETE/TRUNCATE/MERGE with
  journal, lineage and source changes in **one StarRocks transaction**, a
  commit index, engine version checks and a consumption journal
  (`modules/streams/`); LakeSpace task orchestration: DAG, PG scheduler with
  leadership/fencing, `WHEN` over streams (and/or/not), stream-triggered tasks,
  a reconciler (`modules/task_orchestration/`); native StarRocks tasks
  (`SUBMIT TASK`, `information_schema.task_runs`) still read; LakeSpace Pipes on
  stages (`docs/architecture/starrocks-compat/PIPES.md`).
- **Changes:** Streams capture moves from one engine transaction to change
  artifacts, an Iceberg commit and a PG index (CDC §2). `WHEN` OR/NOT must be
  kept (the spec only has AND).
- **New:** Dynamic Tables, materialized tables, consumer groups, net change.

### 1.10 Ingestion

- **Exists:** LakeSpace Pipes, Broker/Routine Load handling (partly rejected in the
  product path), `@stage`, `INSERT FROM FILES`, the ingestion worker
  (`docs/15-data-loading.md`).
- **Changes:** every load path writes Iceberg through a LakeSpace writer.
- **New:** `COPY INTO` with a file ledger, CAS checkpoints, DLQ, CDC
  adapters, backpressure.

### 1.11 Object lifecycle and dependencies

- **Exists:** view identity through `TABLE_ID`; dataset binding rejects a
  replacement object with the same name (`modules/viz/dataset_service.py`);
  LakeSpace control metadata already moved to PostgreSQL `nova_meta`
  (`docs/architecture/production-refactor/METADATA_OWNERSHIP.csv`).
- **New:** stable UUIDs for all data objects, a PG↔Polaris DDL saga,
  `object_dependencies`, RESTRICT/CASCADE, time travel, UNDROP.

### 1.12 Metadata control plane

- **Exists:** PostgreSQL 17 `nova_control.nova_meta` as the control metadata
  owner, with actor-bound units of work, grants/RLS and CAS revisions
  (`backend/metadata_migrations/AGENTS.md`); legacy `NOVA_SYSTEM` for domains
  not yet cut over.
- **Changes:** small. The spec's model (PG for jobs, leases, cursors, audit)
  **matches** LakeSpace's direction. New tables would go into `nova_meta` under the
  metadata migration guide. `tenant_id` is not relevant.

### 1.13 Recovery and backup

- **Exists:** StarRocks `BACKUP/RESTORE SNAPSHOT`; PG metadata backup
  (`docs/21-backup-recovery.md`).
- **New:** a quiesced checkpoint across PG, Polaris, objects, cursors and
  keys; isolated restore.

### 1.14 Observability and cluster operations

- **Exists:** cluster monitor (`SHOW BACKENDS/FRONTENDS/PROCESSLIST`), alerts,
  Prometheus metrics, the observability Compose file.
- **New:** Ballista/DataFusion/Iceberg metrics, a DAG/stage query inspector,
  table health.

### 1.15 Applications on the engine

| Area | Coupling today | Impact of the spec |
|---|---|---|
| Studio / Neva assistant tools | `query_execute` runs StarRocks SELECT/SHOW/DESCRIBE as the user, maps StarRocks 52xx error codes and points to `information_schema.views` (`modules/assistant/tools/query_execute.py`) | Prompts, skill library, error mapping and eval trajectories rewritten |
| Semantic views / agent semantic layer | `SemanticCompiler` emits StarRocks SQL (`DATE_TRUNC`, `DATE_ADD`, backticks); `create_semantic_view` validates with engine `EXPLAIN` | Multi-dialect compiler or port |
| Ontology | Uses `StarRocksParser` directly for aggregation analysis (`modules/ontology/derived.py`) | Port to the new AST |
| Dataviz (native and legacy) | Worksheet compiler emits one StarRocks SELECT; dataset binding through `StarRocksCatalogProvider`; per-user engine sessions (`modules/viz/`) | Port compiler and binding; migrate saved dashboards |
| Notebook (`lakespace`) | DuckDB `ATTACH … (TYPE mysql)` to the LakeSpace MySQL proxy | Flight SQL/ADBC, or keep a MySQL gateway |
| ML engine | MySQL fallback to the engine (`modules/ml_engine/data/mysql_fallback.py`) | Port to Arrow |
| Explorer / catalog UI | `information_schema.TABLES_CONFIG`, `_statistics_`, `SHOW CATALOGS` (`modules/explorer/repository.py`) | Port to new catalog discovery |
| Indexes, MVs, resource groups, backup, compaction, storage volumes | UI pages directly on StarRocks features | Removed or rebuilt |
| Frontend | 32 files name StarRocks (12 in docs) | Labels, docs, feature pages |

### 1.16 Deployment

- **Exists:** one Compose project with per-role workers (`lakespace-backend`,
  ingestion, ML, notebook, automation, autopilot, maintenance, outbox),
  Ranger, MinIO, Redis, OpenSandbox, patched StarRocks FE/BE and PostgreSQL
  (`docker/AGENTS.md`).
- **Removed:** `starrocks-fe`, `starrocks-be`, `starrocks-init` and the FE
  Ranger plugin (Ranger admin can stay as policy store).
- **New:** a Ballista scheduler per pool, N executors with NVMe scratch,
  Polaris and its database, a commit authority, a Flight SQL gateway and a
  query coordinator. The spec adds Kubernetes/Helm, **contrary to the one
  Compose file target**.

## 2. Reuse vs rebuild

| Category | Components |
|---|---|
| **Reused almost as is** | PG control plane `nova_meta` (durable jobs, outbox, fencing, audit), worker supervisor and roles, Redis sessions, MinIO, OpenSandbox, stages and secret resolution, the frontend shell, the Streams/Tasks lifecycle design, the feature/capability concept |
| **Significant port** | `sql_frontend` (binding/execution to the new engine), QueryService, MySQL proxy, Dataviz and semantic compilers, assistant tools with skill library and evals, ontology, notebook kernel, ML data path, explorer/catalog UI, task/pipe runners, `/docs` SQL |
| **Built from scratch** | The Rust engine (gateway, Rust compiler or bridge, Ballista integration, Iceberg scan/writer/commit/maintenance), Polaris operations, Ranger evaluator, user store/IdP, ingestion engine, DR checkpoint, benchmark harness |
| **Lost without a spec replacement** | MySQL protocol (unless built), JDBC external catalogs (PostgreSQL/Snowflake), Java UDFs, async MVs with rewrite (until P1), PK upsert performance, resource groups, bitmap/bloom indexes, engine snapshot backup, multi-statement `BEGIN/COMMIT` |
