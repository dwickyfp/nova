"""Static checks of deploy/production/compose.yaml (W5 R12).

Reads `docker compose config --format json` on standard input, so it checks
the file as Compose resolves it, and exits non-zero naming every rule a
service breaks. No container runs.

    docker compose -f compose.yaml config --format json | python3 check-compose.py
"""

from __future__ import annotations

import json
import re
import sys

#: Images this repository builds; the owner sets the release tag.
OWN_IMAGES = {"lakespace-backend", "lakespace-frontend", "lakespace-gateway"}
#: Services that start as root and switch to their own user, or that are
#: one-shots handing files to other users, or that hold the Docker socket.
ROOT_START = {
    "lakespace-metadata-db", "lakespace-catalog-db", "lakespace-redis",
    "lakespace-volume-init", "lakespace-lake-init", "lakespace-engine-bootstrap",
    "lakespace-opensandbox",
    # Writes the inline configuration into the `config` volume; Compose
    # cannot place inline configs in a read-only container.
    "lakespace-config",
}
STATE = {"lakespace-metadata-db", "lakespace-redis", "lakespace-polaris",
         "lakespace-lake", "lakespace-catalog-db"}
#: Environment names that look like credentials but hold none.
NOT_SECRET = {"S3_ACCESS_KEY", "LAKESPACE_AI_MAX_TOKENS", "POLARIS_STORAGE_AWS_ACCESS_KEY",
              "STAGE_VENDOR_ACCESS_KEY", "RUSTFS_ACCESS_KEY",
              "APP_ACCESS_KEY", "POLARIS_S3_ACCESS_KEY", "LAKESPACE_ASSERTION_KEY_ID",
              "LAKESPACE_STAGE_VENDOR_ACCESS_KEY", "LAKESPACE_STAGE_VENDOR_SECRET_FILE",
              "LAKESPACE_SECRETS", "LAKESPACE_SECRET_FILES", "LAKESPACE_METADATA_PASSWORDS_FILE",
              "POLARIS_AUTHENTICATION_TOKEN_BROKER_TYPE",
              "POLARIS_AUTHENTICATION_TOKEN_BROKER_MAX_TOKEN_GENERATION"}
#: Values of credential-like names that hold a path or an address instead.
NOT_CREDENTIAL_VALUES = ("/run/secrets/", "grpc+tls://", "http://", "jdbc:postgresql://")
CREDENTIAL = re.compile(r"PASSWORD|SECRET|TOKEN|_KEY$|_URL$|_DSN$")


def check(config: dict) -> list[str]:
    errors: list[str] = []
    services: dict = config["services"]
    networks: dict = config.get("networks", {})
    internal = {name for name, spec in networks.items() if spec.get("internal")}
    if internal != {"app", "catalog"}:
        errors.append(f"internal networks are {sorted(internal)}, expected app and catalog")

    for name, spec in services.items():
        def fail(message: str, name: str = name) -> None:
            errors.append(f"{name}: {message}")

        image = spec.get("image", "")
        repository, _, tag = image.partition(":")
        if repository in OWN_IMAGES:
            if tag != "__REQUIRED__":
                fail("this repository's image must carry the __REQUIRED__ release tag")
        elif "@sha256:" not in image:
            fail(f"image {image} is not pinned by digest")
        if "build" in spec:
            fail("builds an image; production runs released images")

        ports = spec.get("ports", [])
        if name == "lakespace-edge":
            published = sorted((p.get("published"), p.get("target")) for p in ports)
            if published != sorted([("443", 8443), ("4406", 4406)]):
                fail(f"publishes {published}, expected 443 and 4406 only")
        elif ports:
            fail("publishes a port; only lakespace-edge may")
        if name in STATE and set(spec.get("networks", {})) - internal:
            fail("state service is reachable outside the internal networks")

        if not spec.get("mem_limit"):
            fail("no memory limit")
        if spec.get("logging", {}).get("driver") != "json-file":
            fail("no rotated log driver")
        one_shot = spec.get("restart") == "no"
        if not one_shot:
            if spec.get("restart") != "unless-stopped":
                fail("long-running service without restart: unless-stopped")
            if not spec.get("healthcheck", {}).get("test"):
                fail("long-running service without a health check")
            # A check runs every few seconds in every replica; importing the
            # application costs about a CPU-second each time.
            test = " ".join(map(str, spec.get("healthcheck", {}).get("test") or []))
            if re.search(r"python3? -m app\b|import app\b|from app\b", test):
                fail("health check imports the application; read a health file instead")
        user = str(spec.get("user", "0")).split(":")[0]
        if name not in ROOT_START and user in ("", "0", "root"):
            fail("runs as root")
        if name not in ROOT_START and not spec.get("read_only"):
            fail("root file system is writable")
        if "no-new-privileges:true" not in spec.get("security_opt", []):
            fail("missing no-new-privileges")
        for volume in spec.get("volumes", []):
            if "docker.sock" in str(volume.get("source", "")) and name != "lakespace-opensandbox":
                fail("mounts the Docker socket")

        environment: dict = spec.get("environment", {}) or {}
        for key, value in environment.items():
            if (CREDENTIAL.search(key) and key not in NOT_SECRET and value not in ("", None)
                    and not str(value).startswith(NOT_CREDENTIAL_VALUES)):
                fail(f"{key} is set in the file; credentials come from secrets")
        mounted = {s["source"] for s in spec.get("secrets", [])}
        wanted = set(str(environment.get("LAKESPACE_SECRET_FILES", "")).split())
        for pair in str(environment.get("LAKESPACE_SECRETS", "")).split():
            variable, _, secret = pair.partition("=")
            if not variable or not secret:
                fail(f"malformed LAKESPACE_SECRETS entry {pair!r}")
            wanted.add(secret)
        for secret in sorted(wanted - mounted):
            fail(f"reads secret {secret} but does not mount it")
        if spec.get("configs") and spec.get("read_only"):
            fail("inline configs cannot be placed in a read-only container; mount `config`")
        if wanted and not any(
            v.get("source") == "config" and v.get("target") == "/lakespace" and v.get("read_only")
            for v in spec.get("volumes", [])
        ):
            fail("loads secrets without the read-only `config` volume at /lakespace")
        entrypoint = spec.get("entrypoint") or []
        if wanted and entrypoint[:2] != ["sh", "/lakespace/secret-env.sh"]:
            fail("does not start through secret-env.sh")

    # The proxy's certificate names the public host MySQL clients use and
    # host.docker.internal, which notebook runtimes reach it by.
    public_hosts = {str(spec.get("environment", {}).get("PROXY_PUBLIC_HOST"))
                    for spec in services.values()
                    if (spec.get("environment") or {}).get("PROXY_PUBLIC_HOST")}
    notebook_hosts = {str(spec.get("environment", {}).get("NOTEBOOK_PROXY_ADDRESS"))
                      for spec in services.values()
                      if (spec.get("environment") or {}).get("NOTEBOOK_PROXY_ADDRESS")}
    certified = [(name, spec) for name, spec in services.items()
                 if "LAKESPACE_PROXY_TLS_NAMES" in (spec.get("environment") or {})]
    if not certified:
        errors.append("no service sets LAKESPACE_PROXY_TLS_NAMES for the proxy's certificate")
    for name, spec in certified:
        names = {n.strip() for n in str(spec["environment"]["LAKESPACE_PROXY_TLS_NAMES"]).split(",")
                 if n.strip()}
        for host in sorted((public_hosts | notebook_hosts | {"host.docker.internal"}) - names):
            errors.append(f"{name}: LAKESPACE_PROXY_TLS_NAMES does not name {host}")
    errors.extend(gateway_sizing(services))
    errors.extend(frontend_boundary(config))
    errors.extend(policy_store(services))
    return errors


#: The secret holding the gateway's policy-store login (metadata 0080).
POLICY_STORE_SECRET = "metadata_policy_store_dsn"


def policy_store(services: dict) -> list[str]:
    """The gateway reads the policy store in production (W5 R2, R12).

    lakespace-engine-bootstrap writes the store's DSN and the app's epoch
    into the gateway's configuration; it is the only service given that
    login. The gateway verifies the metadata server's certificate, reaches
    it on a shared network, and starts after the schema is migrated.
    """
    errors: list[str] = []
    bootstrap = services.get("lakespace-engine-bootstrap", {})
    gateway = services.get("lakespace-gateway", {})
    environment = bootstrap.get("environment") or {}
    if f"LAKESPACE_POLICY_STORE_DSN={POLICY_STORE_SECRET}" not in str(
            environment.get("LAKESPACE_SECRETS", "")).split():
        errors.append("lakespace-engine-bootstrap: does not load LAKESPACE_POLICY_STORE_DSN "
                      f"from {POLICY_STORE_SECRET}")
    epochs = {str((spec.get("environment") or {}).get("LAKESPACE_METADATA_EPOCH"))
              for name, spec in services.items()
              if name != "lakespace-engine-bootstrap"
              and "LAKESPACE_METADATA_EPOCH" in (spec.get("environment") or {})}
    epoch = environment.get("LAKESPACE_METADATA_EPOCH")
    if epoch is None or epochs != {str(epoch)}:
        errors.append("lakespace-engine-bootstrap: LAKESPACE_METADATA_EPOCH must be the "
                      "epoch the app services serve")
    for name, spec in services.items():
        mounted = {s["source"] for s in spec.get("secrets", [])}
        if POLICY_STORE_SECRET in mounted and name != "lakespace-engine-bootstrap":
            errors.append(f"{name}: mounts {POLICY_STORE_SECRET}; only "
                          "lakespace-engine-bootstrap may")
    if "metadata_tls_ca" not in {s["source"] for s in gateway.get("secrets", [])}:
        errors.append("lakespace-gateway: does not mount metadata_tls_ca to verify the store")
    metadata = set(services.get("lakespace-metadata-db", {}).get("networks", {}))
    if not set(gateway.get("networks", {})) & metadata:
        errors.append("lakespace-gateway: shares no network with lakespace-metadata-db")
    migrate = (gateway.get("depends_on") or {}).get("lakespace-metadata-migrate") or {}
    if migrate.get("condition") != "service_completed_successfully":
        errors.append("lakespace-gateway: does not wait for lakespace-metadata-migrate")
    return errors


#: The frontend's only setting (docker/frontend/README.md).
FRONTEND_ENVIRONMENT = {"LAKESPACE_STUDIO_MAPCN_ENABLED"}


def frontend_boundary(config: dict) -> list[str]:
    """The frontend image serves only the built app; the edge owns routing.

    ``lakespace-frontend`` joins only the ``front`` network and receives no
    secret, volume or setting other than its own. The edge sends ``/`` to it
    and ``/api/`` to the app, never to the frontend.
    """
    errors: list[str] = []
    frontend = config["services"].get("lakespace-frontend")
    if not frontend:
        return ["lakespace-frontend is missing"]

    def fail(message: str) -> None:
        errors.append(f"lakespace-frontend: {message}")

    if set(frontend.get("networks", {})) != {"front"}:
        fail("must join only the front network")
    if frontend.get("secrets") or frontend.get("volumes") or frontend.get("configs"):
        fail("serves only the built app: no secret, volume or config")
    if extra := sorted(set(frontend.get("environment") or {}) - FRONTEND_ENVIRONMENT):
        fail(f"sets {extra}; its only setting is LAKESPACE_STUDIO_MAPCN_ENABLED")

    edge = config.get("configs", {}).get("lakespace-edge-nginx", {}).get("content", "")
    routes = {
        path: target
        for path, target in re.findall(
            r"location (/|/api/) \{[^{}]*?proxy_pass http://(\w+);", edge
        )
    }
    if not re.search(r"upstream lakespace_server \{[^}]*server lakespace-server:8000", edge):
        errors.append("lakespace-edge: no lakespace_server upstream on lakespace-server:8000")
    for path in ("/", "/api/"):
        if routes.get(path) != "lakespace_server":
            errors.append(f"lakespace-edge: {path} must go to lakespace-server")
    if "location ^~ /api/v1/internal/ { return 404; }" not in edge:
        errors.append("lakespace-edge: must answer 404 for /api/v1/internal/")
    errors.extend(front_door(config))
    return errors



#: Where lakespace-server sends each class of route (routes.json).
FRONT_DOOR_TARGETS = {
    "LAKESPACE_SERVER_FRONTEND_URL": "http://lakespace-frontend:8080",
    "LAKESPACE_SERVER_WEB_URL": "http://lakespace-web:8000",
    "LAKESPACE_SERVER_QUERY_URL": "http://lakespace-query:8000",
    "LAKESPACE_SERVER_EXECUTION_URL": "http://lakespace-web:8000",
}


def front_door(config: dict) -> list[str]:
    """lakespace-server sits between the edge and the roles (BR0)."""
    server = config["services"].get("lakespace-server")
    if not server:
        return ["lakespace-server is missing"]
    errors = []
    environment = server.get("environment") or {}
    for name, target in FRONT_DOOR_TARGETS.items():
        if environment.get(name) != target:
            errors.append(f"lakespace-server: {name} must be {target}")
    if set(server.get("networks", {})) != {"front"}:
        errors.append("lakespace-server: must join only the front network")
    if server.get("secrets"):
        errors.append("lakespace-server: holds no secret")
    return errors

#: Memory the gateway process needs beside its pool: plans, sessions, the
#: Flight server and the catalog clients.
GATEWAY_HEADROOM = 1 << 30
_UNITS = {"": 1, "b": 1, "k": 1 << 10, "m": 1 << 20, "g": 1 << 30}


def size(text: str) -> int:
    """A Compose or tmpfs size (``4g``, ``512m``, ``8589934592``) in bytes."""
    match = re.fullmatch(r"(\d+)([bkmg]?)", str(text).strip().lower())
    if not match:
        raise ValueError(f"unreadable size {text!r}")
    return int(match.group(1)) * _UNITS[match.group(2)]


def seconds(text: str) -> float:
    """A resolved Compose duration (``1m0s``, ``45s``) in seconds."""
    total = 0.0
    for amount, unit in re.findall(r"([\d.]+)(h|ms|m|s)", str(text)):
        total += float(amount) * {"h": 3600, "m": 60, "s": 1, "ms": 0.001}[unit]
    return total


def gateway_sizing(services: dict) -> list[str]:
    """The gateway's workload pool fits its container.

    The bootstrap writes the pool from its environment. Spill files go to
    the gateway's /tmp, a tmpfs that counts against the container's memory,
    so memory plus spill plus headroom must fit ``mem_limit``, spill must fit
    the tmpfs, and statements must be given less time to drain than Compose
    waits before it kills the gateway.
    """
    errors: list[str] = []
    gateway = services.get("lakespace-gateway")
    bootstrap = services.get("lakespace-engine-bootstrap")
    if not gateway or not bootstrap:
        return ["lakespace-gateway or lakespace-engine-bootstrap is missing"]
    environment = bootstrap.get("environment", {}) or {}

    def setting(name: str) -> int | None:
        raw = str(environment.get(name, "")).strip()
        if not raw.isdigit():
            errors.append(f"lakespace-engine-bootstrap: {name} must be set to a whole number")
            return None
        return int(raw)

    memory = setting("LAKESPACE_GATEWAY_POOL_MEMORY_BYTES")
    spill = setting("LAKESPACE_GATEWAY_POOL_SPILL_BYTES")
    drain = setting("LAKESPACE_GATEWAY_DRAIN_SECS")
    limit = size(gateway.get("mem_limit", "0"))
    tmp = next((entry for entry in gateway.get("tmpfs", []) if entry.startswith("/tmp:")), None)
    tmp_size = size(re.search(r"size=([^,]+)", tmp).group(1)) if tmp and "size=" in tmp else 0
    if memory is not None and spill is not None:
        if memory + spill + GATEWAY_HEADROOM > limit:
            errors.append(
                "lakespace-gateway: pool memory plus spill plus 1 GiB is more than its mem_limit")
        if spill > tmp_size:
            errors.append("lakespace-gateway: pool spill is more than its /tmp tmpfs")
    grace = seconds(gateway.get("stop_grace_period", "10s"))
    if drain is not None and drain >= grace:
        errors.append("lakespace-gateway: LAKESPACE_GATEWAY_DRAIN_SECS is not below its "
                      "stop_grace_period")
    return errors


def main() -> int:
    errors = check(json.load(sys.stdin))
    for error in errors:
        print(f"compose.yaml: {error}", file=sys.stderr)
    if not errors:
        print("compose.yaml: static checks passed")
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
