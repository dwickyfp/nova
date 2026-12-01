# ADR-001: DataFusion, Ballista and Iceberg crate versions for the Track B engine

- Status: proposed (R1 spike; owner review pending)
- Date: 2026-11-30
- Scope: research workspace `engine/` only. Nothing here changes the product
  path (`backend/`, `frontend/`, `docker/`) or the StarRocks baseline.

## Context

Track B tests whether Nova can own a Rust query engine: DataFusion for
planning and execution, Ballista for distribution, and Apache Iceberg (format
v3) as the table format. Four crate families must agree on one DataFusion
major and one Arrow major:

| Crate | Newest release | DataFusion | Arrow |
| --- | --- | --- | --- |
| `datafusion` | 56.0.0 (2026-11-24) | 56 | 60 |
| `ballista` | 56.0.0 (crates.io, 2026-11-29) | 56 | 60 |
| `ballista` | 55.0.0 (2026-10-06) | 55 | 59 |
| `iceberg` (iceberg-rust) | 0.11.0 (2026-11-03) | none | 58 |
| `iceberg-datafusion` | 0.11.0 | 54 | 58 |
| iceberg-rust `main` | no release | none | 60 |
| `datafusion-iceberg` repo `main` (73fc3bbc) | no release | 56 | 60, pins iceberg-rust `90e454aa` |

A crate graph with two DataFusion or Arrow majors either fails to compile
(an `arrow::Schema` from one major is not the type the other expects) or
compiles only by converting through IPC at every boundary. We rule that out.

The owner also set Iceberg format v3 as the target. The engine must read
deletion vectors (DVs) stored as Puffin blobs, row lineage
(`_row_id`, `_last_updated_sequence_number`), default values, nanosecond
timestamps and variant columns, and stay correct on v2 tables with position
and equality deletes.

## Compile matrix

Each cell is a probe crate under `engine/research/matrix/` with its own `Cargo.lock`.
It type-checks the boundaries the engine needs: a Ballista session config
into a DataFusion context, an iceberg-rust schema into a DataFusion Arrow
schema and, where an adapter is present, an iceberg `TableProvider` into
DataFusion. `engine/research/matrix/run-matrix.sh` regenerates every lockfile and
records the resolved versions (`results/<cell>.tree.log`) and the
`cargo check` output (`results/<cell>.check.log`). Toolchain: Rust 1.95.0,
pinned in `engine/rust-toolchain.toml`.

| Cell | Ballista | DataFusion | iceberg-rust | Adapter | Result | Why |
| --- | --- | --- | --- | --- | --- | --- |
| m01 | 54.1 | 54 | 0.11.0 | iceberg-datafusion 0.11 | pass | One DataFusion (54) and one Arrow (58) |
| m02 | 55.0 | 55 | 0.11.0 | iceberg-datafusion 0.11 | fail | DataFusion 54 and 55 both resolve; E0308 on Arrow types |
| m03 | 55.0 | 55 | 0.11.0 | none (core only) | fail | Arrow 58 (iceberg) vs 59 (DataFusion) |
| m04 | 56.0 | 56 | 0.11.0 | iceberg-datafusion 0.11 | fail | DataFusion 54 and 56; Arrow 58 vs 60 |
| m05 | 56.0 | 56 | 0.11.0 | none (core only) | fail | Arrow 58 vs 60 |
| m06 | 55.0 | 55 | git `90e454aa` | none (core only) | fail | Arrow 59 vs 60 |
| m07 | 56.0 | 56 | git `90e454aa` | none (core only) | pass | One DataFusion (56) and one Arrow (60) |
| m08 | 56.0 | 56 | git `90e454aa` | datafusion-iceberg `73fc3bbc` | pass | Same, with the external adapter |
| m09 | 56.0 | 56 | git `3cef7b69` | none (core only) | pass | The pin we chose (see below) |

Summary: no released iceberg-rust works with Ballista 55 or 56. Only
Ballista 54 lines up with released iceberg crates, two DataFusion majors
behind current. Every viable
DataFusion 56 cell uses an unreleased iceberg-rust revision.

## Decision

1. **DataFusion 56.0.0 and Ballista 56.0.0**, exact pins (`=56.0.0`), one
   Arrow major (60).
2. **iceberg-rust core only, pinned to git rev
   `3cef7b693e53a3f8c31c9ee1172de298546a8969`** (`main` on 2026-11-28). It is
   the newest revision with the v3 read features we need:
   - DV read and validation: apache/iceberg-rust#3035 (merged 2026-09-03),
     #3145 (2026-10-09), #3454 (2026-10-23);
   - `_row_id` synthesis: #3058 (2026-08-29);
   - unshredded variant read: #2880 (2026-11-12).
   It is six commits ahead of `90e454aa`, the revision `datafusion-iceberg`
   pins, and has the same Arrow and DataFusion majors.
3. **No `iceberg-datafusion` and no `datafusion-iceberg` dependency.** Nova
   owns the table provider, the scan `ExecutionPlan`
   (`NovaDistributedIcebergScanExec`) and the Ballista codecs in
   `crates/nova-iceberg`. Reasons:
   - The adapters expose one output partition per scan, so Ballista cannot
     spread a table across executors without owning the planning anyway.
   - Their plan encoding sends a serialized `FileIO`. `FileIO::serialize_all`
     writes every storage property in plain text, including object-store
     secrets. Our gate shows this (positive control in the evidence).
   - An adapter adds a third release train to keep aligned with DataFusion.
4. **Iceberg format v3 is the target table format.** v2 stays a supported
   read case (position and equality deletes). Format v1 is accepted for reads.
   Encrypted tables (`encryption.*` properties or `key_metadata`) are refused.
5. **Leave the git pin only for a released iceberg-rust** that contains the
   features above with Arrow 60. Re-run the matrix and G2-lite before each move.

## Gate this decision must keep passing (G2-lite)

The decision stands only while all of these hold on the pinned versions:

- At least two executors read different partitions of ICE-001, in-process and
  as separate OS processes.
- Results equal the reference reader (Iceberg Java 1.12.0 `IcebergGenerics`)
  for ICE-001, ICE-003, ICE-004 and ICE-005, row for row after canonical
  encoding, for every snapshot.
- **v3 deletion-vector read correctness is identical to the reference
  reader**, including DVs split across row-group ranges, merged DV rewrites,
  DVs combined with equality deletes, and DVs on files from older partition
  specs. Row lineage (`_row_id`, `_last_updated_sequence_number`) must equal
  the reference values too.
- No credential or table-property secret appears in any serialized plan,
  task, codec payload, plan display or evidence file.
- Every planned range is read exactly once, and ranges of one file never
  overlap.

## Write gate (added 2026-11-30, write spike)

Nova-internal writes (`crates/nova-iceberg-write`) keep this decision only
while all of these hold:

- Writes use public iceberg-rust core types at the pinned revision. Nova owns
  the snapshot producer, the REST commit request and the write actions;
  iceberg-rust is not forked and no upstream contribution is made.
- Every table Nova writes, v3 and v2, reads back identically in Iceberg Java
  1.12 (`IcebergGenerics`) and in Nova's reader at every snapshot, including
  deletion vectors and, on v3, `_row_id` and `_last_updated_sequence_number`.
- Iceberg Java re-parses the metadata, plans every snapshot without error,
  agrees with the snapshot summary totals and v3 row ranges, and can commit
  its own snapshot on top of Nova's.
- A commit whose outcome is unknown is reconciled through the transaction
  marker and never re-sent blindly; each transaction lands at most once.
- Concurrent writers that would lose a delete fail with a conflict, and
  their files are removed.
- No storage or catalog secret appears in a write plan payload.

Evidence and limits: [R2-REPORT.md](R2-REPORT.md).

## Consequences

- We carry a git dependency on iceberg-rust until a release ships with
  Arrow 60. `Cargo.lock` is committed so builds are reproducible.
- The scan descriptor embeds iceberg-rust's `FileScanTask` JSON. That ties
  the plan format to iceberg-rust's serde layout, so the descriptor carries
  the engine build string and executors refuse plans from another build.
  A Nova-owned task schema is listed in the gap report. (Done in R2: scan
  descriptor v2 carries a Nova task message.)
- Nova, not an adapter, now owns pruning, split planning and the plan
  format. That is more code, but it is the code Track B has to own anyway.
- Ballista's own Iceberg integration (`ballista-iceberg`, merged
  2026-11-16 in apache/datafusion-ballista#2638) is not published to
  crates.io, sends a serialized `FileIO`, and was held on DataFusion 55 until
  apache/datafusion-ballista#2941 (open). We track it but do not depend on it.

## Alternatives considered

- **Ballista 54 + iceberg 0.11 + iceberg-datafusion 0.11 (m01).** Compiles
  against released crates, but sits two DataFusion majors behind, on a
  Ballista line that predates `PartitionSliceable` (added in 55) and gets no
  further fixes. iceberg 0.11.0 has DV read (#3035) and
  `_row_id` (#3058), but not DV task validation (#3145), the 2^32 position
  fix (#3454) or variant read (#2880). Checked by comparing each merge commit
  with the `v0.11.0` tag on 2026-11-30.
- **Ballista 56 + datafusion-iceberg `73fc3bbc` (m08).** Compiles, but a
  single output partition and a credential-bearing plan format would both
  need replacing.
- **Two DataFusion majors with an IPC bridge.** Rejected: a copy at every
  boundary and two optimizers that disagree about plans.
