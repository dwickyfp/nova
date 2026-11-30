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

## Phase C1 status

| Step | State | Evidence |
|---|---|---|
| S1 ADR and analysis | Merged (#272) | [ADR-001](ADR-001-engine-strategy.md) |
| S2 Workload inventory | Code-derived inventory and extractor in review; query-history corpus and live table inventory pending | [WORKLOAD_INVENTORY](WORKLOAD_INVENTORY.md) |
| S3 Benchmark harness and baseline | Not started | — |
| S4 Engine Port | QueryService group merged (#276); MySQL proxy and Dataviz dataset service groups in review | `backend/app/sql_frontend/engine/` |
| S5 Type and error contract tests | In review (#275) | `backend/tests/integration/sql_contract/` |

The C1 exit gate is not met.

## Engine M0 status

On 2026-11-30 the owner started milestone M0 of the Nova engine: the Rust
workspace lives on `main` under [`engine/`](../../../engine/README.md),
outside the product path. M0 covers the workspace and its CI gate, the port of
the proven research crates (Iceberg v3 scan, codecs and writes) and the
`nova-sql` frontend for the [ADR-002](ADR-002-nova-sql-dialect.md) dialect.

| Item | State |
|---|---|
| Workspace, toolchain pin, CI job, cargo-deny and SBOM | In review |
| `nova-sql` error catalog (ADR-002 §5) and conformance registry | In review |
| Port of `nova-iceberg`, `nova-iceberg-write` and their tests | Not started |
| `nova-sql` parser and admission validator | Not started |
| `nova-sql` canonical type and function names | Not started |
| `nova-sql` DataFusion planner hooks | Not started |

Conformance status per ID is machine-readable in
`engine/crates/nova-sql/conformance/registry.tsv`.
