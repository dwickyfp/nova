# NOVA RECOVERY, DISASTER RECOVERY AND OPERATIONAL CONSISTENCY PROTOCOL

**ID:** NOVA-DR-002 | **Version:** 2.0-draft | **Date:** 2026-11-27  
**Owner:** SRE/storage/control plane. Extends Master 13 and 15. Depends on transaction, safety, change tracking, DDL lifecycle. Gates DR-001..007.

## 1. Recovery guarantees and failure scope

Distinguish worker retry, coordinator restart, catalog/metadata database failover, object corruption, full site loss and migration rollback. Ballista History Server/event logs do not imply active job recovery. PostgreSQL, Polaris and object storage are separate durable systems; restoring them to arbitrary independent timestamps may produce invalid references or advanced stream cursors. No claim of global atomic backup. RPO/RTO targets must be approved from business workloads; candidate example RPO <= 15 min, RTO <= 4h for disaster scenario only, not measured or guaranteed. Per failure class record recovery time, committed data gap, availability, manual steps. Safety overrides availability; hold writes/GC under ambiguity.

## 2. Durable coordinator recovery

On gateway restart load durable query/DDL/transaction/task state. Query submission idempotency maps original request to one logical query. Reconcile actual Ballista job ID if scheduler reachable; if missing, mark lost attempt, stop stale workers and release resources after fencing/drain. Read-only deterministic jobs may resubmit same pinned snapshots under new attempt; if original result partially delivered report incomplete, don't concatenate retries. DML must reconcile verified Iceberg commit marker before re-execution; `UNKNOWN_COMMIT` freezes conflicting mutations and protects files. Scheduler leader failover only after actual old authority fencing, not merely TTL. Restore task/ingestion leases and ranges from PG, keep claimed ranges immutable and advance cursor only from proven sink marker. Query results restored only from verified encrypted spool manifests; otherwise mark result expired/lost, not query effect lost. Background jobs recover state/reservation; no replay of destructive deletion without exact proof and identity.

## 3. Recovery checkpoint manifest and creation

Candidate schema (illustrative):

```yaml
checkpoint_id: uuid
created_at_utc: timestamp
mode: quiesced_or_verified_continuous
engine:
  git_sha: sha
  dependency_lock_hash: sha256
  sql_version: nova_v2
  codec_version: version
nova_metadata:
  backup_id: pg_backup
  wal_lsn: lsn
  schema_version: version
polaris:
  backup_id: catalog_backup
  wal_lsn: lsn
  table_inventory_digest: sha256
storage:
  object_inventory_digest: sha256
  object_versions_manifest: uri
  verification_status: verified
streams_ingestion:
  cursor_inventory_digest: sha256
  change_artifact_inventory_digest: sha256
unresolved_operations: []
keys:
  kms_key_version_inventory: ref
policies:
  policy_revision: revision
  legal_hold_digest: sha256
```

Initial production backup mode is **quiesced checkpoint**: announce maintenance window; block new mutating admissions including ingestion, DDL, tasks, compaction, expiry and external commits via actual catalog authority. Drain active writes, reconcile all uncertain outcomes or record explicitly protected unresolved state (checkpoint not green if cannot restore coherently). Establish durable protection holds on retained snapshots/changelog/staging required by outstanding cursors; suspend destructive GC and automatic metadata cleanup. Capture catalog metadata/table UUID/ref inventory and PG backups/WAL positions; ensure no new mutations across capture. Snapshot/replicate every reachable immutable object (data, deletes, manifests, metadata, change artifacts, relevant result spools, audit) and required object versions to independent failure domain; verify completeness and checksum/version. Capture compatible configs, image digests, code/codec versions, identity grants, KMS key versions and restore credentials securely, not raw secrets in manifest. Sign manifest and verify inventory, publish checkpoint `VERIFIED` only after all checks; release holds only when backup copy independent and retention proven. Resume mutations after checkpoint boundaries captured safely. Long copy may happen after consistent inventory freeze only with holds preventing object deletion/change; document exact strategy.

Continuous PITR/replication P1: retain per-system WAL/logs and immutable catalog/object history; define common recoverable watermark by verified commit and cursor graph, not wall clock alone. Test backup under concurrent mutations, cross-store lag and replay. No claim of common point-in-time consistency unless protocol validated. Backups encrypted, immutable/versioned where supported, separate credentials, lifecycle and legal hold; periodic restoration test required. Retain enough keys and versions to decrypt historical objects. Backup data and catalog correctness checked independently of operational availability.

## 4. Restore procedure

```mermaid
flowchart TD
 A[Declare incident, fence writes/GC/external actors] --> B[Select verified checkpoint and recovery scope]
 B --> C[Restore storage objects and encryption key access]
 C --> D[Restore Polaris metadata and Nova PG backups]
 D --> E[Validate complete references and identities]
 E --> F[Reconcile tx/DDL/task/stream/ingestion states]
 F --> G{All safety and correctness gates pass?}
 G -->|No| H[SAFE_HOLD / operator repair or older checkpoint]
 G -->|Yes| I[Read-only smoke tests]
 I --> J[Controlled write canary]
 J --> K[Resume traffic and background maintenance]
```

1. Stop traffic writes and destructive jobs; freeze external catalog mutation, revoke stale service credentials, terminate/drain worker tasks and outstanding catalog requests. Preserve incident logs and original data read-only. Choose recovery target by approved RPO and verified checkpoint manifest.
2. Restore into isolated namespace/cluster using compatible pinned engine versions and object store identity mapping (avoid blindly rewriting Iceberg file paths). Restore exact required objects/versions, keys, metadata and PG backups to checkpoint boundaries. Do not start public compute yet. Verify table UUIDs, all retained snapshots/refs, manifests/deletes, file size/digest/readability, schema/spec IDs, table namespace, object ownership, legal holds, policy revisions and audit chain. Detect orphan files only as inventory, do not delete during recovery.
3. Reconcile unresolved intents, catalog operation evidence, idempotency keys and DDL sagas. If outcome unknown, protect and block affected table; do not invent commits or rollback effects. Validate source cursors against retained change artifacts, target commit marker and source replay boundary. Cursor ahead of restored sink cannot silently continue; roll back cursor only with explicit verified replay/idempotency plan or mark REBUILD_REQUIRED. Cursor behind sink can reconcile marker and advance. Reconcile task scheduled runs, source epoch, ingestion offset and output history; disable jobs until consistent. Invalidate all caches/tickets and recreate sessions; restore roles/grants with explicit policy review.
4. Run integrity checks, SQL reference fixtures, snapshot reads, DML transaction smoke, CDC replay and security tests. Publish read-only access first if approved; canary single-table write and verify visibility, then restore admission limits gradually. Resume background maintenance last, start GC dry-run and require SAFE gates. Report actual RPO (latest confirmed operation lost or retained), RTO and remaining blocked objects. Keep rollback copy until signoff.

## 5. Backup and restore operations

Runbooks: lost executor, scheduler lost state, PG primary failover, Polaris timeout/unknown commit, object-store unavailable/corrupt, leaked credential, GC safe hold, full restore, migration rollback. Each identifies incident owner, observable signals, freeze/containment steps, diagnostic query IDs, decision boundary, approved recovery action and verification. Escalate unresolved commit, incomplete object graph, missing key, incompatible codec and uncertain external writers. Never fix by expiring history or deleting evidence. SRE schedule periodic restore drill and verify capacity/network, test restore time including object copy. Metrics: backup age/verification failures, replication lag, recovery checkpoint completeness, pending unknown commits, protected refs, KMS errors, task/cursor divergence, restore elapsed time. Alert separately for breach of RPO/RTO objective and hard data safety. Rolling upgrades use compatible metadata migrations (expand/contract), drain incompatible codecs, version handshake, backup before irreversible migration; rollback only when schema/table format supported or use verified recovery checkpoint.

## 6. QA and release gate

| ID | Scenario | Required result |
|---|---|---|
| DR-001 | Scheduler/gateway restart while SELECT and DML run | Read recovery/incomplete state; write effect reconciled |
| DR-002 | Quiesced checkpoint with writer/stream/maintenance | Verified consistent inventory; no unsafe expiry |
| DR-003 | Restore PG/catalog/storage at mismatched points | Detect divergence, block writes and GC |
| DR-004 | Restore sink/cursor before/after commit, ingestion replay | No silent gaps; reconcile or explicit rebuild |
| DR-005 | Full site restore including missing/corrupt object and key rotation | Verified reachable files/keys or SAFE_HOLD, actual RPO/RTO reported |
| DR-006 | Stale authority and external mutation during failover | Fenced or mutation freeze; no late unsafe commit |
| DR-007 | Upgrade/rollback with incompatible codec/schema | Drain/deny unsafe versions; verified rollback or recover checkpoint |

M2 durable write recovery required before production writes; M4 safe maintenance recovery; M5 cursor/task replay; M6 actual restore drill and owner-approved RPO/RTO. No simulated mock-only recovery counts as full site restore evidence.
