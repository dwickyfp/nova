# Engine benchmark harness (C1 S3)

Status: **TPC-H SF1 measured on the LakeSpace gateway in CI (W5 R14), waiting
for the coordinator's sign-off under the owner's delegation; see
[TPC-H SF1 on the gateway](#tpc-h-sf1-on-the-gateway-w5-r14).** No StarRocks
baseline is run. On 2026-11-30 the
owner decided that no StarRocks tests are needed for the engine change and
that work focuses on LakeSpace, so the StarRocks baseline was removed from the C1
exit gate. The harness stays as tooling for measuring the LakeSpace engine later.

The harness is in [`backend/tests/benchmark/engine/`](../../../backend/tests/benchmark/engine/README.md#run-the-harness-s3)
and follows [BENCHMARK_PROTOCOL](source/BENCHMARK_PROTOCOL.md). It is
engine-agnostic. It runs cases through LakeSpace's HTTP Query API (`HttpExecutor`)
or directly through the Engine Port (`EnginePortExecutor`), so a LakeSpace engine
that implements the port runs the same cases, oracle and report.

## What the harness measures

| Protocol item | Implementation |
|---|---|
| B3 environment manifest | `environment.json`: run group id, LakeSpace git SHA, engine version, client host CPU and memory, dataset row counts and their hash, a hash of the query fixtures, controls and sign-off state. Fields that only apply to Iceberg or Ballista (snapshot ids, executor sizing, object store) do not apply to a run without Iceberg. |
| B6.1 latency-sensitive BI | Ten cases over the TPC-H lab dataset: session probe, KPI, Top-K, time intelligence with month-over-month change, crossfilter, two grouped aggregates (one with a 4-way join), drill-through, ordered preview and catalog metadata. Each case has deterministic filter variants. |
| B7 load shapes | Closed loop with N clients (default 1, 8, 32, 64) for a fixed duration, and open loop at fixed arrival rates. Open-loop latency counts from the scheduled release, and requests over the in-flight bound are recorded as not admitted. |
| B8 cache regimes | `COLD_BEST_EFFORT` (the first execution of each variant in a run; engine caches cannot be cleared through the product path) and `WARM` (after warm-up). The engine query cache must be off, or the run refuses to start. LakeSpace's Query API has no result cache. |
| B9 correctness oracle | Lossless, type-tagged canonical rows. Unordered results compare as a multiset and ordered results keep their order. Each request is checked against the run's reference result and recorded as match, mismatch, error, truncated or not admitted. |
| B10 timing | `query_total_ms` is client-perceived: HTTP request to response, including authentication, frontend, Ranger and transport. `engine_ms` is what LakeSpace reports for the engine. |
| B14 output | `raw_results.jsonl` with one record per request: case, class, load mode, level, cache mode, correctness, hashes and timings. `summary.json` and `report.md` hold nearest-rank p50/p95/p99 per group from raw samples, a seeded bootstrap 95% interval for p95, error and mismatch counts, and a flag on p99 values with fewer than 100 samples. |

Not covered yet: B6.2 batch, B6.3 DML/concurrency, ETL and maintenance
suites, server-side resource metrics (B11) and fault experiments (B12). The
case set is replaced by the redacted LakeSpace corpus once the
[workload inventory](WORKLOAD_INVENTORY.md) extraction has run.

## Limits to state with every result

- The TPC-H lab dataset is about scale factor 0.01. It is deterministic and
  checks the path end to end; it is not production-sized. Production BI
  numbers need the LakeSpace corpus at production volume.
- A single-host Compose stack shares CPU between the client, the LakeSpace
  backend and StarRocks. Record the host and keep it idle during a run.
- The HTTP Query API returns at most 5,000 rows per statement. A truncated
  result is recorded as `TRUNCATED`, not as a match.


## TPC-H SF1 on the gateway (W5 R14)

Decided 2026-12-07 by the coordinator under the owner's delegation: the
signed benchmark is TPC-H at scale factor 1 on the LakeSpace gateway, run in
CI, with the coordinator's sign-off in place of the owner's signature. It
replaces the Tracks A–D window. The tool is
[`tpch_gateway.py`](../../../backend/tests/benchmark/engine/tpch_gateway.py)
and the CI job "Engine TPC-H SF1 benchmark (gateway, Iceberg)", whose
`tpch-sf1-gateway` artifact holds `environment.json`, `raw_results.jsonl`,
`summary.json` and `report.md`.

What it runs: DuckDB 1.1.3 generates the eight tables. The gateway loads them
into Iceberg on the catalog stack (Polaris and MinIO on one host) with
`CREATE TABLE ... AS SELECT`. The 22 queries then run through Flight SQL, one
session and one statement at a time: one cold pass and 5 warm passes, on
Iceberg and, as a second track, on the same Parquet files as the gateway's
static tables. DuckDB answers every query over the same files and each
result is compared. The engine runs dbgen's query text with two spellings in
LakeSpace's own form (`DATE_PART(year, t)`, `SUBSTRING(s, a, n)`).

Run: CI run 47771873869, branch commit 409410457 (merge commit
`b00f9a3fc`), release build of the gateway, 4 CPUs and 15.6 GiB
(GitHub-hosted `ubuntu-24.04`). Load: region 1.18 s; nation 0.31 s; supplier 0.34 s; customer 0.73 s; part 0.49 s; partsupp 0.92 s; orders 1.35 s; lineitem 5.49 s.

Result: **22 of 22 queries match DuckDB on both tracks; none is refused or
wrong.**

| Track | Cold pass, 22 queries | Warm median, 22 queries | Warm median, geometric mean |
|---|---:|---:|---:|
| Iceberg | 16.1 s | 16.06 s | 646.7 ms |
| Parquet | 3.45 s | 3.44 s | 142.7 ms |

| Query | Iceberg cold ms | Iceberg warm p50 ms | Iceberg warm p95 ms | Parquet warm p50 ms |
|---|---:|---:|---:|---:|
| Q1 | 822 | 768 | 836 | 260 |
| Q2 | 403 | 343 | 377 | 93 |
| Q3 | 905 | 867 | 934 | 106 |
| Q4 | 731 | 778 | 820 | 90 |
| Q5 | 714 | 680 | 712 | 134 |
| Q6 | 595 | 760 | 1098 | 89 |
| Q7 | 820 | 891 | 1571 | 182 |
| Q8 | 771 | 781 | 1433 | 128 |
| Q9 | 745 | 761 | 844 | 204 |
| Q10 | 890 | 874 | 886 | 162 |
| Q11 | 276 | 288 | 293 | 91 |
| Q12 | 938 | 918 | 946 | 129 |
| Q13 | 285 | 267 | 331 | 116 |
| Q14 | 697 | 677 | 695 | 90 |
| Q15 | 1210 | 1306 | 1317 | 191 |
| Q16 | 178 | 192 | 264 | 94 |
| Q17 | 808 | 809 | 849 | 239 |
| Q18 | 918 | 885 | 886 | 322 |
| Q19 | 869 | 834 | 878 | 207 |
| Q20 | 769 | 764 | 800 | 129 |
| Q21 | 1480 | 1412 | 1474 | 300 |
| Q22 | 273 | 209 | 283 | 88 |

Limits to state with these numbers:

- A shared 4-CPU CI runner with the catalog, the object store, the gateway
  and the client on one host. The earlier run 47764781364, on another
  runner, took 10.6 s warm on Iceberg for the 18 queries it ran, against
  13.4 s here: compare runs only on the same runner class, and treat a single
  run as indicative.
- The cold pass is best effort: it follows the load, and the object store and
  the operating system keep their caches.
- One client, one statement at a time: no concurrency, no load shapes (B7)
  and no server-side resource metrics (B11).
- The Iceberg track's gap to Parquet is the cost of reading through the
  catalog and the object store (S3 API over loopback), not of the queries.

Sign-off: waiting for the coordinator, under the owner's delegation.

## Runs

| Date | Run group | Commit | Engine | Path and role | Result | Sign-off |
|---|---|---|---|---|---|---|
| — | — | — | — | — | No StarRocks run (owner decision, 2026-11-30) | — |
| 2026-12-07 | CI run 47771873869 | 409410457 | LakeSpace gateway (release) | TPC-H SF1, Flight SQL, one bench role | 22 of 22 match; Iceberg warm median 16.06 s total | Waiting (coordinator) |

The C1 exit gate no longer needs a baseline run. A later run against the LakeSpace
engine records p50/p95/p99 per class at 8, 32 and 64 clients, cold and warm,
with the result cache off.
