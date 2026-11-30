# NOVA INGESTION ENGINE SPECIFICATION

**ID:** NOVA-ING-002 | **Version:** 2.0-draft | **Date:** 2026-11-27  
**Owner:** Ingestion/storage team. Depends on distributed append M2, DML M3, change tracking, storage safety. Gates ING-001..007. All interfaces/syntax proposed.

## 1. Scope and guarantees

Provide bulk file import, Arrow/HTTP batch ingestion, durable micro-batch ingestion and database CDC into managed Iceberg. Kafka/Debezium can be source connectors, not a second compute engine; optional deployment. Raw external files are not transactionally managed until ingested. Source offsets, acknowledgments and target snapshots are separate systems: claim logical exactly-once only for supported source+single-table sink with replayable input, durable dedup identity and reconciled Iceberg commit. Non-replayable API calls need idempotency keys and durable acceptance; otherwise reject stronger guarantee. No per-row Iceberg commit. No automatic CDC parity for arbitrary external writers.

## 2. Interfaces

```sql
COPY INTO production.sales.orders
FROM 's3://landing/orders/' FILE_FORMAT = (TYPE = 'PARQUET')
ON_ERROR = 'ABORT';
CREATE PIPE orders_ingestion AUTO_INGEST = TRUE AS
COPY INTO production.sales.orders FROM 's3://landing/orders/';
```

`COPY` is one load with a frozen input inventory; `PIPE` is a durable repeating object with scoped source config, target UUID, mapping version, schedule/notification reconciliation, owner and checkpoint. File notifications are hints, not proof of unique delivery; periodic listings reconcile missed events. API `POST /v1/ingestions` returns ingestion_id and accepted/committed distinction; `GET .../{id}`, `POST .../{id}/cancel`, `.../errors`. `ingest` accepts tenant, target UUID, request idempotency key, content digest, format, schema mapping, logical source epoch. Same key+same digest returns existing outcome; same key+different digest fails `IDEMPOTENCY_CONFLICT`. HTTP 202 means bytes durably staged or replayable by contract, not table-visible. No secret URI parameters or public bucket credentials.

## 3. Dataflow and state

```mermaid
sequenceDiagram
 participant S as Source / Client
 participant G as Ingestion Gateway
 participant P as PostgreSQL
 participant O as Durable staging / replayable source
 participant B as Ballista + DataFusion
 participant C as Nova commit authority
 S->>G: File inventory or event range + idempotency key
 G->>G: Auth, quota, schema mapping, validation
 G->>O: Persist immutable payload or record replayable offsets
 G->>P: Persist accepted batch and source digest
 G-->>S: Accepted (not committed)
 G->>B: Typed mapping, dedup, transform, distributed write
 B-->>C: Winning DataFile inventory / change artifacts
 C->>C: Validate and publish one table snapshot
 C-->>G: Verified commit marker
 G->>P: CAS checkpoint and terminal state
 G-->>S: Committed / acknowledge source offsets
```

State: `RECEIVED -> STAGED -> VALIDATED -> QUEUED -> RUNNING -> PREPARED -> COMMITTING -> COMMITTED -> CHECKPOINTED`. Terminal `REJECTED`, `FAILED`, `CANCELLED`, `MANUAL_REVIEW`; `RECONCILING` blocks new overlapping range on uncertain commit. Never discard staged input before durable checkpoint AND reconciled sink outcome. Cancellation before prepare discards uncommitted effects safely; after commit cannot undo automatically.

Persistent schemas (illustrative):

- `ingestion_sources(source_id, tenant_id, epoch, source_kind, config_secret_ref, owner, target_uuid, mapping_version, state)`.
- `ingestion_batches(batch_id, source_id, epoch, range_start, range_end, input_digest, target_uuid, mapping_version, tx_id, status, accepted_at, committed_at, checkpointed_at, lease_fence, errors)`; unique stable batch key and unique idempotency scope.
- `ingestion_file_ledger(source_id, canonical_object_key, immutable_version_or_digest, batch_id, state)`; paths alone are not identity; overwritten path is a distinct file only under declared policy.
- `source_checkpoints(source_id, epoch, partition_id, next_offset, version, fence)`; advance via compare-and-swap in one PG transaction with batch terminal status. Source positions are vectors, not a single timestamp.
- `ingestion_error_records(batch_id, row_locator, error_code, secure_payload_ref, created_at, expires_at)`; encrypted, access restricted, bounded retention and redacted logs.

## 4. Batch creation, schema and error policy

1. Freeze mapping, target schema ID, source epoch and source range before execution. Require source event identity `(source_uuid, epoch, partition, position)` plus row ordinal where necessary. Snapshot import has separate epoch and consistent source watermark; do not combine initial snapshot and live CDC without a documented overlap/dedup plan.
2. Buffer by time, record count and byte limit (candidate: 5-60 s, 100k rows, 64-256 MiB, whichever comes first); per-source config and partition-aware batching. Measure freshness and small-file ratio. Do not force large files when latency target demands small batches; schedule compaction separately.
3. Parse with bounded memory and input size/decompression limits. Schema inference is preview only; approved mapping binds target field IDs, default/generated values, types and constraints. Allow explicit additive nullable evolution only if authorized and compatible; schema drift in key/type/required columns pauses batch. Mapping changes use new version and fenced transition after old ranges are resolved.
4. `ABORT` default: any invalid row aborts entire batch, no checkpoint. `CONTINUE` gated: explicitly accept rejected-row policy; write durable DLQ record before checkpointing a successful subset, show inserted/rejected counts and report exact range. `SKIP_FILE` requires explicit file-based policy; no silent record loss. DLQ replay creates new request identity and records relation to original. Failed authentication/corruption always abort, never CONTINUE.
5. Run transformations as DataFusion operators with Ballista distributed writer (master 7). Commit using one target-table operation marker; source offset advance only after confirmed sink state. Backpressure with per-tenant bytes/events in-flight, queue cap, maximum open batches, rate limit and admission budget; stop pulling source or return 429/503 with retry hint. No unbounded memory or unbounded staged disk.

## 5. CDC ordering, merges and replay

- Source adapters normalize op `I/U/D`, key, before/after image, source transaction ID, epoch, partition, offset, source commit position and schema version. Source transaction boundary honored where available; otherwise document partition-local ordering and batch visibility, not source multi-table atomicity.
- Upsert is allowed only on deterministic business keys and supported target semantics; dedup events by stable event ID and process key-local order. If two partitions can update same key, require source total order or route by key with comparable source sequence. Do not infer order from timestamps alone. Duplicate event replay must not resurrect deletes; maintain tombstone/version policy and source high-watermark for supported CDC mode. Target primary-key enforcement is distinct (TX spec); if target contains duplicates, fail MERGE unless a defined conflict policy is supported.
- For unknown commit, block same range, reload catalog under transaction coordinator, reconcile operation marker and durable change artifact; retry same batch only after proven absence, not merely timeout. Source acknowledgment after checkpoint is replay-safe; source offset may lag PG, so resume from authoritative verified cursor and dedup.
- Cross-target fan-out: independent sink states with explicit partial outcome; no global atomicity claim. External side effects require separate idempotency and recovery contract.

## 6. Operational controls

Metrics: records/bytes accepted, staged, committed, rejected; end-to-end age from source event timestamp (clock caveat), acceptance-to-visibility, lag per source partition, backlog bytes, batch size, commits/s, checkpoint gaps, DLQ rate, conflict/retry, target files created and file-size distribution. Expose `SHOW INGESTIONS`, `SHOW PIPES`, `SHOW LOAD HISTORY`; owner and permission reevaluated at execution. Pause/resume preserves checkpoint. Source deletion requires explicit retention policy; staged artifact GC governed by storage safety, not generic TTL. Secrets via workload identity or secret refs; allowlisted source endpoints, per-tenant budgets, audit and data classification.

## 7. QA / gates

| ID | Scenario | Acceptance |
|---|---|---|
| ING-001 | COPY replay, duplicate notifications, overwritten file | Stable content identity; one logical load or documented new version |
| ING-002 | Source checkpoint crash before/after Iceberg commit | No missing/duplicate logical effects; unknown held |
| ING-003 | CDC ordered updates/deletes, replay and bootstrap watermark | Correct final state; no resurrection or dropped boundary events |
| ING-004 | Schema drift, invalid rows, ABORT/CONTINUE | Exact counts and DLQ durability; no silent loss |
| ING-005 | Sustained/burst ingestion with slow storage | Bounded queues and memory, backpressure, recovery |
| ING-006 | Stale worker, duplicate batch, source epoch change | Fenced state; stale attempt cannot advance or commit |
| ING-007 | Concurrent ingestion, BI, compaction, expiry | Correct reads and commits; no protected file deletion; benchmark freshness |

M2 bulk append and replay; M3 keyed CDC only after DML/constraint semantics; M5 pipe and background coordination; production cutover requires replay/lag/freshness and mixed-load benchmark. Connectors are capability-gated; no fabricated source exactly-once semantics.
