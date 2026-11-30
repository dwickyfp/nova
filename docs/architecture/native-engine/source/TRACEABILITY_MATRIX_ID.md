# NOVA ENGINE - TRACEABILITY MATRIX (FITUR -> SPESIFIKASI -> TEST)

**Versi: 2.0-draft (27 November 2026).** Seluruh TR-01..TR-60 dipertahankan. Ekstensi V2 di bagian bawah.

Dokumen ini berfungsi sebagai **daftar pengaman agar keputusan dan kebutuhan dari pembahasan Nova Native Engine tidak tertinggal**. Nama bagian merujuk `NOVA_NATIVE_ENGINE_MASTER_SPEC.md`; skenario test merujuk test IDs pada bagian 17.

| ID | Kebutuhan/keputusan yang harus dipertahankan | Lokasi Master Spec | Test/Gate / tahapan |
|---|---|---|---|
| TR-01 | Satu primary query engine, DataFusion | 0, 2, 4 | M0; DIST-001/002 |
| TR-02 | Ballista sebagai distributed scheduler dan executors | 2, 4 | M0; DIST-001/003 |
| TR-03 | Nova SQL dialect independen, custom syntax semaksimal mungkin | 1, 3 | M0; SQL-001/002/004 |
| TR-04 | Custom UDF, logical/physical operators, codec | 3, 4 | SQL-007 + distributed extension test |
| TR-05 | Custom SQL tanpa regex, semantic validation dan typed AST | 3 | SQL-001/003/004 |
| TR-06 | Native managed tables menggunakan Iceberg + Parquet | 0, 5 | M1-M3; ICE-001/005 |
| TR-07 | External Parquet/CSV/JSON tables tanpa Iceberg | 5, 6 | M0; ICE-008 |
| TR-08 | Polaris REST Catalog, metadata table dan versioning | 2, 5, 12 | M1; ICE-001/002 |
| TR-09 | PostgreSQL sebagai metadata state Nova, bukan storage analytics | 0, 12 | M0-M2; OPS-001 |
| TR-10 | Distributed SELECT Iceberg benar-benar scan lintas executor | 4, 6 | **P0 hard gate** ICE-001/DIST-001 |
| TR-11 | Predicate/partition/manifest/file pruning | 4, 6 | ICE-007 |
| TR-12 | Snapshot-consistent SELECT dan query pins | 5, 6, 8 | ICE-002/MAINT-002 |
| TR-13 | Iceberg v2 position/equality deletes correct | 5, 6 | ICE-003/004 |
| TR-14 | Iceberg v3/v4 hanya jika feature gate dan conformance lulus | 0, 5, 6 | ICE-006 |
| TR-15 | DataFusion vectorized Arrow RecordBatch, memory limits, spill | 4, 11 | DIST-007 |
| TR-16 | Staged execution default; pipelined eksperimental | 4, 11 | DIST-003/004 + perf experiment |
| TR-17 | AQE Ballista berdasarkan completed-stage stats | 4, 11 | DIST-003 |
| TR-18 | Result streaming, paging, query history dan cancellation | 4, 14 | DIST-006, SEC-004 |
| TR-19 | Distributed INSERT writers + atomic snapshot commit | 7 | M2; TX-001/002 |
| TR-20 | Unknown commit, idempotency, duplicate attempts, recovery | 7, 12, 13 | **Hard gate** TX-003/004/009 |
| TR-21 | UPDATE, DELETE, MERGE, Copy-on-Write awal | 7 | M3; TX-006/008 |
| TR-22 | Full multi-table ACID bukan janji M0 | 1, 7 | explicit NON-GOAL |
| TR-23 | Table Health Analyzer dan maintenance policy resolver | 8 | M4; MAINT series |
| TR-24 | Small file compaction otomatis, distributed rewrite | 8 | MAINT-001/002 |
| TR-25 | Snapshot expiry dan named refs/active queries protected | 8 | **Hard gate** MAINT-003 |
| TR-26 | Orphan mark/sweep, grace, dry-run, revalidate, audit | 8 | **Hard gate** MAINT-004/005/006 |
| TR-27 | Manifest rewrite dan old metadata cleanup | 8 | MAINT-007 |
| TR-28 | Delete-file compaction/dangling-delete cleanup | 8 | ICE-003/004 + MAINT |
| TR-29 | Clustering, sorting, stats dan optimization planner | 8, 11 | M4; PERF-001/003 |
| TR-30 | Data TTL berbeda dari snapshot retention | 8 | MAINT-010 |
| TR-31 | Cold storage/archive hanya dengan restore semantics jelas | 8 | P2 storage conformance |
| TR-32 | Maintenance dipisah pool-nya dari interactive BI | 8, 11 | PERF-003 |
| TR-33 | Stream APPEND_ONLY tidak tertipu compaction rewrite | 9 | STR-001 |
| TR-34 | Stream CHANGE_TRACKING perlu durable CDC source | 9 | STR-002 |
| TR-35 | Durable stream cursors, lease/fence, stale/retention handling | 9, 12 | STR-003/006 |
| TR-36 | Task schedule AND stream readiness, skip bila kosong | 9 | STR-004/005 |
| TR-37 | Exactly-once end-to-end tidak diasumsikan otomatis | 7, 9 | TX-004, STR-006 |
| TR-38 | Dynamic Table full refresh dahulu, incremental bertahap | 9 | DYN-001/003 |
| TR-39 | TARGET_LAG sebagai freshness objective | 9 | DYN-002 |
| TR-40 | Materialized tables + query rewrite bertahap | 9, 11 | future semantic equivalence suite |
| TR-41 | Authentication, RBAC, RLS, CLS dan audit | 3, 10 | SEC-001/004/006 |
| TR-42 | Ballista internal endpoint tidak publik; Flight ticket protection | 10 | SEC-002 |
| TR-43 | Credential tidak di-embed di physical plan plaintext | 6, 10 | SEC-003 |
| TR-44 | UDF/notebook sandbox isolated, no arbitrary native code | 10 | SEC-005 |
| TR-45 | Compute pools, admission, concurrency, timeout, quota | 11 | PERF-002, DIST-007 |
| TR-46 | Metadata/query cache harus snapshot+policy aware | 11 | SEC-004, ICE-002 |
| TR-47 | Durable Query Coordinator untuk scheduler restart | 12, 13 | DIST-005 |
| TR-48 | HA, backup/restore, DR, failure matrix | 13, 15 | OPS-001/002/003/004 |
| TR-49 | Query Inspector, plan/stage/operator metrics | 14 | PERF-004, operability signoff |
| TR-50 | Reproducible benchmark vs StarRocks, 3 tracks | 16, Benchmark Protocol | PERF-001/002 |
| TR-51 | Benchmark SQL correctness dulu baru performance | 16, 17 | SQL/ICE/TX hard gates |
| TR-52 | Cold/warm cache, p50/p95/p99, concurrency, CPU/RAM/IO | 16, Benchmark Protocol | PERF-001/002/004 |
| TR-53 | Migrasi StarRocks: schema, data, CDC, shadow, canary, rollback | 18 | release signoff |
| TR-54 | Pinned Ballista/DataFusion/iceberg-rust versions, codec protocol | 0, 6, 20, 21 | build integration gate |
| TR-55 | Open-source only permissive license, no paid enterprise core | 1, 20 | SBOM/license CI |
| TR-56 | Native Dataviz: scoped filters, crossfilter, drill, metrics, time intelligence | 1, 9 | downstream Nova Studio BI feature tests |
| TR-57 | Notebook SQL via secure gateway + Arrow, not separate database engine | 9, 10 | session isolation tests |
| TR-58 | SQL Agent capability must deterministic, unsupported action gracefully denied | 3, 9 | feature registry tests |
| TR-59 | Transparent distinction upstream-available vs Nova-must-build | 0, 21, 24 | code/release review |
| TR-60 | Exact roadmap dan definition of done dengan QA per milestone | 17, 19, Handoff | signoff per milestone |

## Cara memakai matriks

Setiap work package engineering wajib menunjuk setidaknya satu `TR-*` dan satu test/gate. Ketika scope berubah, matriks ini diperbarui bersamaan dengan Master Spec, termasuk risiko dan rencana benchmark. Sebuah item berstatus `DEFERRED` harus tetap tercatat; tidak boleh dihapus hanya karena belum masuk fase pertama.

---

## V2: traceability tambahan dari architecture gap review

Setiap baris di bawah terhubung ke kontrak normatif V2 dan test eksplisit. Test lulus hanya bila ada hasil eksekusi yang dapat diverifikasi; seluruh status saat penyusunan spec adalah **NOT_RUN**. P0 hard gates tidak boleh diturunkan hanya untuk memenuhi jadwal.

| ID | Requirement / skenario | Lokasi kontrak | Test / tahap | Acceptance |
|---|---|---|---|---|
| TR-61 | Grammar fuzzing, quoted/Unicode names, comments, bound values | [NOVA_SQL_LANGUAGE_SPEC.md](NOVA_SQL_LANGUAGE_SPEC.md) | LANG-001; M0-M3 | Deterministic AST/spans; no injection or panic |
| TR-62 | Decimal rounding/overflow, negative/NULL, division and partial aggregation | [NOVA_SQL_LANGUAGE_SPEC.md](NOVA_SQL_LANGUAGE_SPEC.md) | LANG-002; M0-M3 | Same approved values/errors local, distributed, persisted and driver |
| TR-63 | Timestamp DST boundaries, precision and session zone | [NOVA_SQL_LANGUAGE_SPEC.md](NOVA_SQL_LANGUAGE_SPEC.md) | LANG-003; M0-M3 | Same instants and defined failures across all paths |
| TR-64 | Nested field ID evolution, JSON null, MAP duplicate keys, UUID | [NOVA_SQL_LANGUAGE_SPEC.md](NOVA_SQL_LANGUAGE_SPEC.md) | LANG-004; M0-M3 | Lossless supported roundtrip or explicit rejection |
| TR-65 | Feature/codec mismatch, UDF volatility and unsupported operator | [NOVA_SQL_LANGUAGE_SPEC.md](NOVA_SQL_LANGUAGE_SPEC.md) | LANG-005; M0-M3 | Rejected before unsafe execution; no hidden fallback/cache |
| TR-66 | StarRocks migration query corpus, error and metadata conformance | [NOVA_SQL_LANGUAGE_SPEC.md](NOVA_SQL_LANGUAGE_SPEC.md) | LANG-006; M0-M3 | Published compatibility report, no silent semantic changes |
| TR-67 | COPY replay, duplicate notifications, overwritten file | [NOVA_INGESTION_ENGINE_SPEC.md](NOVA_INGESTION_ENGINE_SPEC.md) | ING-001; M2-M5 | Stable content identity; one logical load or documented new version |
| TR-68 | Source checkpoint crash before/after Iceberg commit | [NOVA_INGESTION_ENGINE_SPEC.md](NOVA_INGESTION_ENGINE_SPEC.md) | ING-002; M2-M5 | No missing/duplicate logical effects; unknown held |
| TR-69 | CDC ordered updates/deletes, replay and bootstrap watermark | [NOVA_INGESTION_ENGINE_SPEC.md](NOVA_INGESTION_ENGINE_SPEC.md) | ING-003; M2-M5 | Correct final state; no resurrection or dropped boundary events |
| TR-70 | Schema drift, invalid rows, ABORT/CONTINUE | [NOVA_INGESTION_ENGINE_SPEC.md](NOVA_INGESTION_ENGINE_SPEC.md) | ING-004; M2-M5 | Exact counts and DLQ durability; no silent loss |
| TR-71 | Sustained/burst ingestion with slow storage | [NOVA_INGESTION_ENGINE_SPEC.md](NOVA_INGESTION_ENGINE_SPEC.md) | ING-005; M2-M5 | Bounded queues and memory, backpressure, recovery |
| TR-72 | Stale worker, duplicate batch, source epoch change | [NOVA_INGESTION_ENGINE_SPEC.md](NOVA_INGESTION_ENGINE_SPEC.md) | ING-006; M2-M5 | Fenced state; stale attempt cannot advance or commit |
| TR-73 | Concurrent ingestion, BI, compaction, expiry | [NOVA_INGESTION_ENGINE_SPEC.md](NOVA_INGESTION_ENGINE_SPEC.md) | ING-007; M2-M5 | Correct reads and commits; no protected file deletion; benchmark freshness |
| TR-74 | Multiple reads same table in one statement, concurrent append | [NOVA_TRANSACTION_PROTOCOL.md](NOVA_TRANSACTION_PROTOCOL.md) | TX2-001; M2-M3 | Same snapshot; session sees own acknowledged commit |
| TR-75 | Two read-modify-write increments | [NOVA_TRANSACTION_PROTOCOL.md](NOVA_TRANSACTION_PROTOCOL.md) | TX2-002; M2-M3 | Both acknowledged => both effects; otherwise explicit conflict |
| TR-76 | Stale overwrite, append, schema alter and MERGE conflict | [NOVA_TRANSACTION_PROTOCOL.md](NOVA_TRANSACTION_PROTOCOL.md) | TX2-003; M2-M3 | Reject/replan; preserve concurrent rows |
| TR-77 | Crash/timeout before/after dispatch, late response | [NOVA_TRANSACTION_PROTOCOL.md](NOVA_TRANSACTION_PROTOCOL.md) | TX2-004; M2-M3 | One operation marker or explicit unknown; no unsafe second commit |
| TR-78 | Old coordinator resumes after lease loss | [NOVA_TRANSACTION_PROTOCOL.md](NOVA_TRANSACTION_PROTOCOL.md) | TX2-005; M2-M3 | Cannot publish stale commit; freeze if not proven fenced |
| TR-79 | Duplicate MERGE source matches and NULL keys | [NOVA_TRANSACTION_PROTOCOL.md](NOVA_TRANSACTION_PROTOCOL.md) | TX2-006; M2-M3 | Deterministic documented error/results |
| TR-80 | Cancel during COMMITTING and request replay | [NOVA_TRANSACTION_PROTOCOL.md](NOVA_TRANSACTION_PROTOCOL.md) | TX2-007; M2-M3 | Actual verified outcome retained |
| TR-81 | BEGIN multi-table unsupported, external side effects | [NOVA_TRANSACTION_PROTOCOL.md](NOVA_TRANSACTION_PROTOCOL.md) | TX2-008; M2-M3 | Explicit rejection / no misleading ACID guarantee |
| TR-82 | NOT NULL/CHECK/default/generated in SQL, COPY, CDC | [NOVA_TRANSACTION_PROTOCOL.md](NOVA_TRANSACTION_PROTOCOL.md) | KEY-001; M2-M3; enforced mode gated | Same enforcement on every write path |
| TR-83 | Concurrent same PK insert including retry | [NOVA_TRANSACTION_PROTOCOL.md](NOVA_TRANSACTION_PROTOCOL.md) | KEY-002; M2-M3; enforced mode gated | At most one success in enforced mode; informational clearly labeled |
| TR-84 | Enable uniqueness over duplicates/external writer | [NOVA_TRANSACTION_PROTOCOL.md](NOVA_TRANSACTION_PROTOCOL.md) | KEY-003; M2-M3; enforced mode gated | Reject invalid data or unsafe writer mode |
| TR-85 | Sequence lease crash and reuse | [NOVA_TRANSACTION_PROTOCOL.md](NOVA_TRANSACTION_PROTOCOL.md) | KEY-004; M2-M3; enforced mode gated | No duplicate allocation, gaps allowed |
| TR-86 | Pin/expiry concurrent acquisition interleaving | [NOVA_STORAGE_SAFETY_SPEC.md](NOVA_STORAGE_SAFETY_SPEC.md) | SAFE-001; M1-M4; hard gate | Either valid protected read or explicit rejection; no missing file |
| TR-87 | GC mark then attempted reference publication | [NOVA_STORAGE_SAFETY_SPEC.md](NOVA_STORAGE_SAFETY_SPEC.md) | SAFE-002; M1-M4; hard gate | Reservation/guard forbids deleting future live object |
| TR-88 | Slow writer, abandoned multipart, stale executor | [NOVA_STORAGE_SAFETY_SPEC.md](NOVA_STORAGE_SAFETY_SPEC.md) | SAFE-003; M1-M4; hard gate | No live file deleted; stale task cannot publish |
| TR-89 | Unknown commit followed by expiry and GC | [NOVA_STORAGE_SAFETY_SPEC.md](NOVA_STORAGE_SAFETY_SPEC.md) | SAFE-004; M1-M4; hard gate | Held until verified terminal; marker preserved |
| TR-90 | Old authority restarts after lease expires | [NOVA_STORAGE_SAFETY_SPEC.md](NOVA_STORAGE_SAFETY_SPEC.md) | SAFE-005; M1-M4; hard gate | No stale remote mutation, or freeze; test actual IAM/network boundary |
| TR-91 | External writer bypass, alias path, shared clone | [NOVA_STORAGE_SAFETY_SPEC.md](NOVA_STORAGE_SAFETY_SPEC.md) | SAFE-006; M1-M4; hard gate | Destruction disabled; no deletion beyond authorized roots |
| TR-92 | Partial inventory/5xx, ambiguous delete, object overwrite | [NOVA_STORAGE_SAFETY_SPEC.md](NOVA_STORAGE_SAFETY_SPEC.md) | SAFE-007; M1-M4; hard gate | Safe hold or exact idempotent retry; no unverified deletes |
| TR-93 | Legal hold vs TTL/drop/expiry | [NOVA_STORAGE_SAFETY_SPEC.md](NOVA_STORAGE_SAFETY_SPEC.md) | SAFE-008; M1-M4; hard gate | Protected data remains per declared hold |
| TR-94 | Long query, compaction, stream and concurrent inserts/expiry | [NOVA_STORAGE_SAFETY_SPEC.md](NOVA_STORAGE_SAFETY_SPEC.md) | SAFE-009; M1-M4; hard gate | All valid snapshots readable; correct logical rows/cursor |
| TR-95 | Missing/corrupt Parquet or delete file | [NOVA_STORAGE_SAFETY_SPEC.md](NOVA_STORAGE_SAFETY_SPEC.md) | INTEG-001; M1-M4/M6 | Query fails closed, health alert, no silent row loss |
| TR-96 | Corrupt metadata/manifest or missing key | [NOVA_STORAGE_SAFETY_SPEC.md](NOVA_STORAGE_SAFETY_SPEC.md) | INTEG-002; M1-M4/M6 | Detect and hold destructive jobs |
| TR-97 | Restore from verified object version | [NOVA_STORAGE_SAFETY_SPEC.md](NOVA_STORAGE_SAFETY_SPEC.md) | INTEG-003; M1-M4/M6 | Reachability and logical checks pass before reopen |
| TR-98 | Large scrubbing load | [NOVA_STORAGE_SAFETY_SPEC.md](NOVA_STORAGE_SAFETY_SPEC.md) | INTEG-004; M1-M4/M6 | Bounded I/O/CPU, maintenance isolation; report coverage |
| TR-99 | Selectivity, mixed partition specs/deletes/nulls, page/bloom on/off | [NOVA_QUERY_OPTIMIZER_SPEC.md](NOVA_QUERY_OPTIMIZER_SPEC.md) | OPT-001; M1-M6; secondary index gated | Identical results; measured pruning, no false negatives |
| TR-100 | Stale/unknown stats and schema evolution | [NOVA_QUERY_OPTIMIZER_SPEC.md](NOVA_QUERY_OPTIMIZER_SPEC.md) | OPT-002; M1-M6; secondary index gated | Correct plan output; no unsafe skip |
| TR-101 | Skewed join/aggregate (uniform, Zipf, 90% hot key) | [NOVA_QUERY_OPTIMIZER_SPEC.md](NOVA_QUERY_OPTIMIZER_SPEC.md) | OPT-003; M1-M6; secondary index gated | Correctness, per-partition metrics, bounded resources |
| TR-102 | Local vs staged vs pipelined eligible query | [NOVA_QUERY_OPTIMIZER_SPEC.md](NOVA_QUERY_OPTIMIZER_SPEC.md) | OPT-004; M1-M6; secondary index gated | Same semantics and policy, measure crossover; experimental mode gated |
| TR-103 | Cache after snapshot/role/masking/parameter changes | [NOVA_QUERY_OPTIMIZER_SPEC.md](NOVA_QUERY_OPTIMIZER_SPEC.md) | OPT-005; M1-M6; secondary index gated | No stale or cross-principal result |
| TR-104 | Materialized rewrite under freshness and RLS changes | [NOVA_QUERY_OPTIMIZER_SPEC.md](NOVA_QUERY_OPTIMIZER_SPEC.md) | OPT-006; M1-M6; secondary index gated | Equivalent result or no rewrite |
| TR-105 | Stale/partial secondary index and concurrent updates | [NOVA_QUERY_OPTIMIZER_SPEC.md](NOVA_QUERY_OPTIMIZER_SPEC.md) | OPT-007; M1-M6; secondary index gated | No false negative; fallback/disable, measured maintenance |
| TR-106 | Create succeeds in Polaris, PG write fails | [NOVA_OBJECT_LIFECYCLE_SPEC.md](NOVA_OBJECT_LIFECYCLE_SPEC.md) | DDL-001; M3-M5 | Reconcile same UUID, no duplicate/half-visible Nova object |
| TR-107 | Lost create/rename/drop response and retry | [NOVA_OBJECT_LIFECYCLE_SPEC.md](NOVA_OBJECT_LIFECYCLE_SPEC.md) | DDL-002; M3-M5 | Inspect operation identity/UUID, no wrong-table mutation |
| TR-108 | Concurrent CREATE same name | [NOVA_OBJECT_LIFECYCLE_SPEC.md](NOVA_OBJECT_LIFECYCLE_SPEC.md) | DDL-003; M3-M5 | Single winner; deterministic conflict |
| TR-109 | DROP/recreate same name with existing stream/view | [NOVA_OBJECT_LIFECYCLE_SPEC.md](NOVA_OBJECT_LIFECYCLE_SPEC.md) | DDL-004; M3-M5 | Old dependency remains broken, never autoattaches |
| TR-110 | RESTRICT/CASCADE with unauthorized dependent | [NOVA_OBJECT_LIFECYCLE_SPEC.md](NOVA_OBJECT_LIFECYCLE_SPEC.md) | DDL-005; M3-M5 | Restrict/deny or explicit audited ordered operation |
| TR-111 | External schema change by field ID | [NOVA_OBJECT_LIFECYCLE_SPEC.md](NOVA_OBJECT_LIFECYCLE_SPEC.md) | DDL-006; M3-M5 | Compatible mapping or explicit invalidation |
| TR-112 | Cycle in view/task/refresh graph | [NOVA_OBJECT_LIFECYCLE_SPEC.md](NOVA_OBJECT_LIFECYCLE_SPEC.md) | DDL-007; M3-M5 | Reject with path and bounded planning |
| TR-113 | Crash mid-CTAS / temporary table cleanup | [NOVA_OBJECT_LIFECYCLE_SPEC.md](NOVA_OBJECT_LIFECYCLE_SPEC.md) | DDL-008; M3-M5 | No unauthorized visibility, no data loss on recovery |
| TR-114 | Time travel concurrent with expiry | [NOVA_OBJECT_LIFECYCLE_SPEC.md](NOVA_OBJECT_LIFECYCLE_SPEC.md) | OBJ-001; M3-M6; clone gated | Valid snapshot pinned or explicit not available |
| TR-115 | Restore snapshot with stream cursor | [NOVA_OBJECT_LIFECYCLE_SPEC.md](NOVA_OBJECT_LIFECYCLE_SPEC.md) | OBJ-002; M3-M6; clone gated | Explicit divergence/rebootstrap handling |
| TR-116 | UNDROP name collision/expired retention | [NOVA_OBJECT_LIFECYCLE_SPEC.md](NOVA_OBJECT_LIFECYCLE_SPEC.md) | OBJ-003; M3-M6; clone gated | No overwrite; controlled recovery or explicit rejection |
| TR-117 | Clone GC on both owners | [NOVA_OBJECT_LIFECYCLE_SPEC.md](NOVA_OBJECT_LIFECYCLE_SPEC.md) | OBJ-004; M3-M6; clone gated | Feature disabled until both tables remain readable under concurrent GC |
| TR-118 | SELECT same stream twice; DML consumes | [NOVA_CHANGE_TRACKING_SPEC.md](NOVA_CHANGE_TRACKING_SPEC.md) | CDC-001; M2-M5; optional modes gated | SELECT unchanged offset; verified DML advances once |
| TR-119 | INSERT/UPDATE/DELETE including rewritten files | [NOVA_CHANGE_TRACKING_SPEC.md](NOVA_CHANGE_TRACKING_SPEC.md) | CDC-002; M2-M5; optional modes gated | Event-level exact expected set; no compaction duplicate |
| TR-120 | Crash before commit, after commit before index, after sink before cursor | [NOVA_CHANGE_TRACKING_SPEC.md](NOVA_CHANGE_TRACKING_SPEC.md) | CDC-003; M2-M5; optional modes gated | Verified event visibility and cursor reconciliation, no lost/duplicate effect |
| TR-121 | Independent standard streams and consumer group mode | [NOVA_CHANGE_TRACKING_SPEC.md](NOVA_CHANGE_TRACKING_SPEC.md) | CDC-004; M2-M5; optional modes gated | Independent offsets only per documented stream/group contract |
| TR-122 | Expiry, retention lag and source epoch changes | [NOVA_CHANGE_TRACKING_SPEC.md](NOVA_CHANGE_TRACKING_SPEC.md) | CDC-005; M2-M5; optional modes gated | Preserve required history or explicit STALE/BROKEN_SOURCE |
| TR-123 | Multiple stream inputs, cancellation, overlapping task | [NOVA_CHANGE_TRACKING_SPEC.md](NOVA_CHANGE_TRACKING_SPEC.md) | CDC-006; M2-M5; optional modes gated | All claimed cursors advance atomically only after supported sink commit |
| TR-124 | Empty stream at schedule; DST/catchup/revocation | [NOVA_CHANGE_TRACKING_SPEC.md](NOVA_CHANGE_TRACKING_SPEC.md) | CDC-007; M2-M5; optional modes gated | Skip/recheck per schedule AND contract, no privilege bypass |
| TR-125 | Unapproved external writer, restore and schema break | [NOVA_CHANGE_TRACKING_SPEC.md](NOVA_CHANGE_TRACKING_SPEC.md) | CDC-008; M2-M5; optional modes gated | No fabricated CDC; block or explicitly rebootstrap |
| TR-126 | CTAS/INSERT/view/joins column lineage | [NOVA_DATA_GOVERNANCE_SPEC.md](NOVA_DATA_GOVERNANCE_SPEC.md) | GOV-001; M3-M6 | Stable IDs, correct source/target snapshot; opaque edges marked partial |
| TR-127 | Failed/unknown DML lineage | [NOVA_DATA_GOVERNANCE_SPEC.md](NOVA_DATA_GOVERNANCE_SPEC.md) | GOV-002; M3-M6 | No false successful edge; reconciled publication |
| TR-128 | Quality rule checks and schema drift | [NOVA_DATA_GOVERNANCE_SPEC.md](NOVA_DATA_GOVERNANCE_SPEC.md) | GOV-003; M3-M6 | Correct results, invalid rule blocked, no implicit constraint claim |
| TR-129 | Legal hold concurrent TTL/expiry/GC | [NOVA_DATA_GOVERNANCE_SPEC.md](NOVA_DATA_GOVERNANCE_SPEC.md) | GOV-004; M3-M6 | Protected scope retained and audited |
| TR-130 | Data classification and unauthorized lineage/metadata | [NOVA_DATA_GOVERNANCE_SPEC.md](NOVA_DATA_GOVERNANCE_SPEC.md) | GOV-005; M3-M6 | Denied/redacted across tenant/role |
| TR-131 | Revoke grants during query and result refetch | [NOVA_DATA_GOVERNANCE_SPEC.md](NOVA_DATA_GOVERNANCE_SPEC.md) | SEC2-001; M0-M6; hard gate | New fetch/commit denied as contract; existing dispatch reconciled |
| TR-132 | Forged worker/ticket, direct internal endpoint and SSRF | [NOVA_DATA_GOVERNANCE_SPEC.md](NOVA_DATA_GOVERNANCE_SPEC.md) | SEC2-002; M0-M6; hard gate | Denied by real network/auth boundary |
| TR-133 | Secret injection in plan/log/URI/errors | [NOVA_DATA_GOVERNANCE_SPEC.md](NOVA_DATA_GOVERNANCE_SPEC.md) | SEC2-003; M0-M6; hard gate | No secret leakage; redacted audit |
| TR-134 | RLS/CLS/masking local/distributed/CDC/cache/lineage | [NOVA_DATA_GOVERNANCE_SPEC.md](NOVA_DATA_GOVERNANCE_SPEC.md) | SEC2-004; M0-M6; hard gate | No bypass or unauthorized derived output |
| TR-135 | KMS rotation, unavailable key, encrypted spool/spill | [NOVA_DATA_GOVERNANCE_SPEC.md](NOVA_DATA_GOVERNANCE_SPEC.md) | SEC2-005; M0-M6; hard gate | Verified recovery or explicit safe failure |
| TR-136 | Audit modification/deletion and hold release | [NOVA_DATA_GOVERNANCE_SPEC.md](NOVA_DATA_GOVERNANCE_SPEC.md) | SEC2-006; M0-M6; hard gate | Tamper detected; only authorized controlled release |
| TR-137 | UDF/runtime sandbox, dependency and codec mismatch | [NOVA_DATA_GOVERNANCE_SPEC.md](NOVA_DATA_GOVERNANCE_SPEC.md) | SEC2-007; M0-M6; hard gate | Contained/denied; build gate on incompatible artifact |
| TR-138 | Storage/catalog external bypass and credential expiry | [NOVA_DATA_GOVERNANCE_SPEC.md](NOVA_DATA_GOVERNANCE_SPEC.md) | SEC2-008; M0-M6; hard gate | Denied or explicit shared-mode limitation; destructive safety hold |
| TR-139 | Prepared statements and typed params including malicious text | [NOVA_CLIENT_PROTOCOL_SPEC.md](NOVA_CLIENT_PROTOCOL_SPEC.md) | CLI-001; M0-M6 | Correct types, no injection; schema/permission rebind |
| TR-140 | JDBC/ADBC/SDK type and metadata discovery | [NOVA_CLIENT_PROTOCOL_SPEC.md](NOVA_CLIENT_PROTOCOL_SPEC.md) | CLI-002; M0-M6 | Exact approved type mapping and authorized results |
| TR-141 | Slow consumer, giant result, disconnect/reconnect | [NOVA_CLIENT_PROTOCOL_SPEC.md](NOVA_CLIENT_PROTOCOL_SPEC.md) | CLI-003; M0-M6 | Bounded memory/backpressure, clear incomplete result state |
| TR-142 | Cancel, timeout, lost write response, retry | [NOVA_CLIENT_PROTOCOL_SPEC.md](NOVA_CLIENT_PROTOCOL_SPEC.md) | CLI-004; M0-M6 | Actual transaction outcome and correct structured errors |
| TR-143 | Forged/expired ticket and revoked privilege refetch | [NOVA_CLIENT_PROTOCOL_SPEC.md](NOVA_CLIENT_PROTOCOL_SPEC.md) | CLI-005; M0-M6 | Denied, no private endpoint access |
| TR-144 | Pagination/spool restart and TTL | [NOVA_CLIENT_PROTOCOL_SPEC.md](NOVA_CLIENT_PROTOCOL_SPEC.md) | CLI-006; M0-M6 | No lost/duplicated rows for ordered result, safe expiry |
| TR-145 | Studio BI and third-party client workload | [NOVA_CLIENT_PROTOCOL_SPEC.md](NOVA_CLIENT_PROTOCOL_SPEC.md) | CLI-007; M0-M6 | Driver-specific conformance and latency report; unsupported advertised honestly |
| TR-146 | Scheduler/gateway restart while SELECT and DML run | [NOVA_RECOVERY_PROTOCOL.md](NOVA_RECOVERY_PROTOCOL.md) | DR-001; M2-M6; hard gate | Read recovery/incomplete state; write effect reconciled |
| TR-147 | Quiesced checkpoint with writer/stream/maintenance | [NOVA_RECOVERY_PROTOCOL.md](NOVA_RECOVERY_PROTOCOL.md) | DR-002; M2-M6; hard gate | Verified consistent inventory; no unsafe expiry |
| TR-148 | Restore PG/catalog/storage at mismatched points | [NOVA_RECOVERY_PROTOCOL.md](NOVA_RECOVERY_PROTOCOL.md) | DR-003; M2-M6; hard gate | Detect divergence, block writes and GC |
| TR-149 | Restore sink/cursor before/after commit, ingestion replay | [NOVA_RECOVERY_PROTOCOL.md](NOVA_RECOVERY_PROTOCOL.md) | DR-004; M2-M6; hard gate | No silent gaps; reconcile or explicit rebuild |
| TR-150 | Full site restore including missing/corrupt object and key rotation | [NOVA_RECOVERY_PROTOCOL.md](NOVA_RECOVERY_PROTOCOL.md) | DR-005; M2-M6; hard gate | Verified reachable files/keys or SAFE_HOLD, actual RPO/RTO reported |
| TR-151 | Stale authority and external mutation during failover | [NOVA_RECOVERY_PROTOCOL.md](NOVA_RECOVERY_PROTOCOL.md) | DR-006; M2-M6; hard gate | Fenced or mutation freeze; no late unsafe commit |
| TR-152 | Upgrade/rollback with incompatible codec/schema | [NOVA_RECOVERY_PROTOCOL.md](NOVA_RECOVERY_PROTOCOL.md) | DR-007; M2-M6; hard gate | Drain/deny unsafe versions; verified rollback or recover checkpoint |

## V2 benchmark mapping

| Requirement | Benchmark case | Companion / gate |
|---|---|---|
| 1m/10m/100m customer rows; uniform and Zipf keys; hit/miss | B2-POINT | OPT-001/007, KEY-002 |
| file COPY 1/10/100 GiB and replayable CDC 1k/10k/50k events/s proposed rates | B2-INGEST | ING-001..005 |
| 60% BI, 20% ad-hoc, 10% DML, 10% ETL by query arrival; independent CDC + compaction schedules | B2-MIX | ING-007, SAFE-009, PERF-003 |
| 1k/10k/100k/1m active files (scale as budget permits), 10/100/1000 tables, 100/1k/10k snapshots | B2-META | ICE-007, INTEG-004, OPT-002 |
| SELECT 1, metadata, 1 MiB to 10 GiB scans, selective filters, join/aggregate | B2-ROUTE | OPT-004 |
| hot-key inserts, unique keys, 1/4/16/32 concurrent writers; duplicate source MERGE | B2-KEY | KEY-001..004, TX2-002/006 |
| JDBC/Flight SQL/SDK actual pinned clients, results 1/10k/1m rows; 1/8/32 clients | B2-DRIVER | CLI-001..007 |
| same SQL differing params, snapshots, roles, schema changes, revoked user | B2-CACHE | OPT-005, SEC2-001/004 |
| 0/50/90% hot key, small/big build sides, nullable keys | B2-SKEW | OPT-003, DIST-003 |
| 24h minimum lifecycle soak (longer if needed), high-frequency microbatch, TTL and delete files | B2-COST | SAFE-009, ING-007, MAINT-001..010 |
| controlled S3 5xx/latency/timeout, missing/corrupt object, late commit, crash/restart | B2-FAULT | TX2-004/005, SAFE-001..007, DR-001..007 |
| concurrent create/drop/rename and dependency graph, 1k-100k objects/edges | B2-DDL | DDL-001..008 |
| full/sampled scrubbing, stats and rule evaluation on 10/100 GB | B2-QUALITY | INTEG-001..004, GOV-003 |

Status default untuk seluruh benchmark: NOT_RUN. Referensi lengkap B17-B21 dan G1-G11 pada Master 25.
