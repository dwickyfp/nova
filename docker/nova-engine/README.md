# Nova engine Compose profile (`nova-engine`)

Status: **pre-cutover.** This profile runs the Rust engine next to the
default stack. StarRocks and Ranger stay in the Compose file and stay the
default engine; nothing here changes what the app uses unless a deployment
sets `LAKESPACE_ENGINE=nova`. Switching the production default is the W5 cutover
decision ([ADR-003](../../docs/architecture/native-engine/ADR-003-access-protocol-platform.md)).
Which app paths serve the Nova engine is tracked in the
[Engine Port cutover audit](../../docs/architecture/production-refactor/ENGINE_PORT_CUTOVER_AUDIT.md).

## Services

All of them are in `docker/docker-compose-engine.yml` under the
`nova-engine` profile, on the `nova` network, with no host port.

| Service | Role |
|---|---|
| `nova-catalog-db` | PostgreSQL 17: the Polaris database and the engine database `nova_engine` |
| `nova-lake`, `nova-lake-init` | MinIO with STS: the lake bucket and Polaris's storage user |
| `nova-polaris-bootstrap`, `nova-polaris` | The Iceberg REST catalog (Polaris 1.9.1) |
| `nova-engine-bootstrap` | One-shot, idempotent ([`bootstrap.py`](bootstrap.py)): engine database logins and migrations, the lake catalog and one Polaris principal per engine function, runtime TLS, the gateway configuration |
| `nova-gateway` | The Flight SQL gateway (`docker/nova-gateway.Dockerfile`), TLS on port 32010 inside the network |

The service definitions follow the tested template in
[`engine/catalog-stack`](../../engine/catalog-stack/compose.yaml) and reuse
its `db-init.sh` and `minio-init.sh`.

## Secrets

Every secret comes from the deployment's environment. The bootstrap stops
when one is missing, and nothing prints a secret.

| Variable | For |
|---|---|
| `LAKESPACE_CATALOG_DB_ADMIN_PASSWORD`, `LAKESPACE_POLARIS_OWNER_PASSWORD`, `LAKESPACE_POLARIS_APP_PASSWORD` | The catalog database's admin, the Polaris schema owner and the Polaris server login |
| `LAKESPACE_ENGINE_DB_OWNER_PASSWORD`, `LAKESPACE_ENGINE_DB_APP_PASSWORD` | The engine database's migration owner and the gateway's login |
| `LAKESPACE_POLARIS_ROOT_SECRET`, `LAKESPACE_POLARIS_TOKEN_KEY` | The Polaris realm's root principal (bootstrap only) and token signing |
| `LAKESPACE_LAKE_ROOT_PASSWORD`, `LAKESPACE_POLARIS_S3_ACCESS_KEY`, `LAKESPACE_POLARIS_S3_SECRET_KEY` | MinIO's root login and Polaris's storage user |
| `LAKESPACE_ASSERTION_SIGNING_KEY`, `LAKESPACE_ASSERTION_KEY_ID` | The app's identity assertion key; the bootstrap gives the gateway its public half only |

Optional bootstrap settings, used by the production Compose
([deploy/production](../../deploy/production/README.md)):

| Variable | For |
|---|---|
| `LAKESPACE_STAGE_VENDOR_ACCESS_KEY`, `LAKESPACE_STAGE_VENDOR_SECRET_FILE` | The gateway's stage vendor (W5 R17): the storage user's access key ID goes into the gateway configuration, with `secret_key: {"file": ...}` naming the file. The gateway reads the secret when it starts |
| `LAKESPACE_APP_UID` | The user that owns the MySQL proxy's TLS key, so an unprivileged app can read it |
| `LAKESPACE_PROXY_TLS_NAMES` | Extra comma-separated names on the proxy's certificate, such as the public host name |

Engine principal secrets that Polaris issues are kept in the
`docker_nova_engine_state` volume (`principals.json`, mode 600).

## TLS

The bootstrap issues a CA and server certificates for the gateway
(`nova-gateway`) and the MySQL proxy (`nova-proxy`, `nova-backend`) into the
state volume (`tls/`), once per volume. The CA key is never written, so a new
volume means a new CA. Keys are mode 600; the gateway's belongs to its
unprivileged user. Nothing is committed.

## Users and roles

Until the Nova policy store serves roles and grants (ADR-003 D1, W3), the
gateway reads users and roles from an operator policy file:
`LAKESPACE_ENGINE_POLICY_FILE` names a JSON file with `users`, `roles` and an
optional `governance` script (for example the
[Ranger migration plan](../../docs/architecture/native-engine/RANGER_POLICY_MIGRATION.md)).
The default, [`policy.example.json`](policy.example.json), names no user, so
the gateway refuses every identity assertion.

## Run it

```sh
docker compose -f docker/docker-compose-engine.yml --profile nova-engine \
  up -d --build --wait nova-gateway
```

To point the app at it, a deployment sets `LAKESPACE_ENGINE=nova`,
`LAKESPACE_GATEWAY_LOCATION=grpc+tls://nova-gateway:32010` and
`LAKESPACE_GATEWAY_TLS_ROOT_CERTS` to the CA file from the state volume
(`/nova-engine/tls/ca.crt` when the volume is mounted read-only at
`/nova-engine`). The app refuses to start with an incomplete gateway
configuration.

CI's "Nova engine Compose profile" job starts the profile from fresh volumes,
reruns the bootstrap, and signs in to the gateway over this TLS by identity
assertion.

## Not in this profile

- Data migration from StarRocks to Iceberg v3 (D4) and the Ranger policy
  import: W5 tasks.
- The MySQL proxy on the gateway: it needs TLS and a password the user store
  can verify, which is separate work.
- Backups of the catalog database, the engine database and the lake: see the
  [recovery drill](../../engine/README.md#run-a-recovery-drill).
