# Distributed workers

Status: **opt-in, single host tested.** The gateway can send eligible reads to
a cluster of `lakespace-worker` processes (a Ballista 56 scheduler and
executors with LakeSpace's codecs). Without `distributed` in the gateway
configuration, every statement runs on the gateway, as on `main`.
Nothing here establishes cross-host high availability, autoscaling or a
production sign-off for W5 or R14.

## Parts

| Part | Where | Role |
|---|---|---|
| `lakespace-worker scheduler` | `engine/crates/lakespace-worker` | Plans distributed stages; loads table metadata as the planner principal |
| `lakespace-worker executor` | same binary | Runs stage tasks; reads data files as the executor principal |
| Cluster client | `lakespace_worker::ClusterClient` | The gateway's connection to the scheduler; connects on first use and again after a failure |
| Eligibility | `lakespace_sql::plan::cluster` | Decides per statement whether the cluster may run it |
| Configuration | gateway `distributed`, worker JSON files | See below |

Plans carry a storage profile name (`lake.<database>`), never a credential.
Each worker loads table-scoped vended credentials from Polaris as the
principal its own configuration names. A worker configuration refuses static
S3 keys, and its `Debug` output and parse errors never show the credential.

## What runs on the cluster

A query statement outside a transaction runs on the cluster only if, after
authorization, policy rewrites (row filters and masks are part of the plan)
and optimization, every part of its plan is one of these:

- relational operators: projection, filter, aggregate, window, sort, join,
  union, limit, distinct, values, subquery alias, repartition;
- DataFusion's own scalar, aggregate and window functions, and the LakeSpace
  functions the distributed codecs carry (`plan::distributed`);
- managed Iceberg table scans the gateway pins to the snapshot it authorized
  for the statement, read through a database listed in
  `distributed.databases`.

Everything else stays on the gateway: DML and DDL, statements in a
transaction, AI and ML functions, session functions that are not folded to
literals, subquery expressions left after optimization, extension nodes
(ASOF and the rest), stage, Postgres, information-schema and other non-Iceberg
inputs, and statements that read no table. The cluster client waits for the
first batch before handing rows on: if the scheduler cannot take the job
(down, restarting, refusing) or the first batch fails, the gateway runs the
statement itself and logs why; the pinned read has no side effect, so the rows are the
same. An error after rows start is the statement's error.

Auditing, query records, the access guard and the result cache stay on the
gateway; the result cache stores rows of a distributed read like any other.

## Configuration

Gateway (`GatewayConfig.distributed`):

```json
"distributed": {
  "scheduler": "lakespace-worker-scheduler:50050",
  "databases": ["lake"],
  "partitions": 16
}
```

`scheduler` must be `host:port`; every name in `databases` must be a
configured database; `partitions` is 1 to 1024 (default 16).

Worker (`lakespace-worker scheduler|executor --config <file>`): `port`,
`profiles` (one per `lake.<database>`: `uri`, `warehouse`, `credential`,
`lake_root`, non-secret `storage`), and for executors `scheduler`,
`grpc_port`, optional `executor_id` (default: a new id), `vcores` (default:
CPUs), `work_dir`, `memory_pool_bytes`. `external_host` defaults to the
process's `HOSTNAME`, a container's own name on a Compose network.

Compose: the `lakespace-cluster` profile in
[docker/lakespace-engine/README.md](../../../docker/lakespace-engine/README.md#distributed-reads-lakespace-cluster-opt-in).

## Adding executors

An executor registers with the scheduler when it starts; from then on its
free slots take tasks, including tasks of stages of a query already running.
Ballista's default distribution (bias) binds each task to the executor with
the most free slots, ties in a fixed order, so under light load a new
executor can stay idle until the others' slots are taken (the gateway test
runs three queries at once to show it takes tasks). Nothing
restarts (gateway acceptance); joining in the middle of a running query is
shown in-process (`ballista_scaling`). There is no autoscaler, drain or rebalancing (non-goals of this
delivery). Removing an executor while a query uses it is not tested.

## Measured effect

All runs on one laptop host (Apple silicon, 8 cores), release builds,
synthetic `orders` data, the isolated catalog stack. One host shares CPU,
memory and the object store between all workers, so these numbers do not
predict a multi-host cluster, and the speedup is not linear.

In-process cluster (`lakespace-iceberg-write` test `ballista_scaling`,
16 million rows in 32 files, 2 task slots per executor, median of runs):

| Runner | Wall time | Against one executor |
|---|---:|---:|
| Gateway-local DataFusion (8 cores) | 422 ms | — |
| 1 executor | 1020 ms | 1.00× |
| 2 executors | 667 ms | 1.53× |
| 4 executors | 572 ms | 1.78× |

Separate worker processes, client straight to the scheduler
(`lakespace-worker` test `cluster::executors_join_a_running_cluster`,
16 million rows in 64 files, 2 slots per executor, median of 3; executors
added one at a time to the running cluster):

| Runner | Median | Against one executor |
|---|---:|---:|
| Local DataFusion (8 cores) | 211 ms | — |
| 1 executor | 600 ms | 1.00× |
| 2 executors | 374 ms | 1.61× |
| 3 executors | 290 ms | 2.07× |
| 4 executors | 254 ms | 2.36× |

Gateway to worker processes (`binary::distributed::reads_run_on_a_cluster_of_worker_processes`,
8 million rows in 32 files, one scheduler and 2 then 3 executor processes
with 2 slots each, `partitions` 8, median of 3; every statement has its own
text so the result cache never answers it, and executor evidence shows the
cluster ran the distributed ones):

| Runner | Median | Runs |
|---|---:|---|
| Gateway only (no `distributed`) | 73 ms | 76, 72, 73 ms |
| Gateway → 2 executors | 86 ms | 86, 87, 84 ms |
| Gateway → 3 executors | 88 ms | 158, 88, 85 ms |

At this size the cluster is slower than the gateway alone: scheduling,
stage shuffles and Flight transfer cost more than the scan saves when all
processes share one host. The cluster is meant for scans larger than one
gateway process serves well and for spreading load across hosts; neither is
shown by these numbers. Raw output of both runs (each test prints one JSON line):
[evidence/distributed-workers-2026-12-11.jsonl](evidence/distributed-workers-2026-12-11.jsonl).

## Tests

| Test | What it proves |
|---|---|
| `lakespace-sql` `plan::cluster::tests` | Eligibility: standard operators go, an uncarried function, an unpinnable input, a transaction and a table-less query stay; a refusing cluster leaves the statement local |
| `lakespace-gateway` `config::tests::a_cluster_names_its_scheduler_and_configured_databases` | Configuration checks |
| `lakespace-worker` unit tests | Worker configuration: profiles, refused static keys, no credential in output |
| `lakespace-worker` `cluster::executors_join_a_running_cluster` (catalog stack) | Separate scheduler and executor processes; an executor added during a query takes tasks |
| `lakespace-gateway` `binary::distributed::reads_run_on_a_cluster_of_worker_processes` (catalog stack) | Flight SQL through the gateway to worker processes: rows, row filter and mask, executor evidence, a new executor used by later queries without restarts, fallback to the gateway with the scheduler stopped |
| `backend/tests/unit/test_lakespace_engine_bootstrap.py` | Bootstrap: executor principal, worker files, `distributed` only with a scheduler |

Run the catalog-stack tests with the stack from `engine/catalog-stack`:

```sh
cd engine
cargo build --release -p lakespace-worker
cargo test --release -p lakespace-gateway --test it -- --ignored --nocapture binary::distributed::
cargo test --release -p lakespace-worker --test it -- --ignored --nocapture
```

## Open

- Multi-host runs and TLS between gateway, scheduler and executors (gRPC and
  Flight inside the Compose network are plain; the network has no host port).
- Executor loss, drain and scale-down behaviour.
- Writes on the cluster (`INSERT ... SELECT`, MERGE) stay on the gateway.
