# Plan: changing LakeSpace's core engine

Analysis date: 2026-11-30. Based on [CRITIQUE](CRITIQUE.md) and
[GAP-VS-CURRENT](GAP-VS-CURRENT.md). All durations and effort figures are
analyst estimates, not measurements. Owner decisions are recorded in
[ADR-001](../ADR-001-engine-strategy.md).

## 1. Goals

The spec combines several different goals. Each has its own cheapest path:

| Goal | Requires replacing StarRocks? |
|---|---|
| T1. LakeSpace owns SQL language, semantics, errors and capabilities | **No.** Already in `backend/app/sql_frontend/`; strengthen it (type contract, SQLSTATE errors, registry). |
| T2. Open table format (Iceberg) and a Polaris catalog, portable to other engines | **No.** StarRocks supports Iceberg REST/Polaris and INSERT into Iceberg. |
| T3. Native Stream/Task/Pipe/Dynamic Table | **No.** LakeSpace already runs Streams, Tasks and Pipes on StarRocks; Dynamic Tables can be built on them. |
| T4. Automatic table maintenance | Not for StarRocks native tables (the engine manages them). Iceberg tables need a maintenance engine whatever the query engine. |
| T5. Drop the JVM and FE patches; an embeddable, extensible Rust engine | **Yes.** The only goal that truly requires a replacement. |
| T6. Better cost or performance | **Unknown.** No measured LakeSpace StarRocks baseline exists. |

## 2. Options

### Option A: full replacement as specified

DataFusion, Ballista, a LakeSpace Rust compiler and Iceberg/Polaris replace
StarRocks for every workload.

- **For:** full control, no JVM patches, one open format, matches the spec's
  vision.
- **Against:** about 100 to 170 person-months, 18 to 30 months for 8 to 12
  senior engineers; regressions in BI latency, primary-key upserts,
  materialized views, JDBC federation, the MySQL protocol and `BEGIN/COMMIT`;
  Ranger and authentication must be rebuilt; three pre-release upstreams move
  every 6 to 8 weeks; the product roadmap stalls or costs double.
- **Main risk:** no evidence that the end result is faster or cheaper for
  LakeSpace's workload.

### Option B: strangler / two engines behind a LakeSpace engine interface

Formalize an engine port in `sql_frontend` and the connection layer.
StarRocks stays the default engine. DataFusion (local first, Ballista later)
is added as a second engine for workload classes that pass the gates (for
example read-only Iceberg tables, `@stage` files, notebook/ML Arrow), with
explicit routing per object, never a silent fallback.

- **For:** incremental, can stop at any time, each step produces real
  benchmark evidence.
- **Against:** two engines in operation (breaks the spec's own H0.4 and the
  "one engine" principle during transition); semantics must be identical on
  both engines for the same object although types, NULL handling and decimals
  differ; Ranger must be evaluated identically on both paths. The root
  `AGENTS.md` forbids "parallel old/new behavior" unless explicitly
  requested, so this needs an owner decision.

### Option C: keep StarRocks, adopt selected parts of the spec

StarRocks stays the only compute engine. Adopt from the spec: the benchmark
protocol, unknown-commit discipline, type/error contract and feature
registry, Iceberg/Polaris as an open format through the StarRocks Iceberg
catalog, storage safety and maintenance for Iceberg tables, and Dynamic Tables
on LakeSpace Streams/Tasks.

- **For:** lowest cost, no regressions, reuses the Ranger, patch and Streams
  investment, still meets T1 to T4.
- **Against:** does not meet T5; still depends on StarRocks and JVM patches;
  Iceberg maintenance run from StarRocks is limited to what that engine
  supports.

### Recommendation: C now, plus a time-boxed B research track

Option A is not committed for now. Reasons:

1. T1 to T4 are reached without replacing the engine. Only T5 needs a
   replacement, and T5 is an architecture preference, not a measured user
   need.
2. Upstream does not yet support A safely. Ballista Iceberg is unpublished,
   carries plain-text credentials and plans one task per scan; iceberg-rust
   releases only `fast_append`; AQE fails when a stage output is lost. LakeSpace
   would carry work that belongs upstream.
3. There is no baseline. Without a StarRocks p95 for LakeSpace dashboards, a
   "within 1.5x" gate means nothing.
4. Opportunity cost. Fifteen spec files and about 150 test IDs equal the work
   of a full database team. Product features (Studio, Dataviz, Neva) would
   stall.
5. Time-boxed B research (at most 12 weeks) answers the spec's core
   questions, G2 and the BI baseline, at small cost. Its results can open the
   way to A if the evidence supports it.

Revisit after milestone R2 (section 4). Criteria to move to A: G2 passes on
real data; Track B shows DataFusion/Ballista within 1.5x of StarRocks external
Iceberg on LakeSpace's BI corpus; iceberg-rust has released overwrite/row-delta;
and the owner approves the team and duration.

## 3. First small, safe steps (no product behavior change)

| # | Step | Output | Why it is safe |
|---|---|---|---|
| S1 | **Engine strategy ADR** recording the owner's answers to section 6, referencing this analysis | `docs/architecture/native-engine/ADR-001-engine-strategy.md` | Documentation only |
| S2 | **Workload inventory** (DISC-001/002): export query shapes from LakeSpace query history in PostgreSQL, group by class (KPI, Top-K, crossfilter, drill, time intelligence, ETL, DML), list table types (primary key/duplicate/aggregate), materialized views, indexes, ingestion and BI clients | `docs/architecture/native-engine/WORKLOAD_INVENTORY.md` and a redacted SQL corpus | Read-only on metadata; no raw user data |
| S3 | **Benchmark harness** following BENCHMARK_PROTOCOL (manifest, canonical oracle, cold/warm, open/closed loop) that runs the S2 corpus against **today's StarRocks** through the normal product path (QueryService/proxy as a non-root user) | `backend/tests/benchmark/engine/` and a p50/p95/p99 baseline report | Read-only; uses the existing stack (check `docker compose ls`/`docker ps` first, per `AGENTS.md`) |
| S4 | **Formal Engine Port**: one `EngineSession` protocol (connect as the caller with one role, execute, catalog introspection, output schema, capability, transaction runner) with **one StarRocks implementation**. Move `asyncmy`/`db.user_conn` calls in application modules to this port in stages. | Refactor with no behavior change; consumer tests stay green | No new engine, flag or parallel path. Lowers coupling from 33 files with direct connections. |
| S5 | **Type and error contract** (SQL spec §3, §5) as documentation plus conformance tests against StarRocks (decimal, timestamp/DST, NULL ordering, overflow) | `tests/integration/sql_contract/` | Documents current behavior; useful under every option |

S1 to S5 are valuable under all three options and do not lock in a choice.

## 4. Phased plan (recommended: C plus B research)

### Phase C1: measured foundation (0 to 6 weeks)

- S1 to S5.
- **Exit gate:** StarRocks BI baseline signed off (p50/p95/p99 per class,
  8/32/64 clients, cold/warm, result cache off); workload inventory complete;
  Engine Port covers QueryService, the proxy, the Dataviz dataset service and
  assistant `query_execute`; all LakeSpace backend gates green.

### Phase R1: isolated DataFusion spike (parallel, 4 to 6 weeks, separate repository or worktree, outside the product path)

- Compatibility matrix DataFusion 55/56 × Ballista 55/56 × iceberg-rust 0.11 ×
  datafusion-iceberg (DISC-003/004).
- Ballista with one scheduler and 2 to 3 executors in a separate,
  **owner-approved** Compose stack (must not duplicate LakeSpace's FE/BE stack).
- Prototype a multi-partition Iceberg scan (the core of
  `LakeSpaceDistributedIcebergScan`) over test tables written by Iceberg Java or
  PyIceberg, with position and equality deletes and schema evolution.
- **Exit gate (G2-lite):** at least 2 executor IDs read different partitions;
  results match the reference reader on ICE-001/003/004/005; no credentials in
  the serialized plan.

### Phase R2: Track B benchmark (4 to 6 weeks)

- The same Iceberg tables in Polaris (or an `iceberg-rest` fixture), read by
  the StarRocks external Iceberg catalog and by the R1 spike, on the S2 BI
  corpus.
- **Exit gate / decision point:** Track B and Track C (local DataFusion vs
  Ballista) reports. The owner decides: (i) stop at C, (ii) continue a
  limited B, or (iii) start A with an approved team and budget.

### Phase C2: Iceberg as an open format on StarRocks (after Q3, 8 to 12 weeks)

- Polaris as the managed catalog (or a REST fixture for development); the
  StarRocks Iceberg catalog enabled in the product path with user identity and
  Ranger (rejected today: `docs/architecture/starrocks-compat/INFRA.md`).
- Minimal storage safety (pin, expiry, GC dry run) and non-destructive
  maintenance for Iceberg tables.
- **Exit gate:** SAFE-001/003/004, MAINT-001/002/003 dry run, Ranger row
  filters and masks apply to Iceberg tables, `/docs` updated.

### Phase C3: Dynamic Tables and stronger Streams/Tasks (8 to 12 weeks)

- Dynamic Table full refresh on LakeSpace Streams/Tasks; `TARGET_LAG` as a
  freshness objective; keep the existing `WHEN` and/or/not.
- **Exit gate:** DYN-001/002, STR-004/005/006, CDC-001/003.

### Path B (only if R2 decides "continue limited B")

1. **B1:** local DataFusion for `@stage` files and notebook/ML Arrow
   (read-only), behind the Engine Port, with a Ranger evaluator for row
   filters and masks tested as equivalent to the patched FE.
2. **B2:** Ballista for selected read-only Iceberg tables (explicit
   per-object routing in the registry).
3. **B3:** write path only after iceberg-rust releases overwrite/row-delta or
   LakeSpace approves owning its own snapshot producer.

Gates for each step: G1, G2, G5 plus a Track A benchmark for the moved
workload.

### Path A (only if R2 decides "start A")

Follow the spec's M0 to M6 with these mandatory additions:

- **M-1 (before M0):** ADRs for authentication/IdP, the Ranger evaluator, the
  dialect (StarRocks-compatible or new plus saved-SQL migration), the protocol
  (keep a MySQL gateway?), the topology (Compose or Kubernetes) and ownership
  of the Iceberg snapshot producer.
- **M0′:** either the Python `sql_frontend` stays the language owner and Rust
  is used only for the engine and connectors, so there is no parallel parser;
  or an explicit decision moves the whole frontend to Rust.
- **M6′:** application migration (Studio, Dataviz, assistant, ontology,
  notebook, ML) and `/docs` as its own milestone, not a side effect.

## 5. Risks and mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| Upstream churn (a major release every 6 to 8 weeks in 3 projects) | Repeated upgrade cost; broken codecs | Strict pins, scheduled quarterly upgrades, compile matrix in CI, avoid internal APIs |
| iceberg-rust write actions not released | M3/M4 delayed or LakeSpace owns a fork | Gate B3/M3 on upstream releases; contribute to PR #3300/#2203 instead of forking |
| Ranger semantics differ in a new engine | Data leakage (G5) | Automated equivalence tests: each policy tested on the patched FE and the new evaluator; fail closed |
| BI latency regression | Slow dashboards | S3 baseline first; Track A per workload before moving anything; local router; MVs/cache |
| Two engines with different semantics (option B) | Different results for the same query | Per-object routing (not per query); one engine per object; mandatory differential tests |
| Lost features (JDBC catalogs, MVs, PK upserts, MySQL protocol) | Customer features disappear | Per-feature compatibility table; irreplaceable features block cutover |
| Not enough people for A | Half-finished project | Decide A only after R2 with a written team budget |
| Spec treated as "approved" and executed by agents without gates | Architecture damage | ADR S1 states the spec is a proposal; every phase needs the exit gates in section 4 |
| Chaos/fault test environment | Safety gates cannot be proven | Owner approves a separate test stack once, per `AGENTS.md` |

## 6. Owner decisions

The answers given so far are recorded in [ADR-001](../ADR-001-engine-strategy.md).

**Q1. Main goal of the engine change?**
(a) Full ownership and leaving StarRocks/JVM (T5) · (b) Open Iceberg format
(T2) · (c) Performance/cost (T6, needs a baseline) · (d) Native
Stream/Task/Dynamic Table features (T3).

**Q2. Strategy?**
(a) C plus time-boxed B research (**recommended**) · (b) B directly · (c) full
A as specified.

**Q3. Iceberg/Polaris as a managed format on StarRocks (Phase C2)?**
(a) Yes, opt-in per object for new tables · (b) Yes, the default for new
tables · (c) Not yet.

**Q4. Public SQL dialect going forward?**
(a) Stay StarRocks-compatible (backticks, StarRocks functions) · (b) A new
LakeSpace dialect plus a migration tool for saved SQL · (c) Two dialects with a
language version per session.

**Q5. Client protocol?**
(a) Keep the MySQL protocol (proxy) as required · (b) Add Flight SQL/ADBC
beside MySQL · (c) Replace with Flight SQL/REST as specified.

**Q6. Authentication if StarRocks is replaced?**
(a) External IdP (OIDC/LDAP) · (b) A LakeSpace user store in PostgreSQL · (c)
Defer; keep StarRocks. This changes the "StarRocks authenticates LakeSpace users"
contract in `AGENTS.md`.

**Q7. Ranger?**
(a) Keep it as policy store and decision point; LakeSpace builds an equivalent
evaluator for the new engine · (b) Replace with a LakeSpace policy engine · (c)
Keep it in the StarRocks FE (option C).

**Q8. Two engines allowed during the transition?**
(a) Yes, explicit routing per object · (b) No; full cutover only · (c) Only
for research outside the product path.

**Q9. Production topology?**
(a) Keep one single-host Compose file · (b) Multi-host Compose · (c)
Kubernetes (scope change).

**Q10. Team budget for R1/R2?**
(a) 1 engineer × 12 weeks · (b) 2 engineers × 12 weeks · (c) A coding agent
with weekly owner review.

**Q11. Is multi-tenancy (`tenant_id`) a product need?**
(a) No; one organization per deployment · (b) Yes; a separate design outside
the engine project.
