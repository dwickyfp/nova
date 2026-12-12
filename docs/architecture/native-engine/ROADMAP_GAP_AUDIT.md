# Native engine roadmap gap audit (M0–M6, W1–W5)

> **Record of 2026-12-04.** Since then W5 made the Rust engine the only engine (StarRocks and Ranger removed, 2026-12-07); cancellation while queued or planning, the policy store and `CHANGES` (TT-006/007) landed, and the D4 migration tool was cancelled with the fresh start. Current state: `python3 scripts/w5_readiness.py`, the [conformance registry](../../../engine/crates/lakespace-sql/conformance/registry.tsv) and the [M6 exit review](../production-refactor/DELIVERY_STATUS_AND_QA_BACKLOG.md#native-engine-m6-exit-review).

- State: `main` at `51d55624` (2026-12-04), read only. Nothing here changes
  product behavior; StarRocks stays the only product engine until W5.
- Sources: the [implementation handoff](source/IMPLEMENTATION_HANDOFF.md)
  (milestones M0–M6), [ADR-003](ADR-003-access-protocol-platform.md#lane-c-delivery-order)
  (waves W2–W5), the [conformance registry](../../../engine/crates/lakespace-sql/conformance/registry.tsv),
  the exit records ([M1](M1_EXIT.md), [M3](M3_EXIT.md), [C1](C1_EXIT_REPORT.md))
  and the [M6 exit review](../production-refactor/DELIVERY_STATUS_AND_QA_BACKLOG.md#native-engine-m6-exit-review).
- "Verified" means a merged test or tool on `main` covers the item. A stack
  test (`#[ignore]`, catalog stack) counts when CI's engine stack job runs it.
  Prose without a test does not count.

## Lanes

| Lane | Owns | Active work at audit time |
|---|---|---|
| A | SQL frontend (`lakespace-sql`), gateway sessions and compute (`lakespace-gateway`), workload pools, query records, recovery drills | this audit |
| B | Iceberg storage and the write path (`lakespace-iceberg`, `lakespace-iceberg-write`), types on write, streams storage, session transactions | #466, #467 |
| C | Policy and identity (`lakespace-policy`, user store, Ranger migration), the Python Engine Port and the MySQL proxy | #465, app cutover to the gateway |

## Milestones

| Milestone | State | Evidence on `main` | Open |
|---|---|---|---|
| C1 (S1–S5) | Exit gate met | Engine Port admin groups 2–4 merged (#296, #302, #306); [C1 exit report](C1_EXIT_REPORT.md) | The [native engine index](README.md) still shows S4 and the M0 table as "in review" (stale doc) |
| M0 compute foundation | Done | Workspace, pinned toolchain, cargo-deny and SBOM in CI (`.github/workflows/ci.yml` engine jobs); `lakespace-sql` parser, validator and planner; gateway sessions, query IDs and records (#436); cancellation (#433); query inspector (#438); Ballista distribution (`lakespace-sql` `tests/it/distributed.rs`) | No M0 exit record maps M0-001..007 to tests; M0-007 (plan inspector with stage and task metrics) has no dedicated acceptance test |
| M1 distributed Iceberg reads | Done except M1-007 | [M1 exit](M1_EXIT.md): ICE-001..007 pass | SF10 performance report (M1-007) |
| M2 distributed INSERT and transactions | Done | `lakespace-iceberg-write` intents, commit classification, `UNKNOWN_COMMIT` reconciliation, orphan cleanup; `lakespace-iceberg-write/tests/it/commit_gate.rs`, `intent_pg.rs`, `recovery_sweep.rs` | Metadata DB failover test (M2-006) runs only as the M6-005 PostgreSQL loss drill (#463) |
| M3 DML and DDL | Done (engine), SQL entry partial | [M3 exit](M3_EXIT.md); session INSERT (#434), MERGE binding (#458), staged VALUES (#462), DDL (#386, #401, #404, #426, #437) | Differential row-level conformance through SQL text; session `UPDATE ... FROM` / `DELETE ... USING` claims (NSQL-DML-005..007 pending); key enforcement (KEY-001..004) not built |
| M4 maintenance | Done | M4-001..010 merged (#367–#415); `SHOW TABLE HEALTH` and maintenance statements (#403, #408) | Registry still lists NSQL-MNT-001..006 as pending (B-W3): evidence not linked, see below |
| M5 streams, tasks, dynamic tables | Done for full and verified incremental refresh | Streams (#429), consuming INSERT (#439), tasks (#445), task graphs (#447), full refresh (#451, #453), incremental (#454); NSQL-DT-001..006 pass | `CHANGES` clause (NSQL-TT-006/007) is rejected by the validator (`query.changes`); stream-consuming DML inside a transaction (NSQL-TXN-011) is Lane B #467; M5-008 UI integration waits for W5 |
| M6 hardening and migration | Open | Pools and admission (#431), cancellation (#433), result reuse (#446), restart fencing and drain (#436), inspector (#438), metrics and audit (#397), recovery drills (#440, #443, #449, #455, #461, #463, #464) | See the M6 table below |

### M6 detail

| Item | Verified | Open |
|---|---|---|
| M6-001 private network, RLS/CLS, storage scoping | Identity assertions, planner filters and masks, vended table-scoped credentials | Final private deployment ([W5 R12](W5_CUTOVER_PLAN.md): production Compose, with the FE served by its own nginx image, owner scope 2026-12-05); UDF sandbox |
| M6-002 durable coordinator | Query records, instance fencing, interrupted writes never replayed (migration 0018) | Scheduler failover; external writer fencing |
| M6-003 pools, quotas, cancellation | Admission, queue timeout, memory and spill caps, statement timeout, cancel by Flight, `CANCEL QUERY`, session close, disconnect | Cancel while a statement waits in the pool queue or plans (`CANCEL QUERY` sees only kept or streaming statements); no load evidence |
| M6-004 observability | Prometheus on loopback, JSON audit, `SHOW QUERIES` | Trace export; operator dashboard |
| M6-005 HA/DR | Checkpoint, scratch restore, PG loss, warehouse loss, independent copy, stream cursors | Off-host retention; site loss; owner RPO/RTO |
| M6-006 benchmarks | TPC-H SF1 on the gateway in CI, 22 of 22 queries checked (W5 R14, [BASELINE.md](BASELINE.md#tpc-h-sf1-on-the-gateway-w5-r14)) | The coordinator's sign-off under the owner's delegation |
| M6-007 data migration and cutover | **Nothing on `main`** for table data (ADR-003 D4) | Export, load, verification, canary, rollback |
| M6-008 security and supply chain | cargo-deny, SBOM, operator guide | Signoff against the production topology |

## Waves

ADR-003 defines W2–W5. The registry also uses `A-W1`; no ID is still open
against W1, which this audit reads as the C1 and M0 foundation.

| Wave | Exit gate (ADR-003) | State | Evidence | Open |
|---|---|---|---|---|
| W1 | Foundation (C1, M0) | Met | Above | — |
| W2 | LakeSpace Engine Port implementation with identity assertions; first `SELECT` from Studio and Dataviz | Met for the gate as written | `backend/app/sql_frontend/engine/lakespace.py`, `gateway.py`, `assertion.py`; #364 end-to-end test | Proxy hop cost measurement (Lane C); prepared statements through the Python port (`lakespace.py` refuses bound parameters); 19 `B-W2` registry IDs |
| W3 | Policy engine, grants in PG, RLS/masking in the planner, audit, Ranger migration tool, user store, Flight SQL auth | Mostly built, not cut over | `lakespace-policy` (#374), policy equivalence (#381), Ranger migration (removed 2026-12-07), [user store](USER_STORE.md) (0065), [policy store](POLICY_STORE.md) (0066) ownership only | Roles, hierarchy and privileges in the PG policy store (D1.1); `member_role` translation waits on an owner decision; 17 `A-W3` and 13 `B-W3` registry IDs |
| W4 | Workload pools, monitoring, HA on one host | Built for the single gateway | M6-002/003/004 above | Cancel in queue/planning; scheduler failover; 11 `A-W4` IDs |
| W5 | User, policy and table migration, proxy on the gateway, StarRocks and Ranger removed | Not started as a cutover | User and policy tooling exist; the proxy client is Lane C | **Table migration tool (D4) is absent**; dedicated `lakespace_meta_engine` login; root `AGENTS.md` contract changes; signed benchmark |

## ADR-002 conformance coverage

Counted from `registry.tsv` on `main` (209 IDs):

| Phase | IDs | `pass` | `frontend` | `pending` |
|---|---|---|---|---|
| v1 | 175 | 113 (64.6%) | 29 | 33 |
| v1.x | 33 | 10 (30.3%) | 3 | 20 |
| P2 | 1 | 0 | 0 | 1 |
| **All** | **209** | **123 (58.9%)** | **32** | **54** |

Open IDs by closing lane and wave:

| Closes | Count | IDs |
|---|---|---|
| A-W3 | 17 | NAME-004; DDL-001, -002, -005, -007..014, -019, -020, -021; SHOW-001, -005 |
| A-W4 | 11 | TT-006, -007; DML-013; TXN-011; TASK-001, -003, -005..008; VAL-007 |
| A-W5 | 1 | NAME-003 |
| A-P2 | 1 | QRY-019 |
| B-W2 | 19 | DDL-015; TYPE-001, -003, -006, -009..011, -013, -014; DML-001..008, -010, -014 |
| B-W3 | 13 | STG-001..007; MNT-001..006 |
| B-W5 | 7 | STRM-001..006; TASK-004 |
| C-W2 | 17 | SHOW-004; GOV-001..006, -008, -009; POL-001..003, -007..010; ERR-004 |

The registry lags the code. These IDs are `frontend` or `pending` although a
merged gateway or writer test exercises the case; each needs its evidence
checked against the whole case and linked (the registry test requires the
ID to be named in the evidence file) before it can be `pass`:

- DDL (A-W3): table DDL, `UNDROP`, partition transforms, type promotion,
  `ADD COLUMN ... DEFAULT`, rename and views are served by the gateway
  (#386, #401, #404, #409, #426, #437) and tested in
  `lakespace-gateway/tests/it/binary.rs` (`ddl`, `schemas`).
- Discovery (SHOW-001, -005): #371 plus gateway listings.
- Tasks (TASK-001, -005, -006, -008): `task_lifecycle_uses_the_creators_role_and_gateway_runner`
  creates a suspended task, resumes it, runs `EXECUTE TASK`, stops at a
  failing statement and refuses a run after the creator's role is revoked.
- DML (DML-001, -003, -004): `insert_commits_one_snapshot_under_the_write_privileges`.
- Maintenance (MNT-001..006): `maintenance` in `binary.rs` and the M4 tests.

Genuinely unimplemented in SQL (`CHANGES`, TT-006/007 and VAL-007, has
since been served): `CREATE DATABASE` (NAME-003), stages and `COPY INTO`
(STG-001..007), connections and linked databases (DDL-020/021, DML-013
half), the C-W2 governance statements in the LakeSpace dialect, and several
write-side type checks (TYPE-003, -010, -011).

## Draft #460

#460 ("Validate combined dynamic refresh, query history and governed
MERGE") is a CI-only integration draft. Its head `a42442f3` has Git tree
`e0be4ba0`, the same tree as the squash of #458 on `main` (`abf2f5f1`).
Everything on `main` after #458 (#462, #463, #461, #464) is missing from
it, and `git diff origin/main pr/460` only removes lines. The draft is
conflicting with `main`.

**Recommendation: close #460.** It holds nothing that is not on `main`; its
CI evidence is already cited by #458.

## Prioritized gaps

Estimates are engineering days for one agent, including tests and review.

| P | Gap | Lane | Estimate | Why this priority |
|---|---|---|---|---|
| P0 | Table data migration StarRocks → Iceberg v3 (ADR-003 D4): type and table-model mapping that reports instead of converting, and a verifier of row counts and content checksums per table | A (verifier, offline), B (load path) | A: 3; B: 5 | W5 cannot start without it; nothing exists on `main` |
| P0 | Cancel a statement while it waits in the pool queue or plans (M6-003) | A | 2 | A statement is tracked for cancellation only once its rows exist (`flight.rs`, `session.track`). While it waits for a pool place or plans, `CANCEL QUERY` cannot reach it; only the caller dropping its request frees the place |
| P0 | Policy store roles, hierarchy and privileges in PG (D1.1) and the `lakespace_meta_engine` login | C | 8 | Governs every W5 read; only ownership exists |
| P0 | `member_role` translation in the Ranger migration | Owner decision, then C | 1 after the decision | The migration report cannot be empty without it |
| P1 | Link existing evidence for A-W3/A-W4 registry IDs (DDL, SHOW, TASK) | A | 2 | Truthful coverage; about 20 IDs |
| P1 | `CHANGES` clause on the change reader (TT-006/007, VAL-007) | A (SQL), B (ranges) | 4 | Last v1.x query form for M5 |
| P1 | Session `UPDATE ... FROM`, `DELETE ... USING`, conditional `MERGE` actions (DML-005..008, -010) | A (binding), B (writes) | 5 | v1 DML surface |
| P1 | Write-side type checks (TYPE-003, -010, -011) and type round trips (TYPE-001, -006, -009, -013, -014) | B | 4 | v1 types |
| P1 | Stages and `COPY INTO` (STG-001..007) | B | 8 | Ingestion for W5 workloads |
| P1 | Governance statements in the dialect (C-W2) | C | 6 | v1 GOV/POL |
| P2 | `CREATE DATABASE` control plane (NAME-003) | A | 3 | Provisioning; W5 |
| P2 | Scheduler failover, trace export, dashboard, off-host DR | A | 6 | M6 exit |
| P2 | Signed benchmark Tracks A–D, canary, rollback rehearsal (M6-006/007) | Owner + A | — | Needs an owner-approved window |
| P2 | Refresh the [native engine index](README.md) status tables | A | 0.5 | Stale "in review" rows |

## What Lane A takes next

1. The D4 verifier, offline: it reads a StarRocks export (table DDL and
   Parquet files) and a LakeSpace Iceberg v3 table, maps every column exactly or
   reports it, and compares row counts and an order-independent content
   checksum. It never runs StarRocks.
2. Cancellation while a statement is queued or planning (M6-003).
3. Registry evidence for A-W3 and A-W4 IDs whose gateway tests already exist.

Each is its own pull request against `main`.
