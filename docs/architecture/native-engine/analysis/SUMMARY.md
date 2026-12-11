# Summary: NOVA NATIVE ENGINE SPEC v2.0 <!-- rebrand-r8: keep (title of the verbatim source spec) -->

Analysis date: 2026-11-30, at commit `9a6c5749`. This folder is an English copy
of the analysis prepared before [ADR-001](../ADR-001-engine-strategy.md). It is
context, not a decision record: owner decisions live in the ADR. Details are in
[CRITIQUE](CRITIQUE.md), [GAP-VS-CURRENT](GAP-VS-CURRENT.md) and [PLAN](PLAN.md).
The spec itself is in [source/](../source/README.md).

## Verdict

As a design, the spec is **serious and detailed**: it has gates G1 to G11,
ADRs, milestones M0 to M6, about 150 test IDs and a benchmark protocol. It is
**not ready to execute** as a StarRocks replacement. It conflicts with LakeSpace's
architecture contract in the root `AGENTS.md`, has no measured baseline, and
depends on upstream features that are not released.

## Five main findings

1. **Many conflicts with current LakeSpace contracts.** The spec creates a new user
   store (StarRocks owns authentication), never mentions Ranger, adds a
   parallel Rust parser (LakeSpace already has `sql_frontend`), removes the MySQL
   protocol (the proxy) and assumes Kubernetes (LakeSpace production is one Compose
   file).
2. **Upstream is not ready for the write path.** The iceberg-rust 0.11.0
   release has only `fast_append`; overwrite and row-delta are unmerged pull
   requests. Ballista Iceberg is unpublished, reads only, uses one task per
   scan and carries credentials in plain text. Ballista AQE fails a job when
   an executor is lost.
3. **Coupling to StarRocks is deep.** StarRocks is named in 184 Python files
   (646 times), 33 files use `asyncmy` directly, 192 test files are affected,
   and LakeSpace carries 6 FE patches. Streams depend on a single StarRocks
   transaction.
4. **Some features disappear without a replacement plan:** primary-key
   upserts, materialized views, JDBC catalogs (PostgreSQL/Snowflake), Task
   `WHEN` with or/not, `BEGIN/COMMIT` for BI drivers and the backtick dialect.
5. **The cost is large and the benefit unproven.** The analyst estimates
   about 100 to 170 person-months (8 to 12 senior engineers for 18 to 30
   months). Without a measured StarRocks p95 for LakeSpace, the "within 1.5x" gate
   has no reference.

## Recommendation

Take **option C now**: keep StarRocks and adopt the valuable parts of the
spec (benchmark protocol, unknown-commit discipline, type and error contract,
feature registry, Iceberg/Polaris through the StarRocks Iceberg catalog,
storage safety, Dynamic Tables on top of LakeSpace Streams/Tasks).

In parallel, run **time-boxed option B research** (at most 12 weeks, outside
the product path) that proves distributed Iceberg scans (G2) and compares a
Track B benchmark with StarRocks. **Do not commit to option A** (full
replacement) before the go/no-go decision after R2.

The first safe steps, useful under every option:

- an engine strategy ADR;
- a workload inventory;
- a benchmark harness with a StarRocks baseline;
- a formal Engine Port with one StarRocks implementation;
- type and error contract tests.

## Owner decisions needed (details in PLAN §6)

| # | Decision | Options |
|---|---|---|
| Q1 | Main goal | engine ownership / Iceberg / performance / native features |
| Q2 | Strategy | **C + B research** / B / A |
| Q3 | Managed Iceberg on StarRocks | per object / default / not yet |
| Q4 | SQL dialect | StarRocks-compatible / new dialect + migration / two versions |
| Q5 | Protocol | MySQL required / add Flight SQL / replace |
| Q6, Q7 | Authentication and Ranger | IdP / PG user store / keep; equivalent evaluator / replace / keep in FE |
| Q8 | Two engines | per object / no / research only |
| Q9 | Topology | single-host Compose / multi-host / Kubernetes |
| Q10 | Research team | 1 engineer / 2 engineers / agent with weekly review |
| Q11 | Multi-tenancy | no / separate design |
