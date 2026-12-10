#!/bin/sh
# Idempotent: creates the lake catalog with credential vending, one Polaris
# principal per engine function and their catalog roles. New principal
# credentials go to ./principals.env (mode 600); nothing secret is printed.
# Reads ./.env. The root principal is used here only, never by the engine.
set -eu
cd "$(dirname "$0")"
set -a; . ./.env; set +a
umask 077

# The engine's database: roles, schema and migrations. SQL goes to psql on
# stdin (never in arguments), so the passwords stay out of process lists.
# LAKESPACE_ENGINE_DB_NAME gives a branch its own copy of the database.
db="${LAKESPACE_ENGINE_DB_NAME:-lakespace_engine}"
case $db in *[!a-z0-9_]*|'') echo "LAKESPACE_ENGINE_DB_NAME must be a lowercase name" >&2; exit 1 ;; esac
psql_as() { docker compose exec -T catalog-db psql -q -v ON_ERROR_STOP=1 -U "$1" -d "$2"; }
psql_as catalog_admin polaris <<SQL
SELECT 'CREATE ROLE lakespace_engine_owner LOGIN'
  WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'lakespace_engine_owner') \gexec
SELECT 'CREATE ROLE lakespace_engine_app LOGIN'
  WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'lakespace_engine_app') \gexec
ALTER ROLE lakespace_engine_owner PASSWORD '$LAKESPACE_ENGINE_DB_OWNER_PASSWORD';
ALTER ROLE lakespace_engine_app PASSWORD '$LAKESPACE_ENGINE_DB_APP_PASSWORD';
SELECT 'CREATE DATABASE $db OWNER lakespace_engine_owner'
  WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = '$db') \gexec
REVOKE ALL ON DATABASE $db FROM PUBLIC;
GRANT CONNECT ON DATABASE $db TO lakespace_engine_owner, lakespace_engine_app;
SQL
psql_as lakespace_engine_owner "$db" <<'SQL'
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA IF NOT EXISTS lakespace_engine AUTHORIZATION lakespace_engine_owner;
GRANT USAGE ON SCHEMA lakespace_engine TO lakespace_engine_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA lakespace_engine
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO lakespace_engine_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA lakespace_engine
  GRANT USAGE, SELECT ON SEQUENCES TO lakespace_engine_app;
CREATE TABLE IF NOT EXISTS lakespace_engine.schema_migrations (
  name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());
REVOKE ALL ON lakespace_engine.schema_migrations FROM lakespace_engine_app;
-- Read-only: the gateway refuses a schema with migrations it does not know.
GRANT SELECT ON lakespace_engine.schema_migrations TO lakespace_engine_app;
-- Rebrand R2 renamed the crates: a migration recorded under its old crate
-- name is the same migration under the new one. Idempotent.
UPDATE lakespace_engine.schema_migrations
  SET name = 'lakespace-' || substr(name, length('nova-') + 1)  -- rebrand-r2: keep, rebrand-r8c: keep, rebrand-r8: keep
  WHERE name LIKE 'nova-%';  -- rebrand-r2: keep, rebrand-r8c: keep, rebrand-r8: keep
SQL
applied=0
for f in ../crates/*/migrations/*.sql; do
  name="$(basename "$(dirname "$(dirname "$f")")")/$(basename "$f")"
  done_already=$(echo "SELECT 1 FROM lakespace_engine.schema_migrations WHERE name = '$name'" \
    | docker compose exec -T catalog-db psql -tA -U lakespace_engine_owner -d "$db")
  [ -n "$done_already" ] && continue
  # Applied migrations keep the names they were written with (rebrand R7b).
  { echo "BEGIN;"; sed 's/nova_engine/lakespace_engine/g' "$f"  # rebrand-r7b: keep, rebrand-r8c: keep, rebrand-r8: keep
    echo "INSERT INTO lakespace_engine.schema_migrations (name) VALUES ('$name'); COMMIT;"; } \
    | psql_as lakespace_engine_owner "$db"
  applied=$((applied + 1))
done
echo "$db: $applied migration(s) applied"

exec python3 -I - <<'PY'
import json, os, time, urllib.error, urllib.parse, urllib.request

api = os.environ["LAKESPACE_CATALOG_POLARIS_URI"].removesuffix("/api/catalog")
cat = os.environ["LAKESPACE_CATALOG_NAME"]
bucket = os.environ["LAKE_BUCKET"]
# One location per catalog: Polaris refuses catalogs whose locations
# overlap. The stack's own catalog (`lakespace`, or the earlier name an
# existing stack keeps) is at warehouse/.
own = cat in ("lakespace", "nova")  # rebrand-r7c: keep, rebrand-r8c: keep, rebrand-r8: keep
warehouse = f"s3://{bucket}/warehouse" if own else f"s3://{bucket}/{cat}"
realm = os.environ["LAKESPACE_POLARIS_REALM"]

for _ in range(120):
    try:
        urllib.request.urlopen(api.replace("28201", "28202") + "/q/health/ready", timeout=2)
        break
    except Exception:
        time.sleep(2)
else:
    raise SystemExit("polaris did not become ready")

def call(method, path, body=None, token=None, form=None, ok=(200, 201, 204)):
    data, headers = None, {"Polaris-Realm": realm}
    if form is not None:
        data = urllib.parse.urlencode(form).encode()
        headers["Content-Type"] = "application/x-www-form-urlencoded"
    elif body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(api + path, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            raw = r.read()
            return r.status, (json.loads(raw) if raw else None)
    except urllib.error.HTTPError as e:
        if e.code in ok:
            return e.code, None
        # Never echo a body: it could carry credentials.
        raise SystemExit(f"{method} {path}: HTTP {e.code}")

_, tok = call("POST", "/api/catalog/v1/oauth/tokens", form={
    "grant_type": "client_credentials", "client_id": "root",
    "client_secret": os.environ["POLARIS_ROOT_SECRET"], "scope": "PRINCIPAL_ROLE:ALL"})
T = tok["access_token"]
M = "/api/management/v1"

status, _ = call("GET", f"{M}/catalogs/{cat}", token=T, ok=(404,))
if status == 404:
    call("POST", f"{M}/catalogs", token=T, body={"catalog": {
        "name": cat, "type": "INTERNAL",
        "properties": {"default-base-location": warehouse},
        "storageConfigInfo": {
            "storageType": "S3",
            "allowedLocations": [warehouse],
            # What engines use; Polaris itself reaches the object store on the network.
            "endpoint": os.environ["LAKESPACE_CATALOG_S3_ENDPOINT"],
            "endpointInternal": "http://object-store:9000",
            "stsEndpoint": "http://object-store:9000",
            "stsUnavailable": False,
            "pathStyleAccess": True,
            # The object store's AssumeRole narrows Polaris's own user by the
            # session policy Polaris sends; the role ARN is required by the API only.
            "roleArn": "arn:aws:iam::000000000000:role/lakespace-lake",
            # Lake objects are not KMS-encrypted, so session policies carry no
            # AWS KMS statements.
            "kmsUnavailable": True,
            "region": "us-east-1"}}})

# Engine functions (ADR-003 D1.4; M1 decision Q1): Polaris bounds what each
# engine process can touch; per-user and per-role checks stay in LakeSpace.
READ = ["TABLE_READ_DATA"]
LIST = ["NAMESPACE_LIST", "TABLE_LIST", "NAMESPACE_READ_PROPERTIES", "TABLE_READ_PROPERTIES"]
ROLES = {
    "lakespace_planner": ("engine_plan", READ + LIST),
    "lakespace_executor": ("engine_scan", READ),
    "lakespace_writer": ("engine_write", ["TABLE_WRITE_DATA", "TABLE_CREATE", "TABLE_DROP",
        "TABLE_MANAGE_STRUCTURE", "TABLE_WRITE_PROPERTIES", "NAMESPACE_CREATE",
        "NAMESPACE_DROP", "NAMESPACE_WRITE_PROPERTIES"] + LIST),
    "lakespace_maintenance": ("engine_maintain", ["TABLE_WRITE_DATA", "TABLE_REMOVE_SNAPSHOTS",
        "TABLE_SET_SNAPSHOT_REF", "TABLE_REMOVE_SNAPSHOT_REF", "TABLE_SET_STATISTICS",
        "TABLE_REMOVE_STATISTICS"] + LIST),
    # Not an engine function: the catalog content administrator who writes
    # and attaches maintenance policies (M4-002); no engine principal can.
    # Polaris 1.9 grants attaching to a table or namespace only per object
    # (TABLE_ATTACH_POLICY, POLICY_ATTACH), or with CATALOG_MANAGE_CONTENT.
    "lakespace_policy_admin": ("policy_admin", ["CATALOG_MANAGE_CONTENT"]),
}

saved = {}
if os.path.exists("principals.env"):
    for line in open("principals.env"):
        k, _, v = line.strip().partition("=")
        if k:
            saved[k] = v

for principal, (catalog_role, privileges) in ROLES.items():
    call("POST", f"{M}/catalogs/{cat}/catalog-roles", token=T,
         body={"catalogRole": {"name": catalog_role}}, ok=(409,))
    for p in privileges:
        call("PUT", f"{M}/catalogs/{cat}/catalog-roles/{catalog_role}/grants", token=T,
             body={"grant": {"type": "catalog", "privilege": p}})
    call("POST", f"{M}/principal-roles", token=T,
         body={"principalRole": {"name": principal}}, ok=(409,))
    call("PUT", f"{M}/principal-roles/{principal}/catalog-roles/{cat}", token=T,
         body={"catalogRole": {"name": catalog_role}})
    key = principal.upper()
    if f"{key}_CLIENT_SECRET" not in saved:
        status, body = call("POST", f"{M}/principals", token=T, ok=(409,),
                            body={"principal": {"name": principal}, "credentialRotationRequired": False})
        if status == 409:
            # Exists but its secret was lost: issue a new one.
            _, body = call("POST", f"{M}/principals/{principal}/rotate", token=T)
        creds = body["credentials"]
        saved[f"{key}_CLIENT_ID"] = creds["clientId"]
        saved[f"{key}_CLIENT_SECRET"] = creds["clientSecret"]
    call("PUT", f"{M}/principals/{principal}/principal-roles", token=T,
         body={"principalRole": {"name": principal}})

# Rebrand R7c: an earlier stack's principals hand every catalog role they
# hold, in any catalog, to the current ones, and are removed with their
# credentials. Idempotent.
_, listed = call("GET", f"{M}/catalogs", token=T)
catalogs = [c["name"] for c in (listed or {}).get("catalogs", [])]
for principal in ROLES:
    legacy = "nova_" + principal.removeprefix("lakespace_")  # rebrand-r7c: keep, rebrand-r8c: keep, rebrand-r8: keep
    status, _ = call("GET", f"{M}/principal-roles/{legacy}", token=T, ok=(404,))
    if status != 404:
        for name in catalogs:
            _, held = call("GET", f"{M}/principal-roles/{legacy}/catalog-roles/{name}",
                           token=T, ok=(404,))
            for role in (held or {}).get("roles", []):
                call("PUT", f"{M}/principal-roles/{principal}/catalog-roles/{name}",
                     token=T, body={"catalogRole": {"name": role["name"]}})
        call("DELETE", f"{M}/principal-roles/{legacy}", token=T, ok=(404,))
    status, _ = call("DELETE", f"{M}/principals/{legacy}", token=T, ok=(404,))
    if status != 404:
        print(f"polaris: moved {legacy} to {principal}")
    for suffix in ("_CLIENT_ID", "_CLIENT_SECRET"):
        saved.pop(legacy.upper() + suffix, None)

with open("principals.env.tmp", "w") as f:
    for k in sorted(saved):
        f.write(f"{k}={saved[k]}\n")
os.replace("principals.env.tmp", "principals.env")
print(f"polaris: catalog {cat} ready; {len(ROLES)} principals in principals.env")
PY
