# LakeSpace engine Compose profile (`lakespace-engine`)

Status: **pre-cutover.** This profile runs the Rust engine next to the
default stack. StarRocks and Ranger stay in the Compose file and stay the
default engine; nothing here changes what the app uses unless a deployment
points it at the gateway. Switching the production default is the W5 cutover
decision ([ADR-003](../../docs/architecture/native-engine/ADR-003-access-protocol-platform.md)).
Which app paths serve the LakeSpace engine is tracked in the
[Engine Port cutover audit](../../docs/architecture/production-refactor/ENGINE_PORT_CUTOVER_AUDIT.md).

## Services

All of them are in `docker/docker-compose-engine.yml` under the
`lakespace-engine` profile, on the `lakespace` network, with no host port.

| Service | Role |
|---|---|
| `lakespace-catalog-db` | PostgreSQL 17: the Polaris database and the engine database `lakespace_engine` |
| `lakespace-lake`, `lakespace-lake-init` | The object store (RustFS) with STS: the lake bucket and Polaris's storage user |
| `lakespace-polaris-bootstrap`, `lakespace-polaris` | The Iceberg REST catalog (Polaris 1.9.1) |
| `lakespace-engine-bootstrap` | One-shot, idempotent ([`bootstrap.py`](bootstrap.py)): engine database logins and migrations, the lake catalog and one Polaris principal per engine function, runtime TLS, the gateway configuration |
| `lakespace-gateway` | The Flight SQL gateway (`docker/lakespace-gateway.Dockerfile`), TLS on port 32010 inside the network |

The service definitions follow the tested template in
[`engine/catalog-stack`](../../engine/catalog-stack/compose.yaml) and reuse
its `db-init.sh` and `object-store-init.sh`.

## Secrets

Every secret comes from the deployment's environment. The bootstrap stops
when one is missing, and nothing prints a secret.

| Variable | For |
|---|---|
| `LAKESPACE_CATALOG_DB_ADMIN_PASSWORD`, `LAKESPACE_POLARIS_OWNER_PASSWORD`, `LAKESPACE_POLARIS_APP_PASSWORD` | The catalog database's admin, the Polaris schema owner and the Polaris server login |
| `LAKESPACE_ENGINE_DB_OWNER_PASSWORD`, `LAKESPACE_ENGINE_DB_APP_PASSWORD` | The engine database's migration owner and the gateway's login |
| `LAKESPACE_POLARIS_ROOT_SECRET`, `LAKESPACE_POLARIS_TOKEN_KEY` | The Polaris realm's root principal (bootstrap only) and token signing |
| `LAKESPACE_LAKE_ROOT_PASSWORD`, `LAKESPACE_POLARIS_S3_ACCESS_KEY`, `LAKESPACE_POLARIS_S3_SECRET_KEY` | The object store's root login and Polaris's storage user |
| `LAKESPACE_ASSERTION_SIGNING_KEY`, `LAKESPACE_ASSERTION_KEY_ID` | The app's identity assertion key; the bootstrap gives the gateway its public half only |

Optional bootstrap settings, used by the production Compose
([deploy/production](../../deploy/production/README.md)):

| Variable | For |
|---|---|
| `LAKESPACE_STAGE_VENDOR_ACCESS_KEY`, `LAKESPACE_STAGE_VENDOR_SECRET_FILE` | The gateway's stage vendor (W5 R17): the storage user's access key ID goes into the gateway configuration, with `secret_key: {"file": ...}` naming the file. The gateway reads the secret when it starts |
| `LAKESPACE_APP_UID` | The user that owns the MySQL proxy's TLS key, so an unprivileged app can read it |
| `LAKESPACE_PROXY_TLS_NAMES` | Extra comma-separated names on the proxy's certificate, such as the public host name |
| `LAKESPACE_AI_*`, `LAKESPACE_ML_*`, `LAKESPACE_GATEWAY_POOL_*`, `LAKESPACE_GATEWAY_DRAIN_SECS` | The gateway's AI and ML function limits, its default pool and its drain time, written into the gateway configuration. Each must be a whole number. Unset, the gateway's built-in value is used. The names and the production values are in [deploy/production](../../deploy/production/README.md#settings-the-owner-fills-in) |

Engine principal secrets that Polaris issues are kept in the
`docker_lakespace_engine_state` volume (`principals.json`, mode 600).

## TLS

The bootstrap issues a CA and server certificates for the gateway
(`lakespace-gateway`) and the MySQL proxy (`lakespace-proxy`, `lakespace-backend`) into the
state volume (`tls/`), once per volume. The CA key is never written, so a new
volume means a new CA. Keys are mode 600; the gateway's belongs to its
unprivileged user. Nothing is committed.

## Users and roles

Until the LakeSpace policy store serves roles and grants (ADR-003 D1, W3), the
gateway reads users and roles from an operator policy file:
`LAKESPACE_ENGINE_POLICY_FILE` names a JSON file with `users`, `roles` and an
optional `governance` script.
The default, [`policy.example.json`](policy.example.json), names no user, so
the gateway refuses every identity assertion. With a policy file, the bootstrap adds the app's
service principals the file does not name: the syntax analysis service
`svc_syntax` with its role `syntax_analysis`, which holds no privilege
([STATEMENT_ANALYSIS.md](../../docs/architecture/native-engine/STATEMENT_ANALYSIS.md#the-syntax-analysis-service)),
the monitoring service `svc_monitoring` with its role `monitoring`, which
holds no privilege and may read only the gateway's `Metrics` action,
and the AI Search service `svc_ai_search` with its role `ai_search`, which may
create schemas in the engine database. An administrator grants `ai_search`
`SELECT` on each table an AI Search index reads. A `governance` script holds
the roles itself and must create and grant those roles.

With the policy store (`LAKESPACE_POLICY_STORE_DSN`, the production template),
the store alone grants: the policy file may name service principals and their
roles, and the bootstrap refuses a `governance` script, a role with grants or
privileges and a user with roles. The service roles are written as names only;
`ai_search`'s `USAGE` and `CREATE SCHEMA` on the engine database are granted in
the store ([POLICY_STORE.md](../../docs/architecture/native-engine/POLICY_STORE.md#the-only-source-of-grants-w5-r2)).

## Run it

```sh
docker compose -f docker/docker-compose-engine.yml --profile lakespace-engine \
  up -d --build --wait lakespace-gateway
```

To point the app at it, a deployment sets
`LAKESPACE_GATEWAY_LOCATION=grpc+tls://lakespace-gateway:32010` and
`LAKESPACE_GATEWAY_TLS_ROOT_CERTS` to the CA file from the state volume
(`/lakespace-engine/tls/ca.crt` when the volume is mounted read-only at
`/lakespace-engine`). The app refuses to start with an incomplete gateway
configuration.

CI's "LakeSpace engine Compose profile" job starts the profile from fresh volumes,
reruns the bootstrap, upgrades an engine database with the earlier names (see
below), and signs in to the gateway over this TLS by identity assertion.

## Engine database names

A new install creates the database `lakespace_engine`, with the schema
`lakespace_engine` and the logins `lakespace_engine_owner` (migrations) and
`lakespace_engine_app` (the gateway). `LAKESPACE_ENGINE_DB_NAME` names another
database; without it the bootstrap keeps the one the deployment already has.

A deployment created before the rename has a database, schema and logins
with the earlier prefix. The bootstrap keeps the database's name, because the
running gateway holds connections to it. It renames the two logins, then
renames the schema in one transaction as the schema owner and rewrites the
one stored function whose body names the schema. If the earlier name is still
in a function, view, row policy, default or constraint, it refuses and rolls
back the schema rename. Tables, the migration ledger, grants and passwords
stay as they were. Applied migrations keep their bytes: both bootstraps apply
them with the earlier names read as the current ones. The gateway of the
earlier release cannot use the renamed schema, so it fails until the new
gateway replaces it, which the Compose upgrade does right after the
bootstrap. A recovery checkpoint taken before the upgrade holds the earlier
names; take a new one after the upgrade.

## Polaris names

A new install's Polaris realm and lake catalog are both `lakespace`, and the
engine principals are `lakespace_planner`, `lakespace_writer` and
`lakespace_maintenance`. Polaris can rename neither a realm nor a catalog,
so a deployment keeps the ones it was created with:

- The realm is `LAKESPACE_POLARIS_REALM`, read by Polaris, its bootstrap and
  the engine bootstrap. A profile created before the setting sets it to
  `lakespace`.
- The lake catalog is `LAKESPACE_CATALOG_NAME` when set. Otherwise the
  bootstrap uses `lakespace` if it exists, then the earlier catalog name if that exists, and
  creates `lakespace` on a new install.

An earlier deployment's principals had the earlier product prefix. The bootstrap
creates the current principals, grants each the catalog roles its earlier
principal role held, in the lake catalog and in every internal database's
catalog, then removes the earlier principal and its role and drops its
credentials from the state volume. The earlier gateway loses catalog access
at that point, until the new gateway replaces it. New catalogs name the role
ARN `role/lakespace-lake`; an existing catalog keeps its storage
configuration.

CI's "LakeSpace engine Compose profile" job starts the profile with the
earlier realm and catalog, writes rows, gives the stack the earlier
release's engine database names and its principals (made by that release's
own bootstrap), upgrades it and reads the rows back through the new
principals.

## Not in this profile

- Data migration from StarRocks to Iceberg v3 (D4) and the Ranger policy
  import: W5 tasks.
- The MySQL proxy on the gateway: it needs TLS and a password the user store
  can verify, which is separate work.
- Backups of the catalog database, the engine database and the lake: see the
  [recovery drill](../../engine/README.md#run-a-recovery-drill).

## Offline certificate rotation

Before upgrading, stop all old application, proxy and engine processes. Keep the existing
Compose project name and all named volumes. Save a restricted backup of the engine state
volume and record which clients trust its CA. Review the resolved volume names with
`docker compose config --volumes` and the resolved volume definitions before starting services.

The bootstrap checks the certificate and key for each service and the DNS and IP names
that the service will use. An incompatible or incomplete TLS directory stops bootstrap.
To rotate the locally issued CA, keep all clients stopped and use a maintenance mount of
the same state volume. Move its entire `tls` directory to a private backup on protected
storage. Leave the rest of the volume in place, including the engine principal credentials.
Run the engine bootstrap as a one-shot with the new deployment configuration. It issues a
CA and service certificates in the empty TLS directory. Verify the new CA fingerprint
through your deployment's trusted channel and install the public CA in every client trust
store before starting the gateway, proxy and clients. Deployments using their own CA can
stage a complete replacement certificate and key set from that CA instead. To roll back,
stop the processes and restore the complete saved TLS set together with the matching
client trust configuration.

The bootstrap also updates the three S3 endpoint fields in the existing Polaris catalog
(`endpoint`, `endpointInternal`, and `stsEndpoint`). Each field moves from
`http://nova-lake:9000` to `http://lakespace-lake:9000` on an exact match. <!-- rebrand-r5b: keep, rebrand-r8d: keep, rebrand-r8: keep -->
It uses the catalog version read from Polaris. A version conflict stops the update so the
next bootstrap can read the new state.
The update preserves the bucket, allowed locations, storage role and custom endpoints.
