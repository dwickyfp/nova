# NOVA DATA GOVERNANCE, LINEAGE, QUALITY AND SECURITY HARDENING

**ID:** NOVA-GOV-002 | **Version:** 2.0-draft | **Date:** 2026-11-27  
**Owner:** Security/governance/control plane. Extends Master 10, 14. Dependencies: language, object graph, storage safety, client protocols. Gates GOV-001..005, SEC2-001..008.

## 1. Governance model

Tenant/project roles and grants are authoritative in Nova IAM, integrated with Polaris catalog authorization; no direct raw storage bypass. Default deny. Stable object IDs, owners, stewards, business descriptions, classification tags, sensitivity level and retention/hold policy attached to registry or field IDs. Track policy revisions and effective role scope. Role aggregation/deny precedence must be defined (explicit deny wins where supported; do not combine conflicting grants silently). Separate ADMIN, SECURITY_ADMIN, MAINTENANCE_OPERATOR, DATA_STEWARD, QUERY_USER roles; no broad service admin credential for task/UDF. All service identities least privilege, auditable and scoped. Catalog/storage credentials must enforce allowed table roots and prevent object listing outside authorization; external engine access only under approved table mode, with explicit limitations of Nova RLS/CLS outside Nova.

## 2. Lineage and dependency graph

Capture lineage from *bound* AST and DataFusion logical plan, not string matching; fields by table UUID/schema ID/field ID. Edges include source/target object and column IDs, expression fingerprint, transformation type (projection/filter/join/aggregate/UDF/unknown), query/job ID, snapshot vector, destination snapshot, policy version and timestamps. Store definition lineage (view/task/dynamic table) separately from execution lineage (actual successful commit). For unknown commit publish PENDING and reconcile; failed write not a successful lineage edge. For opaque UDF/procedure record unknown/partial provenance explicitly. Query execution/lineage captures only permitted metadata and redacted expressions; sensitive literal values not stored. Dependency graph powers impact preview and DROP/ALTER restrictions; cross-tenant objects hidden unless authorized. Export events through versioned API; OpenLineage interoperability optional, not another query engine. Metrics coverage, incomplete edges and delayed indexing. Reconciliation for external catalog changes by UUID and field IDs (DDL spec).

## 3. Data quality and freshness

```sql
CREATE DATA QUALITY RULE valid_order_amount ON TABLE orders CHECK (amount >= 0);
SHOW DATA QUALITY FOR orders;
```

Proposed rule types: non-null, range, regex, allowed values, uniqueness, referential checks, freshness, row count/delta, custom deterministic SQL. Differentiate *blocking constraints* (TX spec, evaluated before publication) from *observational quality rules* (scheduled on pinned snapshot, reports findings, never imply enforcement). Modes `OBSERVE`, `WARN`, `BLOCK_WRITE` only where transaction-time validation supported. Define rule severity, owner, scope, expression AST, validation snapshot, threshold, schedule, state, version, error policy. Evaluate DataFusion queries in batch/maintenance pool with policy-scoped service role. Store aggregate results and bounded encrypted failure samples with access control and TTL, never indiscriminately log sensitive rows. Schema change invalidates rule when field disappears or type changes. Rule run and last success/freshness shown in Studio; full scan cost included in workload budget. Data freshness based on source update watermark and committed materialization snapshot, not merely last scheduler tick.

## 4. Security hardening protocol

```mermaid
flowchart TB
 U[Client identity] --> G[Gateway: TLS, auth, RBAC and limits]
 G --> P[Policy binder: RLS / CLS / masking]
 P --> A[Admission and signed scoped execution context]
 A --> E[Private authenticated scheduler / executors]
 E --> S[Scoped storage and catalog access]
 E --> R[Encrypted result and spill]
 R --> F[Gateway reauthorizes fetch]
 F --> U
```

- **Transport and service identity:** external TLS, internal mTLS/workload identities or equivalent authenticated service boundary. Deny-by-default NetworkPolicy/firewall; no public scheduler/executor REST/gRPC/Flight ports. Only gateway submits trusted typed plans. Authenticate worker registration, heartbeat, result and shuffle endpoints. Validate result tickets against query/tenant/expiry and allowlisted executor identity/address; no user-supplied arbitrary network targets. Rate-limit handshake and requests. Protect internal auth config and rotate credentials without weakening checks.
- **Authorization revisions:** bind current policy and identity, recheck at admission, commit dispatch and result fetch/export. Revocation increments revision, invalidate result/plan cache, cancel affected running queries and revoke future scoped access. Bytes already delivered cannot be recalled; define bounded propagation SLA and deny additional fetch after revocation. A write already dispatched may have committed; reconcile effect, audit, never report it rolled back merely because grant revoked. Stale background jobs reauthorize at each run. Policy predicate must survive optimizer and connector pushdown; mask before output and unauthorized derived expressions, aggregates, stats and before/after CDC images where required. Explicit secure view definer/invoker semantics and metadata discovery rules.
- **Storage encryption:** evaluate storage SSE/KMS or application encryption supported by pinned connectors, including Parquet, manifests, changelogs, results, backup, temporary shuffle/spill and worker-local disk. Baseline encrypt local volumes or provide verified equivalent; isolate directories by workload/job, restrictive permissions, cleanup on completion/restart. Encrypted Iceberg table format support gated; do not conflate storage-level SSE with file-level Iceberg encryption. No raw key in plan or log. KMS key ID and key version captured for recovery; rotation supports historical reads; deletion blocked until retained/backup data no longer depends on key. Key-unavailable fails safely, no bypass.
- **Secret lifecycle:** credential references resolved inside trusted services; short-lived scoped tokens where supported, no long-lived secret in SQL, plan protobuf, config snapshots, traces, UI, errors or core dumps. Scrub URI userinfo/query tokens. Egress/source allowlists and DNS/IP validation for external URLs (SSRF, redirects, DNS rebinding); filesystem sandbox prohibits arbitrary host file access. Restrict UDF installation to signed trusted extensions; untrusted Python/WASM/Notebook code separate non-root runtime, RO filesystem, dropped capabilities, no-new-privileges, network deny by default, CPU/memory/time limits and per-session identity. Security regression tests for both local and distributed execution modes.
- **Audit:** append-only access-controlled event log with monotonic event IDs, event type, actor/effective role, tenant, object UUID, query/tx/run ID, policy revision, outcome, timestamps and redacted reason; include DDL, DML, SELECT where policy requires, grant/revoke, GC, hold release, restore and admin repair. Tamper-evidence via signed hash-chain/batch seal and independently retained immutable audit copy where supported; not merely append-only SQL table. Audit retention separate from data TTL. Legal hold overrides deletion, expiry, TTL, clone/drop purge where in scope; release requires explicit authorized action and trace. No operator can erase own audit without separately controlled retention authority.
- **Supply chain:** pinned Cargo.lock/images, SBOM per release, permissive license allowlist MIT/Apache-2.0/BSD-compatible or reviewed equivalent, CVE scans and remediation gate, signed build/image provenance, verified runtime codec/extension version, no unreviewed download at execution. Document exceptions and vulnerabilities. Test rollback with previous metadata version; emergency disable capability, not security checks.

## 5. QA and acceptance

| ID | Test | Required result |
|---|---|---|
| GOV-001 | CTAS/INSERT/view/joins column lineage | Stable IDs, correct source/target snapshot; opaque edges marked partial |
| GOV-002 | Failed/unknown DML lineage | No false successful edge; reconciled publication |
| GOV-003 | Quality rule checks and schema drift | Correct results, invalid rule blocked, no implicit constraint claim |
| GOV-004 | Legal hold concurrent TTL/expiry/GC | Protected scope retained and audited |
| GOV-005 | Data classification and unauthorized lineage/metadata | Denied/redacted across tenant/role |
| SEC2-001 | Revoke grants during query and result refetch | New fetch/commit denied as contract; existing dispatch reconciled |
| SEC2-002 | Forged worker/ticket, direct internal endpoint and SSRF | Denied by real network/auth boundary |
| SEC2-003 | Secret injection in plan/log/URI/errors | No secret leakage; redacted audit |
| SEC2-004 | RLS/CLS/masking local/distributed/CDC/cache/lineage | No bypass or unauthorized derived output |
| SEC2-005 | KMS rotation, unavailable key, encrypted spool/spill | Verified recovery or explicit safe failure |
| SEC2-006 | Audit modification/deletion and hold release | Tamper detected; only authorized controlled release |
| SEC2-007 | UDF/runtime sandbox, dependency and codec mismatch | Contained/denied; build gate on incompatible artifact |
| SEC2-008 | Storage/catalog external bypass and credential expiry | Denied or explicit shared-mode limitation; destructive safety hold |

P0 enforce auth/security baseline from M0, refine with each feature; complete applicable SEC2/GOV gates before production. No blanket claim of compliance certification; site-specific legal/audit requirements and KMS integration require review.
