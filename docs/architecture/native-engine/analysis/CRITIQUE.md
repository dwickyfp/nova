# Critique: NOVA NATIVE ENGINE SPEC v2.0 <!-- rebrand-r8: keep (title of the verbatim source spec) -->

Analysis date: 2026-11-30. All web sources were accessed on 2026-11-30;
release dates are given per item. Codebase references use commit `9a6c5749`.
Line references describe that commit and may drift; verify them in source
before relying on them.

## Overall assessment

As a **data-safety design document**, the spec is strong. It is honest about
upstream limits, rejects "parser-only features", separates accepted from
committed, requires reconciliation for unknown commits and defines a fair
benchmark protocol. These parts are worth keeping whatever engine is chosen.

As a **plan to replace LakeSpace's core engine**, it is not ready:

1. The spec was written without looking at LakeSpace ("No existing LakeSpace code has
   been inspected", handoff H15). Several decisions directly contradict
   LakeSpace's running architecture contracts: authentication, Ranger, one active
   role, the MySQL protocol, the StarRocks dialect and the Compose topology.
2. Its upstream baseline was already out of date a week after it was
   written, and the upstream gaps are wider than it admits. Upstream Rust
   Iceberg writes are only `fast_append`; UPDATE/DELETE/MERGE and compaction
   are not released.
3. Its scope is building a new distributed database (lakehouse,
   transactions, CDC, maintenance and client protocols) and then moving all
   of LakeSpace onto it. That is multi-year work for a database engine team. The
   spec gives no effort estimate.

## 1. Internal inconsistencies, gaps and ambiguities

### 1.1 Conflicts with current LakeSpace contracts

| # | Spec | LakeSpace today (evidence) | Impact |
|---|---|---|---|
| K1 | LakeSpace's own IAM, "organization → project → catalog …", users with multiple roles (Master §10.3) | Root contract: "StarRocks authenticates LakeSpace users. Do not create another user/password store. Preserve … exactly one named active role". Login goes directly to StarRocks: `backend/app/modules/auth/service.py`. | Replacing StarRocks means LakeSpace **must** have a new user store or IdP, which breaks the current contract and needs an explicit owner decision. The spec's multi-role model also contradicts the single active role. |
| K2 | Governance = "LakeSpace IAM, integrated with Polaris catalog authorization" (GOV §1). **Ranger is not mentioned once** in 15 files. | All user-data authorization (permissions, row filters, masks, user attributes) runs in Ranger inside the patched StarRocks FE: `patches/starrocks/4.1.4-ranger-active-role.patch`, `4.1.4-ranger-rpc-context.patch`, `docs/arch-08-ranger-authorization.md`, policy compiler `backend/app/integrations/ranger/compiler.py`. | The Ranger plugin runs in the JVM. DataFusion cannot load it. LakeSpace would need its **own Ranger policy evaluator** (resource matching, allow/deny with exceptions, row filters, masks, user attributes) injected into the logical plan, with Ranger semantics replicated exactly. |
| K3 | A LakeSpace SQL frontend **in Rust** on `sqlparser-rs` (Master §0.1, §3.2; SQL §1) | The production frontend is Python: a vendored StarRocks ANTLR grammar (`backend/app/sql_dialect/grammar/StarRocks.g4`, with LakeSpace blocks) and AST/binding/planning/rules/execution in `backend/app/sql_frontend/`. Contract: "Do not create a parallel … parser, planner, authorization engine …". | Two frontends mean two sources of semantic truth. If Rust replaces Python, every Python consumer (QueryService, proxy, assistant, viz, ontology using `StarRocksParser` in `backend/app/modules/ontology/derived.py`) is rewritten. The spec does not choose between porting, wrapping (FFI) or discarding. |
| K4 | Lexical rules: **double-quoted** identifiers, unquoted folded to lower case (SQL §2) | LakeSpace generates MySQL/StarRocks backtick SQL everywhere: Dataviz compiler `backend/app/modules/viz/compiler.py`, semantic compiler `backend/app/modules/agents/semantic/compiler.py`, `views/router.py`. Saved worksheets, tasks, pipes and dashboards are in the StarRocks dialect. | Every saved SQL text and every SQL generator breaks unless LakeSpace keeps a StarRocks dialect mode. The spec's `compatibility.json` lists differences but is not an execution path. The root contract forbids a "generic SQL dialect-rewrite proxy". |
| K5 | Client protocols: REST and Flight SQL; PG wire optional; **no MySQL protocol** (CLIENT §1) | LakeSpace provides a MySQL proxy (`backend/app/proxy/server.py`, `docs/arch-07-mysql-proxy.md`). The notebook kernel uses the DuckDB `mysql` extension through it (`docker/notebook-runtime/lakespace_runtime/kernel.py`). | All MySQL BI/JDBC clients and `lakespace` break, unless LakeSpace builds a MySQL-protocol gateway on the new engine, which the spec does not include. |
| K6 | `deploy/compose|kubernetes|helm` layout, separate scheduler pools, replicated Polaris (Master §15.2, §20.1) | "The accepted production target is one Compose file … Do not add KVM, Kata, Kubernetes or separate hosts without an approved scope change" (`AGENTS.md`, Runtime). | Needs an explicit scope decision. |
| K7 | Every metadata table has `tenant_id` and multi-tenant RLS (Master §12.3) | `lakespace_meta` has no `tenant_id` (0 occurrences in `backend/app` and `backend/metadata_migrations`). LakeSpace is single-organization with per-role governance. | Multi-tenancy is a new product requirement hidden in an engine spec. |
| K8 | Stream journal: change artifacts written before the Iceberg commit, linked by commit proof; derived PG index (CDC §2) | LakeSpace Streams write journal, lineage and source changes in **one StarRocks transaction** (`backend/app/modules/streams/capture.py`). Root contract: "Stream journal that must commit with analytical data → The same StarRocks transaction". | The spec drops an existing atomic guarantee and replaces it with a two-system protocol plus reconciliation. Equally safe if built correctly, but more complex. |
| K9 | Task: `schedule AND stream_ready`, conditions are **conjunctions** (Master §9.6) | LakeSpace compiles `WHEN` into an `and/or/not` tree over `has_data(stream)` (`backend/app/modules/task_orchestration/stream_when.py`), including stream-triggered tasks without a schedule. | The spec would **remove** OR/NOT and stream-triggered tasks. |
| K10 | External tables are files only (Parquet; CSV/JSON later) (Master §5.4) | LakeSpace has PostgreSQL/Snowflake external catalogs through the StarRocks JDBC catalog (`backend/app/modules/catalog/sources/base.py`, patch `4.1.4-jdbc-snowflake.patch`, `docs/10-external-catalogs.md`). | Query federation to PostgreSQL/Snowflake disappears. DataFusion has no built-in Snowflake connector. |

### 1.2 Inconsistencies inside the spec

1. **AQE plus retry.** Master §4.5 says staged mode "Supports AQE and selected
   retries" and DIST-004 requires "recovery or explicit terminal failure".
   Current Ballista docs: AQE is **on by default**, but "a job that loses the
   output of a stage that has already finished fails instead of rerunning the
   stage" (#1986). AQE and retry cannot both be had yet; the spec must pick an
   explicit default.
2. **Rust core vs Python application.** The spec puts the compiler,
   governance, coordinator and stream/task service in Rust but keeps "Python
   for LakeSpace app/AI layer". The boundary between them (API, who holds the AST,
   how the assistant validates SQL) is not defined. Today the assistant uses
   the same parser as the engine path.
3. **One engine vs local DataFusion.** ADR-V2-01 allows "isolated local
   execution" for small queries; the spec also forbids execution in the
   gateway. That isolated local runtime does not exist in the §15.1 topology.
4. **Polaris as the only mutator vs `SHARED_EXTERNAL`.** Protected mode keeps
   catalog mutation credentials only in the commit authority; goal §1.2-12
   also promises portability to external engines. Both can only hold per
   table, and how the owner chooses per table is not defined.
5. **Iceberg v2 baseline vs credential safety.** Ballista Iceberg sends
   `FileIO` with plain-text credentials. The spec rightly says LakeSpace must build
   its own connector but still names the "Ballista Iceberg plugin" as a
   starting point in places (README §3).
6. **`READ COMMITTED`.** TXN §1 forbids that label unless semantics match. BI
   MySQL/JDBC clients usually send `SET TRANSACTION ISOLATION LEVEL`/`BEGIN`,
   and the spec rejects `BEGIN`. BI drivers that open transactions
   automatically will fail. An explicit "benign no-op" policy for read-only
   sessions is needed.
7. **Candidate numbers without a basis.** 64 MiB route threshold, 7-day grace,
   1.5x p95, at least 70% throughput. The spec calls them proposals, but no
   measured LakeSpace StarRocks baseline exists.
8. **Test volume vs ordering.** About 150 test IDs plus B1 to B21. Safety
   tests need a real object store and catalog with fault injection, while the
   spec (consistent with LakeSpace's `AGENTS.md`) forbids duplicate stacks. Who
   provides the chaos environment, and when, is not answered.

### 1.3 Gaps (not discussed)

- **Authentication and user lifecycle** (login, password policy, password
  change, SSO). LakeSpace changes passwords through StarRocks today.
- **Ranger** (see K2) and the bootstrap/ACCOUNTADMIN guard.
- **StarRocks features LakeSpace already exposes:** async materialized views and
  query rewrite (`backend/app/modules/views/`, Autopilot), resource groups,
  bitmap/bloom indexes, Routine Load from Kafka, Broker Load,
  `BACKUP/RESTORE SNAPSHOT`, cluster monitor (`SHOW BACKENDS/FRONTENDS`),
  Java UDFs (`backend/java-udf`), query profiles, the compaction manager and
  storage volumes. Each has UI pages and user docs.
- **Application migration:** Studio, Dataviz, Astro/assistant tools, the
  semantic layer, ontology, notebooks, the ML engine and tasks/pipes. The
  spec covers data and SQL migration (§18) only, not the more than 180
  application files that call StarRocks.
- **User-facing SQL in `/docs`.** Every SQL page in the product docs uses
  the StarRocks dialect.
- **Team size and duration.**
- **Operational storage cost** on one host: Iceberg, snapshots, change
  artifacts, staging and result spool compared with StarRocks BE local
  storage. B2-COST mentions it without starting assumptions.

### 1.4 Ambiguities to resolve before further design

- "LakeSpace SQL dialect proprietary": StarRocks-compatible (today's user syntax),
  sqlparser-rs `GenericDialect`, or a new dialect? This decides whether users
  can migrate without rewrites.
- "Protected table mode": the default for all managed tables, or opt-in per
  table?
- Does StarRocks remain during the transition (two engines) or is there a
  big-bang cutover? §18 implies shadow/canary; H0.4 forbids a permanent
  second engine without defining "permanent".

## 2. Upstream assumptions checked on 2026-11-30

| Component | Spec claim or assumption | Upstream state on 2026-11-30 | Source |
|---|---|---|---|
| Ballista version | 55.0.0 with DataFusion 55.1 as baseline | **Ballista 56.0.0 released 2026-11-29**; 55.0.0 (Oct 6), 54.1.0 and 54.0.0 still listed as active. Only the newest branch is maintained. | https://release-catalog.apache.org/datafusion-ballista/index.html; https://datafusion.apache.org/ballista/user-guide/versioning.html |
| Ballista compatibility | a major upgrade is a project | Correct. Ballista majors follow DataFusion majors, the plan format can change between majors, and mixed-major client/scheduler/executor are rejected. Major cycle about 6 to 8 weeks (54.0 Jul → 55.0 Oct → 56.0 Nov). | versioning.html (same) |
| DataFusion | 56.0.0 released Nov 22 | Correct. 55.3.0 (Nov 17) and 54.2.0 also active. | https://release-catalog.apache.org/datafusion/index.html |
| iceberg-rust | "latest 0.10.1; DataFusion adapter 52.x" | **v0.11.0 released 2026-11-03**, moving to DataFusion **54.0 → 54.1**. The DataFusion adapter now lives in the separate **`apache/datafusion-iceberg`** repository (no releases published, pins an iceberg-rust git revision, preparing for DataFusion 56). | https://github.com/apache/iceberg-rust/releases; https://github.com/apache/datafusion-iceberg |
| iceberg-rust write actions | an Iceberg `rewriteFiles` equivalent, CoW UPDATE/DELETE/MERGE in M3, compaction in M4 | The released `iceberg::transaction` module has only **FastAppend**, ExpireSnapshots, UpdateSchema, UpdateProperties, ReplaceSortOrder, UpdateStatistics, UpdateLocation and UpgradeFormatVersion. **Overwrite** (PR #3300) and **RowDelta** (PR #2203) are not merged. A third-party fork states "Upstream 0.11.0 only has fast_append, which rejects delete files." Epic #2269 "Implement Missing Write Actions" is open. | https://rust.iceberg.apache.org/api/iceberg/transaction/index.html; https://github.com/apache/iceberg-rust/pull/2203; https://github.com/apache/iceberg-rust/pull/3300; https://github.com/apache/iceberg-rust/issues/2269 |
| iceberg-rust read correctness | v2 position/equality deletes "must be correct" | v0.11.0 still fixes "keep rows with a null equality-delete column value" (#2781) and a "lost-wakeup hang when waiting for a positional delete load" (#2859). The delete path is newly mature. The spec rightly requires differential tests against Iceberg Java. | v0.11.0 release notes |
| Ballista Iceberg | experimental, read-only, one task per scan | Confirmed and worse: the crate "is not published yet", depends on **unreleased** revisions of iceberg-datafusion and iceberg-rust, needs Rust 1.95. Limits: reads only, no metadata tables, one task per scan, **no encrypted tables**, **storage credentials travel in plain text** in the serialized `FileIO`, views pin the version at creation, the catalog lists tables once. | https://datafusion.apache.org/ballista/user-guide/iceberg.html |
| Ballista AQE | AQE in staged mode plus retry | AQE on by default (epic #2092, closed). Known gaps: executor failure on the AQE path fails the job (#1986); no runtime hash/sort-merge join switch (#1988); no runtime aggregation switch (#1989). | https://datafusion.apache.org/ballista/user-guide/tuning-guide.html; https://github.com/apache/datafusion-ballista/issues/2092 |
| Ballista scheduler HA | one scheduler per pool; active-active is future work | The spec admits the History Server does not recover active jobs, so every scheduler restart cancels running queries and LakeSpace must build a durable coordinator. | https://datafusion.apache.org/ballista/user-guide/history-server.html |
| Ballista Flight SQL | no default authentication, do not expose | Consistent with the Ballista docs. The spec's mitigation is correct. | https://datafusion.apache.org/ballista/user-guide/flightsql.html |
| Polaris | 1.9.0; policies without execution | **Polaris 1.9.1 released 2026-11-29.** Confirmed: "Polaris stores and resolves these policies but does not run the maintenance operations itself". | https://polaris.apache.org/downloads/; https://polaris.apache.org/releases/1.9.1/policy/ |
| Polaris idempotency / multi-table commit | "optional REST capability, verify" | Correctly not assumed. Unknown-commit reconciliation must therefore use an **operation marker in the snapshot summary** plus re-reading history, which needs real tests against Polaris. Beyond `assert-ref-snapshot-id` there is no other fence. | Iceberg REST catalog OpenAPI |
| Object store | RustFS for the PoC, evaluate Ozone | LakeSpace already uses MinIO and an `iceberg-rest` fixture in the development Compose file. Changing the object store is a separate, unnecessary decision. | codebase |
| StarRocks and Iceberg | (not discussed as an alternative) | StarRocks supports the **Iceberg REST catalog including Polaris** and **INSERT into Iceberg**. The spec's Track B relies on this. | https://docs.starrocks.io/docs/data_source/catalog/iceberg/ |

**Conclusions from the upstream check:**

- **Read path maturity:** DataFusion is mature as a single-node library.
  Distributed Iceberg in Ballista is **pre-release**. LakeSpace would build its own
  scan connector, codec and credential integration, as the spec says, on APIs
  that move every 6 to 8 weeks.
- **Write path maturity:** underestimated. For M3 (CoW UPDATE/DELETE/MERGE)
  and M4 (compaction as file rewrites), LakeSpace must write its own **snapshot
  producer**: manifest rewrites with DELETED/EXISTING status, sequence
  numbers, `validate_from_snapshot` conflict checks and summary metrics, or
  fork iceberg-rust. This is the hardest part of Iceberg and has repeatedly
  caused corruption bugs in other implementations.
- **Churn risk:** three upstreams move with separate major versions. Finding
  a compatible combination is already the M0 gate (DISC-003/004). Every new
  major means re-upgrading across three projects plus LakeSpace's own codec.

## 3. What is lost compared with StarRocks

| Area | StarRocks (used by LakeSpace today) | LakeSpace Native (spec) | Assessment |
|---|---|---|---|
| **Small BI latency** | BE local storage and data cache, pipeline engine, CBO, vectorized C++; sub-second dashboards | Object store, manifest planning and (staged) shuffle to disk; local router for small queries | The spec makes "sub-second 100+ user BI parity" a non-goal. A 1.5x p95 target is optimistic without data cache and MV rewrite. **The most likely regression.** |
| **Primary-key tables / upsert** | PK tables with partial update, delete-and-insert, point lookup | CoW full-file rewrite; MoR deferred; enforced PK as scan/anti-join under the commit gate | Admitted by the spec. Write amplification rises sharply for LakeSpace Streams (upsert by key) and CDC ingestion. |
| **Materialized views and query rewrite** | Async MVs, scheduled refresh, transparent rewrite (used by Autopilot) | Dynamic Table full refresh (M5), MV rewrite P1, indexes P2 | Lost until P1/P2. Autopilot loses its main action. |
| **Indexes** | Bitmap, bloom, ngram bloom, sort key, zone map | Iceberg metrics and page index/bloom (P1), secondary indexes (P2) | Partly lost. |
| **Concurrency** | FE HA (leader/follower/observer), resource groups, query queue | One scheduler per pool, LakeSpace admission (not built), no scheduler HA | Weaker. |
| **Transactions** | Multi-statement `BEGIN/COMMIT` in one database (used for Streams capture and composite plans, `sql_frontend/execution/transactions.py`) | One table per statement; `BEGIN` rejected | **Functional regression.** Composite transaction plans and Streams capture must be redesigned. |
| **Built-in ingestion** | Routine Load (Kafka), Broker Load, Stream Load, Pipe, `INSERT FROM FILES` | All rebuilt (ING spec) | Large effort. |
| **Federation** | JDBC catalogs (PostgreSQL/MySQL/Snowflake), Hive/Iceberg/Paimon/Delta catalogs | External Parquet and Iceberg | Lost. |
| **Authorization** | Ranger plugin in the FE (patched by LakeSpace), row filters, masks | Must be rebuilt | See K2. |
| **Operational maturity** | Long production history, snapshot backup, profiles, tooling, large community | Pre-release components plus new LakeSpace services; no runbooks | SRE load moves entirely to the LakeSpace team. |
| **Protocol** | MySQL protocol, HTTP SQL API | Flight SQL/REST | MySQL/BI clients lost (K5). |

**What is gained:** full ownership of language and engine (no JVM patches),
an open Iceberg format readable by other engines, a Rust stack without a JVM
in the query path, operator extensibility, and a permissive licence without
vendor dependence. These are real, but most can be had **without** replacing
StarRocks: StarRocks can use Iceberg/Polaris today, and language ownership is
already in LakeSpace's `sql_frontend/`.

## 4. Effort and team size

The spec lists 8 roles (§19.1) without headcount or duration. These are the
analyst's estimates to reach GA with the spec's gates; they are **estimates,
not measurements**, and the ranges are deliberately wide.

| Package | Main content | Person-months |
|---|---|---|
| M0 | Rust workspace, DF/Ballista/iceberg compile matrix, gateway, sessions, base parser/binder/type system, Ballista with ≥2 executors, Parquet, result streaming | 8–14 |
| M1 | Polaris adapter, pin admission, `LakeSpaceDistributedIcebergScan`, v2 deletes, codec, differential conformance against Iceberg Java | 10–16 |
| M2 | Distributed writer, write intent, commit authority, unknown-commit reconciliation, COPY/batch ingestion, change artifacts | 10–16 |
| M3 | Overwrite/row-delta snapshot producer (not upstream), CoW UPDATE/DELETE/MERGE, constraints, DDL saga, time travel, CDC ingestion | 14–24 |
| M4 | Health, compaction (file rewrites), expiry, orphan GC with reservations, integrity scrub | 10–16 |
| M5 | Port LakeSpace Streams/Tasks/Pipes to the new engine, Dynamic Tables, lineage/quality | 8–14 |
| M6 | Flight SQL/JDBC, security hardening, mTLS, spill encryption, DR drill, benchmarks B1–B21, data migration with shadow/canary | 16–28 |
| Ranger | Equivalent Ranger evaluator (permissions, row filters, masks, user attributes) and equivalence tests against the patched FE | 6–12 |
| Auth | New user store/IdP, user and role migration, ACCOUNTADMIN guard | 3–6 |
| LakeSpace applications | QueryService, MySQL proxy (if kept), Studio/assistant tools, Dataviz/semantic compiler, ontology, notebook `lakespace`, ML, Autopilot, monitoring, backup, `/docs` | 14–26 |
| **Total** | | **about 100–170** |

That means **8 to 12 senior engineers** (at least 4 to 5 with database
internals, Rust or Iceberg experience) for **18 to 30 months** to GA. Coding
agents speed up writing code but not the work that dominates database
engineering: differential correctness checks, chaos and fault injection on a
real cluster, soak tests, GC/commit safety review and upgrades across three
moving upstreams.

During that time StarRocks still runs and LakeSpace features are still built on
it, so costs are doubled, or the product roadmap stops for 1.5 to 2.5 years.

## 5. What to keep from the spec, whatever is decided

1. **The benchmark protocol** (Tracks A to D, canonical correctness oracle,
   environment manifest, cold/warm, open vs closed loop). It can measure
   StarRocks today.
2. **Unknown-commit discipline** (`COMMIT_OUTCOME_UNKNOWN`, reconcile, never
   replay). Matches LakeSpace's root contract.
3. **Feature registry and "no parser-only capability".** Already aligned with
   `sql_frontend/capabilities/`.
4. **Storage safety for Iceberg** (pins, reservations, `SHARED_EXTERNAL`
   mode). Required whenever LakeSpace uses Iceberg through any engine.
5. **Quiesced checkpoint recovery** across PostgreSQL, the catalog and
   objects.
