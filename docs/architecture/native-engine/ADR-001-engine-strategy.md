# ADR-001: Engine strategy

- Status: accepted for Q1, Q2, Q4 (direction), Q10, Q12, Q13 and Q14. Q3, Q5 to Q9
  and Q11 are open. The Q4 dialect details are pending research.
  No StarRocks testing is done for the engine change (owner, 2026-11-30): the
  StarRocks baseline is not run and verification item V1 is dropped. Phase C1
  (steps S1 to S5 below) is in progress; nothing in this ADR changes product
  behavior.
- Date: 2026-11-30.
- Scope: the analytical engine behind Nova's governed SQL. StarRocks remains
  the only engine in the product path until a later ADR approves otherwise.
- Inputs: the NOVA NATIVE ENGINE SPEC v2.0 draft in [source/](source/README.md)
  and the analysis in [analysis/](analysis/SUMMARY.md). The spec is a
  proposal. It is not an approved plan, and its thresholds, syntax and
  interfaces are design targets, not measured behavior.

## Context

The v2.0 spec proposes replacing StarRocks with DataFusion and Ballista, a new
Rust SQL frontend, Apache Iceberg v2 tables and an Apache Polaris catalog. The
analysis found:

- Several spec decisions conflict with current Nova contracts in the root
  [AGENTS.md](../../../AGENTS.md): StarRocks authenticates users, Ranger in the
  patched StarRocks FE governs data, each session has exactly one active role,
  `backend/app/sql_frontend/` owns SQL syntax, clients use the MySQL protocol
  through the proxy, and production is one Compose file
  ([CRITIQUE §1.1](analysis/CRITIQUE.md#11-conflicts-with-current-nova-contracts)).
- The upstream write path is not released. iceberg-rust 0.11.0 ships only
  `fast_append`; overwrite and row-delta are unmerged pull requests. The
  Ballista Iceberg integration is unpublished, reads only, plans one task per
  scan and serializes storage credentials in plain text
  ([CRITIQUE §2](analysis/CRITIQUE.md#2-upstream-assumptions-checked-on-2026-11-30)).
- Nova is coupled to StarRocks as its user store, policy enforcement point,
  public SQL dialect, client protocol, storage, transaction manager and task
  scheduler ([GAP §0](analysis/GAP-VS-CURRENT.md#0-coupling-to-starrocks)).
- No measured baseline exists, so performance gates such as "within 1.5x of
  StarRocks p95" have no reference value yet.
- The analyst's estimate for the full replacement is about 100 to 170
  person-months. This is an estimate, not a measurement.

## Decision

The owner decided on 2026-11-30:

| # | Question | Decision |
|---|---|---|
| Q1 | Main goal of the engine change | **Own the engine and drop StarRocks and the JVM** (goal T5 in [PLAN §1](analysis/PLAN.md#1-goals)). |
| Q2 | Strategy | **Option C now, plus a time-boxed option B research track.** StarRocks stays the only product engine. Research runs outside the product path and ends in a go/no-go decision. |
| — | First step | **Start the first safe step now** (Phase C1, S1 to S5), with each pull request merged once ready. |
| Q10 | Team for R1/R2 | **A separate coding agent with weekly owner review.** R1/R2 are not part of Phase C1. |
| Q12 | Language scope of "full Rust" | **The engine and the SQL layer are Rust. The app and AI layer (API, Studio, Neva, Dataviz backend) stays Python.** |
| Q13 | Owner of the SQL language in the end state | **A Rust SQL frontend inside the engine replaces the Python `sql_frontend`.** The end state has one parser, not two. Until that replacement is approved and cut over, `backend/app/sql_frontend/` stays the only owner of SQL syntax, binding and policy. |
| Q4 | Public SQL dialect | **Nova builds its own SQL dialect, modelled on Snowflake SQL** (clean, consistent, easy to understand). StarRocks compatibility is not the target, and SQL saved in the old syntax needs no migration path (consequence 7). This decides the direction only: the syntax and semantics come from a separate dialect research proposal and need their own approval. |
| Q14 | Iceberg table format | **Nova uses the latest Iceberg table format, version 3** (deletion vectors, row lineage, the v3 types). This applies to every Iceberg table Nova manages, on any engine. |
| — | Engine Port (S4) | **`EngineSession` is the app-to-engine boundary that the Python app layer keeps using after the frontend moves to Rust:** connect as the caller, execute, catalog introspection, output schema, capability and transaction runner. It contains no parser or planner logic. StarRocks is the only implementation for now. |

Consequences of these decisions:

1. StarRocks remains the only compute engine in the product path. No second
   engine, routing flag, opt-in mode or parallel old/new path is added in
   Phase C1.
2. Phase C1 builds what every option needs: this ADR, a workload inventory, a
   benchmark harness that can drive any engine through the Engine Port, an
   Engine Port with one StarRocks implementation, and type and error contract
   tests. On 2026-11-30 the owner decided that no StarRocks tests are needed
   for the engine change and that work focuses on Nova: no StarRocks baseline
   is run and no new StarRocks-specific work starts. The Engine Port stays in
   scope because it is the seam where the Nova engine plugs in.
3. The research track (R1 isolated DataFusion/Ballista spike, R2 Track B
   benchmark) runs in a separate repository or worktree with an
   owner-approved stack. It must not duplicate Nova's FE/BE stack and must
   not enter the product path.
4. After R2 the owner chooses: stop at C, continue a limited B, or start A
   with an approved team and budget. The criteria to move to A are in
   [PLAN §2](analysis/PLAN.md#recommendation-c-now-plus-a-time-boxed-b-research-track).
5. Because the long-term goal is T5, Phase C work must not deepen StarRocks
   coupling where a neutral owner already exists. New engine access goes
   through the Engine Port once it exists.
6. Because Nova's Iceberg tables are format v3 (Q14), every Iceberg path Nova
   uses for managed tables must read and write v3, and its support is checked
   on the Nova engine's Iceberg stack before use. StarRocks Iceberg v3 support
   is not verified: the owner dropped that check (V1) with StarRocks testing,
   so the StarRocks Iceberg catalog has no v3 evidence and is not a managed v3
   path unless that decision is revisited.
7. Because Nova moves to its own dialect on the Rust engine (Q4), the owner
   decided on 2026-11-30 that no migration or conversion path for SQL saved
   in today's StarRocks dialect is required. Existing worksheets, tasks,
   pipes, Dataviz datasets, dashboards, semantic views, notebooks and
   generated SQL in the old syntax do not constrain the new dialect's design.
   Until the new dialect and engine are approved and cut over, today's
   dialect stays the only product dialect and `sql_frontend` stays its owner;
   no rewrite proxy and no second dialect run in parallel. The S5 contract
   tests document today's behavior only. They are not compatibility targets
   for the new dialect or engine.
8. Because the SQL layer moves to Rust (Q12, Q13), the Engine Port stays
   free of parsing and planning. Python callers hand it SQL that the current
   frontend already validated and authorized; a future Rust engine accepts
   the same calls. The Rust frontend arrives only through a later approved
   replacement, never as a second parser beside `sql_frontend` in the product
   path. It implements the Nova dialect (Q4).

### Phase C1 steps

| Step | Output | Exit evidence |
|---|---|---|
| S1 | This ADR and the analysis copy | Docs checks |
| S2 | `WORKLOAD_INVENTORY.md`, code-based | Feature and workload inventory from code. The query-history corpus was dropped on 2026-11-30, and its read-only, redacted extractor stays as optional tooling |
| S3 | `backend/tests/benchmark/engine/` following [BENCHMARK_PROTOCOL](source/BENCHMARK_PROTOCOL.md) | Harness delivered as tooling; it runs through the product HTTP path or the Engine Port. No StarRocks baseline is run (owner, 2026-11-30) |
| S4 | `EngineSession` protocol in `backend/app/sql_frontend/` with exactly one StarRocks implementation; callers migrated one module group per pull request | Consumer tests unchanged and green; no behavior change |
| S5 | Type and error contract tests in `backend/tests/integration/sql_contract/` | Decimal, timestamp/DST, NULL ordering and overflow behavior of the pinned StarRocks image recorded as tests (documentation of today's behavior, not a compatibility target; see consequence 7) |

C1 exit gate: the inventory is complete; the Engine Port covers QueryService,
the MySQL proxy, the Dataviz dataset service and assistant `query_execute`;
all Nova backend gates are green. A signed-off StarRocks baseline was removed
from the gate on 2026-11-30 (owner: no StarRocks testing, focus on Nova).

S4 was held briefly while Q12 and Q13 were open and resumed with the narrower
boundary above. On 2026-11-30 the owner added an administration surface to S4.
It is a separate, explicitly privileged port interface, apart from the caller
session, so that administration can later move to the Nova engine. It covers
root and system-pool access, users and roles, AI functions, the migration
target and the export CLI. It is purpose-scoped like service-principal
sessions and audited, and StarRocks stays its only implementation. The sign-in
credential check stays with Q6, and external source clusters stay outside the
port.

## Open decisions

Each open question lists the analyst's recommendation. A recommendation is not
a decision. Options are summarized from [PLAN §6](analysis/PLAN.md#6-owner-decisions).

| # | Question | Options | Recommendation | Why |
|---|---|---|---|---|
| Q3 | Iceberg/Polaris as a managed format on top of StarRocks (Phase C2) | (a) yes, opt-in per object for new tables; (b) yes, default for new tables; (c) not yet | **(a)** after R2 | Gives an open format and Track B data without changing existing tables. Today the product path rejects `CREATE EXTERNAL CATALOG` for Iceberg ([INFRA](../starrocks-compat/INFRA.md)), so C2 needs user identity and Ranger on Iceberg first. StarRocks Iceberg v3 support is unverified (V1 dropped). |
| Q5 | Client protocol | (a) keep the MySQL protocol (proxy) as required; (b) add Flight SQL/ADBC beside it; (c) replace with Flight SQL/REST | **(a)** now, **(b)** only after R2 | BI and JDBC clients and the notebook `novaduck` path depend on the MySQL proxy. |
| Q6 | Authentication if StarRocks is replaced | (a) external IdP (OIDC/LDAP); (b) a Nova user store in PostgreSQL; (c) defer and keep StarRocks | **(c)** until R2, then **(a)** if A or B is chosen | Changes the "StarRocks authenticates Nova users" contract; deciding before R2 adds risk without evidence. An IdP avoids building a password store. |
| Q7 | Ranger | (a) keep Ranger as policy store and decision point and build an equivalent evaluator for a new engine; (b) replace with a Nova policy engine; (c) keep Ranger in the StarRocks FE | **(c)** during C, **(a)** if a new engine is approved | Ranger semantics (allow/deny/exceptions, row filters, masks, user attributes) must match exactly. An evaluator must pass equivalence tests against the patched FE and fail closed. |
| Q8 | Two engines during a transition | (a) yes, explicit routing per object; (b) no, full cutover only; (c) only for research outside the product path | **(c)** until R2; revisit (a) at the R2 decision | The root contract forbids parallel old/new behavior unless explicitly required. Per-object routing is the only safe form if B continues. |
| Q9 | Production topology | (a) one single-host Compose file; (b) multi-host Compose; (c) Kubernetes | **(a)** | Matches the accepted production target. Kubernetes is a scope change the spec assumes but does not justify. |
| Q11 | Multi-tenancy (`tenant_id`) | (a) no, one organization per deployment; (b) yes, as a separate design | **(a)** | `nova_meta` has no `tenant_id`; the spec adds a product requirement inside an engine project. |

## Dropped verification items

| # | Item | State |
|---|---|---|
| V1 | StarRocks Iceberg catalog support for format v3 on the pinned image | **Dropped on 2026-11-30** with all StarRocks testing for the engine change. What the docs showed: v3 row-lineage columns are queryable from StarRocks 4.1 ([Iceberg metadata tables](https://docs.starrocks.io/docs/data_source/catalog/iceberg/iceberg_meta_table/)); the [Iceberg catalog page](https://docs.starrocks.io/docs/data_source/catalog/iceberg/) does not cover v3 deletion vectors or v3 writes; [StarRocks#63819](https://github.com/StarRocks/starrocks/issues/63819) is closed as not planned. |

The Nova engine's Iceberg stack (iceberg-rust and DataFusion in the research
track) is checked for v3 read, deletion vectors, row lineage, writes and types.

## Alternatives considered

- **Option A, full replacement now.** Rejected for now: upstream write paths
  are unreleased, no baseline exists, and the estimated cost would hold the
  product roadmap or require two parallel teams.
- **Option B directly in the product path.** Rejected for now: it needs Q8,
  equivalent Ranger evaluation and identical semantics across two engines,
  none of which exists.

## Follow-up

- Record each owner answer for Q3 to Q13 in this ADR with its date.
- Track C1 progress in the [native engine index](README.md#phase-c1-status)
  as checkpoints. C1 is complete only when its exit gate passes.
