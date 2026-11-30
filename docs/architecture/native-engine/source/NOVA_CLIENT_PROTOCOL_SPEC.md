# NOVA CLIENT PROTOCOL, DRIVER AND RESULT DELIVERY SPECIFICATION

**ID:** NOVA-CLIENT-002 | **Version:** 2.0-draft | **Date:** 2026-11-27  
**Owner:** Gateway/SDK/Studio. Depends on SQL language, query coordinator, security. Gates CLI-001..007.

## 1. Supported surface and scope

Native HTTP/gRPC control API and authenticated Arrow Flight SQL data plane; Arrow batches for large results and notebook SDK. External JDBC/ADBC via compatible Flight SQL drivers after conformance; ODBC/SQLAlchemy/Superset/Metabase compatibility tested explicitly (no claim all work out of box). Optional PostgreSQL wire adapter P1/P2, not PostgreSQL semantic/transaction parity. CLI uses same API; no direct Ballista access. AI agents use deterministic capability registry and typed query submit interface, no privileged bypass. Existing Studio/Dataviz contracts (filters, crossfilter, drill, time intelligence, advanced metrics, artifact persistence) preserved through one authorized SQL service.

## 2. API and lifecycle

| Operation | Contract |
|---|---|
| POST /v1/sessions | Authenticated session; returns ID and expiry; default namespace, timezone, compute pool, policy context |
| POST /v1/queries | Typed SQL + bound parameters + idempotency key; returns query ID/state; asynchronous submit |
| GET /v1/queries/{id} | Authorized status, progress, outcome, redacted error and query profile reference |
| POST /v1/queries/{id}/cancel | Idempotent cancellation request, not proof of rollback; report actual terminal outcome |
| GET /v1/queries/{id}/results | Small paged typed result; signed cursor bound to query, result generation, principal, expiry |
| Flight SQL execute/fetch | Prepared statements and streaming batches where negotiated, same authorization and query lifecycle |
| GET /v1/capabilities | Versioned feature/driver/storage/operation capabilities, supported types/functions and limitations |
| GET /v1/catalogs, .../schemas, .../tables | Policy-filtered discovery, pagination and stable UUIDs |

Session state includes authenticated identity, effective role, search path, timezone, SQL language version, options, session visibility watermark, timeout/quota and open prepared handles. Connection disconnect does not implicitly erase query state; define policy cancel-on-disconnect vs async detached job. Session expiry releases prepared handles and temp tables after query/worker drainage; resume/reconnect requires new authentication. Stateless gateway replicas share durable query metadata, no process-local session-only truth for resumable jobs.

```mermaid
sequenceDiagram
 participant U as Driver / Studio
 participant G as Nova SQL Gateway
 participant Q as Durable Query Coordinator
 participant B as Ballista / DataFusion
 U->>G: Authenticate and create session
 U->>G: Prepare SQL; bind typed parameters
 G->>Q: Submit validated plan + request id
 Q->>B: Schedule execution
 G-->>U: Query ID, schema, scoped result ticket
 U->>G: Fetch / DoGet (authorized)
 G->>B: Resolve trusted result partitions
 B-->>G: Arrow batches with backpressure
 G-->>U: Stream schema + data batches
 U->>G: Cancel / close / resume
```

## 3. Driver semantics

- Prepared statements store AST, parameter schemas, object UUIDs/dependency versions, owner/session and expiry. Bind typed parameter vectors (NULL typed); no textual interpolation. Revalidate permissions and rebind/replan on schema/registry/role change; invalid handle returns structured error. Batches of DML are individually defined logical operations, not implied multi-statement ACID. Preserve original SQL error span, SQLSTATE mappings where supported, Nova error codes and `retryable/outcome` fields. Unknown commit is distinct and not automatic driver retry.
- Discovery: catalog/schema/table/column metadata and types, nullable, precision/scale, functions, supported keys and constraint enforcement status. Return only authorized objects; no hidden system-table leakage. Flight SQL GetTables/GetColumns-equivalent capability tested against chosen driver API; negotiate optional protocol operations, reject unsupported ones. PG compatibility adapter requires handshake/TLS, auth, simple/extended query, bind/describe/execute/sync, parameter OIDs/type mapping, cancellation secret, metadata catalog subset and SQLSTATE tests; don't emulate unsupported BEGIN with success. Test exact BI connector versions, not merely generic JDBC connectivity.
- Result schema contains Arrow field types, logical Nova types, name, nullability and encoding metadata. Streaming yields bounded batches with flow control; slow consumer must not retain unbounded worker/gateway memory. Time-to-first-row vs final status distinct. Partial stream due to failure is incomplete, never a complete successful result; client must discard/retry per contract. Replayed read may be safe only with same pinned snapshots and deterministic semantics; do not append retry batches to partial result blindly.
- For durable results: persist immutable encrypted result files, manifest with schema, row count, result generation and ownership/policy revision, checksum and expiry; publish terminal success only after manifest verified. Page cursor includes result ID/version and stable row offset or partition position; preserve global ORDER BY when promised, otherwise documented order. Enforce row/byte/time quotas, max result size, cleanup on retention, no arbitrary object URL signed for unauthorized user. Fetch and export always reauthorize under current policy; revoked user cannot reuse old ticket/cache/spool. Signed ticket scoped to tenant/query/result generation, expiring, nonce/anti-replay as needed, trusted executor allowlist; not user-specified host or raw credentials. Separate ephemeral shuffle files from persisted final results.

## 4. Compatibility and UX

SDK exposes `connect`, `execute`, `fetch_arrow_batches`, `cancel`, `query_status`, `explain`, `capabilities`; Nova Notebook runtime uses authenticated session token not raw S3/DB admin keys. Studio virtualized results, pagination, progress, cancel, export and explain; Dataviz queries share permissions, snapshot/metric semantics and result limits. For BI clients, validate metadata discovery, parameter filters, date/decimal/nested mapping, timeout, reconnect, pool concurrency and cancellation. Adapter capability matrix for each tested version records supported, degraded and unsupported operations with errors. Do not declare a client supported until its representative end-to-end flows pass.

## 5. QA and gates

| ID | Scenario | Acceptance |
|---|---|---|
| CLI-001 | Prepared statements and typed params including malicious text | Correct types, no injection; schema/permission rebind |
| CLI-002 | JDBC/ADBC/SDK type and metadata discovery | Exact approved type mapping and authorized results |
| CLI-003 | Slow consumer, giant result, disconnect/reconnect | Bounded memory/backpressure, clear incomplete result state |
| CLI-004 | Cancel, timeout, lost write response, retry | Actual transaction outcome and correct structured errors |
| CLI-005 | Forged/expired ticket and revoked privilege refetch | Denied, no private endpoint access |
| CLI-006 | Pagination/spool restart and TTL | No lost/duplicated rows for ordered result, safe expiry |
| CLI-007 | Studio BI and third-party client workload | Driver-specific conformance and latency report; unsupported advertised honestly |

M0 REST/session baseline; M1 Arrow schema/result flow; M2 write outcome handling; M6 production Flight SQL/driver suite. Optional wire compatibility only after real client needs and tests. References: https://arrow.apache.org/docs/format/FlightSql.html ; https://arrow.apache.org/adbc/ . Pin actual protocol/driver versions.
