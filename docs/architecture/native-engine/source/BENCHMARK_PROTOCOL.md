# NOVA NATIVE ENGINE - REPRODUCIBLE BENCHMARK & PERFORMANCE GATE

**ID:** NOVA-BENCH-001  
**Version:** 2.0-draft, 2026-11-27 (V1 retained)  
**Scope:** StarRocks -> Nova DataFusion + Ballista migration and Lakehouse SQL performance assurance.  
**Normative relationship:** Companion to `NOVA_NATIVE_ENGINE_MASTER_SPEC.md` Sections 16 and 25; where different, stricter correctness/security rules take precedence.

> This is a benchmark **protocol**, not a claim that an actual benchmark has been run. No Nova/StarRocks score is invented. Thresholds shown are candidate targets to negotiate with workload owners.

## B1. Questions to answer

1. Is the Nova result correct for every required SQL test and Iceberg snapshot?
2. Does Ballista truly run distributed Iceberg scans across workers, not only post-shuffle operators?
3. Is query response time acceptable for the actual Nova Studio / Dataviz usage profile?
4. How does Nova scale from one worker to multiple machines, and where is the bottleneck (planner, scan, network, shuffle, memory)?
5. Is Nova more or less resource efficient than StarRocks at the same workload and hardware budget?
6. Can Nova perform INSERT/UPDATE/DELETE/MERGE with correct concurrent commits, retries and recovery?
7. Is automated maintenance worth its CPU/IO cost and safe under simultaneous queries and streams?
8. Does performance remain acceptable with 8, 32, 64 or 128 concurrent clients?
9. How much regression is introduced by security filters, caching, Iceberg delete files and schema evolution?
10. Does failure injection preserve valid database state and recover within operational targets?

## B2. Benchmark tracks

### Track A - Product migration outcome

Compare **StarRocks native OLAP table** vs **Nova managed Iceberg** with equivalent logical datasets, business queries and defined SLA. This is intentionally an end-user migration comparison. Storage engines, indexes, compaction and layout differ; attribution to execution kernel alone is invalid.

### Track B - Compute engine isolation

Compare **StarRocks external Iceberg** vs **Nova Iceberg** reading exactly the same Iceberg table snapshot from the same Polaris/catalog location, storage endpoint, partition spec and Parquet files where connector compatibility permits. This controls storage layout and focuses more on planning/execution overhead. Record any residual differences (caching, row group readers, network path).

### Track C - Nova internal tuning

DataFusion local (single process) vs Ballista staged single node vs Ballista staged distributed vs Ballista experimental pipelined (feature-gated, SELECT only, non-GA research). Same SQL/data and comparable CPU/memory budgets. Identify scheduling and shuffle overhead.

### Track D - Correctness/fault tolerance (not a speed race)

Compare failure semantics under executor kill, scheduler restart, catalog write timeout, duplicate writer attempt, object store partial outage, GC during read/write, stream cursor lag. Only correctness and recoverability count; performance is secondary.

## B3. Release and environment manifest

Every run must store a read-only environment manifest:

```yaml
benchmark_id: NOVA-BENCH-2026-11
run_group_id: replace_with_uuid
run_started_at_utc: replace
engines:
  nova:
    git_sha: replace
    ballista: "55.0.0"
    datafusion_effective: "55.1.0"
    iceberg_connector_sha: replace
    iceberg_table_format: 2
    sql_dialect_version: nova_v1
  starrocks:
    image_digest: replace
    version: replace
    mode: native_or_external_iceberg
  reference_reader:
    version: replace
hardware:
  host_count: 4
  physical_cpu_model: replace
  vcpu_per_executor: 8
  executor_ram_gib: 32
  local_ssd_type: replace
  network_gbps: replace
  cpu_limit_and_request: replace
  memory_limit_and_request: replace
  kubernetes_version: replace
storage:
  s3_product_version: replace
  endpoint_or_region: replace
  same_object_store_for_track_b: true
  bucket_layout_hash: replace
  list_consistency_notes: replace
  polaris_version: "1.9.0"
datasets:
  snapshot_manifest_sha256: replace
  query_fixture_sha256: replace
  parquet_file_count: replace
  total_compressed_bytes: replace
  icebergs_snapshot_ids: replace
controls:
  result_cache: disabled
  metadata_cache: cold_and_warm_separate
  statement_timeout_seconds: 3600
  repetitions_per_case: 10
  test_order: randomized_interleaved
  trace_sampling: full_for_benchmark
```

**All `replace` fields must be populated.** Do not publish scores without exact versions, table snapshot IDs, CPU/memory limits and dataset checksum.

## B4. Dataset suites and scale factors

| Suite | Required scale | Query set | Main metrics |
|---|---|---|---|
| TPC-H | SF10 first, then SF100 and SF1000 if budget permits | 22 standard analytical queries | scan, join, agg, shuffle |
| TPC-DS | SF100, SF1000 if practical | 99 queries or report missing with reasons | optimizer, windows, complicated joins |
| ClickBench | Hits dataset/query suite | standard query corpus | fast OLAP selective analytics |
| SSB | 100GB first, then larger | star schema queries | BI aggregates and joins |
| Nova BI corpus | 50+ real/redacted SQL query shapes | simple KPI, date filters, crossfilter, drill, Top-K, time intelligence | p50/p95/p99 at concurrency |
| Nova ETL corpus | CDC bulk load and large transformations | insert/select, joins, dedup, partitioned write | throughput, IO, memory |
| Nova DML | 10k/1m/100m row tables, varied key skew | INSERT/UPDATE/DELETE/MERGE/OVERWRITE | commit, conflict, rewrite amplification |
| Nova lifecycle | 1k/10k/100k Parquet files, multi-snapshot | compaction/expiry/GC/metadata | savings, safety, overhead |
| Nova streams | append + upsert + delete + compaction | task schedule/stream AND conditions | lag, replay correctness |

**Do not benchmark unimplemented features as passing.** Mark as `NOT_IMPLEMENTED` with milestone and issue reference. A successful local DataFusion SQL test does not qualify as distributed Iceberg write support.

## B5. Table layouts

For every chosen dataset, create multiple layouts where meaningful:

- `good_layout`: moderate-size columnar files, partitioning tuned to query patterns.
- `tiny_files`: small-files stress (e.g. 10,000 x ~5MB; not universal production pattern).
- `skewed`: high-cardinality hot keys and uneven partitions.
- `delete_heavy`: mixed live files with v2 position/equality delete files.
- `schema_evolved`: multiple Iceberg field IDs/renames and partition specs.
- `high_snapshot_count`: many commits and manifests.
- `cold_object_storage`: caches cleared by documented methods.
- `warm_object_storage`: stable warmed state with independent recorded metrics.

Each layout has immutable snapshot IDs and checksummed logical row fixtures. An `Iceberg + Parquet` scan must match the reference Iceberg reader; **not** a raw Parquet file scan that ignores deletes.

## B6. Query workload classes

### B6.1 Latency-sensitive BI

- KPI (COUNT/SUM) with highly selective time/region filters.
- Dashboard 5-20 widgets issuing concurrent small SQL statements.
- Top-K and ORDER BY/LIMIT.
- Date rollups and time-intelligence YoY/MoM/YTD.
- Cross-filtering and scoped widget filters.
- Drill-down query returning 1-10k rows.
- Join from fact to small dimensions and larger dimension tables.

Measure full **client perceived latency**, including auth, planning, scheduling, result transport and rendering-relevant bytes. Also record engine-only duration to explain overhead.

### B6.2 Large analytical/batch

- High-volume scan & aggregation.
- 2/3/5-way joins.
- Skewed group-by and broad distributed sort.
- Window functions and nested CTEs.
- Large intermediate shuffle.
- Inserts built from heavy source queries.

### B6.3 DML/concurrency

- Many independent appends to same table.
- Two MERGEs with overlapping key domain.
- UPDATE + DELETE + compaction on overlapping files.
- Schema evolution during running writer.
- Lost commit response and retry.
- High-frequency tiny upserts compared to StarRocks Primary Key table.

Report **correctness separately** from throughput. Latency metrics are irrelevant for a test that has incorrect final rows.

## B7. Load shapes and schedule

For each SQL family run with `1, 4, 8, 16, 32, 64, 128` concurrent virtual clients where resources support it. Classify workload mix:

- `BI_ONLY`: 100% dashboard-type SELECT.
- `MIXED`: 60% BI, 25% ad-hoc SQL, 15% batch tasks.
- `HEAVY_ETL`: 20% BI, 80% batch (test workload isolation).
- `MAINTENANCE_ACTIVE`: 70% BI, 20% batch, 10% compaction/metadata jobs.
- `DML_CONTENDED`: 10+ concurrent writes to hot tables.

For every concurrency point:

1. Fixed 2-5 minute warmup or until steady state, excluded from measured warm phase.
2. Measured duration >=10 minutes for concurrency runs where practical.
3. Record arrival distribution: open-loop constant-rate and closed-loop N clients as **separate** experiments.
4. Include a ramp-up/ramp-down and prolonged soak (e.g., 1-4h) for suspected memory leaks.
5. Re-run at least 3 independent sessions, randomized order, record environmental variance.
6. Stop/flag runs with data corruption, error-rate threshold breach or exhausted safety limits.

**Do not report simply "128 users" without actual queries/sec and arrival rates.** One idle user is not a query-load unit.

## B8. Cache regimes

- `COLD`: documented cache reset or newly isolated cluster; metadata, block and result caches tracked. If cannot truly clear provider caches, say "best-effort cold".
- `WARM`: data/metadata hot after predefined warmup, but result-cache hit rate measured separately.
- `NO_RESULT_CACHE`: essential engine comparison; avoid hiding query execution behind cached final result.
- `RESULT_CACHE_ON`: product optimization experiment with snapshot/policy invalidation tests.
- `REPEATED_FILTER_VARIANTS`: change bound parameters to test filter pushdown rather than exact SQL result cache reuse.

## B9. Correctness oracle and canonical result hashes

**Protocol:**

1. Freeze source dataset at reference Iceberg snapshot or consistent source export watermark.
2. Execute SQL under equivalent timezone/collation and explicit typed parameters.
3. Write canonical result schema with ordered field names and types.
4. For unordered results compare sorted canonical rows or a multiset/bag frequency map, not unstable order.
5. For `ORDER BY` queries compare intended order and deterministic tie handling.
6. Decimal: compare exact values at defined scale; floats: predefined tolerance or ULP, NaN/Inf/NULL treatment; timestamps: normalize to precise UTC and original zone semantics.
7. Distinguish missing row, extra row, schema mismatch and column value mismatch; export bounded sample with primary keys.
8. For DML compare final logical row multiset and valid Iceberg metadata references; verify no unexpected orphan deletion.
9. Record `canonical_result_sha256`, `reference_result_sha256`, mismatch counts, sampling policy and source snapshot IDs.

**Results with false equality because of a lossy hash scheme are not accepted:** choose deterministic lossless canonical serialization for the types under test; spot-check full rows and preserve mismatch artifacts.

## B10. Timing definitions

- `query_total_time`: client submission to terminal status including scheduling and network.
- `time_to_first_row`: submission to first nonempty result record (distinguish empty result).
- `time_to_last_byte`: submission to client receiving final result bytes.
- `planning_time`: parse/bind/catalog/optimizer/physical plan, separately measured.
- `admission_queue_time`: accepted request to scheduled execution.
- `scan_time`: worker time in file scan; overlaps others, so cannot sum to wall clock.
- `shuffle_time`: stage materialization/fetch; separately read/write bytes.
- `commit_time`: catalog commit and reconciliation, excluding source transformation or reported separately.
- `recovery_time`: first injected fault until final correct terminal state.

Aggregate p50/p95/p99 per query class and concurrency; do not take p95 of already-aggregated p95s. Publish sample count, confidence intervals, and error rate.

## B11. Resource efficiency metrics

For completed query or throughput window:

```text
CPU efficiency         = completed_queries / total_core_seconds
RAM efficiency         = completed_queries / total_GiB_seconds
I/O amplification      = physical_bytes_read / logical_bytes_selected
Write amplification    = physical_bytes_written_or_rewritten / logical_bytes_changed
Shuffle intensity      = shuffle_bytes / scan_bytes
Cost-equivalent score  = normalized_cpu_cost + memory_cost + disk_io_cost + network_cost
```

Cost-equivalent weights must be published; do not assign monetary price for on-prem resources without finance assumptions. Include scheduler/gateway/Postgres/Polaris overhead where evaluating the full product, not just compute pods.

## B12. Detailed correctness and failure experiments

### Executor loss during staged SELECT

Start large query. Kill worker during upstream scan or after staged shuffle output creation. Verify query either recovers according to available Ballista mechanisms or returns structured failure; no wrong/duplicate output. Record rescheduled tasks, lost shuffle bytes and recovery time.

### Ballista scheduler loss

Kill scheduler before query finishes. Verify Nova durable query status transitions to LOST/RETRYING, pinned snapshots retained and read-only resubmit safe. Verify Ballista History Server does not falsely claim active job resurrection. Test task and result ownership after gateway reconnection.

### Lost Iceberg commit response

Intercept successful catalog commit response and drop it. Coordinator records `UNKNOWN_COMMIT`, reloads Polaris, finds operation marker/snapshot and returns exactly one logical effect. If no proof, remain in reconciliation; a blind second INSERT is a **hard failure**.

### Compaction during active SELECT and APPEND

Pin snapshot S. Run SELECT A, append commit S+1, compaction over compatible data files, then expire eligible old snapshots after protection checks. SELECT A must equal S; new SELECT equals newest snapshot; old files not deleted before safety conditions.

### Orphan cleanup during slow writer

Write large Parquet files, pause writer before catalog commit longer than ordinary heartbeat. Run GC. No in-flight files deleted, even if current metadata does not reference them. After abort and grace period, they may become candidates.

### Stream/task retry after sink commit

Force sink Iceberg commit to succeed, crash before PostgreSQL cursor CAS. Re-run scheduler; reconcile operation marker, advance cursor once; no duplicate sink effect. If not provable, advertise at-least-once and fail hard gate for promised exactly-once.

## B13. Example benchmark runner contract (pseudocode API)

```python
# Illustrative harness design; not executable against Nova before APIs exist.
for case in randomized_cases:
    reference = execute_reference(case.sql, snapshot=case.snapshot)
    for engine in case.engines:
        for repetition in range(case.repetitions):
            metrics = execute_with_telemetry(
                engine=engine,
                sql=case.sql,
                parameters=case.parameters,
                snapshot=case.snapshot,
                cache_mode=case.cache_mode,
                concurrency=case.concurrency,
                timeout=case.timeout_seconds,
            )
            assert canonical_compare(metrics.rows, reference.rows)
            append_immutable_result(metrics)
aggregate_distributions_by_case_and_engine()
fail_ci_on_hard_correctness_or_security_gate()
```

Use a run-controller that preserves complete per-run raw data and timestamps. Rate control should not rely on one serial client thread for concurrency tests.

## B14. Result schema and report sections

Minimum row-level benchmark output fields:

```text
run_group_id,case_id,engine,engine_version,git_sha,table_format,snapshot_ids,
layout,cache_mode,query_class,concurrency,arrival_rate,iteration,success,error_code,
result_hash,reference_hash,correctness_status,query_total_ms,ttfr_ms,ttlb_ms,
planning_ms,queue_ms,scan_bytes,rows_scanned,rows_output,files_scanned,
files_pruned,shuffle_bytes,spill_bytes,object_get_requests,object_put_requests,
cpu_core_seconds,ram_gib_seconds,peak_rss_gib,network_bytes,commit_ms,
commit_conflicts,executor_retry_count,recovery_ms,query_id,trace_id,timestamp_utc
```

Report should include: executive decision, hard gates, hardware/config, suite coverage, correctness summary, p50/p95/p99 by query class, latency-throughput curves, CPU/RAM/disk efficiency, query profile examples, DML/maintenance, chaos/recovery, statistical caveats, and signed go/no-go recommendation.

## B15. Suggested migration acceptance scorecard

| Category | Gate / guidance | Priority |
|---|---|---|
| SQL correctness | 100% mandatory query classes, no silent mismatch | HARD |
| Iceberg read | Multi-worker scan + delete/schema/snapshot correctness | HARD |
| Write correctness | Atomic/duplicate-free per-table commit under chaos | HARD |
| Security | Zero cross-tenant/auth bypass in mandatory tests | HARD |
| GC safety | No protected file deletion | HARD |
| BI latency | Candidate p95 <= 1.5x StarRocks for defined migration-critical queries | NEGOTIATE |
| BI concurrency | Stable throughput and p99 under specified 8/32/64/128 arrival rates | NEGOTIATE |
| Batch throughput | Candidate >=70% StarRocks for workload-critical ETL | NEGOTIATE |
| Resource cost | CPU/RAM/IO acceptable under site budget | NEGOTIATE |
| Recovery | Meets per-failure expected correctness and operator RTO | HARD + SLO |
| Observability | Every regression has attributable plan/stage/operator profile | HARD |

Thresholds above are candidate decision rules, not promises about current or future performance.

## B16. Evidence sources and caveats

- Ballista official benchmarking methodology: https://datafusion.apache.org/ballista/contributors-guide/benchmarking/
- Ballista tuning/memory: https://datafusion.apache.org/ballista/user-guide/tuning-guide.html
- Ballista staged/pipelined: https://datafusion.apache.org/ballista/user-guide/pipelined-execution.html
- StarRocks published benchmark suites: https://docs.starrocks.io/docs/benchmarking/
- StarRocks TPC-DS docs: https://docs.starrocks.io/docs/benchmarking/TPC_DS_Benchmark/
- Iceberg spec and snapshot correctness: https://iceberg.apache.org/spec/

Official vendor benchmark figures are context only. Ballista's published TPC-H SF1000 comparisons were not a StarRocks comparison and used a specific Spark/Comet version, hardware and memory config; do not present them as Nova benchmark results.

---

## B17. V2 benchmark expansion: additional benchmark tracks and datasets

V1 B1-B16 remain mandatory. This addendum extends—not replaces—the StarRocks native product comparison (A), same-Iceberg comparison (B), Nova internal tuning (C), and fault/correctness (D). Compare only equivalent semantics. A StarRocks native upsert/indexed lookup and Nova Iceberg CoW are product trade-offs (Track A), not equal compute kernels. If an engine lacks required semantics, mark NOT_IMPLEMENTED or NOT_COMPARABLE rather than substituting weaker semantics. Report correctness and failed/time-out requests before latency.

| Case ID | Experiment / fixture | Execution and measurements | Test link |
|---|---|---|---|
| B2-POINT | 1m/10m/100m customer rows; uniform and Zipf keys; hit/miss | equality point, range and Top-K; indexed StarRocks vs Nova layout; p50/p95/p99, scanned bytes, requests, cache cold/warm | OPT-001/007, KEY-002 |
| B2-INGEST | file COPY 1/10/100 GiB and replayable CDC 1k/10k/50k events/s proposed rates | stable ramp, sustained 30min, 5x burst then drain; accepted/committed rows/s, lag, backlog, source-to-visible, DLQ, duplicates | ING-001..005 |
| B2-MIX | 60% BI, 20% ad-hoc, 10% DML, 10% ETL by query arrival; independent CDC + compaction schedules | open-loop rate sweep, closed-loop clients separate; actual workload mix logged, commit conflicts, p99 BI, lag, queue, storage growth | ING-007, SAFE-009, PERF-003 |
| B2-META | 1k/10k/100k/1m active files (scale as budget permits), 10/100/1000 tables, 100/1k/10k snapshots | metadata discovery, filtered scan, planning time/RSS, catalog requests, manifest sizes, expiry dry-run; distinguish synthetic metadata from real files | ICE-007, INTEG-004, OPT-002 |
| B2-ROUTE | SELECT 1, metadata, 1 MiB to 10 GiB scans, selective filters, join/aggregate | local isolated DF vs staged 1-node vs multi-node, pipelined SELECT experiment; same CPU/RAM budget, TTFR, TTLB, queue, crossover | OPT-004 |
| B2-KEY | hot-key inserts, unique keys, 1/4/16/32 concurrent writers; duplicate source MERGE | informational vs enforced only if enabled; exact uniqueness and lost-update oracle, conflict/replan/commit latency and overhead | KEY-001..004, TX2-002/006 |
| B2-DRIVER | JDBC/Flight SQL/SDK actual pinned clients, results 1/10k/1m rows; 1/8/32 clients | prepared and unprepared, metadata calls, streaming/paging, slow consumer, disconnect, cancel; TTFR/TTLB, bytes, gateway/driver RSS | CLI-001..007 |
| B2-CACHE | same SQL differing params, snapshots, roles, schema changes, revoked user | cache hit rate, invalidation latency, false hits, cold/no-result-cache baseline | OPT-005, SEC2-001/004 |
| B2-SKEW | 0/50/90% hot key, small/big build sides, nullable keys | AQE off/on and permitted skew handling; per-task max/median, shuffle, spill, output bag equality | OPT-003, DIST-003 |
| B2-COST | 24h minimum lifecycle soak (longer if needed), high-frequency microbatch, TTL and delete files | total persistent bytes, retained history/change logs/staging, compaction/GC cost, CPU/GiB hours, freshness, amplification | SAFE-009, ING-007, MAINT-001..010 |
| B2-FAULT | controlled S3 5xx/latency/timeout, missing/corrupt object, late commit, crash/restart | fault injection in test env only, log exact schedule, safe holds, recovery duration, verify no missing/duplicate data | TX2-004/005, SAFE-001..007, DR-001..007 |
| B2-DDL | concurrent create/drop/rename and dependency graph, 1k-100k objects/edges | DDL p95 and reconciliation, metadata locks, graph cost, no half-visible objects or misbound UUID | DDL-001..008 |
| B2-QUALITY | full/sampled scrubbing, stats and rule evaluation on 10/100 GB | CPU/IO budget, metadata health, coverage, correctness; BI isolation | INTEG-001..004, GOV-003 |

Fixture generation: deterministic seed, exact schema and logical row multiset, duplicate and null cases, DECIMAL edge values, timestamp/timezone cases, source event trace with immutable event IDs and before/after, expected final state, snapshot/manifest hashes and object inventory. Do not benchmark fake metadata as real data-scan throughput. Test CoW and MoR separately only when implemented. Generate source streams by seeded sequence, record producer monotonic times and wall-clock sync error. Preserve anonymized production query shapes and expected results; no sensitive raw fixture in report.

## B18. Measurement definitions and benchmark runbook

1. Freeze site resource envelope: total physical CPU/RAM, worker count, scheduler/gateway/catalog overhead, local NVMe/shuffle, network, object store, disk/cache sizes. Record engine image/commit, Cargo.lock hash, feature gates, table mode, exact schema, index/cluster/partition policy and layout, constraints, security policy and source semantics. Equal resource comparison and equal worker config are distinct; report both if used. Pin workload clients on separate controlled host when possible.
2. Establish reference data and correctness oracle from source export or pinned Iceberg snapshot. For CDC/DML replay, independent deterministic event ledger computes expected final rows and cursor; compare exact multiset or typed hash with collision-aware full mismatch samples. For constraints enforce expected success/failure count. For mixed writes use verified committed operation IDs, not nondeterministic arrival order, to build oracle. Check all retained snapshots and file graph after maintenance.
3. Warm-up and randomize run order, record cold/warm separately; disable final result cache for engine baseline. Measure at least three independent runs for concurrency with B7 duration, sufficient samples for p99 and confidence interval; if insufficient mark p99 unreliable. Run 1/4/8/16/32/64/128 clients as appropriate, separate open-loop offered vs admitted vs completed rate. Fixed-rate replay includes queued time (avoid coordinated omission). Report saturation, throughput, timeout/error fraction and fairness across tenants, not just latency of successful requests. Re-run regressions with identical env manifest.
4. Fault phases: before write, after immutable file, after prepare, before commit dispatch, delayed/unknown commit, after snapshot before PG state, after sink before cursor, after GC mark, after reservation, before physical deletion, after deletion before audit, during restore. Inject only in isolated environments. Preserve logs/traces and exact seed/fault timestamp. No fault run accepted if final integrity or promised effect fails, even if fast.
5. Collect raw metrics from client monotonic clock, query IDs, scheduler/tasks, DataFusion operator metrics, storage counters and OS/cgroup process usage. Avoid adding overlapping operator times as wall-clock latency. Count all service CPU/RAM for product cost; compute-only comparison report separate. Count failed/retried work, writes and maintenance costs, not just successful query kernel time. Observe peak RSS and memory integral, queue age, spill/network bytes, object requests, actual worker distribution.

Additional measurement definitions:

- `ingestion_accept_to_visible_ms = first verified read at or after confirmed target commit - durable acceptance time`; polling interval/measurement uncertainty recorded. `source_event_to_visible_ms` requires clock sync and actual source event timestamp; report estimated uncertainty. Separate accepted and committed event rates, rejected/DLQ rate, backlog and checkpoint lag.
- `dedup_errors` = unexpected duplicate logical effects/events vs oracle; `missing_events` = expected committed logical events absent. `constraint_false_accepts` / `constraint_false_rejects` measured against declared semantics. Must be zero for promised mode.
- `rewrite_amplification = bytes of new files written (including retries, separately itemized) / logical bytes modified`; report denominator definition and zero-change cases (N/A, not divide by zero). `storage_amplification = physical retained data+metadata+change+staging bytes / logical current dataset bytes`; report current vs retained history separately. `maintenance_cost_per_day = total maintenance core-seconds, GiB-seconds, read/write bytes and requests / observed wall-clock days`; state duty cycle.
- `skew_ratio = max(task_input_bytes)/median(nonzero task_input_bytes)` with zero/empty partitions separately counted; latency skew likewise. `scale_speedup = one-worker wall_time / N-worker wall_time`; `efficiency = speedup/N` only under equal per-worker resources. `resource_efficiency = successful correct workload units / total core-seconds or GiB-seconds`, not a cost claim without declared weights.
- `RPO_actual` from latest verified recovered commit/source watermark vs target; `RTO_actual` from incident start to approved restored service including verification; separate read-only recovery and write/maintenance resumption. For unknown outcome report duration to resolution or manual hold, not successful retry.

## B19. V2 manifest and output extension

Append to B3 manifest: `sql_contract_version`, `constraint_mode`, `table_safety_mode`, `authority_fencing_mechanism`, `source_epoch_and_offsets`, `input_fixture_seed`, `source_trace_hash`, `storage_versioning_encryption`, `driver_version`, `route_policy_version`, `stats_version`, `policy_revision`, `retention_config`, `maintenance_schedule`, `fault_script_sha`, `checkpoint_id`, `cost_weights_version`. Required fields when applicable; N/A with reason, not silent omission.

Append B14 raw records: `workload_case_id,route_mode,route_reason,source_batch_id,event_range,accepted_events,committed_events,rejected_events,duplicates,missing_events,backlog_bytes,source_lag_ms,accept_to_visible_ms,commit_outcome,conflict_replans,pk_enforcement_mode,constraint_false_accepts,metadata_plan_ms,manifest_count,active_files,delete_reserved_count,gc_deleted_bytes,storage_amplification,maintenance_cpu_seconds,task_skew_ratio,driver_version,first_batch_ms,cache_hit,policy_version,checkpoint_id,recovered_watermark,rpo_ms,rto_ms,safety_hold_reason`. Include exact error classification and `NOT_IMPLEMENTED`/`NOT_COMPARABLE`/`NOT_RUN` states. Keep raw results immutable, link to trace/query/transaction IDs, record analysis script version. Report by suite and workload class; no single aggregate hides failed cases.

## B20. V2 acceptance and migration decision

| Gate | Required outcome | Classification |
|---|---|---|
| Correctness + semantics | All required reference cases pass; no incorrect/partial success | HARD |
| Constraint/CDC | Zero false accepts, unexpected duplicate effects or silent missing committed events in promised modes | HARD |
| Storage safety/integrity | No protected deletion, stale authority commit, or silent skipped corruption | HARD |
| Object/client compatibility | All workload-required SQL types, DDL lifecycle and chosen driver conformance | HARD |
| Security/recovery | Zero unauthorized access; verified restore/cursor reconciliation; safe hold if unresolved | HARD |
| BI serving | Candidate V1 p95 <= 1.5x StarRocks for migration-critical comparable workload; p99/timeout/throughput signed separately | PROVISIONAL |
| Batch | Candidate >=70% StarRocks equivalent logical ETL throughput; include retry/commit overhead | PROVISIONAL |
| Ingestion | Sustained accepted rate >= contracted arrival rate without unbounded backlog; p95 source-to-visible and burst drain approved | OWNER SLO |
| Mixed workload | BI latency and ingestion freshness within approved SLA during compaction/DML; maintenance bounded | OWNER SLO |
| Resource/storage | Peak/aggregate CPU, RAM, IO and retained bytes within site budget; report compaction and index cost | OWNER BUDGET |
| Disaster recovery | Measured RPO/RTO and verified snapshot/cursor integrity; approved per failure class | HARD + OWNER SLO |

No invented results. Before M6, workload owners must replace provisional and owner-SLO gates with numeric thresholds and observation windows justified by StarRocks baseline and production requirements. A hard failure blocks migration regardless of speed. A performance regression can be accepted only for specified workload with explicit owner decision, resource budget and rollback; never waive correctness/security/data safety. Sign report: engine, storage, security, SRE, BI/ETL workload owners; include blocked features and plan for remediation.

## B21. Reproducibility deliverables and experiment order

- Versioned environment manifests, fixture/event generator seeds/checksums, SQL corpus, runner configs and driver dependencies; raw metrics and result hashes, mismatch samples and query traces, per-case outcome and issue links.
- Run M0 local/multi-worker Parquet; M1 same-snapshot distributed Iceberg; M2 append + recovery; M3 DML/constraints and ingestion; M4 maintenance/integrity; M5 stream/task; M6 full A/B/C/D plus B17 suite and restore drill. Establish baseline StarRocks early, repeat after Nova candidate changes. No cutover based on smoke test or vendor benchmark.
- Required report artifacts: `environment.yaml`, `cases.jsonl`, `raw_results.parquet`, `correctness.json`, `query_profiles/`, `fault_timeline.jsonl`, `resource_summary.csv`, `migration_gate_report.md`, `signoff.json` (names proposed; actual runner to implement). Publish results as evidence, not supplied by this design package.
