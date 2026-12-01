# Track B, phase R1: DataFusion/Ballista Iceberg scan spike

- Date: 2026-11-30
- Branch: `dwickyfp/research-datafusion-ballista-spike` (draft PR; not for merge)
- Engine build: `nova-iceberg/0.0.0 datafusion/56.0.0 ballista/56.0.0 iceberg-rust/3cef7b69`
- Toolchain: Rust 1.95.0 (`engine/rust-toolchain.toml`); reference reader
  Iceberg Java 1.12.0 on Java 17
- Topology: one macOS host, no Docker. Ballista ran in-process (1 scheduler,
  3 executors × 2 task slots) and as four separate OS processes
  (`nova-spike-node`) talking gRPC/Flight over localhost.

## Result

**G2-lite passes**, including the owner's v3 addition (DV read identical to
the reference reader).

| Gate item | Result | Evidence |
| --- | --- | --- |
| ≥ 2 executors read different partitions | Pass. ICE-001: 3 executors in-process; 3 separate PIDs (30387, 30388, 30389) as processes; the client PID (30361) ran none | `evidence/g2-lite-in-process.json`, `evidence/g2-lite-processes.json` |
| Results identical to the reference reader on ICE-001/003/004/005 | Pass on all 19 snapshots of 6 tables, through Ballista and through plain DataFusion, at normal and maximum split | same |
| v3 DV read identical to the reference reader | Pass on 8 snapshots with DVs (2 to 3 per scan), including a merged DV rewrite, a DV with equality deletes, and a DV on an old-spec file | same |
| v3 row lineage identical to the reference reader | Pass: `_row_id` and `_last_updated_sequence_number` match on every v3 snapshot | same (`lineage_matches_reference`) |
| No credentials in the serialized plan | Pass: 0 leaks over 546 codec payloads, full logical and physical plan bytes, plan display/debug text and the executor evidence | `secrets` block in `g2-lite-in-process.json` |
| Every range read exactly once | Pass on every case | `distribution.exactly_once` |
| Untrusted-plan checks | Pass: 8 of 8 | `research/nova-spike/tests/plan_safety.rs` |

Commands, from `engine/`:

```sh
fixtures/generate.sh                      # Iceberg Java writes the tables and reference rows
cargo test -p nova-iceberg                # 14 unit tests
cargo test -p nova-spike --test plan_safety
cargo test -p nova-spike --test g2_lite -- --nocapture
cargo test -p nova-spike --test g2_lite_processes -- --nocapture
cargo clippy --all-targets -- -D warnings && cargo fmt --check
```

All passed on 2026-11-30. The two gate tests write the redacted JSON copied to
`docs/evidence/`.

## Test tables

Iceberg Java 1.12.0 writes every table with a `HadoopCatalog` on the local
file system (`fixtures/iceberg-java/.../FixtureGen.java`). The same program
reads every snapshot back with `IcebergGenerics` and writes the expected rows
in a canonical JSON form; Rust renders its results the same way
(`research/nova-spike/src/canonical.rs`), and the test compares the two sorted
lists.

| Case | Table | Format | What it covers |
| --- | --- | --- | --- |
| ICE-001 | `ice001_large` | v3 | 12 files, 300,000 rows, 12 row groups per file, partitioned by `region`; DVs on two files (500 consecutive positions in one; positions 0, 1 and the last row in the other) |
| ICE-002 (compat) | `ice002_v2_compat` | v2 | Position deletes in two files, then equality deletes on `payload` in one partition |
| ICE-003 | `ice003_dv` | v3 | DVs, a later append, then a DV rewrite that merges new positions into an existing DV |
| ICE-004 | `ice004_eqdel` | v3 | Equality deletes: null keys, a two-column key, partition-scoped deletes, sequence-number ordering against a late append, plus a DV |
| ICE-005 | `ice005_evolve` | v3 | Rename, int→long promotion, added column with default `7`, dropped column, three partition specs, an equality delete on the renamed column and a DV on the spec-0 file |
| ICE-006 | `ice006_v3_types` | v3 | `timestamp_ns`, `timestamptz_ns`, unshredded `variant`, an added string column with default `"dflt"`, and a DV |

Per snapshot (in-process run; "ranges" = planned row-group ranges; max split
plans one range per row group):

| Table | Snapshot | Rows | Delete files / DVs | Ranges | Executors | Rows, lineage | Max split |
| --- | --- | --- | --- | --- | --- | --- | --- |
| ice001_large | appended | 300000 | 0 / 0 | 72 | 3 | same, same | 144, same |
| ice001_large | current | 299497 | 2 / 2 | 72 | 3 | same, same | 144, same |
| ice002_v2_compat | s1_appended | 18000 | 0 / 0 | 3 | 2 | same, n/a (v2) | 24, same |
| ice002_v2_compat | s2_pos_deleted | 17393 | 2 / 0 | 3 | 2 | same, n/a | 24, same |
| ice002_v2_compat | s3_pos_and_eq | 19051 | 7 / 0 | 4 | 2 | same, n/a | 27, same |
| ice003_dv | s1_appended | 18000 | 0 / 0 | 3 | 2 | same, same | 24, same |
| ice003_dv | s2_dv | 17393 | 2 / 2 | 3 | 2 | same, same | 24, same |
| ice003_dv | s3_appended | 19393 | 2 / 2 | 4 | 2 | same, same | 27, same |
| ice003_dv | s4_dv_merged | 19291 | 3 / 3 | 4 | 2 | same, same | 27, same |
| ice004_eqdel | s1_appended | 800 | 0 / 0 | 2 | 1 | same, same | 2, same |
| ice004_eqdel | s2_eq_k_p1 | 600 | 1 / 0 | 2 | 1 | same, same | 2, same |
| ice004_eqdel | s3_late_append | 650 | 1 / 0 | 3 | 2 | same, same | 3, same |
| ice004_eqdel | s4_eq_kv_and_dv_p2 | 598 | 3 / 1 | 3 | 2 | same, same | 3, same |
| ice005_evolve | s1_spec0 | 300 | 0 / 0 | 1 | 1 | same, same | 1, same |
| ice005_evolve | s2_spec1 | 900 | 0 / 0 | 4 | 2 | same, same | 4, same |
| ice005_evolve | s3_spec2 | 1300 | 0 / 0 | 12 | 3 | same, same | 12, same |
| ice005_evolve | s4_deletes_on_old_spec | 1294 | 2 / 1 | 12 | 3 | same, same | 12, same |
| ice006_v3_types | s1_appended | 500 | 0 / 0 | 1 | 1 | same, same | 1, same |
| ice006_v3_types | s2_default_and_dv | 595 | 1 / 1 | 2 | 1 | same, same | 2, same |

"Same" means the canonical rows equal Iceberg Java's for Ballista, for
plain DataFusion and for `count(*)`. Small tables use one executor because
they plan fewer ranges than there are executors; the gate's two-executor
rule applies to ICE-001.

## What was built

Two crates under `engine/crates/`:

- **`nova-iceberg`**: the engine code.
  - `planner.rs` binds a table to one snapshot, schema id and table UUID,
    then plans the scan. It reads each data file's split offsets from the
    manifests and cuts files into row-group-aligned byte ranges that tile
    the file. Ranges are packed into partitions by estimated bytes plus a
    cost per delete file (longest-processing-time first, deterministic).
    It refuses non-Parquet data, encrypted tables, unknown delete formats and
    malformed DVs (`NOVA_UNSUPPORTED_DELETE_FORMAT`, `NOVA_INVALID_DELETE_FILE`).
  - `exec.rs` is `NovaDistributedIcebergScanExec`, a DataFusion 56
    `ExecutionPlan` with one output partition per packed group. Each range
    runs through iceberg-rust's `ArrowReader`, which applies DVs, position
    deletes and equality deletes to that range's row groups only. The exec
    implements Ballista's `PartitionSliceable`, so Ballista 56 can pack
    several partitions into one task.
  - `descriptor.rs` and `codec.rs` encode the provider and the exec for
    Ballista. Payloads are hand-written protobuf (no `protoc`) inside an
    envelope with a magic prefix, version, engine build string and SHA-256
    checksum. Executors refuse tampered bytes and plans from another build.
  - `storage.rs` holds per-process storage profiles. A plan names a profile;
    each process resolves the name against its own configuration, and every
    data and delete path must sit under the profile root.
- **`nova-spike`**: fixtures, the canonical row form, cluster start-up
  (in-process and separate processes), evidence collection and the tests.

### How credentials stay out of plans

A plan carries the table identifier, metadata file location, snapshot id,
schema id, table UUID, the storage profile *name*, projected field ids, the
Arrow schema and the planned ranges. It never carries a `FileIO` or storage
properties. The gate plants two canaries and proves both are absent from every
serialized form:

1. a fake `s3.secret-access-key` in each process's storage profile;
2. the same key as an Iceberg table property (the metadata JSON holds it).

Two positive controls show the scan would have found them: the table property
canary is present in the table's `metadata.json`, and iceberg-rust's
`FileIO::serialize_all` (the encoding `ballista-iceberg` uses) contains the
profile canary.

## Gap to full G2

| Gap | Today | Needed for G2 |
| --- | --- | --- |
| Predicate pushdown and pruning | Filters run above the scan; all manifests and row groups of the snapshot are planned | Push filters into `plan_files` and row-group stats; measure pruning (ICE-007 not covered) |
| Catalog | Static metadata location (`StaticTable`) | Polaris/REST catalog load, then pin the snapshot in the plan |
| Snapshot lifetime | Planner refuses a missing snapshot; nothing stops expiry mid-query | A snapshot pin or lease while a query runs |
| Object storage and credentials | Local file system only | S3-compatible storage, vended credentials resolved per executor, never in a plan |
| Plan format | Embeds iceberg-rust's `FileScanTask` JSON, with the schema in every task | A Nova-owned task message with a shared schema; size budget per plan |
| Executor identity | Self-reported label plus PID in evidence | Ballista's executor id and task metrics |
| Failure handling | Not tested | Executor loss, task retry, scheduler restart; Ballista's adaptive planner still has open bugs (apache/datafusion-ballista#2866, #2942) |
| Scale | ≤ 300,000 rows, 12 files | TPC-H/TPC-DS scale with skew, memory limits and spill |
| Variant | Unshredded only | Shredded variant read (not in iceberg-rust yet) |
| Governance | None in the engine | Nova identity, Ranger row filters and masks enforced before execution |
| Writes | None | See the v3 write blockers below |

## Iceberg v3 status by component

Status checked on 2026-11-30. "Read" means a query engine or library returns
correct rows; "write" means it produces the feature.

### iceberg-rust (pinned `3cef7b69`, 2026-11-28; release 0.11.0, 2026-11-03)

Tracking issue: [apache/iceberg-rust#2411](https://github.com/apache/iceberg-rust/issues/2411).

| Feature | Read | Write |
| --- | --- | --- |
| Deletion vectors | Yes: [#3035](https://github.com/apache/iceberg-rust/pull/3035) (2026-09-03, in 0.11.0); validation [#3145](https://github.com/apache/iceberg-rust/pull/3145) (2026-10-09) and [#3454](https://github.com/apache/iceberg-rust/pull/3454) (2026-10-23) only on `main`. Verified by this gate | No. DV serialization [#3232](https://github.com/apache/iceberg-rust/pull/3232) closed unmerged (2026-10-23); DV writer and RowDelta [#2580](https://github.com/apache/iceberg-rust/issues/2580) open; RowDelta PR [#2203](https://github.com/apache/iceberg-rust/pull/2203) open (updated 2026-11-23); delete files in the snapshot producer [#2367](https://github.com/apache/iceberg-rust/pull/2367) open |
| Overwrite | n/a | No. [#3300](https://github.com/apache/iceberg-rust/pull/3300) open (stacks on #3564, updated 2026-11-23); the earlier [#2185](https://github.com/apache/iceberg-rust/pull/2185) closed |
| Row lineage | Yes: `_row_id` synthesis [#3058](https://github.com/apache/iceberg-rust/pull/3058) (2026-08-29, in 0.11.0). Open: [#2991](https://github.com/apache/iceberg-rust/issues/2991) drops physical `_last_updated_sequence_number` when `first_row_id` is null. Verified by this gate for files written with lineage | Partial. Copy-on-write rewrite does not carry lineage: [#3401](https://github.com/apache/iceberg-rust/issues/3401) open. Append-time `first_row_id` assignment not verified in R1 |
| Default values | `initial-default` for top-level fields: yes (verified, ICE-005/006). Nested fields: no, [#3261](https://github.com/apache/iceberg-rust/issues/3261) open | `write-default`: no, [#3250](https://github.com/apache/iceberg-rust/issues/3250) open |
| Nanosecond timestamps | Yes (verified, ICE-006) | Not tested in R1 |
| Variant | Unshredded: yes, [#2880](https://github.com/apache/iceberg-rust/pull/2880) (2026-11-12, `main` only). Verified, ICE-006. Shredded: no | No: writer type annotation [#2546](https://github.com/apache/iceberg-rust/issues/2546) open |
| Version gating of write actions | n/a | No: [#3041](https://github.com/apache/iceberg-rust/issues/3041) open |
| Type promotion date→timestamp | Bug [#3404](https://github.com/apache/iceberg-rust/issues/3404) open; fix [#3485](https://github.com/apache/iceberg-rust/pull/3485) open | n/a |

### PyIceberg (0.12.0, 2026-09-01)

Tracking issue: [apache/iceberg-python#1818](https://github.com/apache/iceberg-python/issues/1818) (updated 2026-08-28).

| Feature | Read | Write |
| --- | --- | --- |
| Deletion vectors | Yes: [#1516](https://github.com/apache/iceberg-python/pull/1516) (2025-03-26) | No (unchecked in #1818; merge-on-read deletes [#1078](https://github.com/apache/iceberg-python/issues/1078) open) |
| v3 table writes in general | n/a | Open: [#1551](https://github.com/apache/iceberg-python/issues/1551); v3-only feature checks [#4156](https://github.com/apache/iceberg-python/issues/4156) open |
| Row lineage | Yes ([#1821](https://github.com/apache/iceberg-python/issues/1821), checked in #1818) | Not listed separately |
| Default values | Yes ([#1644](https://github.com/apache/iceberg-python/pull/1644), [#1770](https://github.com/apache/iceberg-python/pull/1770)) | Same PRs |
| Nanosecond timestamps | Yes ([#1632](https://github.com/apache/iceberg-python/pull/1632)) | Same |
| Variant | No: [#1819](https://github.com/apache/iceberg-python/issues/1819) open | No |

The R1 fixtures use Iceberg Java because PyIceberg cannot write DVs or
variant columns.

### Apache Polaris (1.9.0, 2026-11-14; 1.9.1, 2026-11-29)

Polaris stores and serves table metadata; it does not read data files.
1.9.0 upgraded to Iceberg Java 1.12.0 ([CHANGELOG](https://github.com/apache/polaris/blob/main/CHANGELOG.md)),
whose metadata model covers format v3. Polaris publishes no separate v3
feature list, and R1 did not run Polaris (no Docker). Loading v3 tables
through Polaris's REST API is an R2 check.

### StarRocks Iceberg catalog (Nova pins 4.1.4; latest 4.1.8, 2026-11-24)

From the 4.1 release notes
([release-4.1.md](https://github.com/StarRocks/starrocks/blob/main/docs/en/release_notes/release-4.1.md))
and the Iceberg DDL/DML docs:

| Feature | Read | Write |
| --- | --- | --- |
| v3 tables | Yes from 4.1.0 (create with `"format-version" = "3"`) | INSERT yes; UPDATE and MERGE INTO only on v2 tables (DML docs) |
| Deletion vectors | **Not in any 4.1 release.** 4.1.1 fails fast on unsupported v3 features ([#70242](https://github.com/StarRocks/starrocks/pull/70242)); the DV read PR [#76228](https://github.com/StarRocks/starrocks/pull/76228) is open. Issue [#75621](https://github.com/StarRocks/starrocks/issues/75621) was closed 2026-07-03 without a linked PR | Main has DV-aware rewrite fixes ([#81550](https://github.com/StarRocks/starrocks/pull/81550), 2026-10-27); not in a 4.1 release note |
| Row lineage | Yes: `_row_id` from 4.1.0 ([#62318](https://github.com/StarRocks/starrocks/pull/62318)); ORC lineage in 4.1.8 ([#81440](https://github.com/StarRocks/starrocks/pull/81440)); a multi-row-group `_row_id` bug fixed in 4.1.3 ([#75758](https://github.com/StarRocks/starrocks/pull/75758)) | Lookup rows paired by row id fixed in 4.1.8 ([#81188](https://github.com/StarRocks/starrocks/pull/81188)) |
| Default values | Yes from 4.1.0 ([#69525](https://github.com/StarRocks/starrocks/pull/69525)) | NULL for columns without write-default fixed in 4.1.8 ([#81362](https://github.com/StarRocks/starrocks/pull/81362)) |
| Variant | Yes from 4.1.0 ([#63639](https://github.com/StarRocks/starrocks/pull/63639)) | Yes from 4.1.0 |

None of this was run against Nova's patched 4.1.4 image in R1. The finding
that matters for Track C: **the pinned StarRocks cannot read a v3 table once
any engine has written a DV to it**, so v3 tables with row-level deletes are
readable by the Track B engine but not by the current baseline.

### Ballista's own Iceberg integration

`ballista-iceberg` was merged into apache/datafusion-ballista on 2026-11-16
([#2638](https://github.com/apache/datafusion-ballista/pull/2638)). It is not
on crates.io, ships a serialized `FileIO` with every scan (storage
credentials in plain text), plans one output partition per scan, and stays on
DataFusion 55 until [#2941](https://github.com/apache/datafusion-ballista/pull/2941)
(open) lands. Its tracking epic is
[#2174](https://github.com/apache/datafusion-ballista/issues/2174). We do not
depend on it; R1 owns the equivalent pieces.

### v3 gaps that block Nova's write path

> Update 2026-11-30: items 1 to 3 are now built as Nova-internal code in
> `crates/nova-iceberg-write` (RowDelta with a DV writer, overwrite and
> copy-on-write, lineage on rewrite) and pass the write gate against Iceberg
> Java 1.12. See [R2-REPORT.md](R2-REPORT.md). Items 4 to 6 remain open.

If Nova's own engine is to write v3 tables, these upstream gaps block it, in
order of impact:

1. **Row-level deletes and updates.** No DV writer and no RowDelta commit in
   iceberg-rust (#2580, #2203, #2367). `DELETE`, `UPDATE` and `MERGE` cannot
   be written on v3 without them. PyIceberg cannot write DVs either.
2. **Overwrite.** No overwrite action in iceberg-rust (#3300 open), so
   `INSERT OVERWRITE` and copy-on-write rewrites are not available.
3. **Row lineage on rewrite.** Copy-on-write rewrites drop lineage (#3401),
   which breaks v3's lineage contract for compaction and updates.
4. **Write defaults.** `write-default` is not applied (#3250), so inserts
   that omit a column write NULL instead of the default.
5. **Variant writes.** No variant writer annotation (#2546).
6. **Version gating.** Write actions are not checked against the table's
   format version (#3041), so an action could write v2-style deletes into a
   v3 table.

Options: contribute these upstream (RowDelta and overwrite are already in
review), keep writes on Iceberg Java behind a Nova service, or route writes
through StarRocks for v2 tables only. This is a decision for after R2.

### Is Track B still viable?

Yes for reads: no hard upstream blocker was found. The engine reads v3
correctly, distributes the scan and keeps credentials out of plans on
released DataFusion/Ballista and a pinned iceberg-rust revision. Writes are
the open risk, listed above. Nothing found so far is a hard blocker; the
riskiest item is the RowDelta/DV writer timeline.

## R2 proposal: benchmark against the Track C StarRocks baseline

Goal: measure whether the Track B engine is within reach of StarRocks on the
same data, and close the G2 gaps that change performance.

1. **Data.** TPC-H at SF10 and SF100 (and TPC-DS SF10 if time allows),
   written once by Iceberg Java 1.12 as v2 tables and as v3 tables. Add a
   delete-heavy variant: 1% and 10% of rows deleted with position deletes (v2)
   and DVs (v3). Use Track C's exact data if it exists.
2. **Engines.** Track C's StarRocks baseline (pinned 4.1.4 FE, same host
   class) and Ballista with 1, 2 and 4 executors. StarRocks cannot read v3
   tables with DVs, so the delete-heavy v3 set is Track B only and reported as
   such. Any StarRocks stack must be Track C's existing one; a new stack
   needs owner approval.
3. **Engine work before measuring** (each with tests against the reference
   reader): filter pushdown into manifest, partition and row-group pruning;
   a Nova-owned task message; a REST catalog load through Polaris; S3-compatible
   storage with per-executor credentials.
4. **Measurements.** Per query: cold and warm latency (p50/p95 over at least
   5 runs, with 95% confidence intervals), planning time, bytes and row
   groups read, plan size, peak memory per executor, and scaling from 1 to 4
   executors. Results must equal StarRocks's (or the reference reader's) for
   every query.
5. **Exit criteria for R2.** A table of Track B vs StarRocks per query with
   confidence intervals; the G2 gaps that remain; a go/no-go recommendation
   for Track B with the write-path plan.

Estimated length: 5 to 6 weeks, inside the 12-week R1+R2 box.
