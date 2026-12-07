"""Test fixtures for integration tests — real engines via Docker Compose.

Bringing the stack up is best-effort: a developer without Docker (or with a
port already taken by another checkout's stack) must see the engine-marked
tests **skip**, not error. ``docker_services`` therefore records why a stack is
unavailable instead of raising, and every fixture that needs it skips on that
reason. CI is unaffected — it starts the stack itself and the L3 job refuses an
all-skipped run, so a skip here can never pass for green there.

A machine runs one StarRocks stack. Point the suite at a running one with the
``LAKESPACE_TEST_*`` ports and credentials below; the fixture starts the compose
test stack only when no StarRocks FE container runs at all.
"""

import asyncio
import os
import re
import shutil
import socket
import subprocess
import time
from contextlib import suppress
from dataclasses import dataclass
from pathlib import Path

import asyncmy
import boto3
import pytest
import redis.asyncio as aioredis

#: Test settings renamed NOVA_* -> LAKESPACE_* in rebrand R3d. There is no
#: fallback: an opt-in test that read only the old name would skip silently.
RENAMED_TEST_SETTING = re.compile(
    r"NOVA_(?:(?:TEST|BENCH|ORCH|SMOKE|SQL_TEST|LIVE|RUN_LIVE|INTELLIGENCE|BROWSER|KILL_PROBE"
    r"|CUSTOM_SQL|QA|STUDIO|STREAM_GATE|MIGRATION_SOURCE|SHARED_DATA|CATALOG_E2E|FRONTEND_RANGER"
    r"|GOVERNED|ONTOLOGY_EVIDENCE|AUTOPILOT_FIXTURE|RETAIL_LAB|ADMIN_TEST"
    r"|NEVA_SQL_PLANNING)_\w+"  # rebrand-r4: keep
    r"|BENCH|AI_CASES|GRAMMAR_CASES|RECONCILE_PROBE|POLICY_DECISIONS_BIN|POLICY_EQUIVALENCE_SEEDS"
    r"|RANGER_ORACLE|EQUIVALENCE_REPORT|INSPECT_TEST_CATALOG)"
)


def renamed_test_settings(keys: object) -> list[str]:
    """The old test setting names among ``keys``, sorted."""
    return sorted(key for key in keys if RENAMED_TEST_SETTING.fullmatch(str(key)))


def pytest_configure(config: pytest.Config) -> None:
    old = renamed_test_settings(os.environ)
    if old:
        raise pytest.UsageError(
            f"{', '.join(old)} renamed to LAKESPACE_*: rename them in the environment or run "
            "scripts/rebrand/r3d-test-env.sh --env-file <file> on your env files"
        )

#: Repository's backend/ directory — the compose file and uv project live here.
#: Resolved from this file so the fixtures work regardless of the directory
#: pytest was launched from (CI runs `pytest tests/integration` from backend/).
BACKEND_DIR = Path(__file__).resolve().parent.parent
COMPOSE_FILE = "docker-compose.test.yml"

#: Compose file keys, NOT service keys: the values published on the host. They
#: keep the stock numbers unless a run overrides them (see :func:`engine_host_ports`).
PORT_ENV = {
    "starrocks-fe": "LAKESPACE_TEST_FE_MYSQL_PORT",
    "starrocks-fe-http": "LAKESPACE_TEST_FE_HTTP_PORT",
    "starrocks-fe-arrow": "LAKESPACE_TEST_FE_ARROW_PORT",
    "minio": "LAKESPACE_TEST_MINIO_PORT",
    "redis": "LAKESPACE_TEST_REDIS_PORT",
}
PORT_DEFAULTS = {
    "starrocks-fe": 29030,
    "starrocks-fe-http": 28030,
    "starrocks-fe-arrow": 29408,
    "minio": 29000,
    "redis": 26379,
}


def root_password() -> str:
    """StarRocks root password of the stack under test (empty on the compose stack)."""
    return os.getenv("LAKESPACE_TEST_ROOT_PASSWORD", "")


def s3_credentials() -> tuple[str, str]:
    """Access and secret key of the stack's MinIO (compose defaults otherwise)."""
    return (
        os.getenv("LAKESPACE_TEST_S3_ACCESS_KEY", "minioadmin"),
        os.getenv("LAKESPACE_TEST_S3_SECRET_KEY", "minioadmin"),
    )


def redis_url(port: int | None = None, db: int = 0) -> str:
    """Redis URL of the stack under test, with its password when it has one."""
    password = os.getenv("LAKESPACE_TEST_REDIS_PASSWORD")
    auth = f":{password}@" if password else ""
    return f"redis://{auth}127.0.0.1:{port or engine_host_ports()['redis']}/{db}"


def engine_host_ports() -> dict[str, int]:
    """The host ports this run will publish, honouring the overrides.

    The app fixtures below must resolve the *same* ports the compose file
    publishes, or the suite would skip against a stack it just started.
    """
    return {
        key: int(os.getenv(env, str(default)))
        for key, (env, default) in (
            (key, (PORT_ENV[key], PORT_DEFAULTS[key])) for key in PORT_DEFAULTS
        )
    }


@dataclass(frozen=True)
class StackStatus:
    """Why ``docker_services`` could or could not provide the test stack."""

    reason: str | None = None
    #: True only when this session started the stack (and so may reset it).
    owned: bool = False

    @property
    def unavailable(self) -> bool:
        return self.reason is not None


def _port_in_use(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        probe.settimeout(0.5)
        return probe.connect_ex(("127.0.0.1", port)) == 0


def _busy_ports() -> list[int]:
    """Ports something already answers on — a *preflight* concern only.

    Before ``up`` a listening port means another checkout's stack holds it and
    compose would fail to bind. After ``up`` the same condition means the stack
    started correctly, so this must never be used as a post-up health check;
    use :func:`_unreachable_ports` there.
    """
    return [port for port in engine_host_ports().values() if _port_in_use(port)]


def _unreachable_ports() -> list[int]:
    """Published ports that refuse a connection — an *post-up* health check.

    A successfully started stack is exactly the case where its published ports
    are bound and listening, i.e. ``connect_ex(...) == 0``. The failure case is
    the opposite: a port with nothing behind it, so the connect is refused
    ("reachability" here means a completed TCP connection, not a busy port).
    """
    return [port for port in engine_host_ports().values() if not _port_in_use(port)]


def _compose(*args: str, check: bool = True) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["docker", "compose", "-f", COMPOSE_FILE, *args],
        check=check,
        cwd=BACKEND_DIR,
        capture_output=True,
        text=True,
    )


def _preflight_failure() -> str | None:
    """The reason no stack can be provided, or ``None`` if one can.

    Covers only the environment prerequisites. A busy published port is NOT by
    itself a failure — see :func:`_stack_already_reachable` (reuse) and
    :func:`_partial_collision_failure` (foreign holder).
    """
    if shutil.which("docker") is None:
        return "docker is not installed"

    try:
        daemon = subprocess.run(
            ["docker", "version", "--format", "{{.Server.Version}}"],
            capture_output=True, text=True, timeout=15,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        return f"docker daemon is not reachable ({exc.__class__.__name__})"
    if daemon.returncode != 0:
        return "docker daemon is not running"
    return None


def _stack_already_reachable() -> bool:
    """A usable stack already listens on every published port.

    When true the fixture must *reuse* it: it must not run ``up`` (the ports
    are taken) and must not run ``down`` (it did not start it). CI starts the
    stack in a separate workflow step precisely so this path is the normal one
    there; treating it as a collision made 25 L3 tests skip silently.
    """
    ports = list(engine_host_ports().values())
    return bool(ports) and all(_port_in_use(port) for port in ports)


def _running_engine() -> str | None:
    """Name of a StarRocks FE container that is already running, if any."""
    try:
        listed = subprocess.run(
            ["docker", "ps", "--filter", "name=starrocks-fe", "--format", "{{.Names}}"],
            capture_output=True, text=True, timeout=15,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    names = (listed.stdout or "").split() if listed.returncode == 0 else []
    return names[0] if names else None


def _partial_collision_failure() -> str | None:
    """Some — but not all — published ports are held, so compose cannot bind.

    A fully-reachable set is the reuse case above. A partial or non-answering
    set is a foreign/leftover holder: starting compose fails with
    "Bind for 0.0.0.0:<port> failed: port is already allocated". Report the
    collision before invoking compose, with the ports that are stuck.
    """
    busy = _busy_ports()
    if not busy or _stack_already_reachable():
        return None
    ports = ", ".join(str(port) for port in busy)
    return (
        f"test ports {ports} already in use and not all reachable "
        f"(another LakeSpace stack?) — set {PORT_ENV['starrocks-fe']} / "
        f"{PORT_ENV['minio']} / {PORT_ENV['redis']} (and the matching *_PORT "
        f"env) to free ports"
    )


@pytest.fixture(scope="session")
def docker_services() -> StackStatus:
    """Provide the test stack once per session, or record why it is absent.

    Never raises: a missing stack is a skip, not a failure. Three outcomes:

    * a reachable stack already listens on the published ports — reuse it and
      leave it running (CI starts the stack in its own step, so this is the
      normal path there);
    * the ports are free — start compose, and tear it down at session end
      because this fixture owns it;
    * the ports are held but do not answer, or Docker is unavailable — yield a
      reason so the dependents skip.
    """
    reason = _preflight_failure()
    if reason is not None:
        yield StackStatus(reason=reason)
        return

    if _stack_already_reachable():
        # Somebody else's stack (CI's, or a developer's) is already serving the
        # published ports. Reuse it: `up` cannot bind, and tearing down a stack
        # this fixture did not start would yank it out from under the caller.
        yield StackStatus()
        return

    foreign = _partial_collision_failure()
    if foreign is not None:
        yield StackStatus(reason=foreign)
        return

    running = _running_engine()
    if running is not None:
        # Never start a second StarRocks next to a running one: two FEs exhaust
        # the Docker disk and both stop. Point the suite at the running stack.
        yield StackStatus(
            reason=(
                f"StarRocks container {running} is already running; point "
                f"{PORT_ENV['starrocks-fe']} / {PORT_ENV['minio']} / {PORT_ENV['redis']} "
                "and LAKESPACE_TEST_ROOT_PASSWORD / LAKESPACE_TEST_S3_* / "
                "LAKESPACE_TEST_REDIS_PASSWORD "
                "at it instead of starting another stack"
            )
        )
        return

    try:
        _compose("up", "-d", "--wait")
    except (OSError, subprocess.SubprocessError, subprocess.CalledProcessError) as exc:
        detail = getattr(exc, "stderr", None) or str(exc)
        yield StackStatus(reason=f"docker compose up failed: {detail.strip()[:300]}")
        return
    time.sleep(10)

    # Post-up health check: a stack that came up correctly has every published
    # port answering, so the failure case here is a port that *refuses* a
    # connection — NOT a port that is in use. (Checking "in use" after `up`
    # would flag a perfectly healthy stack, which is the inversion this
    # replaced: the ports were bound by the stack we just started.)
    unreachable = _unreachable_ports()
    if unreachable:
        ports = ", ".join(str(port) for port in unreachable)
        _compose("down", "-v", check=False)
        yield StackStatus(reason=f"stack came up but test ports {ports} do not answer")
        return

    yield StackStatus(owned=True)
    # Only reached when this fixture ran `up`, so the teardown is symmetric.
    _compose("down", "-v", check=False)


def require_stack(docker_services: StackStatus) -> None:
    """Skip the calling test (or fixture) when the stack is unavailable."""
    if docker_services.unavailable:
        pytest.skip(f"real engine stack unavailable: {docker_services.reason}")


@pytest.fixture(scope="session")
async def sr_root(docker_services):
    """Root connection to StarRocks. Creates test user + roles.

    The connection is established by a retry loop, but ``yield`` sits *outside*
    it. With the yield inside the ``try`` a failure while finalizing the fixture
    (``conn.close()`` on an engine already torn down) was caught by the retry
    handler, which slept and resumed the loop — advancing the generator to a
    *second* yield. pytest-asyncio reports that as "Async generator fixture
    didn't stop", turning an otherwise green suite red at session teardown.
    """
    require_stack(docker_services)
    port = engine_host_ports()["starrocks-fe"]

    conn = None
    for i in range(60):
        try:
            conn = await asyncmy.connect(
                host="127.0.0.1", port=port, user="root", password=root_password()
            )
        except Exception:
            if i == 59:
                raise
            await asyncio.sleep(1)
            continue
        break

    async with conn.cursor() as cur:
        await cur.execute("SHOW USERS")
        analyst_existed = any(
            row[0].startswith("'testanalyst'@") for row in await cur.fetchall()
        )
        await cur.execute("SHOW ROLES")
        role_existed = any(row[0] == "test_analyst" for row in await cur.fetchall())
        if docker_services.owned:
            # Only a stack this session started is reset to the suite's admin
            # password; a reused stack keeps its own (pass it in
            # LAKESPACE_ADMIN_TEST_PASSWORD).
            admin_password = os.getenv("LAKESPACE_ADMIN_TEST_PASSWORD", "NovaProxy2026!")
            await cur.execute(
                "CREATE USER IF NOT EXISTS 'nova_admin' IDENTIFIED BY %s", (admin_password,)
            )
            await cur.execute("ALTER USER 'nova_admin' IDENTIFIED BY %s", (admin_password,))
            await cur.execute("GRANT ALL ON *.* TO 'nova_admin' WITH GRANT OPTION")
        await cur.execute("CREATE USER IF NOT EXISTS 'testanalyst' IDENTIFIED BY 'testpass'")
        await cur.execute("CREATE ROLE IF NOT EXISTS 'test_analyst'")
        await cur.execute("GRANT 'test_analyst' TO 'testanalyst'")
        await cur.execute("SET DEFAULT ROLE 'test_analyst' TO 'testanalyst'")
        await cur.execute("GRANT SELECT ON *.* TO ROLE 'test_analyst'")
    yield conn
    # A reused stack keeps no test login with a known password behind.
    with suppress(Exception):
        async with conn.cursor() as cur:
            if not analyst_existed:
                await cur.execute("DROP USER IF EXISTS 'testanalyst'")
            if not role_existed:
                await cur.execute("DROP ROLE IF EXISTS 'test_analyst'")
    conn.close()


@pytest.fixture(scope="session")
def minio_client(docker_services):
    """MinIO S3 client with test bucket pre-created."""
    require_stack(docker_services)
    time.sleep(5)
    access_key, secret_key = s3_credentials()
    client = boto3.client(
        "s3",
        endpoint_url=f"http://127.0.0.1:{engine_host_ports()['minio']}",
        aws_access_key_id=access_key,
        aws_secret_access_key=secret_key,
    )
    with suppress(Exception):
        client.create_bucket(Bucket="test-stage")
    return client


@pytest.fixture(scope="session")
async def redis_client(docker_services):
    """Async Redis client for session store tests."""
    require_stack(docker_services)
    client = aioredis.from_url(redis_url(), decode_responses=True)
    yield client
    await client.aclose()


@pytest.fixture(scope="function")
async def app(sr_root, minio_client, redis_client):
    """FastAPI app with test config overrides."""
    import app.core.config as cfg

    ports = engine_host_ports()

    cfg.settings.STARROCKS_HOST = "127.0.0.1"
    cfg.settings.STARROCKS_FE_MYSQL_PORT = ports["starrocks-fe"]
    cfg.settings.STARROCKS_ROOT_USER = "root"
    cfg.settings.STARROCKS_ROOT_PASSWORD = root_password()
    cfg.settings.REDIS_URL = redis_url()
    cfg.settings.S3_ENDPOINT = f"http://127.0.0.1:{ports['minio']}"
    # ``lakespace.yaml`` substitutes ``${MINIO_ACCESS_KEY}`` / ``${MINIO_SECRET_KEY}``,
    # so point those at the stack's credentials before the app config is first
    # loaded — otherwise the placeholder values in a developer's shell leak
    # into storage-backed tests (data movement, @stage FILES()) and MinIO
    # rejects them.
    access_key, secret_key = s3_credentials()
    os.environ["MINIO_ACCESS_KEY"] = access_key
    os.environ["MINIO_SECRET_KEY"] = secret_key
    cfg.settings.S3_ACCESS_KEY = access_key
    cfg.settings.S3_SECRET_KEY = secret_key
    # ``load_lakespace_app_config`` is lru_cached; drop any earlier parse so the
    # substituted credentials take effect.
    cfg.load_lakespace_app_config.cache_clear()
    cfg.settings.SECRET_KEY = "test-secret-key-for-testing-only-32chars!"
    cfg.settings.FERNET_KEY = "8f3Q1sVx0m2pR7tY5uW9zB4cD6eF1gH3jK5lM7nO9pQ="
    cfg.settings.SESSION_TTL_SECONDS = 300

    from app.main import create_app

    application = create_app()
    async with application.router.lifespan_context(application):
        yield application


@pytest.fixture(scope="function")
async def client(app):
    """Async HTTP test client."""
    from httpx import ASGITransport, AsyncClient

    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as c:
        yield c


@pytest.fixture(scope="function")
async def admin_token(client):
    """Login as nova_admin and return JWT token."""
    resp = await client.post(
        "/api/v1/auth/login",
        json={
            "username": "nova_admin",
            "password": os.getenv("LAKESPACE_ADMIN_TEST_PASSWORD", "NovaProxy2026!"),
        },
    )
    assert resp.status_code == 200
    data = resp.json()
    assert data["status"] in ("AUTHENTICATED", "SETUP_REQUIRED")
    return data["access_token"]


@pytest.fixture(scope="function")
async def analyst_token(client, sr_root):
    """Login as testanalyst and return JWT token."""
    from app.integrations.ranger.client import ranger_client
    from app.integrations.ranger.schemas import RangerRole, RangerRoleMember

    await ranger_client.put_user_attributes("testanalyst", {})
    existing = await ranger_client.get_role("test_analyst")
    role = RangerRole.model_validate(existing) if existing else RangerRole(name="test_analyst")
    if not any(member.name == "testanalyst" for member in role.users):
        role.users.append(RangerRoleMember(name="testanalyst"))
    await ranger_client.put_role(role)
    resp = await client.post(
        "/api/v1/auth/login",
        json={"username": "testanalyst", "password": "testpass"},
    )
    assert resp.status_code == 200
    return resp.json()["access_token"]
