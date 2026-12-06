# Engine benchmark harness (C1 S3)

Status: **tooling only; no StarRocks baseline is run.** On 2026-11-30 the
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

## Runs

| Date | Run group | Commit | Engine | Path and role | Result | Sign-off |
|---|---|---|---|---|---|---|
| — | — | — | — | — | No StarRocks run (owner decision, 2026-11-30) | — |

The C1 exit gate no longer needs a baseline run. A later run against the LakeSpace
engine records p50/p95/p99 per class at 8, 32 and 64 clients, cold and warm,
with the result cache off.
