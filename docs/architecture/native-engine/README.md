# Native engine

Decisions and evidence for changing Nova's analytical engine. StarRocks is
the only engine in the product path; nothing in this folder describes active
product behavior unless it says so.

- [ADR-001: Engine strategy](ADR-001-engine-strategy.md): owner decisions and
  open questions.
- [Analysis](analysis/SUMMARY.md): summary, [plan](analysis/PLAN.md),
  [critique](analysis/CRITIQUE.md) and [gap against the codebase](analysis/GAP-VS-CURRENT.md).
- [Spec source](source/README.md): the v2.0 draft spec, status proposal.
- [Workload inventory](WORKLOAD_INVENTORY.md) and the [redacted corpus](corpus/README.md).
- [StarRocks BI baseline](BASELINE.md).

## Phase C1 status

| Step | State | Evidence |
|---|---|---|
| S1 ADR and analysis | In review | This folder |
| S2 Workload inventory | Code-derived inventory and extractor in review; query-history corpus and live table inventory pending | [WORKLOAD_INVENTORY](WORKLOAD_INVENTORY.md) |
| S3 Benchmark harness and baseline | Harness in review; baseline not run (stack down), not signed off | [BASELINE](BASELINE.md) |
| S4 Engine Port | Not started | — |
| S5 Type and error contract tests | Not started | — |

The C1 exit gate is not met.
