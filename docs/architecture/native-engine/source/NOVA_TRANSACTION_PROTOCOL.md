# NOVA TRANSACTION, ISOLATION AND CONSTRAINT PROTOCOL

**ID:** NOVA-TXN-002 | **Version:** 2.0-draft | **Date:** 2026-11-27  
**Owner:** Storage/transaction team. Normative extension of Master 7. Dependencies: Storage Safety, SQL types, catalog. Gates TX2-001..008, KEY-001..004.

## 1. Guarantee matrix and release contract

| Contract | Initial guarantee |
|---|---|
| Read | Per-statement pinned snapshot per table; no dirty/partial data; repeat references to one table use same snapshot |
| Multi-table SELECT | Vector of individually pinned snapshots, not globally atomic cross-table snapshot |
| Single-table write | Atomic publication at catalog commit; serialized validation/commit per protected managed table |
| Read after acknowledged write | Same session resolves at least that confirmed commit or a later valid head; bypass stale metadata cache |
| UPDATE/DELETE/MERGE | CoW baseline; validate exact base snapshot and schema; replan on conflict, not stale patch replay |
| Isolation | No claim of full SQL serializability; strict one-table commit with predicate re-evaluation on conflict |
| Explicit BEGIN/COMMIT/ROLLBACK | Reject until session transaction semantics proven; not no-op commands |
| Multi-table ACID/savepoint | Deferred; optional REST transaction endpoint is not automatic Nova transaction support |
| External writers | Allowed only by table mode; no strong uniqueness/CDC/GC claims when uncoordinated |

Repeatable read across statements, distributed transaction across PostgreSQL/Polaris, serializable multi-table predicate isolation, and arbitrary exactly-once external effects are explicitly outside initial release. All documented transaction semantics must hold on local and Ballista execution. `READ COMMITTED` label only if exact supported contract matches the standard semantics; otherwise expose `NOVA_STATEMENT_SNAPSHOT`.

## 2. Durable intent and commit authority

Keep Master 7 state machine, add `VALIDATING_COMMIT`, `DISPATCHING`, `RECONCILING`, `MANUAL_REVIEW` with compare-and-swap version. One commit authority owns catalog mutation credentials for protected tables. Executors can write unique immutable staging/data objects but cannot publish catalog snapshots. PostgreSQL fencing is not itself a catalog fence; see Storage Safety protocol. Persist `operation_id`, stable request digest, target UUID, base ref+snapshot, schema/spec IDs, source snapshot vector, policy version, expected change log digest, file inventory digest, selected task attempts, commit payload digest, gate generation, attempt number, timestamps and outcome. Unique `(tenant_id, target_uuid, request_idempotency_key)`; different payload under same key fails.

```mermaid
sequenceDiagram
 participant Q as Query Coordinator
 participant PG as PostgreSQL Intent Store
 participant W as Ballista Writers
 participant A as Commit Authority
 participant C as Polaris REST Catalog
 Q->>PG: Durable intent + source pins + operation ID
 Q->>W: Authorized tasks, unique immutable paths
 W->>PG: Register candidate files / complete attempt
 Q->>A: Prepared winning manifest set
 A->>PG: Acquire table gate, verify epoch and policy
 A->>C: Reload table UUID, ref, schema and metadata
 A->>A: Validate base/conflicts, inventory, constraints
 A->>PG: Record exact dispatch payload and DISPATCHING
 A->>C: Atomic commit with supported requirements
 alt Known success
 C-->>A: Commit result
 A->>PG: Verify marker and persist COMMITTED
 else Known conflict/no commit
 A->>PG: CONFLICTED; replan only under declared rules
 else Timeout or ambiguous response
 A->>PG: RECONCILING; freeze conflicting operations
 A->>C: Read metadata/history/operation marker
 end
 A-->>Q: Verified outcome or explicit unknown
```

No PG transaction is held across a long network request as a substitute for fencing. During dispatch, authority must retain exclusive admission for conflicting operations even after lease expiry until outcome is resolved or predecessor is demonstrably fenced and requests drained. On recovery use persisted payload and operation marker. An absence observed from one stale metadata read is not proof of no commit; require catalog consistency and a proven terminal non-commit outcome or administrative review. Protect marker and history until resolution; never expire evidence of unknown operations. If optional catalog idempotency is supported, negotiate and test; otherwise use stable operation marker and conservative serialized reconciliation. Never retry unknown commit by creating another marker or rerunning SQL blindly.

## 3. Concurrency algorithm (baseline conservative)

1. Bind target table UUID, schema/spec and `main`/approved branch; hold source and target pins under Storage Safety.
2. Prepare source/target rows against fixed snapshots; freeze nondeterministic inputs or reject unsafe retry. Distributed writer task attempts have unique paths; only one winning inventory per logical output partition, checksum/size validated.
3. At commit authority, acquire per-table mutation gate. Reload current ref/schema/UUID from catalog, validate policy and gate. Append may rebase only if input semantics independent of target and schema/spec compatible; append with enforced keys or target-dependent reads must revalidate/replan. UPDATE/DELETE/MERGE/overwrite require unchanged target ref in conservative baseline; changed ref causes full replan on latest snapshot, bounded retries and refreshed permissions. Do not overwrite concurrent appends with stale full-table replacement.
4. Build Iceberg updates and appropriate REST requirements (`assert-table-uuid`, `assert-ref-snapshot-id`, schema/spec requirements as supported). Commit payload includes only winner files and durable operation marker. Catalog implementation must be tested to enforce requirements atomically; no fake CAS through separate read/write calls.
5. Release table gate after confirmed success or known terminal no-commit; otherwise freeze. Advance session visibility watermark. On cancellation after dispatch continue reconciliation and report actual effect, not cancelled-success ambiguity.

Example: two `UPDATE accounts SET balance=balance+100 WHERE id=1` read 1000. First commits 1100; second detects stale base, replans on 1100, commits 1200 or reports conflict. No accepted final value 1100 if both acknowledged. MERGE duplicate source matches to same target row must fail deterministic cardinality error unless explicit dedup clause implemented. Preserve null-match rules and avoid assuming equality matches NULL.

## 4. Constraint engine

Iceberg identifier field IDs describe entity keys but do not enforce uniqueness. Do not map StarRocks Primary/Unique Key tables to plain Iceberg appends without a migration semantic plan. Constraint metadata includes `constraint_id`, `table_uuid`, field IDs, kind, expression AST, enforcement mode, validation snapshot, state and version. `NOT ENFORCED` is informational; optimizer MUST NOT assume uniqueness/referential integrity unless verified and maintained under the trusted writer contract.

| Constraint | Baseline decision |
|---|---|
| NOT NULL | Enforce all writes including COPY/CDC, nested field rules |
| DEFAULT / GENERATED | Typed deterministic evaluation, statement-stable values fixed once; generated expression dependency DAG, no cycles |
| CHECK | SQL three-valued check: FALSE rejected; NULL passes unless NOT NULL |
| PRIMARY KEY / UNIQUE | Informational explicit NOT ENFORCED initially; enforced capability disabled until tests and protected mode |
| FOREIGN KEY | Informational; no implicit cascading DML |
| IDENTITY / SEQUENCE | Allocate via PG atomic range leases; unique allocation, gaps allowed; no order/rollback reuse promise |

### Candidate enforced key mode (P0 blocker for workloads needing true uniqueness, not all tables)

```sql
PRIMARY KEY (customer_id) ENFORCED
```

Support only Nova-exclusive protected tables. First validate existing rows with exact typed key equality and no NULL PKs. All commits routed through authority. At prepared write, compute affected keys, detect intra-batch duplicates; under serialized commit gate read latest snapshot, validate against existing rows (with deletes applied) and resulting logical mutations; no intervening commit allowed before atomic Iceberg commit. Initial exact scan/anti-join acceptable for correctness but benchmark cost; optional accelerated key index must be a versioned derived structure, never stale authoritative truth. If key index is introduced, its publication and recovery must correspond to exact snapshot and unknown commits, or fall back to exact validation / fail closed. Unique NULL policy: multiple NULL keys allowed unless `NULLS NOT DISTINCT` separately implemented. Key canonicalization follows SQL type/collation, not text formatting. External writers are prohibited in enforced mode unless they go through same validation protocol. Enable enforcement only after full validation at known snapshot under gate; `VALIDATING -> ACTIVE` or `INVALID`, no optimistic assumption. Dropping/altering key referenced by CDC blocks until explicit migration.

## 5. Metadata and lock order

`write_intents`, `write_attempt_files`, `mutation_gates`, `constraint_definitions`, `constraint_validation_runs`, `sequence_ranges`, `request_idempotency` store state, versions, owner, audit. Use canonical lock order `(catalog_uuid, table_uuid)` then stream IDs (sorted), then job rows; never hold unrelated PG row lock while waiting for distributed compute. Gate conflict returns bounded retry/timeout. Do not release source pins until no executor/replay can use them. No lease TTL alone permits new catalog mutation if a previous dispatch remains unresolved.

## 6. QA

| ID | Scenario | Expected |
|---|---|---|
| TX2-001 | Multiple reads same table in one statement, concurrent append | Same snapshot; session sees own acknowledged commit |
| TX2-002 | Two read-modify-write increments | Both acknowledged => both effects; otherwise explicit conflict |
| TX2-003 | Stale overwrite, append, schema alter and MERGE conflict | Reject/replan; preserve concurrent rows |
| TX2-004 | Crash/timeout before/after dispatch, late response | One operation marker or explicit unknown; no unsafe second commit |
| TX2-005 | Old coordinator resumes after lease loss | Cannot publish stale commit; freeze if not proven fenced |
| TX2-006 | Duplicate MERGE source matches and NULL keys | Deterministic documented error/results |
| TX2-007 | Cancel during COMMITTING and request replay | Actual verified outcome retained |
| TX2-008 | BEGIN multi-table unsupported, external side effects | Explicit rejection / no misleading ACID guarantee |
| KEY-001 | NOT NULL/CHECK/default/generated in SQL, COPY, CDC | Same enforcement on every write path |
| KEY-002 | Concurrent same PK insert including retry | At most one success in enforced mode; informational clearly labeled |
| KEY-003 | Enable uniqueness over duplicates/external writer | Reject invalid data or unsafe writer mode |
| KEY-004 | Sequence lease crash and reuse | No duplicate allocation, gaps allowed |

M2 requires TX2-004/005/007 before production append. M3 adds DML and constraints. Key enforcement can remain gated when not required, but StarRocks workloads relying on it cannot cut over. Reference: https://iceberg.apache.org/spec/#identifier-field-ids ; https://github.com/apache/iceberg/blob/main/open-api/rest-catalog-open-api.yaml (verify chosen Polaris capability, do not infer optional endpoints).
