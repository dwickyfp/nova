# NOVA QUERY OPTIMIZATION, INDEXING AND ADAPTIVE ROUTING SPECIFICATION

**ID:** NOVA-OPT-002 | **Version:** 2.0-draft | **Date:** 2026-11-27  
**Owner:** Engine/performance. Depends on language, distributed scan, policy, table maintenance. Gates OPT-001..007. One compute core remains DataFusion; no hidden secondary engine.

## 1. Optimization order and statistics

Use upstream DataFusion logical/physical optimizer, Ballista stage planning/AQE and Parquet reader first; add Nova rules only for proven gaps. Maintain snapshot-scoped statistics with `table_uuid, snapshot_id, schema_id, field_id, partition_spec_id, row_count, null_count, min/max, ndv_estimate, histogram_ref, sample_rate, method_version, collected_at`. Mark unknown values UNKNOWN, not zero. Use Iceberg file metrics for manifest/partition pruning, exact row counts only when delete semantics permit. `ANALYZE TABLE` runs bounded DataFusion jobs; estimated NDV/histograms help costing, never correctness pruning unless proven conservative. Metadata and stats cache invalidated by head/schema/policy changes; snapshots immutable, stats for earlier refs not silently used as current facts. Collect stats incrementally where safe; stale stats affect plan choice not row inclusion.

| Layer | P0/P1/P2 | Implementation and proof |
|---|---|---|
| Manifest/partition/file pruning | P0 | Iceberg transform/spec-specific conservative filters; null/NaN bounds handled |
| Projection/predicate pushdown | P0 | Correct residual predicate and delete columns retained; policy cannot be dropped |
| Parquet row group | P0/P1 | Upstream reader, measured bytes; disable when unsupported |
| Page index/bloom | P1 | Writer config and compatible reader; optional conservative skip; false positives safe, no false negatives |
| Runtime filters | P1 | Only valid join semantics incl outer/anti/null; verify plan/runtime support |
| Sorting/clustering | P1 | Maintenance rewrite, workload-derived keys, cost vs amplification |
| Materialized rewrite | P1 | Semantic equivalence plus snapshot/policy freshness proof |
| Secondary/PK index | P2 | Optional derived snapshot-specific structure, no stale-index false negatives |
| Automatic optimization advisor | P2 | Candidate recommendations, cost budget and approval for layout change |

## 2. Adaptive query router

```mermaid
flowchart TD
 A[Authenticated bound query plus snapshot pins] --> B[Check eligible result cache]
 B -->|Hit plus policy recheck| H[Deliver result]
 B -->|Miss| C[Estimate scan, memory, shuffle and scheduling]
 C --> D{Eligible execution mode}
 D -->|Bounded small read| E[Local DataFusion in isolated compute runtime]
 D -->|Default| F[Ballista staged pool]
 D -->|SELECT-only experiment| G[Ballista pipelined]
 E --> H
 F --> H
 G --> H
```

Local execution means same engine and codecs/contracts, not a standalone second database; do not run arbitrary user queries in privileged gateway process. M0 support explicit routing for benchmarks; initial GA default staged except known-safe metadata/constant/small SELECTs after conformance. Router features: estimated compressed scan bytes, file count, row count, join/aggregate cardinality, memory budget, required global ordering/shuffle, available slots, queue pressure, policy and operator capability. Thresholds are calibrated (illustrative 64 MiB scan, no heavy shuffle, bounded result), not hard-coded production truth. Unknown stats or unsafe operator selects staged. DML always through transaction coordinator regardless of execution mode; pipelined DML disabled. Local fallback only if explicitly chosen before execution or safe read-only retry with same snapshots and deterministic semantics; never fallback to evade policy or duplicate partial results.

Metrics: route reason, estimated/actual bytes and rows, queue/planning time, scheduler overhead, TTFR/TTLB, result rows, peak memory, spill, retries. Record explanation in query profile; configuration version captured. Hysteresis and pool quotas avoid oscillation under load. Benchmark threshold crossover on same data/hardware with result cache off.

## 3. Join and skew handling

Gather actual per-stage partition rows/bytes/time; detect skew via max/median and p95/p50 ratios (example max > 4x median with sufficient absolute bytes), not solely executor CPU. Separate input file size skew from hash-key skew. Use measured statistics to select broadcast/small-side join only when build size fits resource budget and semantics supported. Staged AQE may change downstream partition count/strategy from observed outputs; prove with plan traces. For oversized partitions prefer upstream adaptive splitting or custom partition refinement with exact operator semantics; key salting only if rewrite proves aggregation/join correctness, including outer joins, NULL and duplicates. Don't promise all adaptive skew features are upstream. Split large files by supported row groups/ranges, ensure no duplicate row and correct delete positions. For large aggregates/sort, use bounded memory and spill; enforce per-tenant disk/network budget. Regression compare AQE on/off with same pinned snapshots.

## 4. Cache, materialization and index lifecycle

- Plan cache key includes dialect/schema/field IDs, bound parameter types, function registry versions, policy and planning settings. Rebind/revalidate if any dependency changes; no user identity leakage. Metadata/data caches keyed by table UUID/snapshot/object immutable version; evict bounded by memory; no shared mutable table state assumptions.
- Result cache key includes normalized typed AST, exact parameters, complete snapshot vector, effective identity/policy revision, timezone/collation, statement-stable values where applicable, function versions, result shape. Volatile/non-deterministic queries, unsafe external files and uncommitted data not cached. Authorization rechecked on fetch; revocation invalidates/blocks even if cache entry exists. TTL not sole invalidation. Store encrypted spool, quotas and retention. Cache-hit performance reported separately from engine baseline.
- Materialized view definition stores bound expression AST, dependency UUIDs, source snapshot vector, target materialization snapshot, refresh mode and policy scope. Rewrite only when semantic containment/equivalence, filters, grouping grain, time zone, freshness and security proven. No stale result as current unless explicitly user-approved `AS OF`/staleness policy; `EXPLAIN` reports rewrite decision. Incremental refresh unsupported expressions fallback to full refresh with explicit state or error. Atomic new snapshot publish.
- Index structures (P2) carry exact snapshot/field IDs, key normalization, covered files and completeness. Partial indexes only skip if proof covers candidate rows; stale/missing index falls back to full scan or explicit feature failure. Key enforcement still follows transaction spec; index not independent authoritative truth. Store/build/drop state, maintenance cost, GC references; no index changes compromise table portability.

## 5. SQL/admin surfaces (proposed)

`ANALYZE TABLE c.s.t [COLUMNS (...)]`; `EXPLAIN [ANALYZE] ...`; `SHOW QUERY PROFILE <id>`; `SHOW TABLE STATISTICS FOR c.s.t`; `OPTIMIZE TABLE ... USING BINPACK|SORT`; `SHOW OPTIMIZATION RECOMMENDATIONS`. Admin may compare plans using identical pinned snapshots with cache disabled; must not bypass RLS. Query profiler reports actual scanned/skipped files, row groups, bytes, runtime filters, estimated vs actual cardinality, stage DAG, tasks, skew, spill, and optimizer rule decisions.

## 6. QA and benchmark

| ID | Test | Gate |
|---|---|---|
| OPT-001 | Selectivity, mixed partition specs/deletes/nulls, page/bloom on/off | Identical results; measured pruning, no false negatives |
| OPT-002 | Stale/unknown stats and schema evolution | Correct plan output; no unsafe skip |
| OPT-003 | Skewed join/aggregate (uniform, Zipf, 90% hot key) | Correctness, per-partition metrics, bounded resources |
| OPT-004 | Local vs staged vs pipelined eligible query | Same semantics and policy, measure crossover; experimental mode gated |
| OPT-005 | Cache after snapshot/role/masking/parameter changes | No stale or cross-principal result |
| OPT-006 | Materialized rewrite under freshness and RLS changes | Equivalent result or no rewrite |
| OPT-007 | Stale/partial secondary index and concurrent updates | No false negative; fallback/disable, measured maintenance |

Benchmark suite in B17-B20. Include index build/refresh cost and mixed workload. Upstream references: https://datafusion.apache.org/ ; https://datafusion.apache.org/ballista/user-guide/tuning-guide.html ; https://parquet.apache.org/docs/file-format/ . Validate exact supported API/config at pinned versions, no claim of universal native support.
