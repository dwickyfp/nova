# NOVA STORAGE SAFETY, SNAPSHOT PROTECTION AND INTEGRITY SPECIFICATION

**ID:** NOVA-SAFE-002 | **Version:** 2.0-draft | **Date:** 2026-11-27  
**Owner:** Storage/maintenance/security. Normative refinement of Master 5-8. Depends on TX protocol and catalog ownership. Gates SAFE-001..009, INTEG-001..004.

## 1. Safety invariants and trust boundary

No destructive job may cause a valid snapshot, active query, in-flight write, approved replay, clone or recovery checkpoint to reference missing data. Files are immutable; unique object path per attempt; never reuse paths after deletion. A ref graph must include data, deletes, manifest lists, manifests, retained metadata, stats, change artifacts, protected refs and backups whose contract depends on live objects. A data file may be removed only when proof covers all owners and no future authorized commit can reference it. TTL is logical DML; bucket lifecycle must not expire managed data independent of this protocol.

| Table mode | Allowed actors | Safety behavior |
|---|---|---|
| NOVA_PROTECTED | All writes/DDL/expiry/GC through one enforced mutation authority; external reads via governed refs/retention | Full Nova safety contract after conformance |
| SHARED_EXTERNAL | Other engines can mutate/expire directly | Read/write capabilities qualified; no Nova destructive GC or strong key/CDC guarantee until common enforcement proven |
| EXTERNAL_FILES | User-managed file paths | No managed-table GC; no claim of Iceberg isolation |

A PostgreSQL lease is not a fence on a remote Polaris API. In protected mode, restrict catalog mutation credentials and object deletion rights to authority, enforce network egress and IAM; prevent external bypass. Separate writer object PUT (unique authorized prefix; no DELETE), reader GET, catalog mutation and GC DELETE identities. If cannot prove previous authority fenced, or old in-flight RPC cannot commit late, stop conflicting mutation and GC (`SAFE_HOLD`). No automated failover based on lease expiry alone. Availability is sacrificed to preserve correctness. An HA design can replace conservative single active authority only after real fencing at remote mutation boundary is proved.

## 2. Data model and gate

Use PG `table_safety_gate(table_uuid, generation, mode, admission_state, owner, active_mutation_id, dispatch_state, updated_at)`, `snapshot_pins(pin_id, table_uuid, snapshot_id, ref, owner_type, owner_id, generation, expires_at, state)`, `write_files(tx_id, attempt_id, object_uri, version_or_digest, state, created_at)`, `gc_candidates(candidate_id, table_uuid, uri, object_version, inventory_generation, ref_graph_digest, state, marked_at, eligible_at, deletion_attempt, proof_ref)`, `reference_holds(hold_id, kind, table_uuid, ref_or_snapshot, retention_deadline, reason)`. Stable UUIDs and normalized object identity `(store_id,bucket,key,version)`; reject ambiguous URL aliases, traversal, encoded separators, cross-bucket path surprises. Pin acquisition and expiry admission serialize through table gate using short PG row transactions. Lock order by stable table UUID; no unbounded cross-table lock while running compute.

### Reader acquisition

```mermaid
sequenceDiagram
 participant Q as Query Coordinator
 participant A as Safety Authority
 participant P as PostgreSQL
 participant C as Polaris
 Q->>A: Resolve and pin table UUID / desired ref
 A->>P: Acquire short admission gate; deny while expiry transition
 A->>C: Read authoritative metadata while gate protected
 A->>P: Publish pin with generation; release gate
 A-->>Q: Snapshot, schema, protected handle
 Q->>Q: Plan and execute scan; heartbeat pin
 Q->>A: Terminal task/result state, release pin
```

Actual implementation may use a durable admission reservation across network reads rather than holding a DB lock; expiry must see and block on reservation. Recheck table UUID and snapshot existence before exposing scan tasks. Same table references in query use one pinned snapshot, external readers honor explicit protected refs or guaranteed retention window. Heartbeat expiry means owner suspect, not permission to delete. Pin reclaimed only after cancellation acknowledged, executor credentials/task admission fenced and outstanding reads/retries drained (or a verified conservative expiry window with no access); otherwise hold. Long reads may renew pin. Store metadata pointer and schema version for exact retries. Time-travel users acquire pin before expiry can remove target. Protect read result spools separately; no pin required after all source work is proven terminal if result is independent.

## 3. Mutation/GC coordination algorithm

1. Before any writer can create files, persist write intent and allowed unique attempt prefix. Register each final file with immutable version/digest and task identity before eligible for commit; never commit unregistered files. Slow multipart uploads are protected by intent/prefix and abort rules. Worker must not have catalog commit permission.
2. Snapshot expiry/compaction/DDL must acquire matching table gate. For expiry, block new pins and mutation dispatch only for transition; compute candidates from current metadata and all active pins/holds, preserve unresolved commit markers and changelog history. Commit metadata removal atomically via catalog, reconcile result before physical candidate creation. Resume new pin admission after transition; new reads cannot pin expired snapshots.
3. Mark/sweep: inventory all relevant objects and all retained refs; subtract live writer prefixes/files, recovery holds, stream ranges and shared ownership. Candidate grace period at least approved max writer/replay/restore window plus storage visibility margin; 7 days illustrative. Inventory completeness, authority mode and object identity validated. First run and anomaly volumes require dry-run/approval. `PENDING_DELETE` is administrative, not physical move.
4. Final deletion reservation is a durable state transition `PENDING_DELETE -> DELETE_RESERVED`. Acquire gate, reload metadata and active intents, revalidate full reachable set/owner proof and actual object identity; forbid future commit payloads referencing reserved/deleted paths. Do not allow stale coordinator to bypass check. New writers use unique paths. For shared references, global ownership proof required; baseline prohibits cross-table sharing and destructive GC when uncertain.
5. Release gate only if invariant that no new permitted commit can reference reserved object remains enforced at mutation authority; alternatively hold exclusive mutation admission until physical deletion and confirmation complete. GC delete only exact approved version if storage supports conditional/versioned delete; otherwise require immutable path + exclusive ownership. Do not delete arbitrary unregistered paths. Record `DELETING`, request ID and per-object outcome; ambiguous response re-read exact object identity, retry only safe idempotent delete. Mark `DELETED` or `SAFE_HOLD`.
6. Commit-time guard denies any proposed reference to reserved/deleted paths or incomplete writer inventory; compaction may retain valid files only, must validate ref graph. If commit dispatch is unresolved, freeze relevant GC and snapshot expiry. Reconcile before release. Any bypass (credential compromise, external mutation) sets table unsafe and disables destructive work.

### Race cases and required outcome

| Interleaving | Required mechanism |
|---|---|
| Reader resolves snapshot just before expiry | Serialized pin reservation or expiry admission; no gap |
| Writer files unreferenced while preparing | Durable intent/unique prefix protects all candidates |
| GC marks X then commit references X | Final reservation and commit guard reject resurrection |
| Commit timeout then late success | Freeze GC/expiry, retain marker and files until resolved |
| Expired lease, old worker still writes | Unique attempt namespace, stale attempt cannot publish, hold GC until safe |
| External engine creates tag or expires ref | Shared mode blocks destruction until authority enforcement exists |
| Cross-table clone shares file | Disabled baseline; global reference graph before enabling |
| S3 listing truncated/incomplete | Abort, no delete; record missing inventory evidence |

## 4. Compaction, manifest maintenance and TTL integration

Preserve Master 8 binpack, sorted rewrite, delete-file compaction, manifest rewrite and snapshot expiry policies. Rewrites must use pinned base snapshot, select compatible partition specs, honor delete applicability and preserve logical content. Commit with required ref/schema checks; if head changed replan, do not assume old rewrite removes same files. Change tracker labels logical-no-op maintenance and never emits business changes for compaction. File removal candidates enter safety protocol only after verified metadata commit. Data TTL validates owner/policy, exact cutoff frozen per job, legal holds and time-travel retention; run normal DML; report logical rows removed separately from physical bytes reclaimed. Legal hold is deny-by-default override to expiry, TTL, purge and archival; retain scope and release authorization.

## 5. Integrity checker and recovery

Proposed SQL: `CHECK TABLE c.s.t [METADATA|OBJECTS|FULL|LOGICAL]`; `SHOW TABLE HEALTH FOR c.s.t`. Modes are separate jobs. Pin snapshot/ref and inventory first; use bounded object listing and HEAD requests, read manifest/Parquet footers; FULL reads/checks page/row group decodability and checksums when available (ETag not universally MD5); LOGICAL validates field IDs, counts, constraints/dedup against declared semantics. Detect missing files, bad metadata links/sequence, schema/type mismatch, inaccessible encryption keys, unexpected file overwrite/version, malformed manifest/delete metadata. Never silently skip missing files or return partial result as success.

State: `HEALTHY`, `DEGRADED`, `SUSPECT`, `CORRUPT`, `RECOVERING`, `SAFE_HOLD`. Distinguish transient I/O from proven corruption. Stop GC immediately when integrity uncertain; fence writes where continued mutation would worsen corruption. Query touching bad objects fails structured `STORAGE_INTEGRITY_FAILURE` with safe query ID. Recovery selects verified backup/version or valid snapshot, validates complete reachable graph before publishing, logs operator decision; never invent replacement rows. Sampling is a health signal, not full proof. Schedule rate-limited scrubs in maintenance pool; metrics for bytes scanned, missing/unreadable objects, checksum mismatches, pinned oldest age, candidate/deleted bytes, safe-hold reason and gate contention.

## 6. QA and hard gates

| ID | Scenario | Required outcome |
|---|---|---|
| SAFE-001 | Pin/expiry concurrent acquisition interleaving | Either valid protected read or explicit rejection; no missing file |
| SAFE-002 | GC mark then attempted reference publication | Reservation/guard forbids deleting future live object |
| SAFE-003 | Slow writer, abandoned multipart, stale executor | No live file deleted; stale task cannot publish |
| SAFE-004 | Unknown commit followed by expiry and GC | Held until verified terminal; marker preserved |
| SAFE-005 | Old authority restarts after lease expires | No stale remote mutation, or freeze; test actual IAM/network boundary |
| SAFE-006 | External writer bypass, alias path, shared clone | Destruction disabled; no deletion beyond authorized roots |
| SAFE-007 | Partial inventory/5xx, ambiguous delete, object overwrite | Safe hold or exact idempotent retry; no unverified deletes |
| SAFE-008 | Legal hold vs TTL/drop/expiry | Protected data remains per declared hold |
| SAFE-009 | Long query, compaction, stream and concurrent inserts/expiry | All valid snapshots readable; correct logical rows/cursor |
| INTEG-001 | Missing/corrupt Parquet or delete file | Query fails closed, health alert, no silent row loss |
| INTEG-002 | Corrupt metadata/manifest or missing key | Detect and hold destructive jobs |
| INTEG-003 | Restore from verified object version | Reachability and logical checks pass before reopen |
| INTEG-004 | Large scrubbing load | Bounded I/O/CPU, maintenance isolation; report coverage |

M1 pin safety; M2 write prefix/authority; M4 GC requires every applicable SAFE test on real object store/catalog including delayed RPC, not mocks alone. Until then maintenance remains non-destructive dry-run. Reference: https://iceberg.apache.org/spec/ and https://iceberg.apache.org/docs/latest/maintenance/ .
