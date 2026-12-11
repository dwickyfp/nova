# M3 exit record: row-level DML and DDL (Lane B)

State on 2026-12-01, on `main` plus #358 (M3-005). This record maps the
M3 items of the [implementation handoff](source/IMPLEMENTATION_HANDOFF.md)
(H5) and the related cases of the
[transaction protocol](source/NOVA_TRANSACTION_PROTOCOL.md) (NOVA-TXN-002) <!-- rebrand-r8: keep (file name of the verbatim source spec) -->
to their tests.

Every test below is in `engine/crates/lakespace-iceberg-write/tests/`. It is
*ignored* by default and runs in CI's engine stack jobs, against the
production-shaped [catalog stack](../../../engine/catalog-stack/README.md):
Polaris on PostgreSQL, vended credentials and the PostgreSQL engine store.
`write_gate.rs` and `write_partitioned.rs` also re-read every snapshot with
Iceberg Java 1.12 as an oracle.

The writer is a library. It is not wired into the LakeSpace product path yet;
SQL entry comes with the gateway (Lane A).

## Handoff items

| Item | State | Evidence |
|---|---|---|
| M3-001 UPDATE/DELETE copy-on-write with affected-file tracking | Done | `actions::{delete_cow, update_cow}` rewrite only files with a matching row and remove exactly those; merge-on-read paths (`delete_mor`, `update_mor`: v2 position deletes, v3 deletion vectors merged per data file). `write_gate.rs` (v2 and v3, Java oracle rows and v3 lineage), `write_partitioned.rs` (partitioned tables, pruning, Java partition check) |
| M3-002 MERGE with defined duplicate-match and NULL semantics | Done (coordinator process) | `merge::merge` (#350): a target row matched by two source rows fails with `LAKESPACE_MERGE_CARDINALITY_VIOLATION` and commits nothing; NULL key parts never match. `merge.rs` (v2/v3 × CoW/MoR, rows equal a model after every statement, partition-moving updates). Distributed MERGE is deferred, see below |
| M3-003 ALTER TABLE schema and partition changes, compatible time travel | Done | `alter` (#354): add, rename, widen, make optional, drop columns; add and remove partition fields. `alter.rs`: time travel reads every snapshot with its own schema, files of both specs read and rewrite, concurrent ALTERs serialize, a lost response applies once, invalid changes fail with `LAKESPACE_INVALID_ALTER`. A current read uses the table's current schema from the ALTER on, before any new commit, and a table without a snapshot reads empty (`current_reads_use_the_current_schema`); a rewrite of the current snapshot asks for the current schema with `ReadSchema::Current` |
| M3-004 Per-table optimistic conflicts and error codes | Done | `producer` validation (#351): file-scoped deletes need a live target with no newer deletes, and every commit asserts the schema id. `conflicts.rs` (v2/v3 × CoW/MoR): `LAKESPACE_WRITE_CONFLICT` and abort, never a lost update. Commit gate: `commit_gate.rs` |
| M3-005 Update write amplification against StarRocks primary-key tables | Done, engine side only | [Write amplification record](M3_WRITE_AMPLIFICATION.md) and `write_amplification.rs` (#358). No StarRocks baseline is run (owner, 2026-11-30), so the comparison itself stays open |
| M3-006 Unsupported v3/v4 row-level deletes | Done | `row_level` (#356): a fixed capability matrix, with no runtime switch (root `AGENTS.md` forbids enable flags). It refuses v1, v3 merge-on-read over live position-delete files and unknown `write.*.mode` values with `LAKESPACE_UNSUPPORTED_ROW_LEVEL`. v4 tables fail at load (iceberg-rust reads up to v3). `row_level.rs` |

## Acceptance

| Handoff acceptance / protocol case | State | Test |
|---|---|---|
| No lost updates in concurrency tests | Pass | `conflicts.rs` (two increments of the same rows: one stands, the other gets an explicit conflict); `commit_gate.rs` (concurrent appends serialize) |
| Schema migration and historical reads remain correct | Pass | `alter.rs`, plus the evolved read fixtures of M1 (`g2_lite.rs`, ICE-005) |
| TX2-002 Two read-modify-write increments | Pass | `conflicts.rs` |
| TX2-003 Stale overwrite, append, schema alter and MERGE conflict | Pass | `conflicts.rs`: overwrite against append keeps the appended rows; UPDATE against a schema change and MERGE against an UPDATE abort |
| TX2-006 Duplicate MERGE source matches and NULL keys | Pass | `merge.rs` |
| Differential row-level conformance at 100% for supported SQL | Partial | Every DML test compares rows with a model after each statement, and the Java oracle re-reads `write_gate.rs` and `write_partitioned.rs`. A differential run against SQL text needs the gateway's DML planner (Lane A); it is open until then |

## Deferred and open

- **Distributed MERGE, UPDATE and DELETE rewrites.** Row-level rewrites run
  in the coordinator process, one data file at a time. Only appends are
  distributed (`exec`, M2). Splitting the rewrite across Ballista executors
  is deferred: the commit protocol, validation and capability matrix do not
  change for it. It becomes necessary when a single statement touches more
  data than one process should rewrite (W4 hardening or later).
- **StarRocks primary-key comparison (M3-005).** Open until a baseline is
  allowed.
- **Key enforcement (KEY-001..004, handoff V2-M3-01).** Not built. Per the
  handoff it stays gated until a workload needs it, and any StarRocks
  workload that relies on enforced keys cannot cut over before it.

## Recommended default write mode (later; nothing changes now)

Based on the [write amplification record](M3_WRITE_AMPLIFICATION.md), LakeSpace
should later default its tables to **v3 with merge-on-read** for UPDATE,
DELETE and MERGE. The numbers behind that:

- A point update writes about 3 KiB instead of a whole data file.
- Deletion vectors stay one per data file and are 3 to 5 times smaller than
  v2 position deletes.
- The read cost after an update stays close to copy-on-write.

M4 compaction then removes the small files and deletion vectors this mode
leaves behind. Today tables keep Iceberg's default (copy-on-write) unless
their `write.*.mode` properties say otherwise (M3-006). The change is a
table-creation default for Lane A's DDL and needs owner sign-off.
