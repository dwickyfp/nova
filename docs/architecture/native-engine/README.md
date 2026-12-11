# Native engine

Decisions and evidence for changing LakeSpace's analytical engine. Since the W5
cutover (owner decision, 7 December 2026) the Rust LakeSpace engine is the only
engine in the product path; StarRocks and Ranger were removed. Records in this
folder written before W5 describe the plan or state at the time they say.

- [ADR-001: Engine strategy](ADR-001-engine-strategy.md): owner decisions and
  open questions.
- [ADR-002: LakeSpace SQL dialect](ADR-002-lakespace-sql-dialect.md): the public SQL
  language of the planned Rust SQL frontend, a design target.
- [ADR-003: Access, protocol and platform](ADR-003-access-protocol-platform.md):
  the LakeSpace policy engine and Polaris RBAC replacing Ranger, the PostgreSQL user
  store, MySQL wire plus Flight SQL, migration of all tables to Iceberg v3, and
  single-host Compose.
- [ADR-004: Spark Connect on the LakeSpace gateway](ADR-004-spark-connect.md):
  proposed. Spark Connect for internal notebooks as a gateway protocol, with
  the [M7-S0 spike report](SPARK_CONNECT_S0.md) (capability matrix,
  evidence, risks, estimates, go/no-go).
- [Distributed workers](DISTRIBUTED_WORKERS.md): opt-in `lakespace-worker`
  scheduler and executors for the gateway's eligible reads, what stays on the
  gateway, and single-host measurements.
- [Identity assertion](IDENTITY_ASSERTION.md): the contract by which
  the app and the MySQL proxy open gateway sessions as a user or service
  principal without a password (ADR-003 D3.4).
- [Analysis](analysis/SUMMARY.md): summary, [plan](analysis/PLAN.md),
  [critique](analysis/CRITIQUE.md) and [gap against the codebase](analysis/GAP-VS-CURRENT.md).
- [Spec source](source/README.md): the v2.0 draft spec, status proposal.
- [Workload inventory](WORKLOAD_INVENTORY.md) and the [redacted corpus](corpus/README.md).
- [Analytical SQL research and acceptance cases](analytical-sql.md) and
  [prioritized dialect backlog](../production-refactor/DELIVERY_STATUS_AND_QA_BACKLOG.md#native-sql-dialect-delivery-order).
- [Benchmark harness](BASELINE.md): tooling only; no StarRocks baseline is run.
- [C1 exit report](C1_EXIT_REPORT.md): exit gate state and Engine Port coverage.
- [M1 exit record](M1_EXIT.md): distributed Iceberg reads, handoff items and
  ICE acceptance cases mapped to their tests.
- [M3 exit record](M3_EXIT.md): row-level DML and DDL, handoff items mapped
  to their tests, deferrals.
- [M3 update write amplification](M3_WRITE_AMPLIFICATION.md): what one
  UPDATE writes per format and mode (engine side; no StarRocks baseline).
- [Roadmap gap audit](ROADMAP_GAP_AUDIT.md): verified state of M0–M6 and
  W1–W5 on `main`, conformance coverage and prioritized gaps per lane.
- [StarRocks dependencies before W5](STARROCKS_DEPENDENCIES.md): what
  depended on StarRocks and Ranger before the cutover, by owning lane, and
  what could go before it.
- [W5 cutover execution plan](W5_CUTOVER_PLAN.md): readiness gates by
  lane, the window's ordered steps with a gate and rollback each, the point
  of no return and the rehearsals.
- [Native Snowflake reader](SNOWFLAKE_READER.md): accepted design for a
  read-only Snowflake linked database, postponed until after W5.
- [LakeSpace hybrid backend roadmap](../../roadmap/BACKEND_RUST.md) covers
  the post-W5 Rust front door, Python service boundary and route-by-route
  migration alongside the engine v2.1 waves.
- [StarRocks → Iceberg v3 table migration](TABLE_MIGRATION.md): cutover
  tooling that maps tables exactly or reports them, and verifies each copy
  by row count and content digest (ADR-003 D4).

## Phase C1 status

| Step | State | Evidence |
|---|---|---|
| S1 ADR and analysis | Merged (#272) | [ADR-001](ADR-001-engine-strategy.md) |
| S2 Workload inventory | Complete, code-based (#273); query-history corpus dropped, extractor kept as optional tooling | [WORKLOAD_INVENTORY](WORKLOAD_INVENTORY.md) |
| S3 Benchmark harness | Merged as tooling (#274) (product HTTP path or Engine Port); no StarRocks baseline is run (owner, 2026-11-30) | [BASELINE](BASELINE.md) |
| S4 Engine Port | Sessions merged: QueryService (#276), MySQL proxy (#278), Dataviz dataset service (#279), catalog browsing (#281), workloads (#282), auth and service principals (#286). Administration: group 1 merged (#291); groups 2 to 4 in review (#296, #302, #306) | `backend/app/sql_frontend/engine/` |
| S5 Type and error contract tests | Merged (#275); documents today's behavior only | `backend/tests/integration/sql_contract/` |

The C1 exit gate is met once administration groups 2 to 4 (#296, #302, #306)
merge. Every other gate item is merged (see the
[exit report](C1_EXIT_REPORT.md)). It no longer includes a StarRocks baseline
(owner, 2026-11-30: no StarRocks testing, focus on LakeSpace).

## Engine M0 status

On 2026-11-30 the owner started milestone M0 of the LakeSpace engine: the Rust
workspace lives on `main` under [`engine/`](../../../engine/README.md),
outside the product path. M0 covers the workspace and its CI gate, the port of
the proven research crates (Iceberg v3 scan, codecs and writes) and the
`lakespace-sql` frontend for the [ADR-002](ADR-002-lakespace-sql-dialect.md) dialect.

| Item | State |
|---|---|
| Workspace, toolchain pin, CI job, cargo-deny and SBOM | In review |
| `lakespace-sql` error catalog (ADR-002 §5) and conformance registry | In review |
| Port of `lakespace-iceberg`, `lakespace-iceberg-write` and their tests | Not started |
| `lakespace-sql` parser and admission validator | In review |
| `lakespace-sql` canonical type and function names | In review |
| `lakespace-sql` DataFusion planner hooks (queries, types, variant paths) | In review |
| `lakespace-sql` expression semantics (strict typing, checked overflow, exact decimals) | In review |
| `lakespace-sql` policy-injection hook for the LakeSpace policy engine | In review |
| `lakespace-sql` canonical functions on DataFusion (part of NSQL-FN-001) | In review |

Conformance status per ID, and the lane and wave that closes each unfinished
ID, is machine-readable in `engine/crates/lakespace-sql/conformance/registry.tsv`.
