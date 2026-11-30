# Engine catalog stack

The production-shaped Iceberg catalog for the Nova engine (roadmap M1):
Polaris 1.9.1 with PostgreSQL 17 persistence, MinIO as the lake, and
credential vending, so engine processes never hold a long-lived storage key.
Lane C wires these services into the product Compose file in W2; until then
this directory is their tested template. The engine's test stack
(`engine/test-stack/`) stays the fast, in-memory stack for crate tests.

Its own Compose project (`nova-engine-catalog`). It never touches the Nova
`docker` project or the test stack.

## Services

| Service | Role |
|---|---|
| `catalog-db` | PostgreSQL 17, private to the stack network. `db-init.sh` creates the `polaris_schema` schema, the `polaris_owner` login that owns it and the `polaris_app` login with data privileges only |
| `polaris-bootstrap` | One-shot `polaris-admin-tool bootstrap` as `polaris_owner`: creates the Polaris tables and the `nova` realm with its root principal. Idempotent |
| `polaris` | The REST catalog, running as the image's non-root `polaris` user and logging in as `polaris_app`. Signs and verifies its own access tokens (one-hour lifetime) |
| `minio`, `minio-init` | The lake bucket and Polaris's storage user, the only long-lived storage key in the stack |

Ports bind to 127.0.0.1: Polaris 28201 (API) and 28202 (health),
MinIO 29120 (S3) and 29121 (console). PostgreSQL is not published. Every
service has memory and CPU limits, rotated logs and a health check.

## Engine principals

`bootstrap.sh` creates the `nova` catalog and one Polaris principal per
engine function, each with its own principal role and catalog role:

| Principal | Catalog role | Privileges (catalog-wide) |
|---|---|---|
| `nova_planner` | `engine_plan` | read data; list and read properties of namespaces and tables |
| `nova_executor` | `engine_scan` | read data |
| `nova_writer` | `engine_write` | write data; create, drop and alter tables and namespaces; list and read |
| `nova_maintenance` | `engine_maintain` | write data; remove snapshots and refs; set snapshot refs and statistics; list and read |

Polaris bounds what each engine process can touch. Who may read or change
which object stays in the Nova policy engine (ADR-003 D1); Nova roles are not
copied into Polaris.

## Credential vending

The catalog is S3 with STS. When an engine process loads a table with the
`X-Iceberg-Access-Delegation: vended-credentials` header, Polaris calls STS
`AssumeRole` on MinIO with a session policy limited to that table's location
and to the operations its principal may perform, and returns a short-lived
key. Each process, executors included, authenticates as its own principal
and loads its own credentials. Plans and tasks carry no credentials.

On the engine side this is a vended storage profile
(`StorageProfile::vended` in `nova-iceberg`): the process holds only its
principal's catalog credential, loads a table's storage credential the first
time it touches the table, and reuses it until five minutes before it
expires. `nova-iceberg-write/tests/vended.rs` is the gate against this stack.

MinIO's STS rejects the AWS KMS statements Polaris adds to session policies,
so the catalog sets `kmsUnavailable`. Lake objects are not KMS-encrypted.

## Acceptance

`./acceptance.sh` (after `./bootstrap.sh`) checks, against real HTTP status
codes: the catalog survives a Polaris restart; each principal can do only its
function's operations; vended credentials are STS session keys distinct from
Polaris's key and expire within an hour; a writer's key writes only its
table's location; an executor's key reads its table, cannot write and cannot
read another table's files. It prints results only and writes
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
