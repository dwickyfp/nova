# NOVA NATIVE ENGINE - MASTER TECHNICAL SPECIFICATION

**Document ID:** NOVA-ENG-RFC-001  
**Version:** 2.0-draft  
**Date:** 2026-11-27 (Asia/Jakarta); retains V1 research dated 2026-11-24  
**Status:** Proposed target architecture / implementation specification  
**Audience:** Database engine, platform, infrastructure, security, QA, SRE, Nova Studio and BI engineering teams  
**Decision:** Replace StarRocks as Nova's primary SQL compute engine with Apache DataFusion + Apache Ballista, while retaining a single canonical lakehouse table format (Apache Iceberg).

> **Scope declaration:** This is a target implementation specification, **not** a code audit or a claim that the present Nova repository implements these features. Implementation details, exact crate APIs and proposed targets must be checked against the pinned release, compiled in CI and validated in a working cluster. All SQL under "Nova proposed dialect" is **target syntax**, not built-in DataFusion/Ballista syntax.

> **V2 reading rule:** Section 25 and its ten normative companion specs extend all original sections. Read Section 25.1-25.2 first; where a prior sentence is ambiguous or less strict, apply V2 contracts. See `README_ID.md` for navigation.

---

## 0. Executive decisions, definitions and acceptance gates

### 0.1 The decisions

| Concern | Target decision | Important qualification |
|---|---|---|
| Primary SQL compute | Apache DataFusion | Executes the physical relational operators in each process |
| Distributed execution | Apache Ballista | Builds/schedules distributed tasks; executors embed DataFusion |
| Query language ownership | Nova SQL frontend written in Rust | Own AST, semantic analysis, policy enforcement, command dispatcher; do not fork for simple new DDL |
| Managed table format | Apache Iceberg with Parquet data files | Iceberg is metadata/transaction format, not CPU or object store |
| Initial table format version | Iceberg v2 | v3/v4 are gated by interoperability and delete/row-lineage conformance |
| External file tables | Parquet initially; CSV and JSON later | Not automatically ACID or snapshot-safe |
| Iceberg REST catalog | Apache Polaris | Authoritative catalog/table refs; does not execute maintenance jobs |
| System/control metadata | PostgreSQL | Separate durable job/cursor/lease/permission state, not a second authoritative Iceberg catalog |
| Object store | S3-compatible candidate (RustFS for PoC; evaluate Apache Ozone) | Do not claim enterprise durability without failure tests |
| Implementation language | Rust core; Python for Nova app/AI layer | No Python on per-row SQL execution hot path |
| Default shuffle/execution | Ballista staged mode | Pipelined mode is experimental, behind feature gate |
| Maintenance | Nova Maintenance Controller + workers | Compute-heavy rewrite uses Ballista; metadata/GC work may be native Rust |
| Multi-engine architecture | Not a goal | One primary compute (DataFusion); do not silently add Spark/Trino as permanent execution path |

### 0.2 Hard go/no-go gates

**G1 correctness:** 100% of mandatory reference SQL and snapshot/delete conformance tests pass with no silent data corruption. 

**G2 genuine distribution:** For a large managed Iceberg table, one table scan must produce multiple tasks that demonstrably execute on at least two different Ballista executors; scan must remain correct when deletes and schema evolution are present.

**G3 atomic distributed writes:** A distributed INSERT must be all-or-nothing at one Iceberg table snapshot; simulated lost commit responses, duplicate task attempts and writer failures must not cause an incorrect final table.

**G4 safe maintenance:** No compaction, snapshot expiry, orphan cleanup or TTL operation may delete files needed by retained snapshots, active readers, live writers or protected change consumers.

**G5 isolation:** No SQL, Flight ticket, object-store URL, plan payload or direct internal port may bypass Nova RBAC/RLS/CLS and query ownership.

**G6 performance and ops:** On the same hardware and explicitly defined comparative workloads, meet documented latency/throughput and failure/recovery targets. Benchmark thresholds below are *proposals*, not claims of existing Nova performance.

### 0.3 Upstream release baseline and known compatibility conflict

- **Ballista:** 55.0.0 (released 2026-10-06); uses **DataFusion 55.1.0** in its release lockfile. DataFusion 56.0.0 released 2026-11-22, but it must **not** be combined blindly with Ballista 55. Link: https://release-catalog.apache.org/datafusion-ballista/index.html and https://datafusion.apache.org/ballista/user-guide/versioning.html .
- **Polaris:** 1.9.0, released 2026-11-14. Link: https://polaris.apache.org/downloads/1.9.0/ .
- **iceberg-rust:** latest tagged release verified 0.10.1 (2026-07); **its published DataFusion adapter used an older DataFusion major (52.x in the 0.10.0 changelog)**. This is an integration blocker to resolve, not permission to pull multiple incompatible `datafusion` types into one executable. Use `iceberg` core/REST modules separately, or develop/update a compatible adapter against DataFusion 55 with explicit compile+conformance tests. Links: https://github.com/apache/iceberg-rust/releases and https://github.com/apache/iceberg-rust/blob/main/CHANGELOG.md .
- **Ballista Iceberg plugin:** official integration is experimental, read-only, a table scan runs as one task, has no Iceberg INSERT, and has limitations around metadata tables and plan/credential handling. It is **not** the production Nova connector. Link: https://datafusion.apache.org/ballista/user-guide/iceberg.html .
- **Iceberg spec:** modern spec documents v1-v4 structures, with material differences in delete representations and v4 root manifests. Nova v2 baseline must reject unsupported features explicitly. Link: https://iceberg.apache.org/spec/ .

**Dependency policy:** `Cargo.lock`, container digests, Rust toolchain, protobuf schemas and plan codecs are pinned. A DataFusion or Ballista major update is treated as an engine compatibility project, not a routine patch.

---

## 1. Vision, goals, non-goals, user stories and success criteria

### 1.1 Product vision

Nova is a self-hostable, multi-user, SQL-first analytical database platform with a proprietary **Nova SQL dialect** built using **open source, permissively licensed** components. It supports interactive SQL, BI/Dataviz, datasets/charts, Notebook, scheduled tasks, managed Iceberg tables, data transformation, stream consumption, observability and automatic lifecycle maintenance. The user should not need to know which executor processes a query.

### 1.2 Goals (must all remain in product scope)

1. Own SQL grammar, AST, semantic rules, errors, capability registry and feature lifecycle independently of StarRocks.
2. Run distributed SELECT/JOIN/GROUP BY/window/sort/CTE queries over Parquet and Iceberg using one primary DataFusion execution engine with Ballista orchestration.
3. Support managed Iceberg table DDL, snapshot-consistent scans, append INSERT, transactional DML by staged development, time travel and schema/partition evolution.
4. Support direct external file tables without fabricating Iceberg transactional guarantees.
5. Implement atomic table commits, durable write intents, optimistic concurrency, commit-outcome reconciliation and bounded retries.
6. Implement Streams (append and change-tracking modes with honest CDC guarantees), Tasks (schedule AND stream readiness), Dynamic Tables and Materialized Tables as Nova services.
7. Implement automated compaction, manifest/metadata optimization, snapshot expiration, orphan-file cleanup, delete-file rewrite, statistics, TTL, retention, table health and optional tiering.
8. Provide secure multi-tenancy: IAM, RBAC, RLS, CLS, scoped credentials, query ownership, sandboxing, auditable administrative operations.
9. Provide workload isolation, compute pools, queuing/admission, cancellation, memory/spill/disk control, tracing and query inspection.
10. Provide a reproducible StarRocks migration and fair benchmark methodology, with unit/integration/E2E/concurrency/chaos/security/performance tests.
11. Keep BI parity scope explicit: global filters with widget scope, cross-filtering, drill-down/drill-by, advanced metrics and time intelligence are Nova Studio/Dataviz requirements backed by consistent SQL services. Do not treat dashboard features as built-in Ballista capabilities.
12. Preserve open-format portability through Iceberg REST Catalog where supported; do not silently corrupt tables written by external compatible engines.

### 1.3 Non-goals / explicitly deferred

- Rewriting vectorized Parquet decoding, Apache Arrow, DataFusion operator kernels or Ballista scheduler from scratch.
- Full PostgreSQL SQL/protocol/transaction parity, or arbitrary SQL stored procedures, at M0.
- Multi-table ACID transactions at initial release. A per-table Iceberg atomic commit is not a distributed transaction across multiple Iceberg tables and PostgreSQL.
- Guaranteed exactly-once CDC for arbitrary external writers without a durable change source and end-to-end sink/offset protocol.
- Supporting every Iceberg v3/v4 feature merely because a spec exists; compatibility is negotiated per capability.
- Claiming sub-second 100+ user BI serving parity with StarRocks before measured evidence.
- Running Spark/Comet as an invisible fallback engine in production.
- Dynamic SQL-based arbitrary untrusted Rust native UDFs in shared executor processes.
- Automatic deletion of active data or physical `DROP PURGE` without retention and object-ownership validation.

### 1.4 Primary personas and workloads

| Persona | Workload | Required behavior |
|---|---|---|
| Analyst | ad-hoc SQL, charts | Low query latency, correct types, cancellation, results paging |
| BI manager | many small dashboard queries | Concurrency isolation, consistent filters/semantic metrics |
| Data engineer | ETL, MERGE, load | Reliable distributed read/write and retries |
| Platform admin | catalogs, permissions | Predictable audit, quota and lifecycle settings |
| Notebook user | Python/SQL analysis | Arrow transport, secure session and isolation |
| Operations/SRE | failures, storage health | Metrics, recovery, deterministic maintenance |
| Service/AI agent | create/edit database objects | Explicit capability checks, idempotent APIs, no privileged bypass |

### 1.5 Availability stages

- **Alpha:** local and multi-node SELECT/DDL prototype; expected gaps visible.
- **Beta:** conformance-tested Iceberg read/write, durable metadata and basic lifecycle; no production safety claim until chaos tests pass.
- **GA candidate:** correctness, data safety, security, SLO, restore drills, runbooks and rollback gate passed.

---

## 2. Physical and logical architecture

### 2.1 Primary logical diagram

```mermaid
flowchart TB
    UI["Nova Studio / Dataviz / Notebook / SDK / JDBC"]
    GW["Nova SQL Gateway / Session / Auth / Results"]
    SQL["Nova SQL Language Engine\nParser / AST / Semantic / Policy / Feature Registry"]
    QC["Nova Durable Query Coordinator\nAdmission / Attempts / Cancellation / Recovery"]
    CP["Nova Control Plane\nTask / Stream / Dynamic Table / Maintenance"]
    BS["Ballista Scheduler + DataFusion Planner\nDAG / AQE / Resource Assignment"]
    E1["Executor 1: DataFusion + Arrow + Nova Connectors"]
    E2["Executor 2: DataFusion + Arrow + Nova Connectors"]
    EN["Executor N: DataFusion + Arrow + Nova Connectors"]
    IC["Polaris: Iceberg REST Catalog"]
    PG[("PostgreSQL: Nova system state")]
    S3[("S3-compatible storage: Parquet / manifests / metadata")]
    UI --> GW --> SQL --> QC --> BS
    SQL --> CP
    QC --> PG
    CP --> PG
    CP --> IC
    BS --> E1 & E2 & EN
    E1 & E2 & EN --> S3
    SQL -. metadata lookup .-> IC
    IC -. table pointer .-> S3
```

The diagram is conceptual: planner placement is controlled by the chosen Ballista client/scheduler path, not by running two independent physical planners. All custom codecs/provider registrations must exist in every relevant component.

### 2.2 Control-plane / data-plane / maintenance-plane boundaries

| Plane | Services | Data kept in memory | Persistent state | Must NOT do |
|---|---|---|---|---|
| Control | Gateway, SQL compiler, query coordinator, catalog adapter, auth, task/stream coordinators | Sessions, ASTs, plans, metrics | PostgreSQL / Polaris | Scan full 1 TB tables in gateway |
| Compute | Ballista scheduler/executors and DataFusion kernels | Arrow batches, join hash tables, aggregate states | Temporary shuffle/spill; returned outputs | Commit table mutations independently in each worker |
| Maintenance | Health analyzer, policy resolver, scheduler, compaction/GC workers | File inventories, operation plans | Durable job state, policies, audit | Delete unreferenced files merely because "old" |
| Storage/Catalog | S3-compatible object store, Iceberg metadata, Polaris | Cache/metadata | Immutable files and atomic catalog pointer | Decide user's row-level permissions solely from S3 filenames |

### 2.3 Networking and trust boundaries

- Public ingress terminates TLS and authenticates users at Nova Gateway only.
- Ballista scheduler gRPC/REST/Flight endpoints live on an isolated private network; the default Flight SQL frontend has no built-in auth and can allow forged ticket routing. **Never expose directly**. See https://datafusion.apache.org/ballista/user-guide/flightsql.html .
- Executor services are private and authenticated at network/workload layer (mTLS or trusted service mesh + network policies).
- Polaris, PostgreSQL and object-storage APIs must be private to only required workloads.
- Executors receive narrowly scoped scan/write capability references or short-lived storage grants, not unbounded durable secret strings serialized in physical plans.
- Query result endpoints must authorize `(identity, session, query_id, partition)` on each fetch and cancellation.

### 2.4 Standard request paths

- Query: `Client -> Gateway -> Nova parser/semantic -> catalog/policy -> Ballista planner/scheduler -> executors -> files -> result gateway -> client`.
- Write: `Client -> Gateway -> write-intent -> Ballista SELECT/transform -> distributed Parquet writers -> manifest/commit coordinator -> Polaris atomic table commit -> outcome reconciliation`.
- Maintenance: `Health/policy -> scheduler -> maintenance intent -> optional Ballista rewrite -> Iceberg commit -> eligible-file GC`.
- Stream/task: `source changelog -> durable stream cursor -> task condition gate -> SQL job -> sink commit -> cursor advance/reconciliation`.

---

## 3. SQL language engine and extension contract

### 3.1 Compiler phases

1. Lexer/parser: tokenization, grammar, names, literals, quoted identifiers, comments, statement boundaries and source spans.
2. Nova AST: typed statements and expressions, separate **platform commands** from relational queries.
3. Catalog resolution: names `catalog.schema.table`, namespaces, functions, column types and Iceberg capabilities.
4. Authorization/semantic validation: privileges, data types, RLS/CLS, tenancy, allowed functions and UDF sandbox level.
5. Plan classification: `DataFusion logical plan`, `catalog metadata command`, `Nova platform service command`, or `distributed write plan`.
6. Logical optimization: DataFusion rules, Nova optimizer extensions and policy-preserving validation.
7. Physical planning: DataFusion operators; custom `ExecutionPlan` only where standard operators cannot express behavior.
8. Distributed serialization: Ballista logical/physical codecs, versioned protobuf and allowlisted operator types.
9. Execute/commit: never treat a side-effecting SQL command as safe to retry without proof.

### 3.2 Architectural ownership rule

**Nova owns the public language and semantics. DataFusion and Ballista are execution implementation details.** SQL syntax support is separate from semantic support; reject unsupported commands at compile time with deterministic feature codes, not a runtime panic or silent pass-through.

Use `sqlparser-rs` at the pinned compatible version; DataFusion 55 provides `ExprPlanner`, `TypePlanner`, `RelationPlanner`, UDF, custom logical nodes and physical operators. Ballista provides extension codecs and session builder overrides. References: https://datafusion.apache.org/versions/55.0.0/library-user-guide/extending-sql.html and https://datafusion.apache.org/ballista/user-guide/extensions-example.html .

### 3.3 Statement dispatch table

| Statement | Planner/Executor | Persistent effect |
|---|---|---|
| `SELECT`, CTE, standard window | DataFusion logical/physical -> Ballista | None (optional persisted result) |
| `CREATE EXTERNAL TABLE` | Nova catalog metadata + File provider | Nova external-table definition |
| `CREATE TABLE ... USING ICEBERG` | Nova catalog DDL -> Polaris | Iceberg table registration |
| `INSERT INTO ... SELECT` | Ballista read/transform + Nova writer + commit coordinator | Iceberg snapshot |
| `UPDATE`, `DELETE`, `MERGE` | Nova row-level planner, Ballista rewrite/write, commit coordinator | Iceberg snapshot |
| `ALTER TABLE` | Validate and apply Iceberg metadata transaction | Schema/partition/properties evolution |
| `CREATE STREAM` | Nova Stream service | Durable definition/cursor |
| `CREATE TASK` | Nova Task service | Definition + scheduled state |
| `CREATE DYNAMIC TABLE` | Nova Dynamic Table service | Definition + refresh metadata + table |
| `OPTIMIZE TABLE` | Nova Maintenance service | Maintenance job, then Iceberg rewrite |
| `EXPIRE SNAPSHOTS` | Nova retention planner/GC | Snapshot metadata and eligible old files |
| `SHOW TABLE HEALTH`, `SHOW QUERIES` | Nova system views | None |
| `GRANT` / `REVOKE` | Nova IAM/catalog governance | Effective permission change |
| `BEGIN/COMMIT` across tables | Explicitly NOT SUPPORTED in initial scope | Must not fake multi-table ACID |

### 3.4 Proposed Nova SQL statements (all illustrative, not upstream syntax)

```sql
CREATE TABLE production.sales.orders (
  order_id BIGINT,
  customer_id BIGINT,
  amount DECIMAL(18, 2),
  order_ts TIMESTAMP
) USING ICEBERG;

CREATE EXTERNAL TABLE staging.raw_orders
STORED AS PARQUET
LOCATION 's3://nova-warehouse/raw/orders/';

CREATE STREAM production.sales.orders_append
ON TABLE production.sales.orders
MODE = 'APPEND_ONLY'
RETENTION = '14 DAYS';

CREATE TASK production.sales.process_orders
SCHEDULE = '5 MINUTES'
WHEN STREAM_HAS_DATA('production.sales.orders_append')
AS INSERT INTO production.sales.processed
SELECT * FROM TABLE(STREAM_READ('production.sales.orders_append'));

CREATE DYNAMIC TABLE production.sales.revenue_daily
TARGET_LAG = '5 MINUTES'
AS SELECT DATE_TRUNC('day', order_ts) AS day, SUM(amount) AS revenue
FROM production.sales.orders GROUP BY 1;

OPTIMIZE TABLE production.sales.orders USING BINPACK;
SHOW TABLE HEALTH FOR production.sales.orders;
ALTER TABLE production.sales.orders
  EXPIRE SNAPSHOTS OLDER THAN '30 DAYS' DRY RUN;
```

**Parsing acceptance:** well-defined grammar precedence, quoted identifiers, reserved words, nested expressions, client parameters, multiple statements, deterministic errors with line/column source span and capability matrix per table format version.

### 3.5 Nova feature registry

For each feature record `name`, `syntax_version`, `min_engine_version`, `format_constraints`, `required_privileges`, `compile_handler`, `plan_handler`, `execution_handler`, `recovery_semantics`, `supported_types`, `tests`, `status`. A feature can be `PARSER_ONLY`, `SUPPORTED_LOCAL`, `SUPPORTED_DISTRIBUTED`, `SUPPORTED_MANAGED_READ`, `SUPPORTED_WRITE` or `DISABLED`; only fully supported combinations are advertised.

### 3.6 Policy and security compilation

RLS/CLS must be enforced as trusted logical plan elements and backed by storage/catalog permissions; cannot rely exclusively on string rewrite or a mutable optimizer rule. Policies, user context and security version are bound into query plans and result-cache keys. No indirect table-function or UDF bypass. Plans must not contain plaintext secrets.

### 3.7 Query error families

`NOVA_SYNTAX_ERROR`, `NOVA_FEATURE_UNSUPPORTED`, `NOVA_COLUMN_NOT_FOUND`, `NOVA_TYPE_MISMATCH`, `NOVA_PERMISSION_DENIED`, `NOVA_RESOURCE_EXHAUSTED`, `NOVA_QUERY_CANCELLED`, `NOVA_STORAGE_UNAVAILABLE`, `NOVA_CATALOG_CONFLICT`, `NOVA_COMMIT_OUTCOME_UNKNOWN`, `NOVA_STREAM_STALE`, `NOVA_SNAPSHOT_EXPIRED`, `NOVA_UNSUPPORTED_ICEBERG_VERSION`.

All errors include stable code, retry classification, request/query ID, safe message and trace correlation; never return internal credentials.

---

## 4. Distributed SELECT: concrete execution walkthrough

Example:

```sql
SELECT c.region, SUM(o.amount) AS revenue
FROM production.sales.orders o
JOIN production.sales.customers c ON o.customer_id = c.id
WHERE o.order_ts >= TIMESTAMP '2026-01-01 00:00:00'
GROUP BY c.region
ORDER BY revenue DESC LIMIT 10;
```

### 4.1 Read path (complete sequence)

```mermaid
sequenceDiagram
    participant U as SQL Client
    participant G as Nova Gateway
    participant C as Nova Compiler/Policy
    participant P as Polaris
    participant Q as Query Coordinator
    participant B as Ballista Scheduler
    participant E1 as Executor A
    participant E2 as Executor B
    participant O as Object Store
    U->>G: SQL + session + parameters
    G->>C: Parse / bind / semantic validation
    C->>P: Resolve orders/customers metadata
    P-->>C: Schema + current snapshot pointers
    C->>Q: Authorized logical plan + pinned snapshots
    Q->>B: Submit plan (codec/capability-versioned)
    B->>B: Physical/distributed plan + stages + AQE
    B->>E1: Scan/aggregate tasks
    B->>E2: Scan/aggregate tasks
    E1->>O: Read required Parquet ranges
    E2->>O: Read required Parquet ranges
    O-->>E1: Columnar bytes
    O-->>E2: Columnar bytes
    E1->>E1: DataFusion filter/join/partial agg
    E2->>E2: DataFusion filter/join/partial agg
    E1-->>B: Stage results + shuffle locations/stats
    E2-->>B: Stage results + shuffle locations/stats
    B->>B: AQE and downstream stage scheduling
    B->>E1: Final aggregate/sort/limit task
    E1-->>G: Arrow result batches through trusted result path
    G-->>U: Authorized result stream / query status
```

### 4.2 Exact phase checkpoints

**1. Gateway ingress:** Validate token, tenant and session expiry; allocate `query_id` and `attempt_id`; record normalized SQL hash, original SQL (with sensitive content policy), bound parameter types, deadline, client origin, optional idempotency key.

**2. Parse:** Produce Nova AST and byte/source spans. Abort unsupported syntax before scheduling.

**3. Resolve:** Resolve catalog/schema/table and function registry; retrieve Iceberg metadata via Polaris (or Nova external table registry); validate file format, schema IDs, partition spec IDs and table capability.

**4. Bind security:** Verify access at catalog/namespace/table/column/row policy levels; build trusted policies and bind effective role scope.

**5. Pin read view:** Record immutable table snapshot IDs and metadata locations for **each referenced Iceberg table**; enforce statement-snapshot consistency. This is not automatically a global atomic cross-table snapshot.

**6. Logical plan:** Map SQL -> DataFusion `LogicalPlan` with TableProviders; deterministic schema coercion for DECIMAL, date/time, JSON and nullability.

**7. Optimize:** Projection/predicate pushdown, join ordering, expression simplification, subquery rewrite, pruning and statistics; collect `plan_hash` and optimizer trace.

**8. Physical plan:** Build scan, partial/final aggregation, hash join, sort, exchange and limit operators. For custom operators ensure partitioning/order requirements, metrics and serialization codec contract.

**9. Distributed plan:** Ballista constructs stage DAG and partitions at exchange boundaries; AQE may re-plan downstream stages after completed shuffle statistics.

**10. Admission:** Nova compute-pool admission controls concurrency, memory/disk quotas, deadline and workload priority before distributed submit.

**11. Executor registration:** Workers have service identity and advertise vcores/memory; scheduler assigns runnable tasks, ensures compatible codec/library versions.

**12. Scan planning:** Nova Iceberg connector lists valid manifest entries, enforces delete semantics, creates `N > 1` partitions, and hands out scan work descriptors (not credentials).

**13. Data read:** Executor retrieves object ranges (Parquet column chunks/row groups), validates ETag/checksum where applicable, decompresses and decodes into Arrow RecordBatches.

**14. Operator execution:** DataFusion streams batches through filter/projection/hash join/partial aggregation, honoring bounded memory pools and disk spilling.

**15. Shuffle:** Staged execution produces Arrow IPC shuffle data, exposes task partition locations, reads locally or over Arrow Flight for downstream reducers. Pipelined mode is gated experimental.

**16. AQE:** Scheduler observes completed-stage row/byte statistics, adjusts eligible downstream joins/partitions without changing logical result.

**17. Finalize:** Global aggregate/sort/limit produces result stream. Query results do **not** automatically become managed tables.

**18. Deliver:** Gateway validates query ownership on result fetch; clients receive schema, Arrow Flight batches or paginated rows; backpressure enforced.

**19. Cleanup:** Release active query pins/leases, temporary shuffle and memory; persist final query/stage metrics; audit terminal status.

**20. Recovery:** If task fails, apply staged retry rules; if scheduler dies, Nova Query Coordinator marks attempt lost and reconciles/retries only when semantics safe.

### 4.3 Logical vs physical vs distributed plans

Logical example:

```text
Limit(10)
  Sort(revenue DESC)
    Aggregate(group=[region], agg=[SUM(amount)])
      Join(on=customer_id=id)
        Filter(order_ts>=...)
          Scan(orders)
        Scan(customers)
```

Physical example (illustrative; not guaranteed optimizer output):

```text
GlobalLimitExec
  SortExec
    AggregateExec(Final)
      RepartitionExec(Hash(region))
        AggregateExec(Partial)
          HashJoinExec
            IcebergScanExec(orders)
            IcebergScanExec(customers)
```

Distributed DAG: scan stages -> shuffle/exchange -> final stage. Query partition count depends on file split eligibility, target partitions, cluster capacity, broadcast/partitioned joins and plan distribution; do not claim N files equal N executor tasks.

### 4.4 Operator extension and codec specification

Any custom distributed `ExecutionPlan` requires: stable protobuf message, `logical_codec`, `physical_codec`, `ExtensionPlanner`, executor implementation, version negotiation, input/output schema, ordering/partition requirements, metrics, cancellation hooks, error propagation and security review. Register in the same order in client/scheduler/executor. Source: https://datafusion.apache.org/ballista/user-guide/extensions-example.html .

### 4.5 Staged versus pipelined operation

- **Staged:** default. Materialized intermediate Arrow IPC shuffle; downstream stage normally awaits upstream completion. Supports AQE and selected retries. Needs local SSD and quota.
- **Pipelined:** optional experimental per-query feature; streams Arrow Flight, limits some scheduling latency, but no whole/job task retry and no AQE. Never default for writes or critical jobs without a proof of recovery. Source: https://datafusion.apache.org/ballista/user-guide/pipelined-execution.html .

### 4.6 Result service

Small results: Arrow/JSON streaming for UI grid. Large results: Arrow Flight SQL or durable result spool with TTL and authorization. Separate `time_to_first_row` from `time_to_last_row`. Never materialize 100 million rows in a browser. Result cache must incorporate table snapshot IDs, policy version, role scope, parameters, timezone and relevant session settings. A result cache cannot accidentally turn a fresh-query requirement into an outdated answer.

---
## 5. Persistent storage, tables, catalog and version compatibility

### 5.1 Storage taxonomy

| Store type | Format | Owner | Guarantees | Access policy |
|---|---|---|---|---|
| Managed Iceberg table | Parquet files + Iceberg metadata and manifests | Nova/Polaris | Per-table atomic snapshot commit, schema/partition evolution, time travel within retention | Nova SQL + catalog + scoped object access |
| External file table | Parquet (P0), CSV/JSON (P1) | External owner or Nova registry | No implicit transactional snapshot or row-level DML | Explicit file/path and credentials policy |
| Temporary shuffle/spill | Arrow IPC / spill files | Ballista executor | Ephemeral, not durable table data | Private executor local volume |
| Result spool | Arrow IPC/Parquet as selected by Nova | Nova Results | TTL-bound, ACL-protected downloadable results | Per-query identity checks |
| CDC/change log | Durable event log or append-only changelog tables | Nova ingest/Stream subsystem | Durable source events, retention and cursor semantics | Tenant-isolated subscription |
| System metadata | PostgreSQL | Nova Control Plane | ACID metadata and durable job/cursor records | Nova internal roles |

### 5.2 Iceberg table metadata hierarchy

```mermaid
flowchart TD
    R["Polaris: table reference -> current metadata location"]
    M["Iceberg table metadata JSON"]
    S["Snapshots / schema IDs / partition specs / refs"]
    ML["Manifest list for v2/v3 snapshots"]
    MF["Manifest Avro entries + partition stats"]
    PF["Parquet data files"]
    DF["Delete files (v2 position/equality deletes)"]
    R --> M --> S --> ML --> MF
    MF --> PF
    MF --> DF
```

The above is **Iceberg v2/v3 architecture**. Do not reuse it unmodified for Iceberg v4: the spec replaces manifest lists with a root manifest structure and changes delete representation. Source: https://iceberg.apache.org/spec/ .

### 5.3 Managed table create flow

1. Validate `CREATE TABLE` rights, namespace, storage roots, reserved names and table properties.
2. Negotiate table format v2 (default); reject unsupported v3/v4 features.
3. Generate Iceberg schema field IDs (never infer identity solely from column name), partition spec, sort order, table UUID and default properties.
4. Call Polaris REST catalog to create/register the table; use catalog-native commit semantics.
5. Create durable Nova registry metadata for optional table-specific policies; store Polaris identifier, never duplicate the Iceberg metadata pointer as authoritative.
6. Return effective schema, snapshot status and result warnings.
7. If a network failure yields uncertain creation outcome, re-read namespace/table with idempotent request ID before retrying.

### 5.4 External file table create flow

1. Parse `LOCATION` and explicit format; path allowlisting and tenant scoping.
2. Validate ownership and read-only/write policy. No anonymous `s3://` arbitrary object access.
3. Validate listing and schema inference with bounded metadata/IO budget; allow explicit schema rather than unsafe inference when types vary.
4. Store Nova external-table metadata in PostgreSQL registry (or a dedicated generic-table catalog) with version/ETag and credential reference.
5. Create DataFusion file provider with predicate/projection pushdown and configurable file listing freshness.
6. Document consistency semantics: external files may mutate while a query runs; per-file integrity/ETag validation is desirable but not equivalent to full table snapshot isolation.

### 5.5 Snapshot pinning and query read consistency

A query chooses one committed snapshot for every table reference. Record: `(query_id, table_uuid, snapshot_id, metadata_location, ref, start_time, lease_fence, expiry)`. Workers use the pinned snapshot and immutable manifests; never independently re-resolve `latest` per task.

**Nuance:** read snapshot pinning is a Nova protocol, not a global Iceberg lock. It does not make reads across two separately committed tables a serializable multi-table transaction. If external maintenance can remove files without observing Nova's pins, local leases alone are not sufficient; use mutually enforced retention and protected references where supported.

### 5.6 Schema and partition evolution

- Always map Iceberg field IDs to Arrow fields; rename and reorder must not corrupt logical values.
- Validate decimal precision/scale, timestamp units/timezone, nested lists/maps/structs and nullable defaults.
- Historical files may have multiple schema IDs and partition specs within one table; scan planner must resolve each correctly.
- `ALTER TABLE` operations require appropriate Iceberg metadata commits, compatibility checks and query-level schema pinning.
- Reject unsupported partition transforms with a clear error rather than silently using the wrong pruning rule.
- Tests include add/drop/rename/reorder and type promotion with historical snapshots.

### 5.7 Native vs external format gates

| Capability | External Parquet | Iceberg v2 | Iceberg v3/v4 |
|---|---|---|---|
| SELECT / projection / filter | Yes | Yes after connector conformance | Feature-gated |
| Snapshot/time travel | No guaranteed table semantics | Yes | Feature-gated |
| Data file append commit | Direct file write not atomic table commit | Supported via Nova writer | Feature-gated |
| Row-level delete | Not generic | v2 delete semantics and CoW | v3 DV/v4 differing structures must be separately tested |
| Schema evolution | External registry only | Iceberg metadata and field IDs | Version-specific |
| Incremental streaming | File discovery only, limited guarantees | Append/change source integration | Row lineage not equivalent to full CDC |
| Maintenance and GC | External owner policy | Nova safe lifecycle | Version-specific implementation |

---

## 6. Nova Distributed Iceberg Scan Connector (P0 blocker)

### 6.1 Why it must be implemented

Ballista's current experimental Iceberg integration is read-only and **one task per scan**; the remainder of the distributed pipeline can run on multiple executors but initial Iceberg file scanning is bottlenecked. Production Nova must generate multiple scan partitions and distribute them. See https://datafusion.apache.org/ballista/user-guide/iceberg.html .

### 6.2 Internal modules

```text
crates/nova-iceberg/
  catalog_adapter/     # Polaris REST, metadata location + auth scopes
  snapshot_view/       # pin snapshot + ref + schema and partition spec IDs
  manifest_index/      # read manifests with statistics and partition info
  pruning/             # predicate -> partition + file + row-group pushdown
  scan_planner/        # FileScanTask grouping and split planning
  scan_exec/           # DataFusion ExecutionPlan with >1 partition
  delete_index/        # v2 position/equality deletes; feature-gated v3/v4
  writer/              # immutable Parquet + Iceberg metadata writers
  commit/              # optimistic catalog commit and recovery
  codec/               # logical/physical protobuf extension codecs
  metrics/             # files, manifests, bytes, splits, deletes, pruned counts
```

### 6.3 Scan planning algorithm

**Input:** table UUID + identifier, table reference/branch, chosen snapshot ID, projected Iceberg field IDs, normalized filter expression, security policies, target split sizes, available worker limits.

**Algorithm:**

1. Load/validate current metadata and selected snapshot from Polaris-backed table state; reject expired/missing snapshot.
2. Resolve the snapshot manifest list (v2/v3) and all relevant partition specifications. Do not assume directory names are partitions.
3. Evaluate manifest-level partition bounds/metrics and eliminate manifests that cannot match the trusted filter.
4. Load only required manifests; prune per-file using partition values, inclusive/exclusive lower/upper bounds, null counts, available column statistics and filter expression with correct three-valued logic.
5. Resolve data file `sequence_number`, associated delete manifests and applicable delete files. An Iceberg v2 equality/position delete may affect scan behavior; never just ignore it.
6. Build `FileScanTask` or Nova scan descriptor for each eligible file/range, with projection, row-group hints, schema ID, partition spec ID, delete references and metadata identity.
7. Group/pack tasks by estimated compressed bytes and delete complexity, respecting file split eligibility, row-group boundaries, storage locality where meaningful and target partitions.
8. Produce deterministic `partition_id -> list<scan_work>` mappings and collect scan plan metrics.
9. Encode scan plan using versioned protobuf/physical codec **without raw long-lived credentials**. Distribute references and query-scoped capabilities.
10. Scheduler creates tasks; executor resolves storage credentials and runs DataFusion Arrow reader for its assigned scan partition.
11. Apply v2 deletes and schema projections precisely; pass RecordBatches into remaining physical operators.
12. Record bytes/files read, files skipped, delete application time, scan skew and tasks per executor; release snapshot pins when query ends.

**Invariant:** Every live row in the selected Iceberg snapshot must be returned exactly once before higher-level relational operations, with no row logically deleted at the selected snapshot.

### 6.4 Split strategy and tuning

- Aim for enough scan partitions to saturate executors but avoid one task per tiny file; use conservative grouping.
- Target partition counts should be data-driven, not `num_servers` alone.
- Prefer Parquet row-group aligned reads over arbitrary byte slicing; avoid malformed split boundaries.
- Separate manifest planning overhead from scan execution time in telemetry.
- On a cluster of 4 executors, acceptance requires distribution across at least 2 when table file distribution permits; for a large table target all 4 and measure skew.

### 6.5 Delete semantics matrix

| Table version | Delete handling | Minimum conformance |
|---|---|---|
| v2 | Position deletes | Deleted positions excluded, including multiple files and snapshot transitions |
| v2 | Equality deletes | Correct key equality, null semantics and sequence-number applicability |
| v3 | Deletion vectors | Separate gated implementation; do not assume v2 position deletes can be newly written |
| v4 | Colocated DVs / new manifest structures | Deferred until proven compatibility |

Read a v2 table with both kinds of delete files, with renamed fields and mixed partition specs. Differential compare to a mature Iceberg reference reader. If file count/row count changes merely because compaction happened, reject the connector.

### 6.6 Codec and dependency rules

- Same DataFusion major, Arrow types and Ballista codec registry order in every binary.
- Plan includes `scan_descriptor_version`, feature flags and checksum; reject unknown version with explicit error.
- An executor never needs unrestricted Polaris administrative credentials.
- `iceberg-rust` core/REST modules must not introduce a second incompatible DataFusion major; extract/adapter strategy must be resolved before M1.
- Committed snapshot must remain pinned through all retry attempts; retries must not transparently switch to newer snapshots.

### 6.7 Connector performance acceptance

- Correctness conformance 100% on required v2 read matrix.
- Parallelism verified using actual unique executor IDs and bytes read per task.
- Pruning verifies fewer scanned files and bytes than an unfiltered reference scan where filter is selective.
- Report planning time, object store requests, manifest parse time, scan bytes/sec, row groups pruned, peak RSS and skew.
- No secret material visible in serialized plan/log captures.

---

## 7. Distributed writer, transaction protocol and DML

### 7.1 Write types

| Operation | Initial strategy | Notes |
|---|---|---|
| `INSERT VALUES` | Single/coordinated append | Still needs durable commit coordination |
| `INSERT ... SELECT` | Distributed append writers | P0 after distributed read |
| `INSERT OVERWRITE` | Atomic replace appropriate file set/partitions | Verify concurrent conflict checks |
| `UPDATE` | Copy-on-write rewrite of affected data files | Optimize later; row-level indexes not implicit |
| `DELETE` | Copy-on-write initially, future delete files | Never physically delete current files before commit |
| `MERGE INTO` | Join matching + affected-file rewrite + atomic commit | Preserve duplicate-match / null-key semantics |
| `TRUNCATE` | New empty table snapshot/replace | Old snapshots retained per policy |
| `DROP TABLE` | Catalog unregister with explicit purge/soft-drop policy | Never blindly delete shared object files |

### 7.2 Write state machine

```mermaid
stateDiagram-v2
  [*] --> NEW
  NEW --> VALIDATED
  VALIDATED --> PLANNED
  PLANNED --> WRITING
  WRITING --> PREPARED
  WRITING --> ABORTING: task terminal failure
  PREPARED --> COMMITTING
  COMMITTING --> COMMITTED: confirmed success
  COMMITTING --> RECONCILING: response lost/unknown
  COMMITTING --> CONFLICTED: known optimistic conflict
  CONFLICTED --> PLANNED: safe rebase/retry
  CONFLICTED --> ABORTING: exhausted/unsafe
  RECONCILING --> COMMITTED: snapshot proves commit
  RECONCILING --> PLANNED: proven not committed & safe retry
  RECONCILING --> MANUAL_REVIEW: cannot determine outcome
  ABORTING --> ABORTED
  COMMITTED --> [*]
  ABORTED --> [*]
```

### 7.3 End-to-end distributed INSERT sequence

```mermaid
sequenceDiagram
  participant U as Client
  participant N as Nova Write Coordinator
  participant D as PostgreSQL
  participant B as Ballista
  participant W as Executor Writers
  participant S as S3 Store
  participant P as Polaris
  U->>N: INSERT INTO tgt SELECT ... + idempotency key
  N->>D: Insert durable write intent, base snapshot, fingerprint
  N->>B: Run source SELECT/transform and writer plan
  B->>W: Distribute writer tasks/attempt IDs
  W->>S: Write immutable Parquet to unique attempt paths
  W-->>N: DataFile metadata + checksum + task attempt result
  N->>D: Mark PREPARED with manifest/file set
  N->>P: Commit Iceberg updates + validation requirements
  alt Confirmed commit
    P-->>N: New metadata pointer / snapshot
    N->>D: Mark COMMITTED with verified snapshot
  else Confirmed conflict
    P-->>N: Conflict
    N->>N: Validate rebase eligibility; abort/replan safely
  else Response lost
    N->>D: Mark RECONCILING
    N->>P: Reload catalog + inspect committed operation marker
    N->>N: Resolve COMMITTED or retry only if proven safe
  end
  N-->>U: Final deterministic state and query ID
```

### 7.4 Durable write intent fields

`transaction_id`, `table_uuid`, `request_idempotency_key`, `sql_fingerprint`, `input_snapshot_ids`, `expected_metadata_location`, `operation_type`, `isolation_level`, `plan_version`, `attempt_number`, `fencing_token`, `writer_file_inventory`, `commit_operation_marker`, `current_state`, `last_error`, `created_at`, `updated_at`, `terminal_at`, `reconciled_at`.

### 7.5 Exactly-once publication invariants

1. Every physical writer task has deterministic identity `(transaction_id, stage_id, partition_id, task_attempt_id)`.
2. Writers produce **immutable uniquely named files**; duplicate attempts must not both be included in the final published file list.
3. Only the coordinator publishes one logical Iceberg snapshot update per statement.
4. No file is visible as part of a managed table until the catalog commit succeeds.
5. On unknown commit outcome, re-read catalog and trace operation marker; do not re-run input transformations blindly.
6. If a commit result remains unknowable, quarantine the transaction for reconciliation/manual decision. Never claim success.
7. Logical effect of retries is applied at most once; garbage-collect uncommitted attempt files only after grace, reference check and active transaction exclusions.
8. External side effects cannot be declared transactional merely because the Iceberg commit is atomic.

### 7.6 Optimistic concurrency and conflict cases

| Concurrent writers | Conflict behavior | Nova action |
|---|---|---|
| Two independent append writers | Iceberg may allow safe rebase depending on requirements | Refresh metadata and retry in bounded manner |
| UPDATE vs overlapping UPDATE | Potential conflict/lost update | Validate touched files/predicate; reject/retry replan |
| DELETE vs compaction | Concurrent rewrite conflict | Recheck file set, replan from newer snapshot if safe |
| Schema ALTER vs INSERT | Schema mismatch | Fail or recompile/revalidate against new schema |
| Snapshot expiry vs active write | Missing referenced baseline | Prevent with shared retention/lease/protection; retry only if safe |
| Client cancel during COMMITTING | Outcome ambiguous | Continue reconciliation; cancellation cannot erase a successful commit |

### 7.7 Transaction scope limitations

V2 baseline rejects explicit `BEGIN/COMMIT/ROLLBACK` until session transaction semantics are implemented; see Transaction Protocol. Initial single-table commit is **not** a general PostgreSQL-like multi-table transaction. Iceberg atomic table commit is different from atomicity across two tables, Kafka and PostgreSQL. The spec must explicitly define per-statement snapshot isolation and per-table write atomicity. Any future multi-table transaction requires a separately designed protocol with participants, recovery/fencing and interoperability analysis.

### 7.8 DML correctness gates

- `UPDATE/DELETE/MERGE`: row match semantics, duplicate source keys, null values, decimal, timestamp, partition movement and schema evolution.
- Retry during `WRITING`, `PREPARED`, `COMMITTING`, and response-loss paths.
- Verify no partial visibility, duplication, missed rows or orphan deletion races.
- Measure write amplification (`physical bytes rewritten / logical bytes modified`), commit conflict percentage, lock/lease time, and compaction overhead.
- Do not claim StarRocks primary-key table performance parity without tests.

---
## 8. Nova Table Maintenance Engine: detailed design

### 8.1 Responsibilities and design constraints

Nova Maintenance Engine is a **first-class plane**. It owns health measurement, policy resolution, prioritization, scheduling, lease coordination, compaction/rewrite jobs, metadata rewrite, snapshot expiration, orphan/garbage collection, delete-file maintenance, clustering, statistics, data TTL, observability and safety interlocks. These are not default Ballista features.

**Prime invariant:** optimization may be delayed; data loss/corruption is unacceptable. A maintenance job must be re-entrant or idempotently recoverable, have audited inputs/outputs, and honor active protected references.

### 8.2 Service architecture

```mermaid
flowchart TB
  HR["Table Health Collector"]
  POL["Effective Policy Resolver: Polaris + Nova safety"]
  PL["Maintenance Planner / Recommendation Engine"]
  SCH["Durable Maintenance Scheduler + Fenced Leases"]
  W["Maintenance Compute Workers"]
  GC["GC Mark-Sweep Workers"]
  BAL["Ballista + DataFusion"]
  CAT["Polaris Iceberg Catalog"]
  PG[("Nova PostgreSQL")]
  OBJ[("Object Storage")]
  HR --> PL
  POL --> PL
  PL --> SCH --> PG
  SCH --> W --> BAL --> OBJ
  SCH --> GC --> OBJ
  W --> CAT
  GC --> CAT
  HR --> CAT
```

Polaris 1.9 supports policy definitions `system.data-compaction`, `system.metadata-compaction`, `system.orphan-file-removal`, `system.snapshot-expiry` with catalog/namespace/table inheritance. **Polaris resolves policy; it does not execute maintenance.** Source: https://polaris.apache.org/releases/1.9.0/policy/ .

### 8.3 Job types and gating

| Maintenance job | Trigger / measured condition | Engine path | Commit/safety contract | Priority |
|---|---|---|---|---|
| `COMPACT_DATA` | small-file count/bytes, scan overhead | Ballista distributed rewrite | atomic Iceberg `rewriteFiles` equivalent; source snapshot pinned | P0 |
| `EXPIRE_SNAPSHOTS` | past history/refs retention and min snapshot count | Rust metadata action | do not expire protected refs/pins/stream history | P0 |
| `CLEAN_ORPHANS` | orphan inventory + safe grace period | Rust GC worker | validated mark/sweep, double check, audited deletes | P0 |
| `CLEAN_OLD_METADATA` | old metadata log and unreachable metadata files | Rust/iceberg APIs | never remove currently referenced metadata | P0 |
| `REWRITE_MANIFESTS` | manifest count/planning latency | Iceberg metadata action | atomic metadata commit | P1 |
| `COMPACT_DELETES` | delete-file counts and read cost | distributed rewrite | correct row-level deletion and sequence semantics | P1 |
| `CLEAN_DANGLING_DELETES` | stale delete references | Iceberg metadata action | no valid row removed/restored | P1 |
| `CLUSTER_SORT` | frequently filtered columns, poor pruning | Ballista distributed sort/rewrite | logically equivalent row set | P1 |
| `ANALYZE_TABLE` | stale stats / notable layout change | DataFusion/stat collector | catalog/stat version bound | P1 |
| `APPLY_DATA_TTL` | user-defined row age predicate | DML rewrite | business DELETE, separate from snapshot expiry | P1 |
| `ARCHIVE_TIER` | cold data access policy | storage-specific job | restore and query semantics must be explicit | P2 |
| `AUTO_PARTITION_ADVICE` | query/size patterns | analytics control plane | recommendation first; no silent destructive evolve | P2 |

### 8.4 Health metrics and collection strategy

`total_active_data_files`, `total_active_bytes`, `file_size_p10/p50/p90`, `small_file_ratio`, `files_per_partition_distribution`, `manifest_count`, `manifest_bytes`, `manifest_planning_ms`, `snapshots_per_day`, `oldest_reachable_snapshot_age`, `delete_files_count`, `delete_file_bytes`, `delete_to_data_bytes_ratio`, `row_group_prune_ratio`, `scan_skew_ratio`, `query_scan_p95_ms`, `object_store_requests_per_gib`, `estimated_orphan_bytes`, `active_reader_pin_count`, `oldest_stream_cursor_age`, `compaction_write_amplification`, `maintenance_errors`.

Health collection should exploit metadata/snapshot manifests first, use bounded sampled file inspection only when needed, and never run full table scans unannounced. Each metric records collection timestamp, source snapshot ID, confidence/estimated flag and collection cost.

### 8.5 Maintenance policy examples (Nova-owned configuration, NOT native Ballista syntax)

```yaml
table: production.sales.orders
maintenance:
  enabled: true
  policy_source: polaris-effective
  mode: automatic
  compaction:
    strategy: binpack
    target_file_size_mb: 512
    compact_below_mb: 64
    min_small_files: 50
    max_jobs_per_table: 2
    cooldown_minutes: 60
  snapshot_expiry:
    history_retention_days: 30
    min_snapshots_to_keep: 100
    protect_active_queries: true
    protect_streams: true
    protect_named_refs: true
  orphan_gc:
    grace_period_days: 7
    dry_run_first: true
    require_second_reference_scan: true
    max_deletion_bytes_per_run: 107374182400
    suspicious_delete_ratio_abort: 0.25
  manifest:
    auto_rewrite: true
  statistics:
    refresh_on_significant_change: true
  resources:
    compute_pool: maintenance
    priority: low
    max_runtime_minutes: 120
  safety:
    require_fenced_lease: true
    stop_on_catalog_inconsistency: true
    audit_all_physical_deletes: true
```

All numbers above are **starting policy proposals**, not universal defaults. Real targets depend on table size, ingestion cadence, partitions, object-store request costs and benchmark findings.

### 8.6 Data-file compaction algorithm (deep dive)

**Preconditions:** current table metadata valid, policy permits job, sufficient maintenance pool capacity, no incompatible table operation lease, source snapshot can be protected.

**Detailed algorithm:**

1. Health collector identifies partitions/file groups with small files, skew or high metadata cost.
2. Planner loads effective Polaris policy and stricter Nova safety constraints, computes expected input bytes, output files, cost and potential pruning benefit.
3. Create durable `maintenance_run` with `job_id`, table UUID, input snapshot ID, file group hashes, policy version and fencing token; deduplicate same table+file group+snapshot.
4. Protect starting snapshot/reference and obtain per-table/file-group lease; lease controls competing maintenance, not blocking all SELECTs.
5. Enumerate live data files and required deletes from source snapshot. Group by compatible partition spec/partition values and sort order; never mix rows with incompatible transforms silently.
6. Generate distributed rewrite task plan. Ballista executors read old files, apply correct row-level deletes, optionally sort/cluster, produce new Parquet files sized toward target.
7. Use immutable unique object paths keyed by run and task attempt. Store file checksums, row count, bytes and all Iceberg `DataFile` metadata.
8. Validate logical equivalence: expected live input row count = new live output count where comparison is defined; compare canonical row hashes/checksum sampling for difficult nested types; validate partition/field IDs.
9. Mark new output set prepared. Compute Iceberg file replacement update against the snapshot. Use optimistic commit and explicit validation that the source files still qualify to be replaced.
10. If conflict, re-read latest metadata and determine whether a safe rebase/re-plan is possible; **never** blindly commit replacing already changed files.
11. On successful commit, record new snapshot and stats; release leases/pins only after audit state is durably recorded.
12. Old physical files remain available while any valid snapshot or protected reader can still reference them. Expiry/GC later makes them eligible for deletion.
13. On timeout, enter `RECONCILING`; determine commit outcome before replaying. Failed output files enter safe orphan queue.
14. Emit metrics: input files, output files, input/output bytes, elapsed, CPU-seconds, memory, commit time, conflicts, query latency before/after.

**Correctness invariant:** `SELECT` against pre-compaction snapshot and new snapshot returns identical logical rows (absent concurrent business writes), including deletes, nulls and schema-evolved fields. If concurrent writes occur, use source+delta reconciliation test rather than comparing naïve total counts.

### 8.7 Snapshot expiration and references

**Snapshot expiry is not business-data TTL.** It removes historical snapshot reachability (and eventually unused physical objects) while preserving the current table's logical content.

**Algorithm:**

1. Load current metadata, snapshot graph, named branches/tags and effective policy.
2. Build protected set from current head, retained recent snapshots, min snapshot count, configured refs/tags, active Nova reader pins, maintenance writers, write transaction baselines, and stream retention needs.
3. Confirm external engine/GC coordination policy; if external actors can expire protected refs independently, downgrade to `SAFE_HOLD` until common enforcement exists.
4. Select expiration candidates respecting minimum retention and reference ancestry semantics.
5. Dry-run candidate set; estimate removed metadata and potentially freeable files; policy must block unexpected large percentage or protected overlap.
6. Acquire exclusive expiry admission through the V2 Storage Safety gate, serializing snapshot pin acquisition and actual catalog mutation; reload metadata. A PG lease alone does not fence remote commits.
7. Commit Iceberg metadata update removing only allowed snapshot references; handle conflict and unknown outcome.
8. Recompute reachability against the successfully committed metadata **before any physical deletion**.
9. Emit candidates for reference-safe GC, not unconditional `DeleteObject` calls.
10. Log snapshot IDs and freed-byte estimates; notify when named time-travel refs or consumer SLA approach expiry.

`iceberg-rust` v0.10.0 added `ExpireSnapshotsAction`, but its presence does not establish automatic safe physical cleanup for every case. Source: https://github.com/apache/iceberg-rust/blob/main/CHANGELOG.md and https://iceberg.apache.org/docs/latest/maintenance/ .

### 8.8 Orphan cleanup: safe mark / sweep and race prevention

**Typical sources of orphans:** failed distributed writers, aborted compaction, lost response before commit, incomplete metadata writes, test data and manual external puts.

**Never:** delete any file solely because it is unreferenced by **current** snapshot or because it is older than N hours.

**Algorithm:**

1. Produce object inventory by bounded prefix listing; normalize paths exactly as catalog/FileIO expects, including URI encoding/authority rules.
2. Produce reference graph from *all retained valid snapshots/refs* plus relevant metadata/manifests and tracked in-flight write sets.
3. Compute `candidate = inventory - protected_reference_graph - live_write_inventory - known_external_owner_set`.
4. Apply grace period `>= maximum expected write/job outage + listing visibility/race margin`; proposal default 7 days pending site SLO and duration statistics. Iceberg docs warn about too-short retention; its example default is 3 days.
5. Mark candidates `PENDING_DELETE`, snapshot job and inventory generation, and run policy thresholds (`max_bytes`, `max_percent`, `table_allowlist`).
6. Require dry-run/approval for first activation and anomalous candidate volumes. Quarantine *administrative state*, not necessarily physical file relocation.
7. Before deletion, apply V2 Storage Safety final deletion reservation and commit-time guard. Reload live metadata/intents, validate exact object identity and all references. Revalidation alone is insufficient; hold exclusive mutation admission or prove future references to reserved objects are prevented.
8. Delete in bounded batches with per-object idempotent logging, retries for transient failures, and special handling for ambiguous SDK responses.
9. Never attempt to delete objects outside approved table roots or in shared-data roots without proof of exclusive ownership and reachability.
10. Persist counts, bytes, deletion proof, error details and audit; expose restore/escalation workflows where object versioning is enabled.

**GC rejection criteria:** unknown catalog state, active writer manifest not queryable, broken reference graph, inaccessible storage listing, path canonicalization mismatch, unexpected deletion volume, external writer not covered by protection protocol.

### 8.9 Metadata/manifests maintenance

- `REWRITE_MANIFESTS`: evaluate manifest skew, manifest size, partition stats and scan planning time; rewrite metadata atomically without changing live rows.
- `CLEAN_OLD_METADATA`: validate Iceberg metadata-log ancestry, referenced metadata files and metadata retention properties; do not drop metadata that current snapshot or retained refs need.
- `COMPACT_DELETES`: for Iceberg v2 position/equality deletes and future v3 DVs, enforce version-specific semantics; measure read amplification.
- `CLEAN_DANGLING_DELETES`: only after deterministic proof that a delete no longer applies.
- `ANALYZE_TABLE`: collect available NDV, min/max, null counts, row count; write consistent versioned stats and ensure optimizer honors staleness.

### 8.10 Row TTL, cold archive, DROP and recovery

| Mechanism | Logical effect | Storage consequence |
|---|---|---|
| `DELETE WHERE created_at < cutoff` | Removes historical business rows from current snapshot | Data rewrite/delete files and later GC |
| `EXPIRE SNAPSHOTS` | Removes old time-travel states | Unneeded files become GC candidates |
| `REMOVE ORPHANS` | No valid logical row changes | Deletes only files proven unreferenced |
| `DROP TABLE` | Removes catalog registration | Physical purge only if explicit and safe |
| `ARCHIVE` | May preserve logical data but alter access latency | Cold tier restore must be documented |

TTL execution is normal DML that must commit atomically and respect ongoing streams/change events. If data must be legally purged, snapshot expiry, backup/object versions and retention policies must be reconciled with the legal policy; simply deleting current rows is not full physical erasure.

### 8.11 Maintenance concurrency matrix

| Concurrent pair | Safe policy |
|---|---|
| SELECT and compaction | Allowed with pinned snapshot and delayed old-file deletion |
| SELECT and snapshot expiry | Allowed only when active reader's required snapshot/files remain protected |
| APPEND and compaction | Optimistic validation / rebase if safe |
| UPDATE/DELETE and compaction | Detect overlapping rewritten file sets, serialize or conflict/retry |
| Compaction and snapshot expiry | Protect source snapshot until commit/reconcile completes |
| GC and any writer | Do not delete referenced or in-flight files; grace + revalidate |
| Stream cursor and expiry | Retain needed changelog/snapshot history or block expiry / mark stream STALE before guarantee breach |
| External engine and Nova GC | Require shared retention/owner protocol; else disabled by default |
| Two maintenance controllers | Fenced lease and unique job deduplication |

### 8.12 Maintenance lifecycle state machine

`DISCOVERED -> ELIGIBLE -> PLANNED -> LEASED -> RUNNING -> VALIDATING -> COMMITTING -> RECONCILING? -> SUCCEEDED`; alternate states `SKIPPED`, `CONFLICTED`, `RETRYING`, `FAILED`, `CANCELLED`, `SAFE_HOLD`. Jobs are never retried after uncertain commit without reconciliation. Retry has backoff, jitter, max attempts and circuit breaker.

### 8.13 Mandatory maintenance invariants

- Compaction has **zero logical data loss and zero extra logical rows**.
- Expired snapshots are never readable after expiry; retained snapshots must remain readable.
- Current data is not deleted by snapshot expiry.
- No file visible in any valid retained snapshot is physically removed.
- No in-flight writer file is incorrectly classified as orphan.
- Maintenance restart/retry never publishes the same rewrite twice logically.
- Query P95 degradation due to background maintenance stays within the configured maintenance interference budget.

---
## 9. Native database features: Stream, Task, Dynamic Table, Materialized Table

### 9.1 Core principle

The SQL dialect can define new verbs easily, but a feature is **not complete** until its storage semantics, concurrency, recovery, audit, permissions and tests are implemented. Ballista does not automatically become a continuous streaming engine or task scheduler.

### 9.2 Nova Stream models

**`APPEND_ONLY`:** Consume new logically appended records through incremental snapshot analysis or a durable append-event log. Incremental read code must distinguish true append commits from compaction/rewrite commits so that rewritten data is not re-emitted as new business rows.

**`CHANGE_TRACKING`:** Consume INSERT/UPDATE/DELETE events with defined before/after image policy and event ordering. The Iceberg snapshot diff alone does **not** guarantee complete CDC for every writer/update mode. Require a durable Nova write changelog, an authoritative upstream CDC source, or a validated change generator. External writers without compatible change events cause a capability error or reduced guarantee, not a fabricated CDC stream.

### 9.3 Proposed stream schemas

`nova_streams`: `stream_id`, `source_table_uuid`, `mode`, `source_kind`, `retention_policy_id`, `schema_version`, `state`, `created_by`, `created_at`.

`nova_stream_consumer_cursors`: `(stream_id, consumer_id)` unique (V2 STANDARD_STREAM uses only reserved consumer `DEFAULT`; explicit CONSUMER_GROUP_STREAM is gated; see companion Change Tracking spec), `source_epoch`, `snapshot_sequence`, `event_position`, `offset_version`, `committed_at`, `lease_owner`, `lease_fence`, `lease_expires_at`.

`nova_stream_batches`: `batch_id`, `stream_id`, `consumer_id`, `start_cursor`, `end_cursor`, `source_snapshot`, `sink_transaction_id`, `state`, `attempt_no`, `created_at`, `committed_at`.

Cursor must not be a wall-clock timestamp alone. It needs a stable ordering protocol defined by the source and a durable epoch/fencing mechanism. Iceberg snapshots may be part of the cursor, but row-level CDC also requires event sequence or changelog position.

### 9.4 Stream consumption protocol

```mermaid
sequenceDiagram
  participant TS as Nova Task Scheduler
  participant SC as Stream Coordinator
  participant PG as PostgreSQL
  participant Q as Query Coordinator
  participant TX as Iceberg Commit Coordinator
  TS->>SC: Check stream readable and has data
  SC->>PG: Read cursor + obtain fenced lease
  SC-->>TS: Batch descriptor [start,end), snapshot ref
  TS->>Q: Execute SQL bound to exactly this batch
  Q->>TX: Publish sink output with batch operation marker
  alt Sink commit confirmed
    TX-->>SC: Verified committed batch ID
    SC->>PG: CAS advance cursor and mark batch complete
  else Unknown commit
    TX-->>SC: Unknown outcome
    SC->>TX: Reconcile using commit marker/snapshot
    SC->>PG: Advance only if sink effect committed exactly once
  end
```

**Important atomicity boundary:** PostgreSQL offset advancement and Iceberg sink commit do not share one ACID transaction. Therefore end-to-end "exactly once" requires fencing, deterministic batch IDs, sink idempotency/operation markers and durable reconciliation; if the sink cannot provide these, Nova must advertise at-least-once and guide the user to idempotent MERGE/UPSERT semantics.

### 9.5 Stream states

`CREATING -> ACTIVE -> PAUSED -> ACTIVE`; error paths `LAGGING`, `STALE` (required source history expired), `BROKEN_SOURCE`, `REBUILD_REQUIRED`, `DROPPED`. Querying a stale stream returns a structured error, never skips missing events. Lag metric is source-specific: snapshot distance, event count and/or duration where meaningful.

### 9.6 Task: schedule AND stream-ready contract

Task triggers are conjunctions, not independent OR triggers: `eligible_to_run = schedule_ready && all_required_streams_have_data && dependency_conditions && quota_allows`.

**No stream changes at schedule trigger => SKIPPED with reason `EMPTY_STREAM`, not an empty compute job.** Task uses a durable run ID and fenced lease. Task cannot advance stream offsets until output commits are reconciled.

```mermaid
flowchart TD
  A["Schedule fires"] --> B{"Dependencies ready?"}
  B -- No --> S["SKIPPED/DEFERRED"]
  B -- Yes --> C{"Required stream data ready?"}
  C -- No --> S
  C -- Yes --> D["Lease task run + capture stream ranges"]
  D --> E["Submit Ballista query"]
  E --> F{"Sink effect committed?"}
  F -- Unknown --> G["RECONCILE, do not advance cursor"]
  F -- Failed --> H["RETRY / FAILED according to policy"]
  F -- Yes --> I["CAS advance cursors"]
  I --> J["SUCCEEDED"]
```

Task definition includes `schedule`, `timezone`, `when_predicate`, `source_streams`, `dependencies`, `execution_pool`, `retry/backoff`, `timeout`, `max_parallel_runs`, `catchup_policy`, `permission_mode`, `owner`, `enabled`. Scheduler uses durable monotonic run identifiers, not process-local timers as sole state.

### 9.7 Task permissions and run identity

Choose explicit policy: *execute as owner* (with validated current grants), *execute as service role*, or *invoker* when manually submitted. Never allow a stale saved SQL definition to execute with unrestricted admin credentials. Recheck current grants at run time; audit both defining and executing principals. If ownership is revoked or required table is dropped, job enters `BLOCKED` rather than running with unexpected privileges.

### 9.8 Dynamic Tables

Proposed SQL:

```sql
CREATE DYNAMIC TABLE production.sales.revenue_daily
TARGET_LAG = '5 MINUTES'
AS SELECT DATE_TRUNC('day', order_ts) day, region, SUM(amount) revenue
FROM production.sales.orders
GROUP BY 1, 2;
```

**Lifecycle:** validate definition, dependency DAG and determinism -> create managed Iceberg target -> persist refresh policy -> calculate source snapshot/version watermark -> choose refresh mode -> execute through Ballista -> publish target snapshot -> atomically record/reconcile refresh status -> monitor lag.

**Phase 1 full refresh:** compute result in new files and atomically replace target snapshot. The old target remains readable until publication. Maintain source snapshot vector in refresh metadata.

**Phase 2 incremental:** only for proven operator classes, e.g., append-only projection/filter and selected associative aggregates. For joins, deletes, non-deterministic expressions and complex windows use full refresh or reject incremental with explicit reason. Incremental correctness requires source CDC and state maintenance; never merely query "latest changed files" and assume arbitrary SQL incrementalization.

`TARGET_LAG` is a *freshness objective*, not exactly the scheduling interval. Track `source_change_time`, `refresh_start/end`, `visible_target_snapshot`, `effective_lag_seconds`, `sla_breach_count`, `refresh_reason`.

### 9.9 Materialized Tables / query acceleration

Support explicit materialization definitions and refresh policies, separate from the dynamic table abstraction where appropriate. Future query rewrite to cached materialized views must prove semantic equivalence, freshness and security scope. Do not reuse stale materialized results for a stricter current-data query without user consent.

### 9.10 Integration with Nova Studio / Dataviz / Notebook

- SQL editor: show query ID, plan, stages, scan bytes, result, errors, session history, cancellation.
- Dataviz: chart/dataset queries use Nova SQL API, session-scoped filters, cross-filtering, drill-down, calculated metrics and time intelligence; do not create a second SQL compiler in frontend.
- Artifact previews: use same metric definitions/query endpoints; exported HTML report is a static snapshot unless an explicit live binding is supported.
- Notebook: isolated Python runtime uses secure Nova SQL/Flight client; Arrow dataframes optional. Do not give notebooks direct scheduler admin endpoints.
- AI agent: SQL capabilities are machine-readable; reject unsupported artifacts/actions gracefully and deterministically.

---

## 10. Security, authorization, tenancy and sandboxing

### 10.1 Security objectives

- Deny by default across SQL, catalog, task execution, object storage and internal control plane.
- No cross-tenant data leakage through plan cache, result cache, query history, statistics or object keys.
- Every mutation, GC deletion and privileged administrative operation is auditable.
- No worker receives database-wide permanent storage credentials by default.
- Query/plugin/UDF failures are isolated within a tenant's allowed quota.

### 10.2 Threat model table

| Threat | Attack surface | Mitigation | Required tests |
|---|---|---|---|
| SQL injection | API, AI generation, report parameters | Typed bind parameters, prepared query semantics, AST validators | Malicious parameter corpus |
| Unauthorized table/column | Compiler/REST/catalog | RBAC + CLS + catalog scoped grants | Privilege matrix |
| RLS bypass | UDF, direct file scan, metadata table, physical plan | Enforced policy + storage IAM, deny direct path access | Cross-tenant adversarial suite |
| Forged Flight ticket / SSRF | Ballista Flight SQL proxy | Isolated ports, ticket binding/validation at Nova gateway | Forged endpoint attempt |
| Scheduler gRPC abuse | Internal network | Private-only, service identity/mTLS, network policy | Unauthenticated gRPC denied |
| Credential leak | Serialized plans, logs, exceptions | Credential reference, short-lived grants, log redaction | Binary plan/log scan |
| UDF arbitrary code | Native extensions/notebook | Sandbox by policy (WASM/Python isolated), deny untrusted native plugin | Escape/limit tests |
| Resource exhaustion | Huge joins/sorts, malicious SQL | Query deadlines, bounded pools, spill quotas, admission | Concurrency/OOM chaos |
| Object GC abuse | Maintenance API | Fenced admin, dry-run, threshold, audit, scoped paths | GC outside root denied |
| Session hijack | Result/cancel endpoints | Auth on every operation, query ownership | Cross-user fetch/cancel denied |
| Dependency supply chain | Rust crates, containers | Pinned SBOM, provenance/signatures, CVE scans, license allowlist | CI policy gates |

### 10.3 IAM and governance

Suggested hierarchy: organization -> project -> catalog -> schema/namespace -> table -> column, plus service roles for maintenance and scheduled tasks. Users can have multiple roles; effective permissions derive from server-side roles, not trusting arbitrary client JWT role claims. Row access policies are applied at semantic planning with preserved security properties; policies must remain consistent across SQL, BI, result export and notebook access.

Polaris catalog-level RBAC is not a complete Nova row-level governance engine. Integrate authorized table/scoped credential access and enforce tenant boundaries in storage. If external engines access Iceberg directly, they must use equivalent policies and credentials; Nova SQL-only RLS does not protect unmediated raw object reads.

### 10.4 Internal protocols

Ballista's Flight SQL frontend has default unauthenticated modes and exposed scheduler port risks; even adding a Flight SQL authenticator does **not** secure all scheduler gRPC APIs. Use private networking, protected gateway and workload-level authentication. Source: https://datafusion.apache.org/ballista/user-guide/flightsql.html .

### 10.5 Runtime sandbox baseline

For user notebooks/UDFs/external code: non-root UID, read-only root filesystem, dropped capabilities, `no-new-privileges`, per-session isolation, no network by default, CPU/memory/disk/time limits, pinned dependencies, no host filesystem mounting, allowlisted outbound access if explicitly required, audit of library installs. For trusted Rust UDFs shipped with engine, require code review and binary provenance; do not load untrusted dylibs into shared query process.

### 10.6 Secret and credential lifecycle

Vault/KMS or equivalent credential manager; workload identity where available; bounded TTL and scope; rotate without scheduler restart when possible. Never pass `AWS_SECRET_ACCESS_KEY` in an unencrypted physical plan. Polaris credential vending must be validated against the selected on-prem S3 implementation; AWS STS semantics do not automatically translate to every S3-compatible endpoint.

---

## 11. Compute pools, concurrency, memory, result cache and query admission

### 11.1 Pools

| Pool | Workload | Execution preference | Policy |
|---|---|---|---|
| `interactive` | Nova Studio ad-hoc, Dataviz | staged by default; evaluate pipelined gated | low latency, short timeout, higher priority |
| `batch` | ETL, Tasks, large SQL | staged + AQE | throughput, larger shuffle/spill |
| `maintenance` | compaction, sort, stats | staged + resource cap | lower priority, off-peak preference |
| `notebook` (optional) | session-driven ad-hoc compute | staged or local routing | per-session cap and isolation |

A compute pool is an allocation/isolation unit, not a separate SQL engine. Each pool still runs DataFusion via Ballista.

### 11.2 Admission algorithm

1. Authenticate, parse and classify estimated workload.
2. Determine resource pool based on policy, not solely a user-supplied hint.
3. Estimate scan bytes, shuffle bytes, memory, planning cost, query deadline and tenant quota.
4. If capacity: admit; otherwise enqueue with bounded queue size and deadline.
5. Use weighted fair queuing among tenants/projects; prevent starvation (aging) and separate maintenance from interactive capacity.
6. On admission, allocate `query_attempt_id`, reservation budget and executor scheduling constraints.
7. Update actual resource usage; throttle or cancel runaway query; return structured resource error.
8. On finish/cancel/failure, release reservations and audit actual vs estimated cost.

### 11.3 Memory and spilling

Ballista 55 auto-sizes a bounded executor memory pool to about **70% of detected limit** by default; remaining memory covers Arrow buffers, shuffle writers and native overhead. vcores limit concurrent tasks but not all memory pressure. Shuffle/staged execution needs local spill budget and quotas. Source: https://datafusion.apache.org/ballista/user-guide/tuning-guide.html .

No unbounded memory pool in production. Protect disk from runaway shuffle; measure RSS as well as DataFusion memory reservations because they are different. Create per-query and per-tenant quotas in Nova in addition to executor pool limits.

### 11.4 Cache layers and correctness

| Cache | Key elements | Invalidation/correctness |
|---|---|---|
| Catalog metadata | table UUID + metadata location + policy epoch | Refresh on commit/TTL, version check |
| Manifest/file-list | snapshot ID + filter + field IDs | Immutable snapshot-based; expire safely |
| Parquet block/row group | immutable object key + version/etag + range | Evict on storage version changes or TTL |
| Query result | normalized SQL, parameters, snapshot vector, user scope, policy version, timezone | No cross-role reuse, respect freshness |
| Materialization | semantic definition + lineage + source snapshot vector | Full/incremental refresh protocol |

`SELECT` results must never be served from a stale cache when user requested current snapshot or when privileges changed. Long-running query state and result spool have independent retention from Iceberg data TTL.

---

## 12. Durable metadata, database schemas and state machines

### 12.1 Ownership rule

**Polaris/Iceberg is source of truth for managed table definitions and snapshot references. PostgreSQL is source of truth for Nova jobs, policies, leases, streams, tasks, auth and audit.** A local materialized catalog cache is derived, not authoritative. Use independent schemas/databases and service accounts even if the same physical PostgreSQL cluster hosts both.

### 12.2 Proposed metadata tables

| Table | Core fields/indexes | Invariant |
|---|---|---|
| `nova_sessions` | session UUID, subject, role scope, expiry | no shared anonymous tenant session |
| `nova_queries` | query UUID, owner, SQL hash, status, plan version, deadline | owner controls fetch/cancel |
| `nova_query_attempts` | `(query_id, attempt_no)` unique, Ballista job id, state | attempts never overwrite history |
| `nova_write_intents` | tx UUID, table UUID, base snapshot, idempotency key, state | exactly one authoritative write intent per logical request |
| `nova_write_files` | `(tx_id, task_partition, attempt)` and object URI/checksum | only winning task attempts included in commit |
| `nova_snapshot_pins` | table UUID, snapshot ID, query/run ID, lease_fence, expiration | active read/write protection |
| `nova_maintenance_runs` | run UUID, table UUID, input snapshot, job type, fence, status | dedup and safe retry |
| `nova_gc_candidates` | object key, inventory run, mark time, version/etag, state | only verified candidates eligible |
| `nova_streams` | stream UUID, table UUID/source, mode, status | stream source capability explicit |
| `nova_stream_cursors` | `(stream_id, consumer_id)` unique, cursor version, fencing | monotonic CAS advancement |
| `nova_stream_batches` | batch UUID, start/end offset, sink tx ID | replay-safe output/cursor coupling |
| `nova_tasks` | task UUID, schedule, condition, role, retries | versioned definition |
| `nova_task_runs` | `(task_id, scheduled_for)` unique, status, attempt | no uncontrolled duplicate run admission |
| `nova_dynamic_tables` | object UUID, query plan, refresh mode, target lag | dependency DAG and source snapshot vector |
| `nova_audit_events` | event UUID, actor, action, resource, immutable payload | append-only audit trail |
| `nova_feature_registry` | feature id, version, status, capability rule | no parser-only false advertising |

### 12.3 Representative PostgreSQL DDL (illustrative, migrate with reviewed migrations)

```sql
CREATE TABLE nova_write_intents (
  tx_id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL,
  table_uuid UUID NOT NULL,
  idempotency_key TEXT NOT NULL,
  sql_fingerprint TEXT NOT NULL,
  base_snapshot_id BIGINT,
  operation TEXT NOT NULL,
  state TEXT NOT NULL,
  attempt_no INTEGER NOT NULL DEFAULT 0,
  fencing_token BIGINT NOT NULL DEFAULT 1,
  commit_marker TEXT,
  committed_snapshot_id BIGINT,
  error_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, idempotency_key)
);

CREATE TABLE nova_snapshot_pins (
  pin_id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL,
  table_uuid UUID NOT NULL,
  snapshot_id BIGINT NOT NULL,
  owner_type TEXT NOT NULL,
  owner_id UUID NOT NULL,
  fencing_token BIGINT NOT NULL,
  lease_expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX nova_snapshot_pins_active_idx
  ON nova_snapshot_pins (table_uuid, lease_expires_at, snapshot_id);

CREATE TABLE nova_maintenance_runs (
  run_id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL,
  table_uuid UUID NOT NULL,
  job_type TEXT NOT NULL,
  input_snapshot_id BIGINT,
  file_group_fingerprint TEXT,
  policy_version TEXT NOT NULL,
  state TEXT NOT NULL,
  fencing_token BIGINT NOT NULL,
  attempt_no INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

Production migrations must add CHECK constraints, foreign keys where appropriate, multitenant isolation/RLS at metadata layer, soft-delete/history, dedicated index/selectivity review, backups and versioned migration tests. Do not use application wall-clock timestamps as the sole lease fencing source; use DB monotonic generations/CAS.

### 12.4 Durable coordinator protocol

Nova Query Coordinator must record submission/intent before sending work to Ballista. On restart, scan non-terminal states, check scheduler state when available, reconcile write intents and promote safe read-only attempts to resubmit. Completion recorded in PostgreSQL before API claims durable success. For DML in unknown commit state, answer `202/reconciling` or structured status rather than returning false success/failure.

---
## 13. Failures, HA, resilience, backups and disaster recovery

### 13.1 Failure classes

| Failure | Observable state | Recovery approach | Dangerous shortcut |
|---|---|---|---|
| Executor crash during SELECT | task lost / shuffle unavailable | Ballista staged retry where supported; otherwise safe query resubmit pinned to same snapshots | Claiming all stages always automatically recover |
| Executor OOM | task failure, RSS/cgroup kill | reduce vcores/partition size, bounded memory, spill and retry limits | Unbounded pool or infinite retry |
| Scheduler restart | active Ballista job state not restored | Nova durable query coordinator detects LOST, reconciles writes and resubmits safe reads | Assuming History Server is active HA state |
| Gateway restart | client connection lost | resume query status via durable ID, authorized result spool where available | Re-execute DML on reconnect |
| Object-store timeout | task read/write failure | retry idempotent object operations with limits | Assume missing result == write failed |
| Polaris commit conflict | optimistic conflict response | re-read metadata, revalidate touched set, bounded retry | Publish stale snapshot blindly |
| Polaris commit response lost | `UNKNOWN_COMMIT` | operation marker/snapshot reconciliation | Execute the same INSERT again immediately |
| PostgreSQL failover | metadata temporarily inaccessible | stop new side effects until durable state available; transactional reconnection | Accept mutations without state |
| Stream source history expired | `STALE` | stop task, alert and controlled rebuild/reseed | Advance cursor past missing events silently |
| GC worker restart | job partially completed | idempotent per-object journal and revalidation | Re-list and delete immediately without inventory proof |
| Catalog table deleted externally | missing object | invalidate cache, mark dependent tasks/dynamic tables BLOCKED | Run against a different table with same name |
| Disk full on executor | shuffle/spill failures | quota/monitor, cleanup, controlled retry | Spill forever or use host root filesystem |

Ballista event logs provide history but do **not** restore active scheduler jobs on restart. Source: https://datafusion.apache.org/ballista/user-guide/history-server.html .

### 13.2 High availability model

- Gateway and stateless control APIs: replicas behind LB, stateless auth; durable session/query metadata outside process.
- PostgreSQL: HA primary/replica with backup + WAL/PITR; test failover and restoration.
- Polaris: replicas behind private LB, backed by durable DB; verify credential policy and catalog commit behavior under failover.
- Ballista scheduler: begin with a single active scheduler per pool; use Nova durable query coordinator for failover/recovery. Active-active scheduler requires proven shared durable state, leader fencing, task ownership and shuffle availability: **future work**.
- Executors: horizontally scalable workers with workload identity, immutable image and local scratch.
- Object storage: redundancy/replication/erasure coding as provided by selected product; test silent corruption, network partitions and durability.

### 13.3 Backup/DR inventory

| Component | Backup strategy | Restore validation |
|---|---|---|
| Nova PostgreSQL | periodic base + WAL/PITR; encrypt offsite | restore schema, cursor, jobs, write intents |
| Polaris database | consistent snapshot/backup, config/credentials policies | restore table refs without split-brain |
| Object storage | redundant/replicated immutable data and metadata objects | restore a retained snapshot and run query |
| Secrets/KMS | secure backed-up secrets/keys with rotation | can decrypt and query post-restore |
| Scheduler event logs | rotate/store for audit; not active recovery | query history recoverable |
| Engine builds/config | Git/OCI digest, signed SBOM, pinned manifests | recreate exact compatible cluster |

**Recovery consistency:** Restoring PostgreSQL/Polaris and S3 independently to different points in time may make references inconsistent. DR runbooks must coordinate checkpoints or reconcile table metadata pointer with object availability. Define RPO/RTO per environment (see Section 15); values are policy targets, not vendor guarantees.

### 13.4 Chaos campaign

Inject process kill, OOM, scheduler crash, database failover, 5xx object storage responses, dropped commit responses, network partition, stale catalog cache, delayed list operation, corrupt Parquet file, invalid manifest, expired stream history and timed-out task leases. Every scenario must result in (a) correct data, (b) clear state/error, and (c) an auditable recovery path.

---

## 14. Telemetry, query profile, table health and audit

### 14.1 Required correlation IDs

`trace_id`, `tenant_id`, `project_id`, `session_id`, `query_id`, `query_attempt_id`, `ballista_job_id`, `stage_id`, `task_id`, `executor_id`, `table_uuid`, `snapshot_id`, `transaction_id`, `maintenance_run_id`, `stream_batch_id` where relevant.

### 14.2 Query inspector surfaces

UI must show original/normalized SQL (masked where necessary), effective role, query status, planning duration, queue duration, distributed DAG, executor distribution, input/output rows, scan bytes, shuffle bytes, spill bytes, CPU seconds, peak RSS, object-store requests, error/trace, result size and cache hit/miss.

### 14.3 Metrics catalogue

| Domain | Metrics | Dimensions |
|---|---|---|
| Gateway | `nova_sql_requests_total`, `nova_sql_errors_total`, `nova_query_ttfr_seconds`, `nova_query_ttlb_seconds` | route, tenant, query type, error code |
| Admission | `nova_queue_wait_seconds`, `nova_pool_running_queries`, `nova_pool_rejections_total` | compute pool, workload class |
| Planner | `nova_parse_seconds`, `nova_plan_seconds`, `nova_manifest_prune_seconds`, `nova_plan_cache_hits_total` | table, dialect version |
| Ballista | stage duration, task retries, executor heartbeat, input/output rows, shuffle bytes | job, stage, executor |
| DataFusion | operator compute time, batch counts, memory reservations, spill bytes | operator, attempt |
| Iceberg | files scanned/skipped, deletes applied, snapshot resolving time | table UUID, snapshot ID |
| Transactions | commit time, conflict count, UNKNOWN_COMMIT count, reconciliation age | operation type/table |
| Streams | cursor lag, oldest event, stale streams, batches retried | stream/consumer |
| Dynamic Tables | freshness lag, refresh duration, failed refresh | target table |
| Maintenance | input/output files, bytes rewritten, candidate/deleted orphan bytes, expiry blocked count | table, job type |
| Storage | object request count, throughput, errors, read latency | bucket/operation class |
| Security | denied request count, privileged action count, suspicious direct calls | role, resource type |

Metrics should be aggregated/cardinality-bounded; avoid raw query text and user identifiers in high-cardinality Prometheus labels. Use logs/traces for per-query detail. Event logs may require explicit retention/rotation.

### 14.4 Alert examples

- `UNKNOWN_COMMIT > 0 older than reconciliation target`
- `stream_lag approaching retention headroom`
- `object_gc_deleted_bytes exceed planned threshold` (emergency stop)
- `snapshot_pin stale / lease heartbeat absent`
- `query p95 > budget for 15 minutes with sufficient sample size`
- `executor OOM or disk usage > 80%`
- `maintenance compaction repeated conflicts`
- `Polaris/PostgreSQL unavailable`
- `RLS deny bypass test unexpected allow`

### 14.5 Audit schema

Record actor, acting service, tenant, resource, action, before/after version refs, idempotency key, reason, approval, policy version, object deletion manifest and trace correlation. Audit remains append-only by service policy; restrict query/DDL text if it contains secrets.

---

## 15. Deployment, operations, scaling, sizing and configuration

### 15.1 Local PoC topology

One Linux Docker host, with separate containers/processes for: `nova-gateway`, `nova-control-plane`, `nova-query-coordinator`, `ballista-scheduler`, `ballista-executor-1`, `ballista-executor-2`, `ballista-executor-3`, `polaris`, `postgresql`, `s3-compatible-object-store`, optional `otel-collector`/Prometheus/Grafana. This is one physical host but demonstrates separate logical workers. Add a second Linux host before claiming cross-machine distribution.

### 15.2 Production topology

```mermaid
flowchart TB
  ING["Ingress: Auth + TLS + rate limit"]
  GW["Nova Gateway replicas"]
  CP["Nova Control Plane + Durable Coordinator replicas"]
  IP["Interactive Ballista scheduler / executor pool"]
  BP["Batch Ballista scheduler / executor pool"]
  MP["Maintenance Ballista scheduler / executor pool"]
  POL["Polaris replicas"]
  PG[("PostgreSQL HA")]
  S3[("S3 storage cluster")]
  ING --> GW --> CP
  CP --> IP & BP & MP
  CP --> POL --> PG
  CP --> PG
  IP --> S3
  BP --> S3
  MP --> S3
  POL --> S3
```

This shows separate pools but the **same** DataFusion/Ballista technology. Start with one scheduler per pool and failover by durable higher-level recovery; do not assume active scheduler HA is inherited.

### 15.3 Proposed initial sizing (illustrative)

| Resource | Single-host PoC | Multi-node validation |
|---|---|---|
| Gateway | 1 replica, 1-2 vCPU | 2 replicas, 2-4 vCPU |
| Scheduler | 1 process/pool, 1-2 vCPU | 1 scheduler/pool, 2-4 vCPU |
| Executors | 2-3 x 2-4 vCPU, 4-8 GiB | 3-4 x 4-8 vCPU, 16-32 GiB |
| Scratch | Local SSD/NVMe, bounded | Local SSD per worker with quota |
| Polaris | 1 replica | 2+ replicas with durable metadata store |
| PostgreSQL | 1 DB | HA/PITR |
| S3 store | Local test | Durable, redundant cluster |

Sizing must be revised from actual benchmark CPU-hours, memory reservation/RSS, shuffle disk, open connections and workload concurrency. Baseline Ballista executor default memory-pool-fraction is 0.70, and memory usage grows with task vcores. Source: https://datafusion.apache.org/ballista/user-guide/tuning-guide.html .

### 15.4 Example Nova pool config (Nova proposed schema)

```yaml
engine:
  datafusion_major: 55
  ballista: "55.0.0"
  shuffle_mode: staged
  allow_pipelined_experimental: false
  engine_codec_version: 1
sql:
  dialect: nova_v1
  require_authorization: true
  default_timeout_seconds: 120
pools:
  interactive:
    max_concurrent_queries: 30
    max_queue_depth: 300
    priority_weight: 10
  batch:
    max_concurrent_queries: 10
    max_queue_depth: 100
    priority_weight: 3
  maintenance:
    max_concurrent_queries: 4
    max_queue_depth: 100
    priority_weight: 1
storage:
  managed_default_format: iceberg
  iceberg_write_version: 2
  allow_iceberg_v3: false
  allow_iceberg_v4: false
  s3_endpoint: "https://storage.internal.example"
  credential_source: workload_identity
security:
  expose_ballista_publicly: false
  enforce_query_owner_on_results: true
```

**Do not copy this directly to native Ballista flags**; Nova must translate supported settings and reject unknown keys. Default values are proposed workload policies, not performance recommendations for every deployment.

### 15.5 Rollout and upgrades

- Create a feature/capability manifest from each build, including DataFusion/Ballista, protobuf, `iceberg-rust`, table versions and custom codecs.
- Rolling upgrade of scheduler/executors only allowed when plan serialization is confirmed compatible; otherwise drain queries and perform coordinated upgrade.
- Support canary compute pool and rollback of application code without modifying committed table format incompatibly.
- Table format upgrades must be explicit/migrated: once v3/v4-only features are written, older clients may be unable to read them.
- Run full restore and query conformance on a copy before upgrading Polaris/storage metadata.

### 15.6 SLO/SLI proposal

Candidate P0/PoC targets: 100% correctness tests; cluster SELECT recovery in supported cases; no data loss in fault injections; RTO/RPO agreed before GA. Candidate GA operating goals should be set with real production traffic: gateway availability, p95 latency by workload class, max stream lag, maintenance interference, recovery MTTR, catalog availability, and unknown-commit reconciliation age. Avoid fictional universal latency promises.

---

## 16. Engine benchmark and performance acceptance protocol

**The standalone `BENCHMARK_PROTOCOL.md` is normative for test execution.** This section defines the high-level architecture decisions, workload families, metrics and acceptance policy. Every published number must carry source data + cluster + version + test configuration + repetitions + confidence bounds.

### 16.1 Three comparison tracks (do not mix)

1. **Product replacement track:** StarRocks **native tables** vs Nova **Iceberg** on equivalent business datasets and query semantics. Useful for migration go/no-go but not a pure comparison of compute engines; storage/index/layout differ.
2. **Compute track (apples-to-apples as feasible):** StarRocks external Iceberg catalog vs Nova Iceberg on the same files, snapshots, partition specs, catalog, storage network and comparable cluster resources. Isolates query engine behavior more fairly.
3. **Internal engine track:** local DataFusion vs Ballista staged vs Ballista pipelined (gated), to identify distributed overhead and stage/shuffle trade-offs. Optionally Spark+Comet in a **research-only PoC**, not a second production core.

### 16.2 Minimum suites

| Suite | Workload | Key intent |
|---|---|---|
| TPC-H | SF10, SF100, SF1000 as environment permits; 22 queries | large analytic scans/joins |
| TPC-DS | 99 queries, SF100/1000 if feasible | complex SQL and planner correctness |
| ClickBench | ClickHouse Hits dataset, 43 queries | selective/OLAP analytics |
| SSB | star schema joins and flat aggregates | BI query serving |
| Nova BI corpus | actual dashboard query shapes | p50/p95/p99, 8-128 concurrent users |
| Nova DML | append, overwrite, DELETE, UPDATE, MERGE, concurrent commits | transactions, write amplification |
| Nova CDC/Tasks | high-frequency append/upsert source and task AND condition | lag, missed/duplicate effects |
| Nova maintenance | before/after compaction, expiry, manifest rewrite, GC | cost, safety, query benefit |
| Fault injection | worker/scheduler/DB/storage outages | recovery, correctness |

### 16.3 Core metrics

`query_success_rate`, `result_correctness_rate`, `p50/p95/p99_latency_ms`, `time_to_first_row`, `time_to_last_byte`, `queries_per_second`, `completed_queries_per_cpu_hour`, `vCPU_seconds_per_query`, `GiB_seconds_per_query`, `peak_RSS_GiB`, `spill_GiB`, `shuffle_GiB`, `object_storage_get_count`, `bytes_scanned`, `bytes_returned`, `network_bytes`, `metadata_planning_ms`, `input_files_scanned`, `output_rows`, `execution_retries`, `commit_conflicts`, `unknown_commit_count`, `stream_lag`, `compaction_write_amplification`, `storage_bytes_saved`.

### 16.4 Benchmark fairness controls

- Equal hardware requests/limits; disclose physical and effective CPU parallelism, RAM, network, NVMe and extra off-heap buffers.
- Equivalent SQL results and supported semantics; note dialect rewrites; compare deterministic values with canonical casts/rounding.
- Same snapshot and table data for compute track; same object store endpoint and storage region/network path.
- Explicit warm/cold cache separate runs; no hidden cache advantage.
- Warmup only in published warm runs; cold start includes planner and listing caches.
- Use runs randomized/interleaved across engines to reduce temporal drift; 10+ repeated measurements after warmup for stable latency distributions, more for noisy cases.
- Capture trace, metrics and resource cost per query. Do not use a single aggregate runtime to claim universal winner.
- Benchmark data load/ingestion, compaction and maintenance separately; StarRocks native indexed storage and Nova Iceberg will have different write/read trade-offs.

### 16.5 Suggested provisional gates (review after workload inventory)

| Gate | Proposed threshold | Rule |
|---|---|---|
| Semantic correctness | 100% mandatory tests | Hard block |
| Distributed Iceberg | >=2 real executor IDs reading distinct partitions for eligible large scan | Hard block |
| Atomic write chaos | 0 missing/duplicated committed logical records under test | Hard block |
| Security isolation | 0 confirmed cross-tenant leakage | Hard block |
| BI p95 comparison | Nova <=1.5x StarRocks P95 on **selected representative** SQL class, or signed exception | Candidate target, not universal fact |
| ETL throughput | Nova >=70% of comparable throughput on migration-critical batch set, or signed exception | Candidate target |
| Idle/active resource cost | Measured, budgeted and documented per workload | No arbitrary "Rust always cheaper" claim |
| Recovery | Defined failure tests pass without bad data | Hard block |
| Maintenance | 0 logical row difference after compaction; no protected file removed | Hard block |

An engine can be slower on some non-critical query classes and still be accepted if workload-specific budgets and product goals justify the trade-off; never waive correctness/security.

### 16.6 Source benchmark caveat

Official Ballista TPC-H SF1000 published results (Ballista 55 / DataFusion 55.1 vs Spark 4.1.3 + Comet RC) are useful prior art, **not** evidence of performance against StarRocks and not proof for Nova's distributed Iceberg connector. Source: https://datafusion.apache.org/ballista/contributors-guide/benchmarking/ . StarRocks public benchmark claims similarly are not an apples-to-apples Nova measurement. Source: https://docs.starrocks.io/docs/benchmarking/ .

---
## 17. Test strategy, QA matrix and release criteria

### 17.1 Test pyramid

1. **Unit:** parser, semantic analyzer, AST transformations, authorization policies, Iceberg manifests and delete resolution, transaction state transitions, lease/fencing, policy evaluation.
2. **Component:** DataFusion local query -> custom provider; isolated Ballista code compatibility; Polaris catalog CRUD, PostgreSQL migrations, object store client.
3. **Integration:** multi-node scan, complex join/shuffle, distributed writer commit, streaming cursor and Task service, dynamic table refresh, maintenance.
4. **Conformance/differential:** compare against known-correct SQL and Iceberg readers/writers (including Java reference implementation) on equal snapshots.
5. **Concurrency/chaos:** concurrent commits, worker loss, scheduler restart, network partition, lost commit response, orphan cleanup race.
6. **Security:** auth bypass, RLS/CLS, forged tickets, secrets in plans, SSRF, high cardinality, resource starvation, UDF sandbox.
7. **Performance/regression:** continuous relative baselines with protected datasets and change thresholds.

### 17.2 Mandatory test catalogue

| ID | Test | Expected outcome | Gate |
|---|---|---|---|
| SQL-001 | Parser SELECT with joins/CTEs/windows | Stable AST + correct result | M0 |
| SQL-002 | Nova CREATE STREAM/TASK grammar | Correct AST, semantic validation, no upstream parse | M0 |
| SQL-003 | Quoted IDs, case, comments, parameter binding | No grammar/injection mistakes | M0 |
| SQL-004 | Unsupported feature syntax | Deterministic code + supported alternative | M0 |
| SQL-005 | Decimal, null, timezones, nested complex types | Reference equality | M0 |
| SQL-006 | Optimizer changes under RLS | No policy removal | GA |
| SQL-007 | UDF function lookup/permission | Correct dispatch and denial | GA |
| DIST-001 | Parquet scan on >=2 workers | Task placement and row equality | M0 |
| DIST-002 | Join/aggregation shuffle across nodes | Exact output, measured shuffle | M0 |
| DIST-003 | AQE on/off correctness | Both equivalent to reference | M0 |
| DIST-004 | Worker loss during staged scan | Recovery or explicit terminal failure, never wrong rows | M0 |
| DIST-005 | Scheduler restart | Durable coordinator reconciles job | GA |
| DIST-006 | Query cancellation/result ownership | Only owner can cancel/read | GA |
| DIST-007 | Spill under tight memory | Memory bounded or structured resource failure | GA |
| ICE-001 | Iceberg v2 scan across executors | Distributed and correct | M1 |
| ICE-002 | Snapshot pinned while concurrent append | Read fixed snapshot | M1 |
| ICE-003 | Position delete correctness | Deleted positions excluded | M1 |
| ICE-004 | Equality delete correctness | Correct keys/sequences/null | M1 |
| ICE-005 | Mixed partition specs/schema evolution | Correct field mapping | M1 |
| ICE-006 | Unsupported v3/v4 table | Explicit error, no corruption | M1 |
| ICE-007 | Manifest/partition/data-file pruning | Correct rows, fewer bytes/files | M1 |
| ICE-008 | External Parquet files change during scan | Documented external semantics and error handling | M0 |
| TX-001 | Distributed INSERT all tasks succeed | Atomic single snapshot commit | M2 |
| TX-002 | Writer fails before commit | No partial committed result | M2 |
| TX-003 | Duplicate task attempts | Only winner files published | M2 |
| TX-004 | Lost commit response | Reconciles, no duplicate append | M2 |
| TX-005 | Two concurrent append writers | Preserves both when valid, safe conflicts | M2 |
| TX-006 | UPDATE/DELETE/MERGE overlap | No lost update/wrong matches | M3 |
| TX-007 | Abort then cleanup race | No valid file removed | M2 |
| TX-008 | Schema changed mid-write | Safe conflict/abort/replan | M3 |
| TX-009 | Client cancellation during COMMITTING | Correct known/unknown outcome | M2 |
| MAINT-001 | Compaction with live delete files | Same logical rows | M4 |
| MAINT-002 | Compaction during SELECT | Old pinned snapshot survives | M4 |
| MAINT-003 | Snapshot expiry respects pins/refs | Protected snapshots remain | M4 |
| MAINT-004 | Orphan GC with active writer | In-flight files retained | M4 |
| MAINT-005 | GC missing catalog/list incomplete | Job blocks safe | M4 |
| MAINT-006 | GC dry-run and threshold guard | No deletes in dry-run; blocks anomaly | M4 |
| MAINT-007 | Manifest rewrite | Same table result and faster/equal planning as target | M4 |
| MAINT-008 | Stream cursor retention vs expiry | Expiry blocked or explicit safe guarantee | M4 |
| MAINT-009 | Maintenance worker crash/restart | Idempotent finish/reconcile | M4 |
| MAINT-010 | TTL vs expiry semantics | Current row deletion distinct from historical cleanup | M4 |
| STR-001 | APPEND_ONLY ignores compaction re-add | No duplicate business rows | M5 |
| STR-002 | CDC insert/update/delete with source log | Ordered complete supported events | M5 |
| STR-003 | Stream lag expires source history | STALE, not silent cursor leap | M5 |
| STR-004 | Task schedule ready + empty stream | SKIPPED (AND semantics) | M5 |
| STR-005 | Task schedule ready + stream data | Exactly one logical batch effect | M5 |
| STR-006 | Crash after sink commit before cursor CAS | Reconcile and advance safely | M5 |
| DYN-001 | Full refresh concurrent reads | Atomic old/new snapshot visibility | M5 |
| DYN-002 | Freshness target and failures | Measured lag and alert | M5 |
| DYN-003 | Incremental unsupported operator | Full refresh or explicit error | P1 |
| SEC-001 | Cross-tenant catalog and raw S3 access | Denied | GA |
| SEC-002 | Forged Flight ticket / scheduler port | Denied/no public exposure | GA |
| SEC-003 | Plan serialization secret scan | No durable credentials | GA |
| SEC-004 | Cross-role result cache attempt | Denied and isolated | GA |
| SEC-005 | Malicious UDF resource/escape | Isolated and contained | GA |
| SEC-006 | Privileged GC from wrong role | Denied/audited | GA |
| OPS-001 | PostgreSQL failover | No metadata corruption | GA |
| OPS-002 | Polaris failover/lost commit reply | Reconciled table | GA |
| OPS-003 | Object store 5xx/timeout/corruption | Retry/fail safely | GA |
| OPS-004 | Restore DB/catalog/object storage copy | Queries and retained snapshots valid | GA |
| PERF-001 | TPC-H, TPC-DS, ClickBench, SSB | Result correctness + metrics | M1/GA |
| PERF-002 | BI 8/32/64/128 clients | p50/p95/p99, throughput, no starvation | GA |
| PERF-003 | Compaction interference | Within declared background budget | GA |
| PERF-004 | Resource regression across versions | Within gated variance | GA |

### 17.3 Differential correctness protocol

- Execute query against reference and Nova over same committed snapshot or a frozen comparable dataset.
- Canonicalize rows by explicit deterministic ordering or multiset comparison; never compare unordered streams positionally.
- Define treatment for floats (ULP/tolerance and exceptional values), decimals (exact scale), timestamps (timezone), collations, NaN, NULL, array/map ordering and non-deterministic functions.
- For DML, compare table row multiset plus Iceberg metadata validity, not just total count.
- Validate checksums and table reference graph after every chaos test.

### 17.4 Release gate process

Every milestone release needs: reproducible build, full mandatory tests, migration rehearsal, versioned API docs, security scan/SBOM, observability demo, rollback plan, residual risks with explicit owner, and signed acceptance by engine + platform + security + QA. A single failing data correctness or GC safety test blocks release even when benchmark wins.

---

## 18. Migration plan from StarRocks

### 18.1 Discovery and inventory

Enumerate current StarRocks database/table types (Primary Key, Unique Key, Aggregate Key, Duplicate Key), data/row counts, table definitions, materialized views, indexes/bloom filters, retention, ingestion rates, partial updates, SQL dialect functions, security policies, external BI clients, jobs, concurrency and p95/p99 SLOs. Do not assume StarRocks persistent primary-key behavior maps directly to Iceberg tables.

### 18.2 Schema and SQL compatibility

- Define precise source-to-target type mapping: DECIMAL, DATETIME, TIMESTAMP, BOOLEAN, JSON/ARRAY/MAP/STRUCT, NULL, complex types.
- Build SQL compatibility test suite (views, UDFs, functions, implicit casts, sorting and timezones).
- Unsupported semantics become migration blockers or explicit rewrite requirements, not silent approximation.
- Keep source/target DDL mapping, field IDs, partition transforms and schema evolution audit.

### 18.3 Data movement

1. Export/replicate consistent StarRocks data snapshot into Iceberg using verified migration pipeline.
2. Record source watermark/epoch and target Iceberg snapshot IDs for every table.
3. For ongoing changes use compatible CDC/source replay; checkpoint source offsets and target commits atomically via reconciliation protocol.
4. Validate PK-level row parity, column values and row count; detect/resolve duplicates, case/type/boolean conversions and temporal rounding.
5. Resume CDC until lag reaches defined cutover threshold; do not serve mixed stale datasets as equal.

### 18.4 Shadow execution and canary

- Run representative SQL as shadow reads against StarRocks and Nova, compare result hashes/rows, errors, latency, CPU/memory/IO.
- Canary only read-only traffic first; isolate failures; advance by service/tenant/BI dashboard.
- DML canary after M2/M3 gates and source-of-truth decision; avoid dual writes without idempotent reconciliation.
- Schedule cutover after full QA, rollback rehearsal and DR test.

### 18.5 Rollback strategy

Maintain a known consistent source/target watermark. Roll back routing of reads independently if data is still synchronized. **Writes are harder:** once Nova becomes authoritative, rollback to StarRocks requires reverse change propagation and explicit conflict handling. If reverse sync is not built and proven, document that rollback after write cutover means restore/replay, not flipping a DNS switch.

---

## 19. Milestones, backlog and implementation order

| Stage | Deliverables | Dependencies | Exit gate |
|---|---|---|---|
| **M0 Compute Foundation** | Workspace, SQL Gateway/AST, local DataFusion, multi-node Ballista, Parquet external provider, session, query ID, basic metrics | Pinned Ballista/DF, Docker/CI | Multi-executor Parquet SELECT, joins and result correctness |
| **M1 Managed Iceberg Read** | Polaris integration, schema/partition field IDs, pinned snapshots, v2 delete-correct multi-partition scan, protobuf codecs | M0, iceberg-rust/DF compatibility resolution | Distributed Iceberg scan + differential conformance |
| **M2 Distributed Append/Transactions** | Writers, write intents, atomic Iceberg append, recovery and idempotency | M1, object store health | No partial/duplicate committed data under chaos |
| **M3 DML & Core Database Semantics** | UPDATE/DELETE/MERGE CoW, metadata DDL, time travel, safe conflict handling | M2 | Row-level correctness and concurrent writer tests |
| **M4 Table Maintenance** | Health analyzer, effective policies, compaction, snapshot expiry, orphan safe GC, manifest maintenance, table inspector | M2/M3, reference protection | No data loss in concurrent maintenance tests |
| **M5 Platform Features** | Streams, Task `AND` logic, Dynamic Table full refresh, metadata/query result services | M2/M4, change source | Cursor and task recovery guarantees verified |
| **M6 Prod Hardening / Migration** | Governance, workload pools, HA coordinator, monitoring, benchmark, migration, DR, documentation | All previous | Security/perf/data/recovery acceptance and rollback signed |

**Risk sequencing rule:** It is possible to prototype maintenance UI earlier, but do not enable destructive GC before snapshot pinning, write intents, reference graph correctness and safe-cleanup tests are complete.

### 19.1 Engineering role owners (role labels, not named people)

- Engine core: DataFusion/Ballista integration, query optimizer, codec compatibility.
- SQL language: Nova parser, AST, semantic analyzer and function registry.
- Storage: Iceberg scan/write, transactions, Polaris and Parquet correctness.
- Control plane: metadata, tasks, streams, dynamic tables, query coordinator.
- SRE: networking, Kubernetes, object storage, alerts, backup/DR.
- Security: IAM/RLS/CLS, credentials, sandbox, vulnerability response.
- QA/Performance: differential test harness, benchmark protocols, chaos, capacity.
- Frontend: Studio SQL inspector, Table Health, task/stream/maintenance UI and Dataviz APIs.

### 19.2 Implementation Definition of Done

Each capability requires: grammar/API contract, data model, state machine, security review, unit/component/distributed tests, failure and recovery tests, observed telemetry, docs, compatibility statement, benchmark impact, rollback/migration notes, and no unsupported semantics hidden behind misleading labels.

---

## 20. Repository, implementation conventions and engineering governance

### 20.1 Monorepo layout

```text
nova-native-engine/
  Cargo.toml
  Cargo.lock
  rust-toolchain.toml
  crates/
    nova-common/
    nova-error/
    nova-config/
    nova-sql-parser/
    nova-sql-ast/
    nova-sql-semantic/
    nova-sql-planner/
    nova-feature-registry/
    nova-security/
    nova-session/
    nova-catalog/
    nova-datafusion/
    nova-ballista/
    nova-plan-codec/
    nova-iceberg-core/
    nova-iceberg-scan/
    nova-iceberg-writer/
    nova-transaction/
    nova-stream/
    nova-task/
    nova-dynamic-table/
    nova-maintenance/
    nova-observability/
    nova-protocol/
  services/
    nova-gateway/
    nova-query-coordinator/
    nova-maintenance-controller/
    nova-maintenance-worker/
    nova-task-worker/
    nova-executor-extension/
    nova-scheduler-extension/
  api/
    openapi/
    protobuf/
  migrations/
    nova_metadata/
  deploy/
    compose/
    kubernetes/
    helm/
  tests/
    fixtures/
    sql-conformance/
    iceberg-conformance/
    distributed/
    transactions/
    maintenance/
    stream-task/
    security/
    chaos/
    benchmark/
  docs/
    architecture/
    sql-dialect/
    runbooks/
    adr/
    benchmark/
```

### 20.2 Extension development rules

- Extend first; fork DataFusion/Ballista only for a proven missing extension point.
- Never create a new execution kernel for syntax that can be safely lowered into existing DataFusion operators.
- Every custom physical plan has deterministic protobuf codec, shared feature negotiation and recovery semantics.
- Avoid `unsafe` Rust unless security-reviewed and benchmark-justified; prohibit arbitrary process-wide loaded native UDFs from users.
- Use `tracing`/OpenTelemetry, structured errors, typed config, strict timeouts and consistent cancellation.
- Any CVE or incompatible dependency is tracked with ownership and mitigation; avoid auto-upgrading major crates.
- Dependency allowlist: permissive open-source licenses such as Apache-2.0/MIT/BSD/PostgreSQL; review complete transitive SBOM. Do not substitute open-core components with required paid functionality.
- Unit tests required per PR; conformance and integration required for SQL/storage changes; chaos/recovery required for transaction/GC changes.

### 20.3 ADRs to write before coding major paths

- ADR-001 Choose DataFusion + Ballista (single engine).
- ADR-002 Nova SQL dialect and capabilities vs upstream dialect.
- ADR-003 Iceberg v2 baseline, v3/v4 gating.
- ADR-004 `iceberg-rust` DataFusion adapter compatibility resolution.
- ADR-005 Polaris/catalog metadata ownership and RBAC integration.
- ADR-006 Distributed scan split planning and delete correctness.
- ADR-007 Write coordinator, unknown commit and idempotency markers.
- ADR-008 Snapshot pin/expiry/GC safety protocol.
- ADR-009 Stream CDC source and exactly-once scope.
- ADR-010 Task `schedule AND readiness` semantics.
- ADR-011 Staged default and experimental pipelined policy.
- ADR-012 Control plane HA and scheduler recovery.
- ADR-013 Storage product/licensing/durability evaluation.
- ADR-014 StarRocks migration data authority and rollback boundary.

---

## 21. Risk register, mitigations and unresolved decisions

| Risk | Severity | Current finding | Owner and mitigation |
|---|---|---|---|
| One-task Iceberg scan | CRITICAL | Ballista experimental adapter lacks scan partitioning | Storage/Engine: Nova distributed scan connector P0 |
| Iceberg distributed INSERT absent upstream | CRITICAL | Need writer/commit coordinator | Storage: M2, unknown-commit chaos tests |
| `iceberg-rust` adapter depends on older DataFusion | CRITICAL | Published adapter mismatch with Ballista baseline | Engine: compatible adapter strategy and Cargo compile gate |
| Delete handling differences v2/v3/v4 | CRITICAL | Different formats and manifest layouts | Storage: v2 only first; strict version gates |
| GC racing readers/writers | CRITICAL | Can irreversibly lose data | Maintenance: snapshot pins/shared reference policies and mark/sweep |
| External engine ignores Nova leases | CRITICAL | Local safety metadata insufficient | Catalog/Admin: shared retention/ref protocol or prohibit external GC |
| Row-level CDC incomplete from Iceberg diff | HIGH | Rewrites/foreign writers may not provide events | Stream: durable source contract, source restrictions |
| Cross-system cursor+sink commit gap | HIGH | PG+Iceberg not atomic | Transaction: sink marker+reconcile/fencing |
| BI performance slower than StarRocks | HIGH | No native primary-key indexes/materialization parity | Performance: workload-specific benchmarks/cache/materialization |
| Scheduler restart loses active jobs | HIGH | History != active job recovery | Control: durable query coordinator |
| Ballista Flight security defaults | HIGH | No default authentication on internal server | Security: private ports, Nova gateway, ticket constraints |
| Storage S3-compatible behavior differences | HIGH | Credential vending, lists, versioning differ | SRE: compatibility + durability suite |
| Open-source license drift | MEDIUM | Transitive or vendor license may change | Governance: SBOM allowlist |
| SQL dialect scope explosion | MEDIUM | Feature expectations outrun runtime | Product/SQL: feature registry and M0-M6 roadmap |

### 21.1 Decisions requiring explicit confirmation by implementation owners

1. **Iceberg format versions:** v2 at start; which v3 delete/row lineage features will be promised and by when?
2. **iceberg-rust adapter:** update/port against DataFusion 55, use Iceberg core and custom DataFusion provider, or publish compatibility branch?
3. **CDC contract:** can external writers provide complete change events? If not, scope CHANGE_TRACKING to Nova-managed writes/approved pipelines.
4. **External-engine access:** can external engines initiate table maintenance/GC? If yes, what shared snapshot protection mechanism enforces safety?
5. **Object storage:** RustFS vs Ozone vs cloud S3, credential vending, encryption and operational maturity.
6. **Target BI SLO:** exact p95 and concurrency needs from current StarRocks production workload.
7. **Transaction guarantee:** specify accepted per-table isolation and whether any cross-table future feature is truly required.
8. **DML workload:** high-frequency per-row upserts may make Iceberg + DataFusion inadequate without specialized serving/index layer; measure before cutover.
9. **Result retention:** direct streaming only, durable spools, or both; TTL/permissions by user and tenant.
10. **Disaster recovery:** business RPO/RTO and external storage replication design.

No unresolved item can be silently "implemented" by a made-up default or undocumented semantics. Engineering may proceed on independent tracks while the blocked feature is held behind a capability gate.

---

## 22. Glossary

- **DataFusion:** In-process Rust/Arrow analytical query engine with SQL planning and physical operators.
- **Ballista:** Distributed scheduler/executor runtime that runs DataFusion physical plans across nodes.
- **Physical partition:** Logical unit of an execution plan that can be processed independently; not necessarily an Iceberg table partition.
- **Stage:** Group of tasks separated by exchange/shuffle dependencies.
- **Shuffle:** Exchange of intermediate data across partitions/workers, staged to Arrow IPC files by default.
- **Iceberg:** Table metadata/snapshot/transaction format over immutable data files.
- **Parquet:** Columnar physical data file format.
- **Polaris:** Iceberg REST catalog and policy service, not a distributed query engine.
- **Snapshot:** Immutable committed logical view of a table at a point in its history.
- **Manifest:** Iceberg metadata describing data/delete files and statistics.
- **Compaction:** Logical-content-preserving physical file rewrite to optimize reads/layout.
- **Snapshot expiry:** Removes old version history under retention rules, not business-row TTL.
- **Orphan:** Object not referenced by any valid table/active operation and safe to delete after proof/grace.
- **GC:** Physical cleanup after reachability and in-flight checks.
- **Write intent:** Durable transaction-side state created before distributed side effects.
- **Unknown commit:** Cannot tell from response alone whether Iceberg catalog commit succeeded.
- **Fencing token:** Monotonically changing lease generation preventing stale workers from committing work.
- **Stream cursor:** Durable source progress position, not merely timestamp.
- **AQE:** Adaptive Query Execution using runtime statistics between stages in supported mode.
- **RLS/CLS:** Row-level and column-level security.
- **SLO:** Service-Level Objective; requires observed metrics and explicit workload definition.

---

## 23. Primary references (verified as of 2026-11-24)

1. Apache Ballista official architecture: https://datafusion.apache.org/ballista/contributors-guide/architecture.html
2. Ballista 55 release: https://datafusion.apache.org/blog/output/2026/10/03/datafusion-ballista-55.0.0/
3. Ballista release catalog: https://release-catalog.apache.org/datafusion-ballista/index.html
4. DataFusion release catalog: https://release-catalog.apache.org/datafusion/index.html
5. Ballista/DataFusion compatibility: https://datafusion.apache.org/ballista/user-guide/versioning.html
6. DataFusion SQL extension: https://datafusion.apache.org/versions/55.0.0/library-user-guide/extending-sql.html
7. DataFusion custom provider: https://datafusion.apache.org/versions/55.0.0/library-user-guide/custom-table-providers.html
8. Ballista extension example: https://datafusion.apache.org/ballista/user-guide/extensions-example.html
9. Ballista Iceberg limitations: https://datafusion.apache.org/ballista/user-guide/iceberg.html
10. Ballista staged/pipelined: https://datafusion.apache.org/ballista/user-guide/pipelined-execution.html
11. Ballista Flight SQL/security: https://datafusion.apache.org/ballista/user-guide/flightsql.html
12. Ballista history limitations: https://datafusion.apache.org/ballista/user-guide/history-server.html
13. Ballista tuning/memory/shuffle: https://datafusion.apache.org/ballista/user-guide/tuning-guide.html
14. Ballista benchmark: https://datafusion.apache.org/ballista/contributors-guide/benchmarking/
15. Apache Iceberg specification: https://iceberg.apache.org/spec/
16. Apache Iceberg maintenance: https://iceberg.apache.org/docs/latest/maintenance/
17. Polaris 1.9 release: https://polaris.apache.org/downloads/1.9.0/
18. Polaris maintenance policies: https://polaris.apache.org/releases/1.9.0/policy/
19. Polaris security and credential vending: https://polaris.apache.org/releases/1.9.0/
20. iceberg-rust releases: https://github.com/apache/iceberg-rust/releases
21. iceberg-rust changelog: https://github.com/apache/iceberg-rust/blob/main/CHANGELOG.md
22. StarRocks benchmark background: https://docs.starrocks.io/docs/benchmarking/
23. StarRocks TPC-DS suite: https://docs.starrocks.io/docs/benchmarking/TPC_DS_Benchmark/

---

## 24. Source vs proposed notation

Use the following interpretation throughout this specification:

- **UPSTREAM AVAILABLE:** Mechanism documented in the verified DataFusion/Ballista/Iceberg/Polaris release, but still must pass Nova integration tests.
- **NOVA MUST BUILD:** Not a fully integrated feature in selected upstream stack; requires Rust code, state protocol, distributed codec and/or service logic.
- **PROPOSED CONFIG/SYNTAX:** Public design for Nova, not native Ballista/DataFusion/Polaris configuration or syntax.
- **GATED:** Do not expose until dependencies, correctness, security and performance acceptance have passed.
- **NON-GOAL:** Explicitly not promised in initial release.

**Final engineering rule:** The database contract is defined by tested semantics and durable invariants, not by successful parsing of a SQL statement, a passing happy-path SELECT, or a one-off benchmark headline.

---

## 25. V2 normative architecture extensions (2026-11-27)

### 25.1 Scope and precedence

This revision incorporates the complete V1 architecture and the follow-up architecture gap review. Sections 0-24 and the original QA IDs remain in scope; **nothing is removed merely because it is deferred**. The ten companion subsystem specifications below are normative design contracts for V2. Where a V1 sentence is less precise or inconsistent, this section and the named V2 subsystem contract take precedence. Unimplemented capabilities must remain disabled with explicit errors. All proposed syntax, thresholds, interfaces and state diagrams remain design targets, not measured/implemented features. Upstream baseline version numbers and references from V1 are retained as historical research and pinned PoC candidates, not a new latest-version verification; M0 must confirm actual release tags, dependency graph and compatibility. No repository or benchmark execution is claimed.

| Companion | Scope | Original sections extended |
|---|---|---|
| [SQL Language](NOVA_SQL_LANGUAGE_SPEC.md) | Grammar, types, casts, function registry, compatibility and errors | 3, 4, 6, 18 |
| [Ingestion](NOVA_INGESTION_ENGINE_SPEC.md) | COPY, Pipe, CDC, replayable buffers, idempotency, schema, checkpoint/DLQ | 7, 9, 11, 18 |
| [Transaction Protocol](NOVA_TRANSACTION_PROTOCOL.md) | Statement snapshot contract, commit authority, concurrency, keys/constraints | 5, 7, 12, 18 |
| [Storage Safety](NOVA_STORAGE_SAFETY_SPEC.md) | Snapshot pin admission, remote fencing, expiry/GC race, integrity and holds | 5, 6, 7, 8, 13 |
| [Query Optimizer](NOVA_QUERY_OPTIMIZER_SPEC.md) | Statistics, indexing, pruning, skew, routing, cache, materialized rewrite | 4, 6, 8, 11, 16 |
| [Object Lifecycle](NOVA_OBJECT_LIFECYCLE_SPEC.md) | Stable object IDs, DDL saga, dependency graph, time travel, soft drop/clone | 3, 5, 7, 9, 12 |
| [Change Tracking](NOVA_CHANGE_TRACKING_SPEC.md) | Standard stream, optional groups, event publication, cursor/epoch and Task semantics | 7, 8, 9, 12 |
| [Governance](NOVA_DATA_GOVERNANCE_SPEC.md) | Lineage, quality, legal hold, security hardening and audits | 8, 10, 14, 15 |
| [Client Protocol](NOVA_CLIENT_PROTOCOL_SPEC.md) | Session, Flight SQL, JDBC/ADBC, result delivery, compatibility | 3, 4, 9, 10, 11, 14 |
| [Recovery Protocol](NOVA_RECOVERY_PROTOCOL.md) | Durable recovery, verified checkpoint, backup/restore, RPO/RTO | 7, 8, 9, 12, 13, 15, 18 |

Companions are part of the engineering baseline, not optional reading. `BENCHMARK_PROTOCOL.md` B17-B21, `IMPLEMENTATION_HANDOFF.md` H13-H15 and `TRACEABILITY_MATRIX_ID.md` V2 extension link deliverables and additional test IDs to these contracts. Maintain references and IDs when editing. The original 64 QA cases are retained; new test IDs live in each companion and are mandatory when its feature is in release scope.

### 25.2 Additional normative decisions (V2)

| ID | Decision | Consequence / gate |
|---|---|---|
| ADR-V2-01 | One DataFusion engine, optional bounded local execution vs Ballista distributed staged | Local is isolated runtime, no second engine or privileged gateway execution; pipelined SELECT experimental |
| ADR-V2-02 | Per-statement pinned snapshot vector, atomic single-table publication | No global multi-table snapshot or general BEGIN/COMMIT promise; stronger semantics explicit future gate |
| ADR-V2-03 | Protected table commit authority controls actual catalog mutation; lease alone is not remote fencing | If predecessor or outstanding request not proven fenced/drained, freeze conflicting mutations and GC |
| ADR-V2-04 | Safe GC requires final durable deletion reservation and commit-time prohibition of reserved refs | No relying only on object age/revalidation; external uncoordinated mutation disables destructive GC |
| ADR-V2-05 | NOT NULL, CHECK, typed defaults/generated columns enforced across all writes | PK/UNIQUE informational initially; ENFORCED requires exact validation under protected commit gate and benchmark; FK informational |
| ADR-V2-06 | Standard stream has one durable offset per object; consumer groups optional explicit mode | SELECT never consumes; DML consumes only after verified sink commit; event-level vs net-change distinct |
| ADR-V2-07 | Guaranteed change feed publishes immutable change artifact linked to actual Iceberg commit evidence | No asynchronous best-effort log advertised as complete CDC; source epoch and retention mandatory |
| ADR-V2-08 | Ingestion acceptance differs from committed visibility | Durable staging/replayable range, verified commit then checkpoint, replay and backpressure |
| ADR-V2-09 | DDL across PG and Polaris uses durable saga and stable UUID | Half-created objects not ACTIVE; reconcile before compensation; DROP RESTRICT default |
| ADR-V2-10 | Type system is Nova-owned | Checked conversions, documented NULL/decimal/timezone/identifier behavior, conformance across Arrow/Iceberg/driver |
| ADR-V2-11 | Governance, encryption, revocation and integrity treated as safety requirements | Protect temporary shuffle/spill/results; deny unauthorized refetch; detect corruption rather than skip files |
| ADR-V2-12 | Baseline backup is verified quiesced checkpoint | No assumption separate backups at arbitrary timestamps form a consistent restore; continuous checkpoint P1 |
| ADR-V2-13 | Zero-copy clone and multi-table ACID remain advanced gated scope | No shared-object destructive GC until global ownership protocol proven |

These decisions are proposed engineering defaults following the accepted design; actual thresholds, supported clients, source adapters, storage deployment, enforced-key business requirements and RPO/RTO need owner approval and measured evidence. Preserve open Iceberg v2 interoperability where feasible; protected writer mode deliberately restricts uncoordinated external mutations to support safety/constraints/CDC.

### 25.3 Integrated logical topology

```mermaid
flowchart TB
 U[Studio / Notebook / BI / SQL clients / API] --> G[Authenticated SQL and ingestion gateway]
 G --> L[Nova compiler: AST, types, binder, feature registry]
 L --> Q[Durable query coordinator and adaptive router]
 L --> D[Durable DDL coordinator and dependency registry]
 L --> V[Governance and policy binder]
 Q --> F[DataFusion isolated local execution]
 Q --> B[Ballista scheduler / compute pools]
 B --> W[DataFusion executors / Arrow]
 G --> I[Ingestion coordinator: replay, mapping, checkpoints]
 I --> Q
 W --> T[Transaction and constraint coordinator]
 F --> T
 D --> T
 T --> A[Protected catalog mutation authority]
 A --> C[Polaris Iceberg REST catalog]
 W <--> O[Object storage: Parquet, Iceberg, CDC artifacts]
 C --> O
 A --> S[Snapshot pin and GC safety gate]
 M[Maintenance and integrity checker] --> S
 M --> B
 S --> O
 T --> P[PostgreSQL system state]
 D --> P
 Q --> P
 I --> P
 S --> P
 H[Stream / Task / Dynamic Table services] --> Q
 H --> P
 R[Recovery checkpoint and restore] --> P
 R --> C
 R --> O
 V --> P
```

Logical modules, not one mandatory microservice per box. Start with Rust workspace, gateway/control-plane processes, Ballista scheduler/executors, background worker group and persistent services. Keep shared state and API boundaries explicit. Catalog authority is sole mutation path for protected table mode. DataFusion executors do not hold catalog mutation/GC privileges. Metadata-only operations are native service work, not another compute engine.

### 25.4 Combined end-to-end data lifecycle

1. Client loads files/CDC via COPY/Pipe or typed API; gateway authenticates, resolves target UUID and mapping, stages replayable source range and durable batch. Accepted status is not committed status.
2. Compiler binds types, constraints, grants and source/target snapshot pins; registry verifies supported operation and codecs. Router chooses isolated local for eligible small reads or Ballista staged for distributed work. DML always enters transaction path. Worker writes unique immutable data files, optional change artifacts and attempt inventory; no direct commit.
3. Commit authority serializes validation for protected table, reloads ref and schema, checks constraints, rejects reserved/deleted paths and stale attempts, records dispatch intent and publishes atomic Iceberg snapshot. On ambiguity freeze and reconcile; do not retry blindly. Update session watermark; ingestion acknowledges/checkpoints only after verified commit. Change index derives from committed change evidence, not independent best-effort event publication.
4. Readers acquire snapshot pins before expiry can remove references, query same pinned schema and delete semantics, collect Arrow results. Query result fetch/reuse reauthorizes and validates cache key and policy revision. Release pins only after no active execution/retry can reference snapshot. Stream SELECT is non-consuming; task readiness evaluated and range claimed, sink commit reconciled, cursor CAS advanced only on verified effect.
5. Maintenance detects file/manifest/health issues, schedules low-priority distributed rewrite. Compaction logical contents unchanged and produces no CDC business change. Expiry considers pins/holds/consumers and only commits eligible metadata removal; physical GC uses complete ref graph, durable deletion reservation, commit guard and per-object proof. Integrity failure blocks cleanup. Data TTL is DML, not bucket expiry. Legal holds override deletion.
6. Governance and dependency graph record successful execution/commit lineage, quality and freshness. Object DDL saga reconciles both metadata authorities; stable UUID prevents attaching old dependencies to recreated names. Restore checkpoints retain exact objects, table refs, state/cursors and compatible keys; restore into isolated cluster, validate graph and reconcile before reopening writes and maintenance.

### 25.5 Additional hard gates

- **G7 ingestion + constraints:** Replay of source/target ranges produces no unreported gaps or duplicate effects under promised mode. Every write enforces declared constraints. Required StarRocks primary-key/upsert semantics are explicitly tested or migration blocked.
- **G8 storage safety + integrity:** SAFE/INTEG cases pass including pin/expiry race, late catalog request, GC reference resurrection, missing file and external bypass. No destructive maintenance until actual remote authority enforcement proven.
- **G9 object/language/driver contract:** Stable object IDs, DDL saga recovery, consistent supported types/errors and required client integration. No misleading SQL grammar-only capability.
- **G10 durable changes:** CDC artifacts linked to verified commit; non-consuming SELECT and consuming DML/Task tested; unknown sink outcome never advances cursor.
- **G11 recovery/security:** Restore drill verifies catalog-object-PG-cursor graph and keys; revocation, encryption, audit, secret and protocol controls pass. Business RPO/RTO and performance SLO approved.

### 25.6 Scope priority and dependency sequencing

| Milestone | V2 additions (in addition to original M0-M6 scope) | Must not enable until |
|---|---|---|
| M0 | Language contract and registry, basic protocol, source inventory, security baseline, explicit local/distributed routing | LANG-001/002/003/005 + original M0 tests |
| M1 | Atomic pin admission, v2 read/type roundtrip, integrity metadata check, stats | SAFE-001 + distributed scan/delete conformance |
| M2 | Commit authority, immutable file registration, bulk ingestion/replay, change artifact publication contract, unknown outcome recovery | TX2-004/005/007, SAFE-003/004/005, ING-001/002, KEY-001 applicable |
| M3 | CoW DML conflict validation, constraints/keys, CDC ingestion, DDL saga, stable object dependencies, time travel | TX2/KEY/DDL/OBJ required cases and source semantics; enforced keys gated |
| M4 | Reserved deletion protocol, full GC/expiry, scrubbing, advanced pruning/statistics and holds | All applicable SAFE/INTEG cases and maintenance tests; dry-run otherwise |
| M5 | Standard stream/event-level CDC, Pipe, Task AND, dynamic/materialized refresh, quality/lineage | CDC/ING/DDL/GOV tests for supported modes; unresolved cursor blocks |
| M6 | Driver suite, security hardening, verified checkpoint/restore, adaptive routing and workload benchmark, canary/rollback | G1-G11 and owner-approved SLOs on production-like cluster |
| Post-GA gated | Optional consumer groups/net-change, multi-table ACID, procedures, secondary indexes, clone, tiering and intelligent optimization | Dedicated ADR, feature tests and measured cost/safety, not promised by syntax |

Priority P0 is a cutover blocker for a workload that depends on that contract, not a promise that everything is implemented in M0. Security and safety design start early, not postponed to M6. M2 must already have safe writer/pin/unknown-commit protection even though destructive GC ships M4.

### 25.7 Unresolved research and production decisions

- Validate compatible pinned Rust/Iceberg/DataFusion/Ballista codecs and actual Polaris support for catalog requirements, commit evidence, staged create, credential scoping and optional multi-table endpoint; run compilation and real conformance tests.
- Select S3-compatible storage after object immutability, auth, version/delete, list consistency, encryption, backup and durability tests. Nova-exclusive mode may require restricting external catalog mutations; agree operational policy.
- Inventory actual StarRocks source semantics, data types, primary-key and partial-update workloads, ingestion connectors, BI latency and client protocols; no cutover for unsupported mandatory behavior. Confirm enforce-key baseline performance before enabling.
- Approve exact decimal result-type/cast and timezone behavior in language conformance matrix; verify upstream divergences are normalized or rejected.
- Choose source CDC partition ordering/transaction boundaries, before-image policies, retention and replay SLAs. Confirm business requirements for net-change vs event-level feeds.
- Agree required clients/driver versions, capacity, throughput/freshness/latency SLO, RPO/RTO, legal hold/audit and encryption/KMS policy. All illustrative thresholds must become signed workload-specific gates.

Primary references added for V2: https://iceberg.apache.org/spec/ (including identifier field IDs), https://github.com/apache/iceberg/blob/main/open-api/rest-catalog-open-api.yaml (optional REST capabilities must be verified against actual release), https://arrow.apache.org/docs/format/FlightSql.html . Detailed links and proposed-contract caveats appear in the subsystem documents. No new actual benchmark, source code audit, build, security certification or failure-injection result is asserted.
