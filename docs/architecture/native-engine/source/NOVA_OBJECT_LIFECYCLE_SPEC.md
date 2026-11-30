# NOVA OBJECT LIFECYCLE, CATALOG CONSISTENCY AND DEPENDENCY SPECIFICATION

**ID:** NOVA-DDL-002 | **Version:** 2.0-draft | **Date:** 2026-11-27  
**Owner:** Catalog/control plane. Dependencies: SQL language, transaction and storage safety. Gates DDL-001..008, OBJ-001..004.

## 1. Objects and authorities

Every object has stable UUID, tenant, catalog/namespace, name, type, owner, creation time, version, schema/dependency version, state, feature capabilities. Renaming never changes UUID; dropping/recreating same name creates distinct UUID; old streams/views must not silently attach. Iceberg table UUID and catalog metadata are authoritative for managed table state; PG stores Nova-specific registry/saga mapping and object service definitions, not duplicate Iceberg snapshot truth. External file definitions are PG-authoritative unless external catalog integration explicit.

| Object | Baseline / phase | Authority |
|---|---|---|
| Catalog/schema/managed table | M1-M3 | Polaris / Iceberg + Nova registry for lifecycle |
| External table, view | M0/M3 | Nova PG; bound source UUIDs |
| Temporary table | M3 gated | Session-scoped registry, isolated storage, expiry cleanup |
| Secure view | M3/M6 | PG definition + invoker/definer policy, explicit identity |
| Stream, Task, Dynamic/Materialized Table | M5 | PG service definition; Iceberg target where applicable |
| Stage, Pipe | M2/M5 | PG scoped URI/source and ingestion configuration |
| Sequence | M3 | PG range allocation |
| Function, procedure | M0 UDF; P2 procedures | Versioned registry; no arbitrary trusted native code |
| Compute pool, row/masking/retention policy | M6/maintenance | Nova policy registry and Polaris where relevant |
| Clone/UNDROP | P1 recovery/P2 clone | Safe retained refs, object recovery ledger |

## 2. Durable DDL coordinator (saga, not distributed ACID)

State: `CREATING -> ACTIVE -> ALTERING -> ACTIVE`, `DROPPING -> TOMBSTONED -> PURGED`; any transition may enter `RECONCILING`, `FAILED`, `BLOCKED`. Only ACTIVE objects usable by ordinary query resolution. During ALTER either serve verified previous schema version or block depending on change; do not expose half-applied schema. On external catalog inconsistency fail closed, show object health state. Unique live `(tenant, namespace_uuid, normalized_name, object_kind_namespace)` according to documented collision rules; reserve name before side effects; maintain operation IDs and expected UUIDs/versions. PG DDL saga step rows unique by `(ddl_operation_id, step_id)`. Persist intended catalog request digest and outcome before/after dispatch, idempotent by stable operation id where possible. Reconcile on restart, not arbitrary compensating DROP.

```mermaid
sequenceDiagram
 participant U as Client
 participant D as Nova DDL Coordinator
 participant P as PostgreSQL Registry
 participant C as Polaris
 U->>D: CREATE DYNAMIC TABLE + request key
 D->>P: Reserve name/UUID, persist intent and dependency versions
 D->>C: Create/stage target table with operation identity
 C-->>D: Verified table UUID or ambiguous outcome
 D->>P: Record verified target mapping and service definition
 D->>P: CAS publish ACTIVE after all validations
 D-->>U: Object ID and status
 Note over D,C: Unknown result enters RECONCILING; no blind retry/drop
```

For CTAS, use catalog staged creation only if supported and conformance-tested; otherwise publish through Nova registry only after target snapshot ready, with catalog external visibility explicitly restricted. Failed create may leave provisional target; delete/compensate only if UUID/ownership/operation marker match and no dependent data/ref. On drop: validate dependency policy, fence new queries/writes, resolve in-flight work, record tombstone and retention hold; hide Nova object. Catalog registration drop vs physical purge separate; no `DROP PURGE` default. If backend cannot preserve safe registration recovery, expose restore limitations. Recreate same name cannot overwrite tombstone identity. Rename requires expected old/new UUID/name preconditions; reconcile catalog and registry, reject ambiguous collision.

### Cross-system consistency contract

No atomic transaction across PostgreSQL/Polaris is assumed. A saga is observable as nonterminal, not falsely successful. Read cache keys include object UUID/version and catalog generation. Watch/poll external catalog changes by actual metadata pointer/version; notifications only hints. Detect rename/drop/recreate/schema changes; validate dependent field IDs and object versions; mark `BROKEN_DEPENDENCY`, never autoattach to new UUID. Mutating protected tables follows table authority. Unknown outcome freezes related object operations and GC. Admin repair has explicit evidence and audit. Metadata scan is paginated, rate limited, reconciled periodically; no startup-only static catalog.

## 3. Dependency graph and lineage integration

`object_dependencies(from_uuid,to_uuid,dependency_type,referenced_field_ids,bound_version,definition_version,created_at)` records view/materialization/task/stream/dashboard/pipe policies. Maintain forward and reverse indexes in PG. DDL binds query AST to stable source IDs, stores definitions and dependency set in same registry transaction. Detect cycles for refresh/task/view graphs (DFS/topological order with version check); reject cycles rather than infinite recursion. `DROP ... RESTRICT` default: report dependent objects and refuse. `CASCADE` requires explicit permission for each affected object, preview closure, freeze plan and revalidate graph version, ordered durable operations and partial failure status; do not silently delete user data. Schema changes evaluate field ID/type compatibility; additive columns generally safe for bound projections, `SELECT *` view expansion semantics documented (freeze output schema baseline). Incompatible removal/type change blocks or marks affected definitions invalid; no implicit relink. Dependencies from Nova Studio charts/dashboards registered with artifact IDs; impact preview exposes only authorized objects.

## 4. Time travel, restore, soft drop, clone

```sql
SELECT * FROM orders AT (SNAPSHOT => 123456789);
SELECT * FROM orders AT (TIMESTAMP => '2026-11-20T10:00:00+07:00');
ALTER TABLE orders RESTORE TO SNAPSHOT 123456789;
UNDROP TABLE production.sales.orders;
CREATE TABLE orders_dev CLONE production.sales.orders;
```

All proposed syntax. Resolve timestamp using snapshot log and explicit timezone; never silently return nearest newer snapshot. Require `READ_HISTORY`/restore privileges and current policy, acquire valid historical pin. If expired, return `SNAPSHOT_NOT_AVAILABLE`; validate file reachability. Restore publishes supported Iceberg ref/rollback transition under transaction authority with audit, invalidates caches, reconciles streams (history divergence requires rebootstrap or explicit supported replay), never deletes new history implicitly. Soft drop preserves reference and recoverability within configured window; external catalog visibility governed by mode. UNDROP only if name free/rename specified, original UUID and data still valid, authorization revalidated, no dangling dependencies reattached automatically. Beyond retention no guaranteed recovery.

Zero-copy clone P2: immutable files may be shared only after cross-table ownership/reference graph and global deletion protocol verified. New metadata/table UUID, explicit source snapshot and policy inheritance; writes independent. GC/expiry/drop must consider every sharing table/backup/ref. Baseline reject clone with `FEATURE_NOT_SUPPORTED`; optional deep copy using DataFusion/Ballista as alternative. Do not treat copied metadata pointer alone as safe clone.

## 5. QA

| ID | Scenario | Acceptance |
|---|---|---|
| DDL-001 | Create succeeds in Polaris, PG write fails | Reconcile same UUID, no duplicate/half-visible Nova object |
| DDL-002 | Lost create/rename/drop response and retry | Inspect operation identity/UUID, no wrong-table mutation |
| DDL-003 | Concurrent CREATE same name | Single winner; deterministic conflict |
| DDL-004 | DROP/recreate same name with existing stream/view | Old dependency remains broken, never autoattaches |
| DDL-005 | RESTRICT/CASCADE with unauthorized dependent | Restrict/deny or explicit audited ordered operation |
| DDL-006 | External schema change by field ID | Compatible mapping or explicit invalidation |
| DDL-007 | Cycle in view/task/refresh graph | Reject with path and bounded planning |
| DDL-008 | Crash mid-CTAS / temporary table cleanup | No unauthorized visibility, no data loss on recovery |
| OBJ-001 | Time travel concurrent with expiry | Valid snapshot pinned or explicit not available |
| OBJ-002 | Restore snapshot with stream cursor | Explicit divergence/rebootstrap handling |
| OBJ-003 | UNDROP name collision/expired retention | No overwrite; controlled recovery or explicit rejection |
| OBJ-004 | Clone GC on both owners | Feature disabled until both tables remain readable under concurrent GC |

DDL saga mandatory before M3 object writes involving two authorities; protected storage and pin gates before time travel and recovery. Reference: https://iceberg.apache.org/spec/ ; https://github.com/apache/iceberg/blob/main/open-api/rest-catalog-open-api.yaml .
