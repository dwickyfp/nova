# M1 exit record: distributed Iceberg reads (Lane B)

State on 2026-12-01, on `main`. This record maps the M1 items of the
[implementation handoff](source/IMPLEMENTATION_HANDOFF.md) (H3) and the M1
acceptance cases of the [master spec](source/NOVA_NATIVE_ENGINE_MASTER_SPEC.md) <!-- rebrand-r8: keep (file name of the verbatim source spec) -->
to their tests. A gate marked *ignored* needs a stack and runs in CI's
`engine-stack` job; *catalog stack* is the production-shaped
[`engine/catalog-stack/`](../../../engine/catalog-stack/README.md) (Polaris on
PostgreSQL, one principal per engine function, vended credentials).

## Handoff items

| Item | State | Evidence |
|---|---|---|
| M1-001 Polaris REST adapter, table resolution, auth | Done | `lakespace-iceberg` `catalog`; catalog stack acceptance (`acceptance.sh`, 22 checks); engine principals (#312) |
| M1-002 Snapshot pinning | Done | A binding pins one snapshot and metadata file; `lakespace-iceberg-write/tests/it/snapshot_pin.rs` (catalog stack): a bound scan keeps its rows while writers commit, including during a running scan; binding by snapshot id |
| M1-002 Active reader lease and fencing | Done (protocol) | `lakespace-iceberg-write` `pins` on the PostgreSQL engine store: pin admission and expiry admission serialize on one row per table; a lapsed heartbeat stays protective; reclaim fences the owner. `tests/reader_pins.rs` (catalog stack): admission rules, and SAFE-001 with 32 readers racing an expiry that removes snapshots through the catalog as the maintenance principal. The query lifecycle (pin at bind, release when terminal) is wired when the gateway runs queries; until then no maintenance expires snapshots (M4 is not built) |
| M1-003 Manifest, partition and file pruning; v2 deletes; multi-spec field mapping | Done | `lakespace-iceberg/tests/it/pruning.rs`; `g2_lite.rs` (v2 position and equality deletes, v3 deletion vectors, schema and spec evolution fixtures read by every snapshot); partitioned write and pruning gate (#321) |
| M1-004 `LakeSpaceDistributedIcebergScanExec` across executors | Done | `g2_lite.rs` (three executors, every range read exactly once) |
| M1-005 Codecs in client, scheduler and executor | Done | `lakespace-iceberg` `codec`; `plan_safety.rs` (checksums, tampered plans, files outside the profile) |
| M1-006 Version compatibility and credential resolution | Done | Pinned DataFusion/Ballista 56, iceberg-rust rev in `Cargo.lock`; Iceberg Java 1.12 read-back gate (`write_gate.rs`); vended credentials (`vended.rs`, #329) |
| M1-007 Read metrics and baseline | Partial | Scan metrics (bytes, rows, wall time) per partition; the SF10 TPC-H report is in progress. No StarRocks baseline is run (owner, 2026-11-30) |

## Acceptance cases

| Case | State | Test |
|---|---|---|
| ICE-001 v2 scan across executors | Pass | `g2_lite.rs` |
| ICE-002 Snapshot pinned while a concurrent append commits | Pass | `snapshot_pin.rs` |
| ICE-003 Position deletes | Pass | `g2_lite.rs` (Java oracle rows) |
| ICE-004 Equality deletes | Pass | `g2_lite.rs` (Java oracle rows) |
| ICE-005 Mixed partition specs and schema evolution | Pass | `g2_lite.rs` over the evolved fixture tables (renamed, widened, added with defaults, dropped columns; unpartitioned, then identity, then bucket specs; table `ice005_evolve`) |
| ICE-006 Unsupported table version | Pass | Planner table gate (`planner.rs`, spec §6.5); `plan_safety.rs` |
| ICE-007 Pruning returns correct rows with fewer bytes and files | Pass | `pruning.rs`, `write_partitioned.rs` |

## Open for M1 exit

- The SF10 performance report (M1-007), with its contention caveats.
