# NOVA NATIVE ENGINE - IMPLEMENTATION HANDOFF & WORK PACKAGES

**Document ID:** NOVA-HANDOFF-001  
**Version:** 2.0-draft  
**Date:** 2026-11-27 (V1 work packages retained)  
**Status:** Planning only; no repository has been inspected or modified.

This document translates `NOVA_NATIVE_ENGINE_MASTER_SPEC.md` into milestones, code ownership, explicit work packages, invariants and acceptance tests. It is suitable as an implementation brief for engineers and coding agents. Do not treat it as proof that the listed components exist in the present Nova codebase.

## H0. Non-negotiable engineering rules

1. **Read Master Spec V2 Section 25, all ten companion specifications and the benchmark protocol completely** before starting architecture-changing work.
2. Start from the real repository's latest main and inspect existing functionality/tests; **do not overwrite existing Nova functionality without inventory and migration plan**.
3. Work in a feature branch proposed as `feat/native-engine-datafusion-ballista` (name is advisory; obtain normal repository authorization).
4. Do not add Spark, Trino, DuckDB or StarRocks as a second permanent query engine.
5. DataFusion does actual physical query work; Ballista schedules distributed DataFusion tasks. Avoid standalone duplicated SQL engines.
6. Nova must own the public SQL dialect and semantic contract; no regex SQL translation.
7. Default to Iceberg v2 managed tables. Reject untested v3/v4 features explicitly.
8. Pins, plan-codec version, transaction intents and idempotency are mandatory before production writes.
9. NEVER enable destructive orphan GC/snapshot expiry before all safety gates pass.
10. Every database feature needs unit, integration, regression, distributed, failure, security and documentation work proportional to its risk.
11. If a feature cannot be implemented fully, leave it feature-gated with structured error and report the missing work; never claim 100% or silently return success.
12. All dependencies must satisfy the permissive-license policy and be pinned in `Cargo.lock`/container digests.

## H1. Prerequisite discovery tasks (must precede code changes)

| Work ID | Task | Evidence / deliverable |
|---|---|---|
| DISC-001 | Inventory actual Nova backend, SQL routing, auth, artifact, jobs, BI, current StarRocks connectors | `docs/current-state-inventory.md` with file+function pointers |
| DISC-002 | Inventory StarRocks table types, SQL dialect usage, ingestion, CDC, MVs and queries | migration/compatibility matrix |
| DISC-003 | Verify Ballista 55.0.0 + DataFusion 55.1.0 dependency graph | `cargo tree`/compile log |
| DISC-004 | Resolve iceberg-rust DataFusion 52.x adapter vs DataFusion 55.x mismatch | written ADR and compilable chosen adapter |
| DISC-005 | Validate Polaris 1.9.0, S3 storage and credentials for target on-prem Linux environment | integration PoC report |
| DISC-006 | Determine current BI latency, query concurrency and update throughput baseline | raw benchmark report with reproducibility manifest |
| DISC-007 | Confirm external Iceberg writers/retention ownership and CDC source contract | governance/CDC ADR |

## H2. M0 - Compute Foundation

### Work packages

- **M0-001** Create Rust workspace, Docker/Kubernetes dev compose, pinned toolchain, CI and SBOM/license checks.
- **M0-002** Implement Nova SQL parser/AST/semantic skeleton (standard SQL + one custom platform DDL path).
- **M0-003** Implement session, auth, query identifiers, query admission and persistent query record.
- **M0-004** Integrate local DataFusion for Parquet, create external table registry and typed result API.
- **M0-005** Integrate Ballista scheduler + >=2 executors; add compatible codec/test registration and runtime metrics.
- **M0-006** Implement Arrow result streaming/paging, cancellation status and safe query ownership checks.
- **M0-007** Add basic query plan inspector: logical, physical, distributed, stage/task metrics.

### Acceptance

- Query runs on at least two executor IDs with distinct scan partitions from external Parquet.
- SELECT/JOIN/GROUP BY/ORDER BY/windows and null/decimal/timezone fixtures match reference.
- No unauthenticated direct access to private scheduler.
- No leak in client retry/timeout paths; result fetch validates owner.
- `Cargo.lock` and pinned images reproducible.

## H3. M1 - Distributed Iceberg Reads

### Work packages

- **M1-001** Polaris REST catalog adapter, namespace/table resolution and auth.
- **M1-002** Snapshot pinning + active reader lease/fencing, metadata version and stable schema IDs.
- **M1-003** Iceberg manifest/partition/data-file pruning, v2 deletes and multi-spec schema field mapping.
- **M1-004** `NovaDistributedIcebergScanExec` with multiple output partitions across executors.
- **M1-005** Versioned protobuf/custom logical+physical codecs in client, scheduler and executor.
- **M1-006** Compatibility tests for iceberg-rust/DataFusion versions and object storage credential resolution.
- **M1-007** Read-time P95 and pruning metrics; baseline against reference Iceberg reader and StarRocks external Iceberg.

### Acceptance

- Iceberg table scan is demonstrably cross-worker (not only final join/aggregation stage).
- Position/equality deletes, schema evolution, time travel and partition evolution produce correct results.
- Snapshot remains stable during external append/compaction.
- Unsupported v3/v4 features reject deterministically.

## H4. M2 - Distributed INSERT + Transactions

### Work packages

- **M2-001** PostgreSQL write intent/attempt/commit reconciliation tables and migration scripts.
- **M2-002** Writer stage: Arrow -> immutable Parquet, task attempts, file metadata and checksum.
- **M2-003** Collect winning file attempts; build Iceberg metadata updates and Polaris commit requirements.
- **M2-004** Implement `COMMITTING/RECONCILING/UNKNOWN_COMMIT` and operation markers where supported.
- **M2-005** Implement rebase/conflict handling, bounded retry and aborted-file cleanup queue.
- **M2-006** Test loss of commit response, concurrent append, executor crash during write and metadata DB failover.

### Acceptance

- Exactly one logical committed effect per idempotent request in supported protocol.
- No partial visibility, duplicate manifests or silent lost rows.
- Unknown outcome always reconciled or held for operator investigation.

## H5. M3 - Database DML and DDL

- **M3-001** Implement UPDATE/DELETE Copy-on-Write with affected file tracking.
- **M3-002** Implement MERGE with defined duplicate matched-key and null semantics.
- **M3-003** Implement `ALTER TABLE` schema/partition changes and compatible time travel.
- **M3-004** Implement per-table optimistic conflict tests and error codes.
- **M3-005** Measure update write amplification relative to StarRocks PK tables.
- **M3-006** Maintain feature flags for unsupported v3/v4 row-level deletes.

### Acceptance

- Differential row-level conformance 100% for supported SQL; no lost updates in concurrency tests.
- Schema migration and historical reads remain correct.

## H6. M4 - Automatic Maintenance and Data Lifecycle

- **M4-001** Health collector: file size histogram, manifest counts, planning time, deletes, snapshots, stream lag.
- **M4-002** Polaris effective maintenance policy resolver and Nova stricter safety constraints.
- **M4-003** Durable Maintenance Scheduler with fenced leases, deduplication and compute pool quotas.
- **M4-004** Distributed binpack compaction: snapshot pin, file grouping, rewrite, validate, atomic commit.
- **M4-005** Snapshot expiration with refs/pins/consumer retention; two-phase candidate calculation.
- **M4-006** Orphan mark-and-sweep: inventory, reference closure, grace, dry-run, second-check, throttled deletion, audit.
- **M4-007** Metadata/manifest rewrite and old metadata cleanup where supported.
- **M4-008** Delete-file compaction (as needed), stats refresh, clustering and row TTL.
- **M4-009** Admin APIs: `SHOW TABLE HEALTH`, `OPTIMIZE TABLE`, `EXPIRE ... DRY RUN`, maintenance history.
- **M4-010** Chaos tests for long queries, active writer, external writer, expiry/GC concurrency and lost responses.

### Acceptance

- Compaction preserves exact logical rows and valid snapshot reads.
- No object is deleted if any valid retained snapshot, protected reader or live writer needs it.
- GC aborts safely on incomplete metadata/listing, unexpected delete volumes or unknown external ownership.
- Background maintenance interference stays within selected BI SLO budget.

## H7. M5 - Streams, Tasks, Dynamic Tables

- **M5-001** Stream APPEND_ONLY cursor + true append detection (ignore compaction rewrites).
- **M5-002** CHANGE_TRACKING source contract and durable log integration for INSERT/UPDATE/DELETE.
- **M5-003** Stream batch leases/fencing, cursor CAS, retention/pin safety, stale cursor state.
- **M5-004** Task Scheduler and `schedule AND stream_ready` conditions, durable run IDs.
- **M5-005** Task sink commit + stream cursor reconciliation on crash.
- **M5-006** Dynamic Table full refresh with source snapshot vector and freshness targets.
- **M5-007** Incremental refresh only for proven operator classes, capability-gated.
- **M5-008** Integrate Nova Studio/Notebook/Dataviz UI and agent capability metadata.

### Acceptance

- Schedule with empty stream results in SKIPPED.
- Crash after output commit before cursor advancement never duplicates the logical effect for supported sink.
- Missing CDC source history triggers STALE, not silent skip.
- Dynamic Table full refresh preserves atomic old/new visibility.
- M5-006 acceptance includes cross-role reads with equivalent filters and
  masks, denial on source or target revocation, changed policy after refresh,
  changed field IDs, nested materializations and aggregates. Each case must
  use the producing snapshot's provenance and the reader's current policy.
  Gateway startup must compile target filters and masks from field definitions.
  Deferred Rust results must reject authorization changes before consumption.
  Readers in different time zones may share a snapshot when its source policy
  is independent of the zone.

## H8. M6 - Production Hardening and Migration

- **M6-001** Private-network enforcement, IAM/RLS/CLS, catalog storage scoping and UDF sandbox.
- **M6-002** Durable query coordinator, scheduler failure detection, retries and reconciliation.
- **M6-003** Workload pools, admission, memory/spill/disk quotas, cancellation, result cache safety.
- **M6-004** OpenTelemetry/Prometheus/Grafana and query inspector.
- **M6-005** HA/DR backup and restore, table snapshot/cursor integrity tests.
- **M6-006** Execute benchmark protocol Tracks A/B/C/D, with generated signed report and raw results.
- **M6-007** Shadow query, canary, data export/CDC migration, StarRocks read/write cutover + rollback.
- **M6-008** Security review, dependency/license audit, operator docs, runbooks and final signoff.

### Acceptance

- 100% hard correctness/security/data-safety gates.
- Signed SLO/capacity and benchmark report with transparent regressions.
- Restore, rollback and failure runbooks demonstrated on real cluster.

## H9. Pull request template

Every PR must include:

```markdown
### Purpose / links
- Spec section:
- Work package ID:
- ADR (if architecture change):

### Change surface
- SQL dialect / planner / runtime / catalog / storage / control / security:

### Semantics
- Exactly what is supported:
- Unsupported cases and deterministic errors:
- Transaction/retry/failure behavior:

### Tests
- Unit:
- Multi-node integration:
- Conformance/differential:
- Chaos/security:
- Performance regression:

### Operational impact
- New metrics / alerts:
- Config / migrations:
- Backward/forward compatibility:
- Rollback and data safety:
```

## H10. Mandatory performance reporting

Do not submit "Nova is faster" without the exact source benchmark comparison and reproducibility manifest. Publish cold/warm separated charts, real concurrency and arrival rate, CPU/core seconds, memory peak/RSS and GiB-seconds, shuffle/spill, scanned bytes, object requests, query correctness, and *storage equality mode* (StarRocks native vs Nova Iceberg vs shared Iceberg). `BENCHMARK_PROTOCOL.md` governs.

## H11. Stop conditions and escalation

STOP destructive maintenance immediately if the reference graph is incomplete, protected snapshots are missing, object inventory is inconsistent, unknown commit persists, active writer state cannot be recovered, permission policy unexpectedly broadens, or GC candidate volume breaches threshold. Never "fix" failures by lowering retention, disabling reference checks or bypassing RLS.

## H12. Completion

A milestone is complete only after executable tests pass, code is reviewed, source-derived integration contracts are accurate, deployment is reproducible, failure/retry states are documented, and the user-visible SQL capability is truthful. Partial implementation is acceptable if gated and honestly reported.

---

## H13. V2 implementation work packages and dependencies

All H0-H12 work remains in scope. Read Master 25 and ten normative companions before implementation. Work packages below are additions/refinements, not replacements. Each PR records original or new TR IDs, test IDs, exact upstream integration evidence, rollback and capability state. Do not create ten separate microservices just because ten specs exist: use modular Rust crates and few deployment processes; split only by trust/resource/availability boundary.

| Package | Milestone / owner | Deliverable and dependency | Acceptance IDs |
|---|---|---|---|
| V2-M0-01 | M0 / SQL | Grammar/binder/types, error mapping, feature registry, type/volatility conformance; inventory source SQL | LANG-001/002/003/005/006 |
| V2-M0-02 | M0 / Gateway | Native session/API/idempotency/prepared statement foundation; authenticated private compute | CLI-001/004, SEC2-002/003/007 |
| V2-M0-03 | M0 / Perf | Reproducible manifest and baseline StarRocks inventory; explicit local/staged mode for benchmark | OPT-004, B17/B18 |
| V2-M1-01 | M1 / Storage | Protected table mode, atomic snapshot pin admission, schema field mapping, no destructive GC yet | SAFE-001, LANG-004, ICE-001..007 |
| V2-M1-02 | M1 / Storage/Perf | Integrity metadata/object checks, snapshot statistics, conservative pruning | INTEG-001/002, OPT-001/002 |
| V2-M2-01 | M2 / TX/Security | Actual remote commit authority boundary, durable dispatch/attempt inventory and unknown outcome reconciliation | TX2-004/005/007, SAFE-003/004/005, DR-001/006 |
| V2-M2-02 | M2 / Ingestion | COPY/API batch, durable staging/replay/checkpoint, file identity, backpressure and basic constraints | ING-001/002/004/005/006, KEY-001 |
| V2-M2-03 | M2 / CDC | Verified commit-linked change artifact contract for supported Nova writes, protect evidence | CDC-002/003, SAFE-004 |
| V2-M3-01 | M3 / TX | Conservative CoW DML conflict replan, read-your-write, checked key/constraint semantics, gated enforced keys | TX2-001/002/003/006/008, KEY-001..004 |
| V2-M3-02 | M3 / Catalog | Durable DDL saga, UUID-based dependency graph, RESTRICT/CASCADE, time travel/restore | DDL-001..008, OBJ-001/002/003 |
| V2-M3-03 | M3 / Ingestion | Keyed CDC source adapter, ordering, bootstrap watermark, replay and DLQ | ING-003/004/006 |
| V2-M4-01 | M4 / Maintenance | Final deletion reservations, commit guard, full reference graph, expiry, orphan GC dry-run/approval | SAFE-001..009, MAINT-001..010 |
| V2-M4-02 | M4 / Maintenance | Integrity scrub, legal holds, manifest and stats, rate-limited rewrite/TTL | INTEG-001..004, GOV-004, OPT-001/002/003 |
| V2-M5-01 | M5 / Stream/Task | STANDARD stream, non-consuming SELECT, verified consuming DML, AND schedule, durable range and epoch | CDC-001..008, STR-001..006 |
| V2-M5-02 | M5 / Ingestion/Catalog | Pipe auto-load, source notification reconciliation, mixed ingestion jobs and durable object definitions | ING-001..007, DDL-001/004/007 |
| V2-M5-03 | M5 / Governance/Engine | Definition and committed column lineage, quality rules, dependency-aware dynamic/materialized refresh | GOV-001..005, OPT-006, DYN-001..003 |
| V2-M6-01 | M6 / Gateway | Flight SQL/JDBC/ADBC chosen versions, secure result spool and metadata/driver tests | CLI-001..007, LANG-006 |
| V2-M6-02 | M6 / Security | Revocation/fetch, mTLS/private APIs, encryption incl temp files, audit integrity, KMS, supply chain | SEC2-001..008, GOV-004/005 |
| V2-M6-03 | M6 / SRE | Quiesced verified backup, full restore drill, cursor and catalog reconciliation, version rollback | DR-001..007, INTEG-003 |
| V2-M6-04 | M6 / Perf | Adaptive routing calibration, skew/cache/materialized optimization and mixed/driver/ingestion/resource benchmark | OPT-001..006, B17-B21, G1-G11 |
| V2-POST-01 | gated P1/P2 | Consumer groups/net-change, advanced indexes, clone, multi-table ACID, procedures, automatic clustering, tiering, continuous DR | dedicated ADR + feature-specific conformance, CDC-004, OPT-007, OBJ-004 where applicable |

### Dependency rules that block unsafe shortcuts

- Establish source-compatible types and auth from M0; M1 pin admission before snapshot-aware reads; M2 commit authority and durable inventory before managed writes; M2 change evidence before advertising CDC; M3 actual key enforcement only for workloads that require it and after tests. M4 destructive operations wait for complete safety proof including actual remote fencing. No production cutover with missing required ingestion/constraint/driver semantics.
- DDL saga before a public object spans both PostgreSQL and Polaris. No second catalog authority or direct unmanaged metadata writes to bypass coordinator. Enforced keys and guaranteed CDC are protected-table modes, not promises for externally mutable tables.
- Keep stages independent where possible; use feature flags/capability registry, not no-op success. Use local mode for small reads only after same policy/limits and correctness established; pipelined SELECT remains experimental. No additional primary compute engine.
- Recovery/DR/security are cumulative gates: tests run as soon as subsystem exists, final integration in M6. All destructive job tests on real pinned catalog/storage, including late requests and lease loss; mock-only is insufficient.

## H14. V2 implementation checklist per pull request

1. Link exact companion spec, ADR-V2 decision, TR IDs and test cases. Record owner and scope (including explicitly unsupported variants).
2. Include typed API/schema/AST changes, migration scripts, state transitions, trust boundary and cancellation/unknown outcome behavior. For plan operators document schema, partitioning, ordering, codecs and version compatibility.
3. Test unit/parser/property, single-node, multi-node real object store/catalog, concurrency, fault interleavings, security, driver and regression as relevant. For race tests use deterministic barriers rather than timing sleeps; verify actual result set and reference graph. Include tests that prove rejection of unsupported behavior.
4. Publish metrics and trace IDs, benchmark before/after for changed hot paths, memory/spill budget, dependencies/license/SBOM and rollback behavior. Do not claim benchmark performed unless raw evidence attached.
5. Update capability registry, Studio/agent SQL docs, runbooks, traceability and roadmap. Review unsafe unknown outcome/lease/GC, cross-tenant leakage, type/CDC and partial success with relevant subsystem owner. Do not merge a change that weakens hard gate without explicit spec revision and equivalent safety proof.

## H15. Release evidence and handoff

Before canary, publish signed workload inventory/compatibility report, build/dependency matrix, SQL/driver conformance, G1-G11 test report, benchmark B1-B21 evidence, retention/authority/credential policy, migration source watermark and replay reconciliation, verified backup/restore and rollback runbook. Any missing hard-gate evidence yields `BLOCKED` or `NOT_RUN`, never PASS. Track optional P1/P2 features as deferred with test IDs and documented errors, not dropped scope. No existing Nova code has been inspected or modified by this specification revision.

### M5 storage delivery checkpoint

The writable native gateway schedules root SQL tasks using migration 0019.
The task runner records runs under the creating principal and active role.
The catalog transaction serializes overlapping occurrences and uses a fenced
lease for each attempt. A lost lease leaves the run interrupted. Consuming
inserts use the existing stream commit and cursor reconciliation path.

Before submission, tests on a private PostgreSQL 17.11 database exercised
task DDL through Flight SQL, scheduled and manual execution, and lease
expiry with two catalog connections. The first local workspace test found
an obsolete discovery assertion for SHOW TASKS. It was updated. The
delivered workspace, role-revocation, overlap, stream, and lock-contention
cases run in the pull request's engine and disposable catalog-stack jobs.
Graph dependencies and dynamic refresh have separate acceptance work.

Migration 0020 adds task graph membership and occurrences. A private PG17
transaction exercised a five-node graph with two parallel branches, a join
and a finalizer. It produced one receipt per node and preserved the root
state when listing children. The Flight fixture exercises successful and
failed branches, dependency edits, cycle detection, root-only execution
and dropping dependents. Run the complete catalog-stack gate after PR4.
