# Native engine

Decisions and evidence for changing Nova's analytical engine. StarRocks is
the only engine in the product path; nothing in this folder describes active
product behavior unless it says so.

- [ADR-001: Engine strategy](ADR-001-engine-strategy.md): owner decisions and
  open questions.
- [ADR-002: Nova SQL dialect](ADR-002-nova-sql-dialect.md): the public SQL
  language of the planned Rust SQL frontend, a design target.
- [Analysis](analysis/SUMMARY.md): summary, [plan](analysis/PLAN.md),
  [critique](analysis/CRITIQUE.md) and [gap against the codebase](analysis/GAP-VS-CURRENT.md).
- [Spec source](source/README.md): the v2.0 draft spec, status proposal.
- [Workload inventory](WORKLOAD_INVENTORY.md) and the [redacted corpus](corpus/README.md).
- [Benchmark harness](BASELINE.md): tooling only; no StarRocks baseline is run.
- [C1 exit report](C1_EXIT_REPORT.md): exit gate state and Engine Port coverage.

## Phase C1 status

| Step | State | Evidence |
|---|---|---|
| S1 ADR and analysis | Merged (#272) | [ADR-001](ADR-001-engine-strategy.md) |
| S2 Workload inventory | Complete, code-based (#273); query-history corpus dropped, extractor kept as optional tooling | [WORKLOAD_INVENTORY](WORKLOAD_INVENTORY.md) |
| S3 Benchmark harness | Merged as tooling (#274) (product HTTP path or Engine Port); no StarRocks baseline is run (owner, 2026-11-30) | [BASELINE](BASELINE.md) |
| S4 Engine Port | QueryService (#276), MySQL proxy (#278), Dataviz dataset service (#279) and catalog browsing (#281) merged; workloads (#282) and auth plus service principals (#286) in review | `backend/app/sql_frontend/engine/` |
| S5 Type and error contract tests | Merged (#275); documents today's behavior only | `backend/tests/integration/sql_contract/` |

The C1 exit gate is not met yet: the remaining Engine Port PRs, including the
administration interface, are in progress (see the
[exit report](C1_EXIT_REPORT.md)). It no longer includes a StarRocks baseline
(owner, 2026-11-30: no StarRocks testing, focus on Nova).
