"""One-shot, idempotent setup for the `lakespace-engine` Compose profile.

Runs in the backend image (Python, psycopg, cryptography) after the catalog
database and Polaris are up. It:

1. creates the engine database (`lakespace_engine`; one created before
   rebrand R7b keeps its name) with its owner and application logins,
   renames an earlier deployment's schema and logins, and applies the
   engine's schema migrations as the owner, as
   `engine/catalog-stack/bootstrap.sh` does for the catalog stack;
2. creates the Polaris lake catalog with credential vending and one principal
   per engine function, plus the catalog administrator the gateway makes
   internal databases with (`CREATE DATABASE`), keeping their secrets in the
   state volume;
3. issues a throwaway CA and TLS certificates for the gateway and the MySQL
   proxy, once per state volume (the CA key is deleted after signing);
4. writes the gateway configuration, with the policy store when the
   deployment gives one (`LAKESPACE_POLICY_STORE_DSN`).

Every secret comes from the environment or the state volume and is never
printed. The gateway's users and roles come from an operator policy file
(`LAKESPACE_ENGINE_POLICY`); without one the gateway knows no user and refuses
every identity assertion.
"""

from __future__ import annotations

import base64
import datetime
import glob
import ipaddress
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path
from typing import Any

STATE = Path(os.environ.get("LAKESPACE_ENGINE_STATE", "/lakespace-engine"))
GATEWAY_UID = 10010  # the lakespace-gateway image's user
#: The app's user, which reads the MySQL proxy's key; unset keeps it root's.
APP_UID = int(os.environ["LAKESPACE_APP_UID"]) if os.environ.get("LAKESPACE_APP_UID") else None
# Rebrand R1 renamed these engine settings to LAKESPACE_* without a fallback.
RENAMED = re.compile(r"NOVA_(?:ENGINE_|GATEWAY_|CATALOG_NAME\Z)")  # rebrand-r1: keep, rebrand-r8d: keep, rebrand-r8: keep


def env(name: str) -> str:
    value = os.environ.get(name, "")
    if not value:
        raise SystemExit(f"{name} is required")
    return value


def write_private(path: Path, data: bytes, *, owner: int | None = None) -> None:
    """Write ``path`` readable by its owner only, replacing it atomically."""
    temporary = path.with_name(path.name + ".tmp")
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "wb") as handle:
        handle.write(data)
    if owner is not None and os.geteuid() == 0:
        os.chown(temporary, owner, owner)
    os.replace(temporary, path)


# ── 1. the engine database ───────────────────────────────────────────

#: The engine's schema and its logins. Rebrand R7b renamed them from the
#: earlier prefix; the database keeps the name it was created with.
SCHEMA = "lakespace_engine"
OWNER = f"{SCHEMA}_owner"
APP = f"{SCHEMA}_app"
LEGACY = "nova_engine"  # rebrand-r7b: keep, rebrand-r8d: keep, rebrand-r8: keep
_LEGACY_NAME = re.compile(r"\bnova_engine(?=_owner\b|_app\b|\b)")  # rebrand-r7b: keep, rebrand-r8d: keep, rebrand-r8: keep
#: The same match in PostgreSQL's regular expressions.
_LEGACY_PATTERN = r"\mnova_engine(_owner|_app)?\M"  # rebrand-r7b: keep, rebrand-r8d: keep, rebrand-r8: keep
_DATABASE_NAME = re.compile(r"[a-z_][a-z0-9_]{0,62}")


def current_names(statement: str) -> str:
    """``statement`` with the schema and login names it was written with read
    as the current ones. Applied migrations keep their bytes."""
    return _LEGACY_NAME.sub(SCHEMA, statement)


def database_name(connection: Any) -> str:
    """``LAKESPACE_ENGINE_DB_NAME``, else the engine database this deployment
    already has: one created before rebrand R7b keeps its earlier name, a new
    one is ``lakespace_engine``. A database is never renamed: the running
    gateway holds connections to it."""
    named = os.environ.get("LAKESPACE_ENGINE_DB_NAME", "")
    if named:
        if not _DATABASE_NAME.fullmatch(named):
            raise SystemExit("LAKESPACE_ENGINE_DB_NAME must be a lowercase PostgreSQL name")
        return named
    existing = {row[0] for row in connection.execute(
        "SELECT datname FROM pg_database WHERE datname = ANY(%s)", ([SCHEMA, LEGACY],))}
    return LEGACY if LEGACY in existing and SCHEMA not in existing else SCHEMA


def rename_legacy_logins(connection: Any) -> list[str]:
    """Rename the engine logins of a deployment from before rebrand R7b.

    A rename keeps the role's grants, ownership and memberships; the caller
    sets the password again. Refuses when a login exists under both names."""
    from psycopg import sql

    renamed = []
    for role in (OWNER, APP):
        legacy = LEGACY + role.removeprefix(SCHEMA)
        existing = {row[0] for row in connection.execute(
            "SELECT rolname FROM pg_roles WHERE rolname = ANY(%s)", ([role, legacy],))}
        if legacy not in existing:
            continue
        if role in existing:
            raise SystemExit(f"both {legacy} and {role} exist; drop the one the "
                             "engine database does not use and run the bootstrap again")
        connection.execute(sql.SQL("ALTER ROLE {} RENAME TO {}").format(
            sql.Identifier(legacy), sql.Identifier(role)))
        renamed.append(role)
    return renamed


def rename_legacy_schema(connection: Any) -> bool:
    """Rename the schema of a deployment from before rebrand R7b, in one
    transaction as its owner.

    PostgreSQL keeps function bodies as text, so the functions that name the
    earlier schema are replaced with the current name. Refuses, and rolls
    back, when the earlier name is still in a function, view, policy,
    default or constraint afterwards."""
    from psycopg import sql

    existing = {row[0] for row in connection.execute(
        "SELECT nspname FROM pg_namespace WHERE nspname = ANY(%s)", ([SCHEMA, LEGACY],))}
    if LEGACY not in existing:
        return False
    if SCHEMA in existing:
        raise SystemExit(f"both schemas {LEGACY} and {SCHEMA} exist in the engine database")
    with connection.transaction():
        connection.execute(sql.SQL("ALTER SCHEMA {} RENAME TO {}").format(
            sql.Identifier(LEGACY), sql.Identifier(SCHEMA)))
        functions = connection.execute(
            "SELECT pg_get_functiondef(p.oid) FROM pg_proc p"
            " JOIN pg_namespace n ON n.oid = p.pronamespace"
            " WHERE n.nspname = %s AND p.prosrc ~ %s", (SCHEMA, _LEGACY_PATTERN)).fetchall()
        for (definition,) in functions:
            connection.execute(current_names(definition))
        remaining = connection.execute("""
            SELECT count(*) FROM (
              SELECT p.prosrc AS text FROM pg_proc p
                JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = %(schema)s
              UNION ALL SELECT definition FROM pg_views WHERE schemaname = %(schema)s
              UNION ALL SELECT concat_ws(' ', qual, with_check) FROM pg_policies
                WHERE schemaname = %(schema)s
              UNION ALL SELECT pg_get_expr(d.adbin, d.adrelid) FROM pg_attrdef d
                JOIN pg_class c ON c.oid = d.adrelid
                JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = %(schema)s
              UNION ALL SELECT pg_get_constraintdef(k.oid) FROM pg_constraint k
                JOIN pg_namespace n ON n.oid = k.connamespace WHERE n.nspname = %(schema)s
            ) stored WHERE text ~ %(pattern)s
        """, {"schema": SCHEMA, "pattern": _LEGACY_PATTERN}).fetchone()[0]
        if remaining:
            raise SystemExit(f"the engine schema still names {LEGACY} in {remaining} "
                             "stored definition(s); nothing was renamed")
    return True


def engine_database() -> str:
    """Create or upgrade the engine database and apply migrations; the app
    login's DSN."""
    import psycopg
    from psycopg import sql
    from psycopg.conninfo import make_conninfo

    host = os.environ.get("LAKESPACE_ENGINE_DB_HOST", "lakespace-catalog-db")
    admin = make_conninfo(host=host, dbname="polaris", user="catalog_admin",
                          password=env("CATALOG_DB_ADMIN_PASSWORD"))
    owner_pw = env("LAKESPACE_ENGINE_DB_OWNER_PASSWORD")
    app_pw = env("LAKESPACE_ENGINE_DB_APP_PASSWORD")
    with psycopg.connect(admin, autocommit=True) as connection:
        database = database_name(connection)
        renamed = rename_legacy_logins(connection)
        for role, password in ((OWNER, owner_pw), (APP, app_pw)):
            exists = connection.execute(
                "SELECT 1 FROM pg_roles WHERE rolname = %s", (role,)
            ).fetchone()
            if not exists:
                connection.execute(sql.SQL("CREATE ROLE {} LOGIN").format(sql.Identifier(role)))
            connection.execute(sql.SQL("ALTER ROLE {} PASSWORD {}").format(
                sql.Identifier(role), sql.Literal(password)))
        if not connection.execute(
            "SELECT 1 FROM pg_database WHERE datname = %s", (database,)
        ).fetchone():
            connection.execute(sql.SQL("CREATE DATABASE {} OWNER {}").format(
                sql.Identifier(database), sql.Identifier(OWNER)))
        connection.execute(sql.SQL("REVOKE ALL ON DATABASE {} FROM PUBLIC").format(
            sql.Identifier(database)))
        connection.execute(sql.SQL("GRANT CONNECT ON DATABASE {} TO {}, {}").format(
            sql.Identifier(database), sql.Identifier(OWNER), sql.Identifier(APP)))
    owner = make_conninfo(host=host, dbname=database, user=OWNER, password=owner_pw)
    with psycopg.connect(owner, autocommit=True) as connection:
        if renamed:
            print(f"{database}: renamed the logins to {', '.join(renamed)}")
        if rename_legacy_schema(connection):
            print(f"{database}: renamed the schema to {SCHEMA}")
        connection.execute("""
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
            GRANT SELECT ON lakespace_engine.schema_migrations TO lakespace_engine_app;
        """)
        # Rebrand R2 renamed the crates: a migration recorded under its old
        # crate name is the same migration under the new one. Idempotent.
        connection.execute(
            "UPDATE lakespace_engine.schema_migrations"
            " SET name = 'lakespace-' || substr(name, length('nova-') + 1)"  # rebrand-r2: keep, rebrand-r8d: keep, rebrand-r8: keep
            " WHERE name LIKE 'nova-%'"  # rebrand-r2: keep, rebrand-r8d: keep, rebrand-r8: keep
        )
        applied = 0
        for path in sorted(glob.glob("/engine/crates/*/migrations/*.sql")):
            name = f"{Path(path).parent.parent.name}/{Path(path).name}"
            if connection.execute(
                "SELECT 1 FROM lakespace_engine.schema_migrations WHERE name = %s", (name,)
            ).fetchone():
                continue
            with connection.transaction():
                connection.execute(current_names(Path(path).read_text()))
                connection.execute(
                    "INSERT INTO lakespace_engine.schema_migrations (name) VALUES (%s)", (name,)
                )
            applied += 1
    print(f"{database}: {applied} migration(s) applied")
    return make_conninfo(host=host, dbname=database, user=APP,
                         password=app_pw, sslmode="disable")


# ── 2. Polaris ───────────────────────────────────────────────────────

READ = ["TABLE_READ_DATA"]
LIST = ["NAMESPACE_LIST", "TABLE_LIST", "NAMESPACE_READ_PROPERTIES", "TABLE_READ_PROPERTIES"]
#: Engine functions (ADR-003 D1.4, M1 decision Q1), as in the catalog stack.
PRINCIPALS = {
    "lakespace_planner": ("engine_plan", READ + LIST),
    # Distributed executors (lakespace-worker): read the files of a pinned scan.
    "lakespace_executor": ("engine_scan", READ),
    "lakespace_writer": ("engine_write", [
        "TABLE_WRITE_DATA", "TABLE_CREATE", "TABLE_DROP", "TABLE_MANAGE_STRUCTURE",
        "TABLE_WRITE_PROPERTIES", "NAMESPACE_CREATE", "NAMESPACE_DROP",
        "NAMESPACE_WRITE_PROPERTIES", *LIST]),
    "lakespace_maintenance": ("engine_maintain", [
        "TABLE_WRITE_DATA", "TABLE_REMOVE_SNAPSHOTS", "TABLE_SET_SNAPSHOT_REF",
        "TABLE_REMOVE_SNAPSHOT_REF", "TABLE_SET_STATISTICS", "TABLE_REMOVE_STATISTICS",
        *LIST]),
}


#: Each engine principal's name before rebrand R7c. The bootstrap moves an
#: earlier deployment's grants to the current principals and removes these.
LEGACY_PRINCIPALS = {
    name: "nova_" + name.removeprefix("lakespace_")  # rebrand-r7c: keep, rebrand-r8d: keep, rebrand-r8: keep
    for name in PRINCIPALS
}
#: The Polaris catalog an earlier deployment was created with. A catalog
#: cannot be renamed; such a deployment keeps it (``catalog_name``).
LEGACY_CATALOG = "nova"  # rebrand-r7c: keep, rebrand-r8d: keep, rebrand-r8: keep
CATALOG = "lakespace"


def realm() -> str:
    """The Polaris realm: ``LAKESPACE_POLARIS_REALM``, as the Polaris server
    and its bootstrap have it. A deployment keeps the realm it was created
    with, since a realm cannot be renamed."""
    return os.environ.get("LAKESPACE_POLARIS_REALM", "") or "lakespace"


#: The principal the gateway creates internal databases' catalogs as: it holds
#: Polaris's `service_admin` role, and the gateway uses it for nothing else.
CATALOG_ADMIN = "lakespace_catalog_admin"


def storage_config(lake_endpoint: str) -> dict[str, Any]:
    """A lake catalog's `storageConfigInfo`, without its allowed locations."""
    return {"storageType": "S3", "endpoint": lake_endpoint, "endpointInternal": lake_endpoint,
            "stsEndpoint": lake_endpoint, "stsUnavailable": False, "pathStyleAccess": True,
            "roleArn": "arn:aws:iam::000000000000:role/lakespace-lake",
            "kmsUnavailable": True, "region": "us-east-1"}


OLD_LAKE_ENDPOINT = "http://nova-lake:9000"  # rebrand-r5b: keep, rebrand-r8d: keep, rebrand-r8: keep
LAKE_ENDPOINT = "http://lakespace-lake:9000"


def update_lake_endpoints(catalog: dict, put) -> None:
    storage = catalog.get("storageConfigInfo") or {}
    changes = {
        field: LAKE_ENDPOINT for field in ("endpoint", "endpointInternal", "stsEndpoint")
        if storage.get(field) == OLD_LAKE_ENDPOINT
    }
    if changes:
        put({"currentEntityVersion": catalog["entityVersion"],
             "storageConfigInfo": storage | changes})
        for field in changes:
            print(f"polaris: updated {field} from {OLD_LAKE_ENDPOINT} to {LAKE_ENDPOINT}")


def polaris(api: str, warehouse: str, lake_endpoint: str) -> tuple[str, dict[str, str]]:
    """The catalog and the engine principals: the catalog's name and
    ``client_id:client_secret`` by principal name."""

    def call(method: str, path: str, body: Any = None, token: str = "",
             form: dict | None = None, ok: tuple[int, ...] = (200, 201, 204)):
        data, headers = None, {"Polaris-Realm": realm()}
        if form is not None:
            data = urllib.parse.urlencode(form).encode()
            headers["Content-Type"] = "application/x-www-form-urlencoded"
        elif body is not None:
            data = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
        if token:
            headers["Authorization"] = f"Bearer {token}"
        request = urllib.request.Request(api + path, data=data, method=method, headers=headers)
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                raw = response.read()
                return response.status, (json.loads(raw) if raw else None)
        except urllib.error.HTTPError as error:
            if error.code in ok:
                return error.code, None
            raise SystemExit(f"{method} {path}: HTTP {error.code}") from None  # never a body

    _, token = call("POST", "/api/catalog/v1/oauth/tokens", form={
        "grant_type": "client_credentials", "client_id": "root",
        "client_secret": env("POLARIS_ROOT_SECRET"), "scope": "PRINCIPAL_ROLE:ALL"})
    bearer = token["access_token"]
    management = "/api/management/v1"
    catalog = catalog_name(
        lambda name: call("GET", f"{management}/catalogs/{name}", token=bearer, ok=(404,))[0])
    catalog_path = f"{management}/catalogs/{catalog}"
    status, existing = call("GET", catalog_path, token=bearer, ok=(404,))
    if status == 404:
        call("POST", f"{management}/catalogs", token=bearer, body={"catalog": {
            "name": catalog, "type": "INTERNAL",
            "properties": {"default-base-location": warehouse},
            "storageConfigInfo": {**storage_config(lake_endpoint),
                                  "allowedLocations": [warehouse]}}})

    else:
        update_lake_endpoints(existing, lambda body: call("PUT", catalog_path, body, token=bearer))

    saved_path = STATE / "principals.json"
    saved: dict[str, str] = json.loads(saved_path.read_text()) if saved_path.exists() else {}

    def credentials(principal: str) -> None:
        if principal in saved:
            return
        status, body = call("POST", f"{management}/principals", token=bearer, ok=(409,),
                            body={"principal": {"name": principal},
                                  "credentialRotationRequired": False})
        if status == 409:  # exists, but its secret was lost: issue a new one
            _, body = call("POST", f"{management}/principals/{principal}/rotate",
                           token=bearer)
        issued = body["credentials"]
        saved[principal] = f"{issued['clientId']}:{issued['clientSecret']}"
        write_private(saved_path, json.dumps(saved).encode())

    for principal, (catalog_role, privileges) in PRINCIPALS.items():
        call("POST", f"{management}/catalogs/{catalog}/catalog-roles", token=bearer,
             body={"catalogRole": {"name": catalog_role}}, ok=(409,))
        for privilege in privileges:
            call("PUT", f"{management}/catalogs/{catalog}/catalog-roles/{catalog_role}/grants",
                 token=bearer, body={"grant": {"type": "catalog", "privilege": privilege}})
        call("POST", f"{management}/principal-roles", token=bearer,
             body={"principalRole": {"name": principal}}, ok=(409,))
        call("PUT", f"{management}/principal-roles/{principal}/catalog-roles/{catalog}",
             token=bearer, body={"catalogRole": {"name": catalog_role}})
        credentials(principal)
        call("PUT", f"{management}/principals/{principal}/principal-roles", token=bearer,
             body={"principalRole": {"name": principal}})
    replace_legacy_principals(call, bearer, saved, lambda: write_private(
        saved_path, json.dumps(saved).encode()))
    # Internal databases: each is a catalog of its own, made by the gateway.
    credentials(CATALOG_ADMIN)
    call("PUT", f"{management}/principals/{CATALOG_ADMIN}/principal-roles", token=bearer,
         body={"principalRole": {"name": "service_admin"}})
    print(f"polaris: catalog {catalog} ready with {len(PRINCIPALS)} engine principals")
    return catalog, saved


def catalog_name(status: Any) -> str:
    """``LAKESPACE_CATALOG_NAME``, else the lake catalog this deployment
    already has: one created before rebrand R7c keeps its earlier name, a new
    one is ``lakespace``. ``status(name)`` is the HTTP status of its GET."""
    named = os.environ.get("LAKESPACE_CATALOG_NAME", "")
    if named:
        return named
    if status(CATALOG) != 404:
        return CATALOG
    return LEGACY_CATALOG if status(LEGACY_CATALOG) != 404 else CATALOG


def replace_legacy_principals(call: Any, bearer: str, saved: dict[str, str],
                              save: Any) -> None:
    """Move an earlier deployment's engine principals to the current ones.

    Every catalog role an earlier principal role holds, in the lake catalog
    and in each internal database's catalog, is granted to the current
    principal role; then the earlier principal and its role are removed and
    their credentials dropped. The gateway of the earlier release loses its
    catalog access here, until the new gateway replaces it. Idempotent."""
    management = "/api/management/v1"
    _, listed = call("GET", f"{management}/catalogs", token=bearer)
    catalogs = [entry["name"] for entry in (listed or {}).get("catalogs", [])]
    for principal, legacy in LEGACY_PRINCIPALS.items():
        status, _ = call("GET", f"{management}/principal-roles/{legacy}", token=bearer,
                         ok=(404,))
        if status != 404:
            for name in catalogs:
                _, held = call("GET", f"{management}/principal-roles/{legacy}/catalog-roles/"
                               f"{name}", token=bearer, ok=(404,))
                for role in (held or {}).get("roles", []):
                    call("PUT", f"{management}/principal-roles/{principal}/catalog-roles/"
                         f"{name}", token=bearer, body={"catalogRole": {"name": role["name"]}})
            call("DELETE", f"{management}/principal-roles/{legacy}", token=bearer, ok=(404,))
        status, _ = call("DELETE", f"{management}/principals/{legacy}", token=bearer, ok=(404,))
        if status != 404:
            print(f"polaris: moved {legacy} to {principal}")
        if saved.pop(legacy, None) is not None:
            save()


# ── 3. TLS ───────────────────────────────────────────────────────────


def certificates(names: dict[str, list[str]]) -> None:
    """A CA and one server certificate per service, issued once per volume."""
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

    def subject_name(host: str) -> x509.GeneralName:
        try:
            return x509.IPAddress(ipaddress.ip_address(host))
        except ValueError:
            return x509.DNSName(host)

    tls = STATE / "tls"
    tls.mkdir(mode=0o755, exist_ok=True)
    if any(tls.iterdir()):
        try:
            ca = x509.load_pem_x509_certificate((tls / "ca.crt").read_bytes())
            for service, hosts in names.items():
                cert = x509.load_pem_x509_certificate((tls / f"{service}.crt").read_bytes())
                cert.verify_directly_issued_by(ca)
                key = serialization.load_pem_private_key(
                    (tls / f"{service}.key").read_bytes(), None)
                if cert.public_key() != key.public_key():
                    raise ValueError("Certificate key mismatch")
                san = cert.extensions.get_extension_for_class(x509.SubjectAlternativeName).value
                if not all(subject_name(host) in san for host in hosts):
                    raise ValueError("Missing service name")
        except Exception as exc:
            raise SystemExit(
                "Existing engine TLS cannot serve the configured names. Follow "
                "Offline certificate rotation in docker/lakespace-engine/README.md."
            ) from exc
        return
    now = datetime.datetime.now(datetime.UTC)
    ca_key = ec.generate_private_key(ec.SECP256R1())
    ca_name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "LakeSpace engine local CA")])
    ca = (x509.CertificateBuilder().subject_name(ca_name).issuer_name(ca_name)
          .public_key(ca_key.public_key()).serial_number(x509.random_serial_number())
          .not_valid_before(now - datetime.timedelta(minutes=5))
          .not_valid_after(now + datetime.timedelta(days=825))
          .add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True)
          .add_extension(x509.KeyUsage(False, False, False, False, False, True, True, False,
                                       False), critical=True)
          .sign(ca_key, hashes.SHA256()))
    for service, hosts in names.items():
        key = ec.generate_private_key(ec.SECP256R1())
        alternatives = [subject_name(host) for host in hosts]
        certificate = (
            x509.CertificateBuilder()
            .subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, hosts[0])]))
            .issuer_name(ca_name).public_key(key.public_key())
            .serial_number(x509.random_serial_number())
            .not_valid_before(now - datetime.timedelta(minutes=5))
            .not_valid_after(now + datetime.timedelta(days=397))
            .add_extension(x509.SubjectAlternativeName(alternatives), critical=False)
            .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
            .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]),
                           critical=False)
            .sign(ca_key, hashes.SHA256()))
        write_private(tls / f"{service}.key", key.private_bytes(
            serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption()),
            owner=GATEWAY_UID if service == "gateway" else APP_UID)
        (tls / f"{service}.crt").write_bytes(certificate.public_bytes(serialization.Encoding.PEM))
    # The CA key is never written: a new volume issues a new CA.
    (tls / "ca.crt").write_bytes(ca.public_bytes(serialization.Encoding.PEM))
    print(f"tls: certificates issued for {', '.join(names)}")


# ── 4. the gateway configuration ─────────────────────────────────────


def assertion_keys() -> dict[str, str]:
    """The app's assertion public key by ``kid``, derived from its private key."""
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

    raw = base64.b64decode(env("LAKESPACE_ASSERTION_SIGNING_KEY"), validate=True)
    public = Ed25519PrivateKey.from_private_bytes(raw).public_key().public_bytes(
        Encoding.Raw, PublicFormat.Raw)
    return {env("LAKESPACE_ASSERTION_KEY_ID"): base64.b64encode(public).decode()}


#: The syntax analysis service (W5 R11) and its role, which holds no
#: privilege: the gateway lets it ask only for analysis that reads no catalog
#: and no data. The app's settings name the same principal and role.
SYNTAX_PRINCIPAL = "svc_syntax"
SYNTAX_ROLE = "syntax_analysis"
#: The monitoring service and its role, which holds no privilege: the gateway
#: lets it read its metrics and nothing else. The app's settings name the same
#: principal and role.
MONITORING_PRINCIPAL = "svc_monitoring"
MONITORING_ROLE = "monitoring"
#: The AI Search service (W5 R1) and its role, which may create schemas in the
#: engine database: it owns the AI Search projection schema and its tables.
#: Reading an index's source needs a SELECT grant on that source, which an
#: administrator gives. The app's settings name the same principal and role.
AI_SEARCH_PRINCIPAL = "svc_ai_search"
AI_SEARCH_ROLE = "ai_search"


def services(database: str) -> list[tuple[dict[str, Any], dict[str, Any]]]:
    """The app's service principals with their roles, as the policy file names them."""
    return [
        ({"name": SYNTAX_PRINCIPAL, "kind": "service", "purposes": ["syntax_analysis"]},
         {"name": SYNTAX_ROLE, "grants": []}),
        ({"name": MONITORING_PRINCIPAL, "kind": "service", "purposes": ["monitoring"]},
         {"name": MONITORING_ROLE, "grants": []}),
        ({"name": AI_SEARCH_PRINCIPAL, "kind": "service", "purposes": ["ai_search"]},
         {"name": AI_SEARCH_ROLE, "grants": [],
          "privileges": [{"privilege": "create", "on": database}]}),
    ]


def policy() -> dict[str, Any]:
    """Users and roles from the operator's policy file; none without one.

    With a policy file, each of the app's service principals (the syntax
    analysis, monitoring and AI Search services) is added when the file does not name
    it, with its role. A governance script holds roles itself and must create
    and grant those roles.

    With the policy store (``LAKESPACE_POLICY_STORE_DSN``), the store alone
    grants (W5 R2): the file keeps identities, the service principals and
    the names of their roles, and their roles' privileges are granted in the
    store. A governance script, a role's grants or privileges and a user's
    roles are refused here, as the gateway refuses them.
    """
    path = os.environ.get("LAKESPACE_ENGINE_POLICY", "")
    if not path or not Path(path).is_file():
        print("gateway: no policy file; every identity assertion is refused")
        return {"users": [], "roles": []}
    loaded = json.loads(Path(path).read_text())
    allowed = {"users", "roles", "governance"}
    if not isinstance(loaded, dict) or set(loaded) - allowed:
        raise SystemExit(f"LAKESPACE_ENGINE_POLICY may hold only {sorted(allowed)}")
    users = loaded.setdefault("users", [])
    governed = "governance" in loaded
    stored = bool(os.environ.get("LAKESPACE_POLICY_STORE_DSN", "").strip())
    if stored:
        store_only(loaded)
    database = os.environ.get("LAKESPACE_ENGINE_DATABASE", "lake")
    for user, role in services(database):
        if any(existing.get("name") == user["name"] for existing in users):
            continue
        users.append({**user, "roles": [] if governed else [role["name"]]})
        roles = loaded.setdefault("roles", []) if not governed else None
        if roles is not None and not any(r.get("name") == role["name"] for r in roles):
            roles.append({"name": role["name"], "grants": []} if stored else role)
    return loaded


def store_only(loaded: dict[str, Any]) -> None:
    """Refuses what the policy store grants: a governance script, a role's
    grants or privileges, and a user's roles. Names only, never values."""
    if "governance" in loaded:
        raise SystemExit("LAKESPACE_ENGINE_POLICY: with the policy store, roles, privileges "
                         "and policies are granted in the store, not in a governance script")
    for role in loaded.get("roles", []):
        if role.get("grants") or role.get("privileges"):
            raise SystemExit(f"LAKESPACE_ENGINE_POLICY: role {role.get('name')} has grants or "
                             "privileges; with the policy store they are granted in the store")
    for user in loaded["users"]:
        if user.get("kind", "user") == "user" and user.get("roles"):
            raise SystemExit(f"LAKESPACE_ENGINE_POLICY: user {user.get('name')}'s roles are "
                             "granted in the policy store")


def stage_vendor(lake_endpoint: str) -> dict[str, Any]:
    """The storage user that issues stage credentials, when the deployment has one.

    Only its access key ID is written here. The gateway reads the secret key
    from ``LAKESPACE_STAGE_VENDOR_SECRET_FILE`` when it starts.
    """
    access_key = os.environ.get("LAKESPACE_STAGE_VENDOR_ACCESS_KEY", "")
    if not access_key:
        return {}
    return {"stage_vendor": {
        "sts_endpoint": lake_endpoint,
        "access_key_id": access_key,
        "secret_key": {"file": env("LAKESPACE_STAGE_VENDOR_SECRET_FILE")},
    }}


#: The metadata login the gateway reads the policy store as (migration 0080).
POLICY_STORE_LOGIN = "lakespace_meta_engine"


def policy_store() -> dict[str, Any]:
    """The policy store section, when the deployment gives the store's DSN.

    ``LAKESPACE_POLICY_STORE_DSN`` holds libpq ``key=value`` settings for the
    ``lakespace_meta_engine`` login with verified TLS; ``LAKESPACE_METADATA_EPOCH``
    is the epoch the app serves, which the store must carry. Without the DSN
    the gateway reads no store (the development stack). Errors name the
    setting, never its value.
    """
    dsn = os.environ.get("LAKESPACE_POLICY_STORE_DSN", "").strip()
    if not dsn:
        return {}
    settings = dict(item.partition("=")[::2] for item in dsn.split())
    if settings.get("user") != POLICY_STORE_LOGIN or settings.get("sslmode") != "verify-full" \
            or not settings.get("sslrootcert"):
        raise SystemExit(
            f"LAKESPACE_POLICY_STORE_DSN must name the {POLICY_STORE_LOGIN} login with "
            "sslmode=verify-full and sslrootcert"
        )
    try:
        epoch = str(uuid.UUID(env("LAKESPACE_METADATA_EPOCH")))
    except ValueError:
        raise SystemExit(
            "LAKESPACE_METADATA_EPOCH must be the deployment's epoch (a UUID)"
        ) from None
    return {"policy_store": {"db": dsn, "epoch": epoch}}


def host_names(variable: str) -> list[str]:
    """Extra certificate names from a comma-separated setting."""
    return [name.strip() for name in os.environ.get(variable, "").split(",") if name.strip()]


def count(name: str, default: int) -> int:
    """A whole-number setting, or ``default`` when it is not set. Anything
    else stops the bootstrap naming the setting; the gateway checks the
    range when it starts."""
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    if not raw.isdigit():
        raise SystemExit(f"{name} must be a whole number")
    return int(raw)


#: The settings of one statement's AI function limits, with the gateway's defaults.
AI_LIMITS = {"batch_rows": ("LAKESPACE_AI_BATCH_ROWS", 16),
             "concurrency": ("LAKESPACE_AI_CONCURRENCY", 4),
             "timeout_secs": ("LAKESPACE_AI_TIMEOUT_SECS", 60),
             "max_rows": ("LAKESPACE_AI_MAX_ROWS", 10_000),
             "max_tokens": ("LAKESPACE_AI_MAX_TOKENS", 1_000_000)}
#: The same for FORECAST and PREDICT.
ML_LIMITS = {"batch_rows": ("LAKESPACE_ML_BATCH_ROWS", 1000),
             "concurrency": ("LAKESPACE_ML_CONCURRENCY", 4),
             "timeout_secs": ("LAKESPACE_ML_TIMEOUT_SECS", 120),
             "max_rows": ("LAKESPACE_ML_MAX_ROWS", 1_000_000)}
#: The gateway's `default` workload pool, with its built-in values.
POOL = {"max_concurrent": ("LAKESPACE_GATEWAY_POOL_MAX_CONCURRENT", 16),
        "queue_len": ("LAKESPACE_GATEWAY_POOL_QUEUE_LEN", 64),
        "queue_timeout_ms": ("LAKESPACE_GATEWAY_POOL_QUEUE_TIMEOUT_MS", 30_000),
        "memory_bytes": ("LAKESPACE_GATEWAY_POOL_MEMORY_BYTES", 2 << 30),
        "spill_bytes": ("LAKESPACE_GATEWAY_POOL_SPILL_BYTES", 16 << 30),
        "statement_timeout_ms": ("LAKESPACE_GATEWAY_POOL_STATEMENT_TIMEOUT_MS", 0)}


def limits(settings: dict[str, tuple[str, int]]) -> dict[str, int]:
    return {key: count(name, default) for key, (name, default) in settings.items()}


def gateway_config(principals: dict[str, str], engine_db: str, catalog: str) -> dict[str, Any]:
    lake_endpoint = os.environ.get("LAKESPACE_LAKE_ENDPOINT", LAKE_ENDPOINT)
    ai_endpoint = os.environ.get("LAKESPACE_AI_ENDPOINT")
    # The app's internal API answers AI functions, FORECAST and PREDICT with
    # the same token; each has its own per-statement limits.
    ai: dict[str, Any] = {}
    if ai_endpoint:
        app_api = {"endpoint": ai_endpoint, "token": {"file": env("LAKESPACE_AI_TOKEN_FILE")}}
        ai = {"ai_functions": {**app_api, **limits(AI_LIMITS)},
              "ml_functions": {**app_api, **limits(ML_LIMITS)}}
    return {
        **ai,
        # Every user is in this pool; its memory and spill files must fit the
        # container (spill files go to the gateway's /tmp).
        "pools": [{"name": "default", **limits(POOL)}],
        "drain_secs": count("LAKESPACE_GATEWAY_DRAIN_SECS", 30),
        "listen": "0.0.0.0:32010",
        "tls": {"cert": str(STATE / "tls/gateway.crt"), "key": str(STATE / "tls/gateway.key")},
        "metrics_listen": "127.0.0.1:32011",
        "session_ttl_secs": 3600,
        "databases": [{
            "name": os.environ.get("LAKESPACE_ENGINE_DATABASE", "lake"),
            "iceberg": {
                "uri": os.environ.get("LAKESPACE_POLARIS_URI", "http://lakespace-polaris:8181/api/catalog"),
                "warehouse": catalog,
                "credential": principals["lakespace_planner"],
                "lake_root": f"s3://{env('LAKE_BUCKET')}/warehouse",
                "storage": {"s3.region": "us-east-1", "s3.endpoint": lake_endpoint,
                            "s3.path-style-access": "true"},
                "ddl_credential": principals["lakespace_writer"],
                "maintenance_credential": principals["lakespace_maintenance"],
                "engine_db": engine_db,
                **stage_vendor(lake_endpoint),
            },
        }],
        # Without the catalog administrator, CREATE DATABASE is refused.
        **({"internal_catalog": internal_catalog(principals, lake_endpoint)}
           if CATALOG_ADMIN in principals else {}),
        "assertion_keys": assertion_keys(),
        "coordinator": {"db": engine_db, "name": "gateway-1"},
        **distributed(),
        **policy_store(),
        **policy(),
    }


def distributed() -> dict[str, Any]:
    """The worker cluster the gateway sends eligible reads to: only when
    ``LAKESPACE_ENGINE_SCHEDULER`` names its scheduler (``host:port``)."""
    scheduler = os.environ.get("LAKESPACE_ENGINE_SCHEDULER", "")
    if not scheduler:
        return {}
    return {"distributed": {
        "scheduler": scheduler,
        "partitions": count("LAKESPACE_ENGINE_CLUSTER_PARTITIONS", 16),
        "databases": [os.environ.get("LAKESPACE_ENGINE_DATABASE", "lake")],
    }}


#: The scheduler's gRPC port and each executor's Flight and gRPC ports.
SCHEDULER_PORT, EXECUTOR_PORT, EXECUTOR_GRPC_PORT = 50050, 50051, 50052


def worker_configs(principals: dict[str, str], catalog: str) -> dict[str, dict[str, Any]]:
    """The lakespace-worker configurations: the scheduler plans as the planner
    principal, executors read as the executor principal. Each holds one
    storage profile, under the name the gateway's plans use; credentials
    stay vended per table. An executor's host is its container's name."""
    lake_endpoint = os.environ.get("LAKESPACE_LAKE_ENDPOINT", LAKE_ENDPOINT)
    database = os.environ.get("LAKESPACE_ENGINE_DATABASE", "lake")

    uri = os.environ.get("LAKESPACE_POLARIS_URI", "http://lakespace-polaris:8181/api/catalog")

    def profiles(principal: str) -> dict[str, Any]:
        return {f"lake.{database}": {
            "uri": uri,
            "warehouse": catalog,
            "credential": principals[principal],
            "lake_root": f"s3://{env('LAKE_BUCKET')}/warehouse",
            "storage": {"s3.region": "us-east-1", "s3.endpoint": lake_endpoint,
                        "s3.path-style-access": "true"},
        }}

    return {
        "scheduler.json": {"external_host": "lakespace-worker-scheduler", "port": SCHEDULER_PORT,
                           "profiles": profiles("lakespace_planner")},
        "executor.json": {"port": EXECUTOR_PORT, "grpc_port": EXECUTOR_GRPC_PORT,
                          "scheduler": f"lakespace-worker-scheduler:{SCHEDULER_PORT}",
                          "work_dir": "/tmp/lakespace-worker",
                          "profiles": profiles("lakespace_executor")},
    }


def internal_catalog(principals: dict[str, str], lake_endpoint: str) -> dict[str, Any]:
    """How the gateway makes internal databases: a Polaris catalog each, under
    `s3://<lake bucket>/databases/`, used by the same engine principals."""
    management = os.environ.get("LAKESPACE_POLARIS_MANAGEMENT_URI", "http://lakespace-polaris:8181")
    return {
        "template": os.environ.get("LAKESPACE_ENGINE_DATABASE", "lake"),
        "management_uri": f"{management}/api/management/v1",
        "admin_credential": principals[CATALOG_ADMIN],
        "realm": realm(),
        "lake_root": f"s3://{env('LAKE_BUCKET')}/databases",
        "storage_config": storage_config(lake_endpoint),
        "catalog_roles": [
            {"catalog_role": catalog_role, "principal_role": principal, "privileges": privileges}
            for principal, (catalog_role, privileges) in PRINCIPALS.items()
        ],
    }


def refuse_renamed_settings() -> None:
    """Stops on an old engine setting, naming the key and never its value."""
    old = sorted(name for name in os.environ if RENAMED.match(name))
    if old:
        raise SystemExit(
            f"{', '.join(old)} renamed to LAKESPACE_*: rename it in the deployment file")


def main() -> int:
    refuse_renamed_settings()
    STATE.mkdir(mode=0o755, exist_ok=True)
    certificates({
        "gateway": ["lakespace-gateway", "localhost", "127.0.0.1"],
        "proxy": ["lakespace-proxy", "lakespace-backend", "localhost", "127.0.0.1",
                  *host_names("LAKESPACE_PROXY_TLS_NAMES")],
    })
    engine_db = engine_database()
    api = os.environ.get("LAKESPACE_POLARIS_MANAGEMENT_URI", "http://lakespace-polaris:8181")
    for _ in range(120):
        try:
            urllib.request.urlopen(
                os.environ.get("LAKESPACE_POLARIS_HEALTH_URI", "http://lakespace-polaris:8182")
                + "/q/health/ready", timeout=2)
            break
        except Exception:
            time.sleep(2)
    else:
        raise SystemExit("polaris did not become ready")
    catalog, principals = polaris(api, f"s3://{env('LAKE_BUCKET')}/warehouse",
                                  os.environ.get("LAKESPACE_LAKE_ENDPOINT", LAKE_ENDPOINT))
    write_private(STATE / "gateway.json",
                  json.dumps(gateway_config(principals, engine_db, catalog), indent=2).encode(),
                  owner=GATEWAY_UID)
    for name, config in worker_configs(principals, catalog).items():
        write_private(STATE / name, json.dumps(config, indent=2).encode(), owner=GATEWAY_UID)
    print("gateway: configuration written")
    return 0


if __name__ == "__main__":
    sys.exit(main())
