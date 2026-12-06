# M3-005 update write amplification (engine side)

Measured on 2026-12-01. **No StarRocks primary-key baseline was run** (owner,
2026-11-30), so this record does not compare the two engines. It measures what
LakeSpace's Iceberg writer (`lakespace-iceberg-write`) writes for one UPDATE. The gate is
`engine/crates/lakespace-iceberg-write/tests/it/write_amplification.rs`; it writes the
evidence file `write-amplification.json`.

## Method

For each format (v2, v3) and mode (copy-on-write, merge-on-read), the test
creates a fresh table: `orders(id long, region string, qty int)` written as
four appends, so it has four data files. It then runs one UPDATE (`qty + 1`)
of each shape:

- **1 row**;
- **100 rows, one file**: consecutive ids;
- **every file**: every k-th id, at 100 rows, 1% and 10% of the table.

What the test records:

- **Bytes written**: every data and delete file the update's snapshot added,
  each file counted once. A Puffin file that holds several deletion vectors
  counts once.
- **Data files rewritten**, and the update's wall time.
- **Full-read time** before and after the update: the median of three reads.
- **Correctness**: the row count and the sum of `qty` after each update.

**Write amplification (WA)** = bytes written / (rows updated × the table's
average stored bytes per row).

A second case runs ten single-row merge-on-read updates in a row, to show how
delete files accumulate.

**Setup**
- Apple M3 with 16 GiB.
- The catalog stack: Polaris 1.9.1 on PostgreSQL 17, and MinIO, all local in
  Docker.
- One coordinator process with vended credentials.
- Commit `ccf7aab9` plus this test.

**CI** runs the gate at 200 000 rows. The tables below use 1 000 000 rows
(`LAKESPACE_WA_ROWS=1000000`), which is 250 000 rows per file. The 200 000-row run
gives the same ratios.

Wall times are for a laptop with local object storage. Use them to compare
cases with each other, not as absolute figures.

## Results (1 000 000 rows, 4 data files)

| Format | Mode | Update | Rows | Files rewritten | Data KiB | Delete KiB | WA | Update ms | Read ms before → after | Live delete files |
|---|---|---|---:|---:|---:|---:|---:|---:|---|---:|
| v2 | copy-on-write | 1 row | 1 | 1 | 511.1 | 0 | 251 307 | 752 | 66 → 77 | 0 |
| v2 | copy-on-write | 100 rows, one file | 100 | 1 | 512.6 | 0 | 2 521 | 803 | 69 → 53 | 0 |
| v2 | copy-on-write | 100 rows, every file | 100 | 4 | 2 068.4 | 0 | 10 171 | 1 672 | 61 → 86 | 0 |
| v2 | copy-on-write | 1%, every file | 10 000 | 4 | 2 079.3 | 0 | 102 | 1 607 | 65 → 66 | 0 |
| v2 | copy-on-write | 10%, every file | 100 000 | 4 | 2 044.5 | 0 | 10.1 | 1 762 | 73 → 68 | 0 |
| v2 | merge-on-read | 1 row | 1 | 0 | 1.3 | 1.8 | 1 516 | 440 | 69 → 74 | 1 |
| v2 | merge-on-read | 100 rows, one file | 100 | 0 | 1.8 | 2.0 | 18.9 | 468 | 70 → 71 | 1 |
| v2 | merge-on-read | 100 rows, every file | 100 | 0 | 1.7 | 7.8 | 46.6 | 482 | 79 → 78 | 4 |
| v2 | merge-on-read | 1%, every file | 10 000 | 0 | 32.6 | 36.5 | 3.4 | 546 | 69 → 95 | 4 |
| v2 | merge-on-read | 10%, every file | 100 000 | 0 | 297.3 | 288.1 | 2.9 | 851 | 93 → 190 | 4 |
| v3 | copy-on-write | 1 row | 1 | 1 | 1 015.1 | 0 | 499 158 | 971 | 65 → 66 | 0 |
| v3 | copy-on-write | 100 rows, one file | 100 | 1 | 1 018.2 | 0 | 5 007 | 969 | 65 → 66 | 0 |
| v3 | copy-on-write | 100 rows, every file | 100 | 4 | 4 088.3 | 0 | 20 102 | 3 077 | 80 → 76 | 0 |
| v3 | copy-on-write | 1%, every file | 10 000 | 4 | 4 106.0 | 0 | 202 | 2 434 | 62 → 63 | 0 |
| v3 | copy-on-write | 10%, every file | 100 000 | 4 | 4 064.8 | 0 | 20.0 | 2 591 | 65 → 70 | 0 |
| v3 | merge-on-read | 1 row | 1 | 0 | 2.3 | 0.4 | 1 314 | 517 | 64 → 83 | 1 |
| v3 | merge-on-read | 100 rows, one file | 100 | 0 | 3.0 | 0.6 | 17.8 | 507 | 71 → 64 | 1 |
| v3 | merge-on-read | 100 rows, every file | 100 | 0 | 3.1 | 1.7 | 23.6 | 516 | 76 → 72 | 1 |
| v3 | merge-on-read | 1%, every file | 10 000 | 0 | 64.9 | 21.1 | 4.2 | 609 | 72 → 73 | 1 |
| v3 | merge-on-read | 10%, every file | 100 000 | 0 | 593.2 | 129.6 | 3.6 | 856 | 73 → 100 | 1 |

Ten single-row merge-on-read updates in a row, one per data-file region:

| Format | Bytes written | Live delete files | Live delete KiB | Live data files | Read ms after |
|---|---:|---:|---:|---:|---:|
| v2 | 31 517 | 10 position-delete files | 18.1 | 14 | 112 |
| v3 | 27 400 | 4 deletion vectors (one per data file) | 1.7 | 14 | 154 |

A compaction afterwards leaves no delete files on either format.

## Findings

- **Copy-on-write cost depends on how many files an update touches, not on
  how many rows it changes.** Each touched file is rewritten whole. One row
  costs a 250 000-row file (WA about 250 000 on v2). The same 100 rows cost
  four times as much when they span all four files as when they sit in one.
  WA falls to about 10 only when 10% of the rows change. Keeping updates on
  few files (partitioning, clustering on the update key) is what lowers it.
- **v3 copy-on-write writes about twice the bytes of v2.** A rewritten v3
  file must carry `_row_id` and `_last_updated_sequence_number` as real
  columns, because rows that move keep their lineage (spec requirement).
  Appended files leave both columns to inheritance and stay small.
- **Merge-on-read writes about 2 to 4 times the changed bytes from 1% of rows
  upward.** A single-row update still costs about 1 to 3 KiB, which is the
  fixed cost of a small Parquet file plus a delete file.
  - On v3 the delete side is a deletion vector, 3 to 5 times smaller than the
    v2 position-delete Parquet. Deletion vectors from one commit share one
    Puffin file.
  - Every merge-on-read update also adds one small data file holding the new
    row versions (14 data files after ten updates).
- **Accumulation.** On v2 every update adds a position-delete file (10 files
  after ten updates). On v3 a data file keeps one deletion vector, and each
  new delete merges into it (4 files for 4 data files, at a tenth of the
  bytes). The v2 10% update shows the read cost of position deletes: a full
  read goes from 93 to 190 ms, against 73 to 100 ms on v3.
- **Which mode to choose.** Merge-on-read is cheaper to write for point and
  scattered updates. Copy-on-write keeps reads free of deletes and suits
  updates that touch most rows of the files they hit. Tables choose per
  statement type with `write.update.mode`, `write.delete.mode` and
  `write.merge.mode` (M3-006). The small data files and delete files that
  merge-on-read leaves behind are for M4 compaction.

## Not measured

- **StarRocks primary-key tables.** No StarRocks run, by owner decision.
  The comparison the handoff asks for stays open until a baseline is
  allowed.
- **Distributed rewrites.** Rewrites run in the coordinator process, one
  file at a time (see `actions`).
- **Partitioned tables, and files at production size.** The target is
  about 512 MiB; here a file is about 0.5 MiB on v2 and 1 MiB on v3. WA for
  a point copy-on-write update grows in proportion to file size.
