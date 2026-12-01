# Track B, phase R2: engine work and the write spike (in progress)

Research only. Nothing here is on the Nova product path. Status as of
2026-12-01: TPC-H SF10 on the engine side is measured; SF100 and the
StarRocks comparison are open (see "Open").

R2 was approved with this order: (1) filter pushdown and pruning, (2) a
Nova-owned task message, (3) Polaris REST load and S3 with per-executor keys,
(4) a write spike (Nova-internal, no upstream contribution), (5) TPC-H on the
engine side, then against the Track C StarRocks baseline once that stack runs.

## Summary

| Item | State | Evidence |
| --- | --- | --- |
| Filter pushdown into manifest and row-group pruning | Done | [r2-pruning.json](evidence/r2-pruning.json) |
| Nova-owned scan task message (descriptor v2) | Done | [r2-plan-size.json](evidence/r2-plan-size.json) |
| Polaris REST table resolution, S3 (MinIO), read-only executor keys | Done | [r2-polaris-s3.json](evidence/r2-polaris-s3.json) |
| Write spike 1: distributed append end to end | Done | [r2-write-append.json](evidence/r2-write-append.json), [r2-write-distributed.json](evidence/r2-write-distributed.json) |
| Write spike 2: overwrite, CoW, RowDelta with v3 DVs, lineage on rewrite | Done (spike scope, limits below) | [r2-write-gate.json](evidence/r2-write-gate.json) |
| Write spike 3: gate against Iceberg Java 1.12 | Passing | [r2-write-gate.json](evidence/r2-write-gate.json) |
| TPC-H SF10, v2 + v3 + delete-heavy, engine side | Done (one laptop, contention caveats below) | [r2-tpch-sf10-summary.json](evidence/r2-tpch-sf10-summary.json), [profile](evidence/r2-tpch-sf10-profile.json) |
| TPC-H SF100 | Not run (disk) | |
| TPC-H against StarRocks | Waiting for the Track C stack | |

## Research stack

`engine/research/research-stack/` is a separate Compose project, `nova-engine-research`,
with its own network and volumes. It runs MinIO and Polaris 1.9.1 (Iceberg
Java 1.12.0), with ports on 127.0.0.1 only (29100/29101, 28181/28182). Secrets
are generated into a gitignored `.env` (mode 600) and never printed. MinIO
users are split by role: Polaris (read-write), writer (read-write) and
executor (read-only). The Nova `docker` project is not touched.

## Writes: what Nova owns and why

iceberg-rust at the pinned revision keeps the transaction machinery private:
`TransactionAction`, the snapshot producer and the `TableCommit` builder are
`pub(crate)`. So Nova cannot add actions through it. The new crate
`crates/nova-iceberg-write` builds on public iceberg-rust core types only:
manifest and manifest-list writers, `Snapshot`, `TableUpdate`,
`TableRequirement`, the Parquet writer and `PuffinWriter`. It keeps the pinned
iceberg-rust revision and forks nothing. Upstream PRs #3300 (overwrite),
#2203/#2580/#2367 (DVs) and #3401 (lineage) were design references only.

| Module | Role |
| --- | --- |
| `producer` | Builds a snapshot: new manifests, manifests rewritten with DELETED/EXISTING entries, manifest list with v3 `first_row_id`, summary totals, and the REST updates and requirements (`assert-table-uuid`, `assert-ref-snapshot-id` on `main`). Validates the change against the live files. |
| `rest` | Sends the REST `CommitTableRequest` itself and classifies the result: 200 committed, 409 conflict, 500/502/503/504 or a lost response unknown, other 4xx rejected. A fault-injecting wrapper drives the tests. |
| `intent` | Durable write intents (JSON file, fsync and atomic rename; the Nova target is PostgreSQL). |
| `txn` | The transaction coordinator. |
| `dv` | `deletion-vector-v1` blobs in Puffin files, and reading existing DVs for merges. |
| `files` | Parquet data and v2 position-delete files, written with the table's codec and target file size (Iceberg defaults: zstd, 512 MiB). Reads live rows with `_pos` and lineage. |
| `exec` | Distributed `INSERT INTO ... SELECT` through Ballista. |
| `actions` | INSERT OVERWRITE, CoW DELETE/UPDATE, MoR DELETE/UPDATE (RowDelta with v3 DVs or v2 position deletes), compaction. |

### Transaction protocol

1. `begin` records an OPEN intent with the base snapshot, the base schema id
   and a private write prefix `<table>/data/nova-txn-<txn id>/`.
2. Writers put every file under that prefix. In the distributed path each
   task attempt names its files `p<partition>-<attempt>` and, after closing
   them, writes a commit fragment listing them. Ballista slices stages into
   tasks, so the write exec records global partition ids through Ballista's
   `PartitionSliceable` hook.
3. `commit` fixes the file set in the intent (COMMITTING) before any catalog
   call. Each attempt is persisted before it is sent. Every snapshot carries
   `nova.txn-id` in its summary and requires `main` to still be at the
   attempt's parent, so at most one attempt of a transaction can ever land.
4. On 409 the coordinator reloads and recomputes. On an unknown outcome it
   reloads and looks for the marker: found means committed; not found means
   a new attempt is safe, because the in-flight one requires a `main` that
   either is gone or will be gone once any attempt lands. The coordinator
   never re-sends blindly.
5. A transaction aborts only when every attempt is provably dead (409, or
   `main` has moved past its parent). Abort removes the prefix and the
   attempts' manifests. After a commit, files of other attempts, fragments
   and dead attempts' manifests are removed (orphan cleanup).
6. `recover(txn)` resumes from the intent alone after a coordinator crash.

Conflict rules for rewrites: a data file being removed must still be live; a
delete file being replaced must still be live; a new DV needs the data file
live and must replace that file's current DV (one DV per file, merged); and
a delete applying to a removed data file that is newer than the change's base
is a conflict, because committing would resurrect the rows it deleted.

### Row lineage (v3)

New rows inherit `_row_id` from the snapshot's row range. Rows carried into a
new file keep `_row_id`. Unchanged rows keep `_last_updated_sequence_number`;
updated rows write it as null, so they inherit the commit's sequence number.
Compaction keeps both. Like Iceberg Java, a rewritten data manifest gets a
fresh `first_row_id` range covering its rows; carried rows ignore it because
their ids are physical.

## Gate results (2026-11-30, local, research stack)

All runs are against Polaris 1.9.1 on MinIO, with the writer using write keys
and every read using read-only keys.

**Append end to end** (`tests/write_append.rs`, v3):
- plain append;
- lost response: reconciled, one snapshot, no re-send;
- dropped request: reconciled, committed on attempt 2, and the dead
  attempt's manifests were removed;
- concurrent writer: Polaris returned 409 ("branch main has changed"), and
  the retry committed;
- coordinator crash with the commit landed: recovery found it, 1 attempt;
- coordinator crash with the request never sent: recovery committed on
  attempt 2;
- orphaned attempt files: removed;
- abort: the prefix is empty.

2,400 rows read back by Nova, and every `_row_id` is distinct.

**Distributed append** (`tests/write_distributed.rs`):
`INSERT INTO <target> SELECT * FROM <60,000-row table>` on three in-process
executors, each writing with its own keys. On v3, a first job fails on
purpose after one partition left its fragment. The rerun in the same
transaction completes. In the recorded run there were 12 fragments for 6
partitions; the count varies with how far the failed job got. The
coordinator commits one attempt per partition and removes the other 18
files. The v2 run passes too. In both cases the rows equal the source. A
scan of 33 captured plan payloads (including the write target and the write
exec) found no secret.

**Actions and the Iceberg Java gate** (`tests/write_gate.rs`):

On v3, nine Nova snapshots:
- append ×2;
- MoR DELETE (new DVs);
- MoR DELETE (DVs merged with the existing ones);
- MoR UPDATE;
- CoW DELETE;
- CoW UPDATE;
- compaction;
- append.

After each one, Nova's rows equal a model, and lineage follows the rules
above. Per step: kept rows unchanged, 119 and 77 updated rows keep `_row_id`
with the new sequence, new rows get unused ids.

On v2, eight snapshots:
- append;
- MoR DELETE twice, writing position-delete files scoped to one data file
  each;
- MoR UPDATE;
- CoW DELETE, which removes the rewritten files' position deletes;
- CoW UPDATE;
- compaction;
- INSERT OVERWRITE.

Concurrent writers:
- MoR vs MoR on the same file: aborted with a conflict, and nothing is left
  behind;
- CoW vs a concurrent MoR delete: aborted with a conflict, so the other
  delete is not lost;
- CoW vs a concurrent append: both commit, after a 409 and a retry.

Iceberg Java 1.12.0 (`fixtures/readback.sh`, `ReadBack.java`):
- re-parses each table's metadata and plans every snapshot;
- checks summary totals against planning, checks DV fields and v3 row ranges,
  and reports no violations;
- returns rows identical to Nova's for all 23 snapshots of the three tables,
  with identical row lineage on v3;
- then commits its own append on top of Nova's last snapshot, and Nova reads
  it.

## TPC-H SF10, engine side (2026-12-01)

**Setup.**
- Host: one Apple M3 laptop (8 cores, 16 GB).
- Stack: the research stack (Polaris 1.9.1, MinIO on loopback) in the container VM on the same host.
- Data: TPC-H SF10, written by Nova's writer into two namespaces, Iceberg v2 and v3. Each holds 2.51 GB of data files.
- Delete-heavy variants (`-del`): two merge-on-read DELETE rounds remove 20% of `orders` and `lineitem` (order key mod 10 in {0, 5}). The rounds write position-delete files on v2 (29 MB) and deletion vectors on v3 (19 MB).
- Engines:
  - **Parquet reference**: DataFusion 56 over the same data files as plain Parquet. For `-del` it applies the delete predicate instead of the deletes. It doesn't distinguish v2 from v3.
  - **Nova scan**: DataFusion 56 in one process over `NovaIcebergTableProvider`, with Polaris table resolution, manifest planning and delete application.
  - **Ballista**: the same plan across 4 in-process executors with 2 vcores each and 8 target partitions.
- Method: every result is checked against the reference. All 220 query × configuration results match. Each query gets one warm-up pass, then timed passes. Query and configuration order are shuffled per pass with a fixed seed. The figures are means with Student-t 95% CIs, and a configuration's figure is the geometric mean over 22 queries.

**Geometric mean over 22 queries** (95% CI; ×: ratio to the Parquet reference):

| Variant | Parquet reference | DataFusion + Nova scan | Ballista (4 executors) |
|---|---|---|---|
| v2 | 1.06 s (1.04–1.08) | 1.84 s (1.75–1.91), ×1.74 | 2.74 s (2.56–2.87), ×2.58 |
| v3 | 1.06 s (1.04–1.08) | 1.81 s (1.73–1.89), ×1.71 | 2.78 s (2.57–2.94), ×2.62 |
| v2-del | 1.03 s (0.98–1.06) | 1.93 s (1.83–2.01), ×1.88 | 2.53 s (2.46–2.59), ×2.46 |
| v3-del | 1.03 s (0.98–1.06) | 1.63 s (1.60–1.66), ×1.59 | 2.52 s (2.46–2.58), ×2.45 |

**Per-query medians, v3, seconds** (the full per-query statistics for all ten configurations are in the summary evidence):

| Query | Parquet | Nova scan | Ballista | Ballista CV |
|---|---|---|---|---|
| q01 | 1.54 | 1.93 | 1.68 | 0.10 |
| q02 | 0.27 | 0.70 | 1.19 | 1.03 |
| q03 | 1.29 | 1.82 | 1.88 | 0.17 |
| q04 | 0.76 | 1.08 | 1.75 | 0.18 |
| q05 | 1.55 | 1.62 | 2.38 | 0.13 |
| q06 | 0.74 | 1.06 | 1.64 | 0.19 |
| q07 | 1.87 | 4.29 | 6.93 | 0.29 |
| q08 | 1.72 | 1.81 | 7.89 | 0.73 |
| q09 | 2.35 | 2.63 | 11.24 | 0.99 |
| q10 | 1.38 | 1.96 | 3.04 | 0.15 |
| q11 | 0.22 | 0.51 | 1.59 | 0.84 |
| q12 | 0.90 | 1.56 | 2.40 | 0.17 |
| q13 | 1.00 | 1.48 | 1.54 | 0.19 |
| q14 | 1.05 | 1.41 | 1.37 | 0.12 |
| q15 | 1.73 | 2.77 | 1.36 | 0.07 |
| q16 | 0.19 | 0.33 | 0.62 | 0.27 |
| q17 | 2.57 | 5.01 | 10.26 | 0.15 |
| q18 | 2.21 | 11.43 | 3.23 | 0.26 |
| q19 | 1.40 | 2.34 | 2.13 | 0.37 |
| q20 | 1.25 | 1.51 | 2.28 | 0.15 |
| q21 | 4.39 | 9.38 | 11.20 | 0.12 |
| q22 | 0.23 | 0.41 | 0.82 | 0.19 |

**Where the time goes.** These are operator CPU shares from the single-process profile, summed over the 22 queries:

| Variant | Join | Scan | Aggregate | Filter/project |
|---|---|---|---|---|
| v2 | 60% | 27% | 10% | 3% |
| v3 | 54% | 30% | 13% | 3% |
| v2-del | 43% | 45% | 10% | 2% |
| v3-del | 36% | 53% | 8% | 3% |

**Findings.**
- **The Nova scan costs 1.6–1.9× the plain-Parquet reference.**
  - The fixed cost per query shows on the small queries: q02, q11, q16 and q22 are 0.15–0.45 s slower. That is consistent with one catalog load and manifest plan per table, but it isn't measured separately.
  - The large outliers are join-dominated: q18 is 5.2× (77% join CPU), q21 is 2.1× and q07 is 2.3×. Because the time goes to joins and not to the scan, the likely cause is the plan (join order or build side) and not reading. The Nova scan reports no statistics to the optimizer: neither `provider.rs` nor `exec.rs` overrides `statistics`, while the Parquet reference has footer statistics. That is the first thing to check. This is a hypothesis, not a measured cause.
- **Deletes.**
  - v3 deletion vectors are cheap: v3-del is faster than v3 (1.63 s against 1.81 s) because 20% fewer rows flow through the joins.
  - v2 position-delete files cost more: v2-del is slower than v2 (1.93 s against 1.84 s).
  - With deletes, the scan's share of CPU rises from about 30% to 45–53%.
- **Ballista is 2.5–2.6× the reference on one host.**
  - Distribution here adds stages (up to 19 for one query, 183 over the 22), shuffle serialization and scheduling, but no extra hardware.
  - Distribution wins only where the single-process plan is poor: q15 runs in 1.36 s against the Nova scan's 2.77 s, and q18 in 3.23 s against 11.43 s.
  - q08, q09, q02 and q11 vary strongly on Ballista (CV 0.7–1.0), so their medians are only indicative.

**Caveats.**
- **Contention.** This is a shared laptop, not a quiet server.
  - A timed sample counts as contended when other processes used more than 350% CPU (3.5 of 8 cores). 1,292 of 3,282 timed samples were contended and are excluded. By mode: Nova scan 748, Ballista 423, reference 121.
  - Reruns waited for a quiet host until every query of every configuration had at least 5 clean samples.
  - The container VM is not counted as contention because it serves the benchmark's reads, but it shares the same cores.
- **Ballista on one host measures distribution overhead, not scale-out.** There is no network shuffle and no extra cores.
- **q11 doesn't test its result at SF10.** Its fraction isn't scaled by 1/SF, so it returns 0 rows on every engine. The work still runs, but the match check proves nothing for q11.
- **Scope gaps.**
  - SF100 wasn't run: one namespace pair needs about 50 GB, and the host had about 20 GB free.
  - There's no StarRocks baseline (owner decision, 2026-11-30).
  - The data was written by Nova's writer rather than generated with Iceberg Java. Iceberg Java read-back of Nova's files is covered by the write gate.

## Limits of the write spike

- Unpartitioned tables only for writes. A partitioned writer (fanout by
  partition key) is not built.
- v2 merge-on-read writes one position-delete file per affected data file
  (upstream `PositionDeleteFileWriter`). Statistics are kept at full length so
  the `file_path` bounds scope the file. Older position deletes of a file are
  not merged.
- Equality deletes are not written.
- Rewrites (CoW, MoR, compaction) run in the coordinator process one file at
  a time. Only append is distributed. Rewrites would reuse the write exec
  with a rewrite input.
- The intent store is a local JSON directory. In Nova it is PostgreSQL, under
  the root rules for actor-bound transactions.
- Conflict detection is snapshot isolation for deletes and file removals.
  There is no serializable check of concurrently appended rows against an
  UPDATE/DELETE predicate yet.
- Schema evolution during a transaction aborts it. No schema-update commit is
  built.
- Main-branch retention is read back from metadata JSON, because
  `TableMetadata.refs` is private.
- Snapshot expiration, orphan-file removal for the whole table, and
  `write-default` / variant writes are not covered.
- Polaris is used as the root principal with in-memory persistence. Catalog
  authorization for writes (Ranger or Polaris RBAC) is untested.

## Open

1. TPC-H SF100 (needs about 50 GB of free disk, or a separate host), and a
   quiet host for tighter intervals.
2. The Nova scan's join-heavy outliers: measured on 2026-12-01 at SF1 (v3,
   A/B with and without manifest statistics in the provider, two rounds each,
   [evidence](evidence/r2-tpch-sf1-stats-ab.json)). Statistics cut the
   geomean from 125–132 ms to 103–109 ms (Parquet reference 76–85 ms; ratio
   1.51–1.54 to 1.35–1.36). q18: 306–335 ms to 194–205 ms; q21: 273–291 to
   185–186 (reference 182); q07: 176–182 to 129–153. All 22 match in every
   run. The hypothesis holds for q21 and partly for q18, which is still 1.6x
   the reference; SF10 is not re-run. The statistics land on main separately.
3. Scale q11's fraction by 1/SF so it returns rows at every scale.
4. TPC-H against StarRocks once the owner starts the Track C stack. It is not
   running on this host now.
