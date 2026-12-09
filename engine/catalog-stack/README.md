# Engine catalog stack

The production-shaped Iceberg catalog for the LakeSpace engine (roadmap M1):
Polaris 1.9.1 with PostgreSQL 17 persistence, the RustFS object store as the lake, and
credential vending, so engine processes never hold a long-lived storage key.
Lane C wires these services into the product Compose file in W2; until then
this directory is their tested template. The engine's test stack
(`engine/test-stack/`) stays the fast, in-memory stack for crate tests.

Its own Compose project (`nova-engine-catalog`). It never touches the LakeSpace
`docker` project or the test stack.

## Services

| Service | Role |
|---|---|
| `catalog-db` | PostgreSQL 17. `db-init.sh` creates the `polaris_schema` schema, the `polaris_owner` login that owns it and the `polaris_app` login with data privileges only. `bootstrap.sh` adds the engine's database (below) |
| `polaris-bootstrap` | One-shot `polaris-admin-tool bootstrap` as `polaris_owner`: creates the Polaris tables and the realm (`LAKESPACE_POLARIS_REALM`) with its root principal. Idempotent |
| `polaris` | The REST catalog, running as the image's non-root `polaris` user and logging in as `polaris_app`. Signs and verifies its own access tokens (one-hour lifetime) |
| `object-store`, `object-store-init` | RustFS (S3 with STS), pinned by version and digest. The init uses the `rc` client of the same image to create the lake bucket, Polaris's storage user (the only long-lived key for tables) and the gateway's stage vendor `lakespace_stage_vendor`, whose policy covers only `warehouse/_stages/` |

Ports bind to 127.0.0.1: Polaris 28201 (API) and 28202 (health),
the object store 29120 (S3; its console is off), PostgreSQL 28203 (for the engine's
database). Every
service has memory and CPU limits, rotated logs and a health check.

## Engine principals

`bootstrap.sh` creates the catalog named by `LAKESPACE_CATALOG_NAME` and one
Polaris principal per engine function, each with its own principal role and
catalog role. Each catalog gets its own location in the lake bucket,
`warehouse/` for the stack's own catalog and `<catalog>/` for any other,
because Polaris refuses catalogs whose locations overlap; run `bootstrap.sh`
once per catalog, for example once per migrated database (W5).

A new `.env` names the realm and the catalog `lakespace` and the bucket
`lakespace-lake`. A stack created before keeps its realm, catalog and bucket,
since Polaris renames neither a realm nor a catalog: `init-env.sh` adds the
earlier realm to an existing `.env` that lacks the setting. The engine
principals had another prefix before rebrand R7c; `bootstrap.sh` grants the current
ones every catalog role the earlier ones held, in every catalog, then
removes the earlier principals and their lines in `principals.env`.

| Principal | Catalog role | Privileges (catalog-wide) |
|---|---|---|
| `lakespace_planner` | `engine_plan` | read data; list and read properties of namespaces and tables |
| `lakespace_executor` | `engine_scan` | read data |
| `lakespace_writer` | `engine_write` | write data; create, drop and alter tables and namespaces; list and read |
| `lakespace_maintenance` | `engine_maintain` | write data; remove snapshots and refs; set snapshot refs and statistics; list and read |

Polaris bounds what each engine process can touch. Who may read or change
which object stays in the LakeSpace policy engine (ADR-003 D1); LakeSpace roles are not
copied into Polaris.

`lakespace_policy_admin` (catalog role `policy_admin`) is not an engine
principal: it stands for the catalog content administrator who writes and
attaches Polaris maintenance policies (`system.data-compaction`,
`system.metadata-compaction`, `system.snapshot-expiry`,
`system.orphan-file-removal`). Polaris 1.9 grants attaching a policy to a
namespace or table only per object (`NAMESPACE_ATTACH_POLICY`,
`TABLE_ATTACH_POLICY`, `POLICY_ATTACH`) or through `CATALOG_MANAGE_CONTENT`,
which this role holds. No engine principal can create or attach a policy;
`lakespace_maintenance` reads the policies that apply to a table, and LakeSpace resolves
them within its own safety floors (`lakespace-iceberg-write` `policy`, M4-002).

## Engine database

`bootstrap.sh` creates the `lakespace_engine` database and schema with two
logins: `lakespace_engine_owner` owns the schema and applies the engine's
migrations (`engine/crates/*/migrations/*.sql`, each once, in one
transaction, recorded in `lakespace_engine.schema_migrations`);
`lakespace_engine_app` is what engine processes use, with data privileges only.
No engine process creates or alters tables. Passwords come from `.env` and
reach `psql` on standard input, never in arguments.

The first table is `write_intents` (NOVA-TXN-002 §5): one row per write
transaction, updated by compare-and-swap on its `version`, so a coordinator
holding a stale copy cannot overwrite a newer state.

`mutation_gates` (NOVA-TXN-002 §3) is the per-table commit gate. A
coordinator takes the gate with a lease and an epoch, and records a dispatch
before it sends a commit to the catalog; the dispatch succeeds only while its
epoch holds a valid lease, so a coordinator that stalled and was taken over is
fenced before it sends anything (TX2-005). A known outcome resolves the
dispatch. An unresolved dispatch whose lease ran out freezes the table for
every other transaction until that transaction is recovered.

`request_idempotency` maps a write request's idempotency key to the one
transaction its first attempt began, so a retried request never begins a
second one. The recovery sweep (`Coordinator::recover_unfinished`) resumes
what dead coordinators left: it recovers idle COMMITTING and UNKNOWN
transactions under the commit gate, aborts idle OPEN ones (their coordinator
then fails its next compare-and-swap), and clears a gate's dispatch once its
transaction is DONE or ABORTED.

`snapshot_pins` and `snapshot_pin_gates` hold reader pins (Storage Safety
spec, reader acquisition). A query pins each snapshot it reads, renews the pin
while it runs and releases it at the end. Snapshot expiry first blocks new pins
on its candidates, then keeps every candidate that an active pin protects, and
after its catalog commit refuses pins on the removed snapshots for good. A pin
whose heartbeat lapsed still protects its snapshot until an operator reclaims
it after fencing its owner.

`table_health` keeps the history of table health collections
(`lakespace-iceberg-write` `health`, M4-001): one row per collection with its
snapshot, the recommended action and every measure as JSON. `lakespace_engine_app`
may insert and delete rows, not update them.

`maintenance_jobs` and `maintenance_pools` hold the durable maintenance
scheduler (`lakespace-iceberg-write` `scheduler`, M4-003). A job is pending, leased
to one worker, or finished; one open job exists per deduplication key, and a
table has at most one leased job. A pool caps how many of its jobs are leased
at once, and claims of a pool serialize on its row. Each lease advances the
job's fence: once a lease lapses, the next claim re-queues or fails the job
and the old worker can no longer heartbeat or finish it. `lakespace_engine_app` may
not delete jobs or pools.

`maintenance_runs` audits table maintenance: one row per snapshot expiry
(`lakespace-iceberg-write` `expire`), orphan sweep (`orphan`), compaction
(`compaction`), manifest rewrite (`manifests`), delete-file rewrite
(`deletes`), row TTL (`ttl`) or statistics refresh (`stats`), including dry runs and refusals. It is append-only for `lakespace_engine_app`. The orphan sweep
deletes only objects under the table's `data/` and `metadata/` that nothing
references: no snapshot, no metadata file in the log or held by a pin, and no
unfinished transaction. Each object must also be older than the grace period,
and every candidate is re-checked against the table just before deletion. A
failed metadata read or an unexpected delete volume aborts the sweep before it
deletes anything.

`engine_objects` is the engine's object catalog (`lakespace-gateway` `objects`):
one row per table or view, by database, schema and name, with its owner role,
comment, retention, creation and change times. A table points at its Iceberg
table by UUID; a view holds its definition and output columns, and
`engine_view_dependencies` records the objects it reads. Every change is a
compare-and-swap on `revision`. A name and an Iceberg table each belong to at
most one live object. DROP marks the row dropped (a dropped table keeps its
last metadata location) and refuses while live views read the object, unless
CASCADE drops those views in the same transaction; UNDROP clears the mark.
`engine_object_clock` holds one counter that every committed change to
`engine_objects` raises by one in its own transaction, so a cache of the
catalog (the policy store's name-to-object resolver) refreshes when it moves
and never sees the counter ahead of the rows. The application login may read
and bump it only. `ObjectCatalog::scan` pages through every object, live or
dropped, by object ID, and `missing` names the IDs that no longer have a row.
A schema made with `CREATE SCHEMA` has a row of kind `schema` named after
itself (owner, comment, retention); schemas made outside LakeSpace have none.
Schema rows have their own name space, so a schema and a table of the same
name do not collide. `drop_schema` drops a schema's tables and views, the
views elsewhere that read them, and its row in one transaction, keeping
each table's metadata location for `UNDROP TABLE`.
Its tests (`lakespace-gateway/tests/it/objects.rs`) run on a scratch schema,
including a view created concurrently with the drop of its source.

A migration that can be reversed ships its reverse script as
`migrations/down/<same name>.sql`, which `bootstrap.sh` never applies. To
reverse one, run that script as `lakespace_engine_owner` in one transaction and
delete the migration's `schema_migrations` row.

## Credential vending

The catalog is S3 with STS. When an engine process loads a table with the
`X-Iceberg-Access-Delegation: vended-credentials` header, Polaris calls STS
`AssumeRole` on the object store with a session policy limited to that table's location
and to the operations its principal may perform, and returns a short-lived
key. Each process, executors included, authenticates as its own principal
and loads its own credentials. Plans and tasks carry no credentials.

On the engine side this is a vended storage profile
(`StorageProfile::vended` in `lakespace-iceberg`): the process holds only its
principal's catalog credential, loads a table's storage credential the first
time it touches the table, and reuses it until five minutes before it
expires. `lakespace-iceberg-write/tests/it/vended.rs` is the gate against this stack.

Stage files are vended the same way by the gateway, not by Polaris
(Polaris vends per table). `object-store-init` creates `lakespace_stage_vendor` with
a secret from `.env` (`LAKESPACE_STAGE_VENDOR_SECRET_KEY`, generated by
`init-env.sh`). Its own policy allows objects and listing under the lake
root's `_stages/` folder only. For each statement that passed its `READ` or
`WRITE` check on a stage, the gateway calls STS `AssumeRole` as this user
with a session policy limited to that stage's folder and that access (READ:
get and list; WRITE: put, delete and list), so an issued key never reaches
another stage or reads with a `WRITE` check. The gateway reads the secret
from an environment variable or a file named in its configuration
(`stage_vendor.secret_key`), never from the configuration itself.
`lakespace-gateway/tests/it/binary.rs`
(`stage_files_use_credentials_issued_for_one_stage`) is the gate against
this stack. An `.env` written before stages gets the key on the next
`./init-env.sh`, then `docker compose up -d object-store-init`.

Lake objects are not KMS-encrypted, so the catalog sets `kmsUnavailable` and
Polaris adds no AWS KMS statements to session policies.

## Acceptance

`./acceptance.sh` (after `./bootstrap.sh`) checks, against real HTTP status
codes: the catalog survives a Polaris restart; each principal can do only its
function's operations; vended credentials are STS session keys distinct from
Polaris's key and expire within an hour; a writer's key writes only its
table's location; an executor's key reads its table, cannot write and cannot
read another table's files; engine principals cannot create or attach
maintenance policies, the policy administrator can, and the maintenance
principal reads the policies that apply to a table. It prints results only and writes
`acceptance.json` (gitignored, no secrets).

## Run

```sh
cd engine/catalog-stack
./init-env.sh                   # .env: generated secrets + settings (mode 600)
docker compose up -d --wait
./bootstrap.sh                  # catalog, principals; principals.env (mode 600)
./acceptance.sh                 # M1 checks; acceptance.json
docker compose down             # stop, keep the catalog and the lake
docker compose down -v          # by project name: also drop both volumes
```

`.env` and `principals.env` hold secrets: they are gitignored, and nothing
here prints them. The root principal's secret is used by `bootstrap.sh`
only.

A stack started before the object store moved from MinIO to RustFS keeps its
lake in the old `lake` volume, which RustFS does not read, while its catalog
database still points at `http://minio:9000`. It is test data: run
`docker compose down -v` once, then start the stack again. `./init-env.sh`
renames the old `MINIO_ROOT_*` settings in `.env` and keeps their values.
