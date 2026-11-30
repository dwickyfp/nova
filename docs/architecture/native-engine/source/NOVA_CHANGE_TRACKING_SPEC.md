# NOVA CHANGE TRACKING, STREAM AND CDC SEMANTICS

**ID:** NOVA-CDC-002 | **Version:** 2.0-draft | **Date:** 2026-11-27  
**Owner:** Stream/task/storage. Supersedes ambiguous cursor semantics in Master 9.2-9.4. Depends on TX, ingestion, storage safety, object lifecycle. Gates CDC-001..008.

## 1. Contract and terminology

| Mode | Contract |
|---|---|
| STANDARD_STREAM | One durable consumption cursor per stream object; different independent consumers create separate streams |
| CONSUMER_GROUP_STREAM | Optional P1 extension; one independent cursor per explicit consumer group, not per session/task by default |
| APPEND_ONLY | Only logical append events; maintenance rewrite must not re-emit rows; explicitly reject unsupported source histories |
| CHANGE_TRACKING | Event-level INSERT/UPDATE/DELETE with defined before/after images from an approved durable change source |
| NET_CHANGE | Optional distinct mode, computes net effect between cursors using validated stable identity; not silently substituted for event-level CDC |

Snowflake-like consumption (SELECT does not advance, successful consuming DML does) is the target for STANDARD_STREAM, not a blanket claim of Snowflake's net-change semantics. Default change mode is explicit event-level feed; if consumers require net changes, implement and document separate mode. Example INSERT -> UPDATE -> DELETE produces three event-level logical changes, and potentially no net change. Document before-image policy, ordering and schema evolution. Iceberg v2 snapshot IDs and manifest diffs alone do not establish full row-level CDC; external changes, rewrites, deletes, and missing identity complicate it. Iceberg v3 row lineage is separately gated, not proof of complete history.

## 2. Change publication protocol

For protected Nova-managed writes, derive change records from the actual accepted logical operation and its pinned source/target snapshots. INSERT records after image; DELETE before image; UPDATE pair of before/after associated with stable change ID. For CoW rewrites, emit only logical rows changed, not all rewritten rows. `event_id=(table_uuid, source_epoch, operation_id, partition_or_range_id, ordinal)` stable per logical batch; order by committed snapshot/commit sequence and deterministic ordinal within commit, not by worker finish time. Schema field IDs/type versions captured. For duplicate business rows without stable keys, event identity is per logical mutation, not business key; NET_CHANGE requires validated identity. No user-specific policy data in raw shared logs; access reauthorized at read.

Write immutable change artifacts before table commit, with checksum, event count, schema version, operation ID. Transaction coordinator includes a durable reference/digest to approved artifact in commit evidence where supported (e.g., verified snapshot summary metadata; choose exact compatible representation at M2). Only confirmed table commits are visible in feed. If catalog cannot preserve and validate this association through recovery/retention, disable guaranteed change-tracking mode; do not commit table then asynchronously emit a best-effort feed and call it exactly-once. Build PG change index from verified committed snapshots, idempotently; index is derived, not the authoritative publication point. Crash between commit and PG indexing is reconciled by re-reading committed operation marker and artifact digest. Protect both marker and artifact until unresolved commits and consumer retention obligations satisfied. Maintenance metadata-only/no-op rewrites record zero logical events and verified lineage; external untrusted writer creates gap, sets stream BROKEN_SOURCE or explicit reduced capability. Approved upstream CDC log can be authoritative for ingestion-derived changes only with linked applied sink commit and replay contract; do not mix upstream and Nova changes without epoch and dedup plan.

```mermaid
sequenceDiagram
 participant W as Distributed writer
 participant O as Object storage
 participant C as Commit authority / Iceberg
 participant P as Durable change index
 participant S as Stream reader
 W->>O: Write winner data files and change artifacts
 W->>C: Prepared file set plus artifact digest/count
 C->>C: Validate and commit one snapshot with operation evidence
 C->>P: Reconcile verified commit and append index entry
 S->>P: Resolve contiguous committed ranges and source epoch
 S->>O: Read only verified artifact ranges
```

## 3. Cursor and batch model

`streams(stream_uuid,source_uuid,source_epoch,stream_kind,change_mode,source_kind,schema_version,retention_policy,owner,state)`; `stream_cursors(stream_uuid,consumer_key,epoch,next_commit_sequence,next_event_ordinal,version,lease_fence)`; for STANDARD use fixed reserved consumer key `DEFAULT` only. `stream_batches(batch_id,stream_uuid,consumer_key,start_cursor,end_cursor,range_digest,sink_table_uuid,sink_operation_id,status,attempt_no,fence,policy_version)` unique on stable source range and sink operation. Cursors use half-open ranges `[start,end)` with `next` meaning first unconsumed event; multi-partition source uses versioned vector of offsets. Source epochs detect incompatible reset, source replacement or restore. Starting position explicit: current head (default no historical backfill), approved snapshot/time, or bootstrap snapshot plus replay boundary. Validate retained history and no overlap. Stream state ACTIVE/PAUSED/LAGGING/STALE/BROKEN_SOURCE/REBUILD_REQUIRED/DROPPED. STALE fails rather than skipping missing events; rebootstrap requires admin/user explicit new epoch and documented data reconciliation.

## 4. Consumption algorithm

- `SELECT * FROM stream` and `STREAM_HAS_DATA` are non-consuming, pin an immutable visible range for statement. Predicate is advisory until run claim; evaluate readiness again under cursor lease, check source history continuous. Query policy applied and audited. Filtered consuming DML advances entire claimed range by documented contract (not only filtered rows); warn user and test. Read-only SELECT may return same records repeatedly.
- Consuming DML `INSERT INTO sink SELECT ... FROM stream`: acquire exclusive fenced cursor batch; freeze `[start,end)` and stable batch ID before compute; ensure output sink supports idempotent verified operation marker. Execute DataFusion/Ballista using range-bound stream provider and same source schema. Commit target and reconcile unknown result under TX protocol. Only then CAS advance cursor using expected prior version, record batch complete in same PG transaction. Same range cannot be claimed for competing sink operation while unresolved. Client retry with same request key returns same terminal state.
- For multiple stream inputs in one supported DML: lock stream UUIDs in stable order, capture all ranges; one output table commit; atomically advance all relevant PG cursor rows only after verified sink outcome. Reject if unsupported query shape or cursor already leased; no partial advancement. Multiple outputs/external side effects are not globally atomic. Expose at-least-once with explicit opt-in and idempotent sink requirement if no verified sink marker; do not advance on uncertainty by default.
- Task schedule AND required stream readiness remains unchanged. At schedule boundary, check enabled/current role, dependencies and quota, then evaluate readiness and claim ranges; empty => SKIPPED `EMPTY_STREAM`, no Ballista query. `RUN_ID=(task_uuid,schedule_generation,scheduled_utc)` stable; define timezone/DST/catchup policies, unique run row, no overlapping run unless configured and source ranges disjoint. Owner/role grants checked every execution and before commit. Durable leases/fencing apply to actual commit boundary, not just PG cursor updates.

## 5. Retention, evolution and observability

Compute earliest required history from all active cursors, claimed batches, protected snapshots, replay SLA and legal holds; expiration/GC observes Storage Safety. Bound retention by policy, alert on lag before stale. If policy explicitly permits expiration past lagging cursor, mark STALE before removing history; no claim of no loss outside contracted replay window. Independent CDC artifact retention separate from snapshot retention; retain verification evidence even when snapshot metadata can be expired. Schema evolution by stable field IDs, before/after schema metadata, compatible nullable additions; breaking type/key changes pause and require mapping migration. Drop/rename source by UUID; restore/branch divergence changes source epoch unless validated lineage continuity. Metrics: cursor lag age/count, last committed/consumed sequence, replay count, stale reason, artifact bytes, batch reconciliation age, schedule delay, skipped reasons, sink commit latency. Limit change reads to authorized fields and rows; masks applied to before AND after images. Prevent privilege leakage via change existence/timing for unauthorized sources.

## 6. QA and release

| ID | Scenario | Expected |
|---|---|---|
| CDC-001 | SELECT same stream twice; DML consumes | SELECT unchanged offset; verified DML advances once |
| CDC-002 | INSERT/UPDATE/DELETE including rewritten files | Event-level exact expected set; no compaction duplicate |
| CDC-003 | Crash before commit, after commit before index, after sink before cursor | Verified event visibility and cursor reconciliation, no lost/duplicate effect |
| CDC-004 | Independent standard streams and consumer group mode | Independent offsets only per documented stream/group contract |
| CDC-005 | Expiry, retention lag and source epoch changes | Preserve required history or explicit STALE/BROKEN_SOURCE |
| CDC-006 | Multiple stream inputs, cancellation, overlapping task | All claimed cursors advance atomically only after supported sink commit |
| CDC-007 | Empty stream at schedule; DST/catchup/revocation | Skip/recheck per schedule AND contract, no privilege bypass |
| CDC-008 | Unapproved external writer, restore and schema break | No fabricated CDC; block or explicitly rebootstrap |

M2 must define commit-linked change artifact before public writes that promise CDC; M5 exposes streams/tasks once durable ranges and recovery tests pass. Optional net-change, consumer groups and v3 lineage separate feature gates. Source: https://iceberg.apache.org/spec/ ; Snowflake reference semantics for consumption https://docs.snowflake.com/en/user-guide/streams-intro (Nova divergence explicit).
