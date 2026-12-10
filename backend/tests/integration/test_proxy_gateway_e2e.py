"""MySQL clients through the proxy on the gateway engine, end to end (ADR-003 D3).

The real mysql 8 CLI, MySQL Connector/J and a notebook sandbox's DuckDB
``mysql`` extension sign in over TLS with ``caching_sha2_password``; the proxy
checks the password against the user store on a disposable PostgreSQL 17
deployment through its own metadata login (migrations 0065 and 0067) and runs
the query on the ``lakespace-gateway`` binary on loopback, under the gateway's
policy.
Plaintext, a wrong password and a disabled user are refused.

CI installs the clients (the sandbox's from the notebook runtime's lock); a
missing client fails the test rather than skipping it. No StarRocks.
"""

from __future__ import annotations

import asyncio
import json
import os
import secrets
import shutil
from pathlib import Path

import pytest
import pytest_asyncio

from app.core.metadata_db import MetadataDatabase
from app.proxy import engine_login
from app.proxy.server import MySQLProxyServer
from tests.integration.test_lakespace_gateway_e2e import (  # noqa: F401
    audited,
    gateway,
    gateway_audit,
    gateway_extra,
    gateway_ttl,
    lakespace,
    session_key,  # autouse: a test-only FERNET_KEY, which minting a data token needs
)
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401
from tests.integration.test_metadata_lakespace_users import ADMIN, VERSION, store  # noqa: F401
from tests.unit.test_proxy_engine_login import _certificate

pytestmark = [pytest.mark.gateway, pytest.mark.metadata_pg]

PASSWORD = "alice chose this password 2"
QUERY = "SELECT name, salary FROM lakespace.public.emp ORDER BY name"
EXPECTED = ["ana\tNULL", "bo\tNULL"]  # eng rows only, salary masked
PROBE = Path(__file__).parent / "clients" / "JdbcProbe.java"
SANDBOX_PROBE = Path(__file__).parent / "clients" / "sandbox_probe.py"
RUNTIME = Path(__file__).parents[3] / "docker" / "notebook-runtime"


def _required(name: str) -> str:
    path = shutil.which(name)
    if path is None:
        pytest.fail(f"The {name} client is required for this test")
    return path


def _connector_j() -> str:
    jar = os.environ.get("MYSQL_CONNECTOR_J_JAR", "")
    if not jar or not Path(jar).is_file():
        pytest.fail("MYSQL_CONNECTOR_J_JAR must name the MySQL Connector/J jar")
    return jar


def _sandbox_python() -> str:
    python = os.environ.get("LAKESPACE_SANDBOX_PYTHON", "")
    if not python or not Path(python).is_file():
        pytest.fail("LAKESPACE_SANDBOX_PYTHON must name a Python with the runtime's DuckDB")
    return python


async def _run(*command: str, env: dict[str, str] | None = None) -> tuple[int, str]:
    process = await asyncio.create_subprocess_exec(
        *command,
        env={**os.environ, **(env or {})},
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.STDOUT,
    )
    output, _ = await asyncio.wait_for(process.communicate(), timeout=120)
    return process.returncode or 0, output.decode()


class Proxy:
    def __init__(self, server: MySQLProxyServer, ca: str, directory: Path) -> None:
        self.server, self.ca, self.directory = server, ca, directory

    async def mysql(self, user: str, password: str, sql: str, *, tls: bool = True):
        options = self.directory / f"{secrets.token_hex(4)}.cnf"
        options.write_text(f"[client]\npassword={password}\n")
        options.chmod(0o600)
        return await _run(
            _required("mysql"),
            f"--defaults-extra-file={options}",
            "--host=127.0.0.1",
            f"--port={self.server.bound_port}",
            f"--user={user}",
            "--ssl-mode=VERIFY_CA" if tls else "--ssl-mode=DISABLED",
            f"--ssl-ca={self.ca}",
            "--connect-timeout=10",
            "--batch",
            "--skip-column-names",
            "-e",
            sql,
        )

    async def jdbc(self, user: str, password: str, sql: str):
        store_password = secrets.token_hex(12)
        trust = self.directory / "trust.p12"
        if not trust.exists():
            code, output = await _run(
                _required("keytool"), "-importcert", "-noprompt", "-alias", "proxy",
                "-file", self.ca, "-keystore", str(trust), "-storetype", "PKCS12",
                "-storepass", store_password,
            )
            assert code == 0, output
            (self.directory / "trust.pass").write_text(store_password)
        store_password = (self.directory / "trust.pass").read_text()
        url = (
            f"jdbc:mysql://127.0.0.1:{self.server.bound_port}/?sslMode=VERIFY_CA"
            f"&trustCertificateKeyStoreUrl=file:{trust}&trustCertificateKeyStoreType=PKCS12"
            f"&trustCertificateKeyStorePassword={store_password}&connectTimeout=10000"
        )
        return await _run(
            _required("java"), "-cp", _connector_j(), str(PROBE), url, user, sql,
            env={"PROBE_PASSWORD": password},
        )

    async def sandbox(self, user: str, token: str, sql: str, alias: str = "lakespace"):
        """Attach LakeSpace through the notebook runtime's own code, as a sandbox does."""
        credential = {
            "host": "127.0.0.1", "port": self.server.bound_port, "user": user,
            "token": token, "tls_ca": Path(self.ca).read_text(),
        }
        return await _run(
            _sandbox_python(), "-I", str(SANDBOX_PROBE), str(RUNTIME), sql, alias,
            env={"PROBE_CREDENTIAL": json.dumps(credential)},
        )


@pytest_asyncio.fixture
async def proxy(store, lakespace, audited, monkeypatch, tmp_path):  # noqa: F811
    from app.core.config import settings

    cert, key = _certificate(tmp_path)
    monkeypatch.setattr(settings, "PROXY_TLS_CERT_FILE", cert)
    monkeypatch.setattr(settings, "PROXY_TLS_KEY_FILE", key)
    # The proxy process's own metadata login, as in a deployment (0067).
    login = MetadataDatabase(store.environment.role_config("lakespace_meta_proxy"))
    await login.open(schema_version=VERSION, metadata_epoch=store.epoch)
    monkeypatch.setattr(engine_login, "metadata_db", lambda: login)
    await store.create("alice", ["analyst"], "analyst", password=PASSWORD,
                       must_change_password=False)
    server = MySQLProxyServer(host="127.0.0.1", port=0, read_timeout=30.0)
    await server.start()
    try:
        yield Proxy(server, cert, tmp_path)
    finally:
        await server.stop()
        await login.close()


async def _disable(store, name: str) -> None:  # noqa: F811
    async with store.transaction(ADMIN) as (users, _):
        row = await users.user(name)
        await users.set_locked(name, True, expected_revision=int(row["revision"]))


async def test_the_mysql_cli_reads_through_the_gateway_over_tls(proxy, lakespace) -> None:  # noqa: F811
    code, output = await proxy.mysql("alice", PASSWORD, QUERY)
    assert code == 0, output
    assert output.splitlines() == EXPECTED
    assert [opened[:2] for opened in lakespace.opened] == [("alice", "analyst")]


async def test_connector_j_reads_through_the_gateway_over_tls(proxy, lakespace) -> None:  # noqa: F811
    code, output = await proxy.jdbc("alice", PASSWORD, QUERY)
    assert code == 0, output
    assert output.splitlines() == EXPECTED
    assert [opened[:2] for opened in lakespace.opened] == [("alice", "analyst")]


async def test_a_plaintext_client_is_refused(proxy, lakespace) -> None:  # noqa: F811
    code, output = await proxy.mysql("alice", PASSWORD, QUERY, tls=False)
    assert code != 0 and "3159" in output, output
    assert lakespace.opened == []


async def test_a_wrong_password_is_refused(proxy, lakespace) -> None:  # noqa: F811
    code, output = await proxy.mysql("alice", "not the password", QUERY)
    assert code != 0 and "1045" in output, output
    code, output = await proxy.jdbc("alice", "not the password", QUERY)
    assert code == 2 and output.startswith("ERROR 1045"), output
    assert lakespace.opened == []


async def test_a_disabled_user_is_refused(proxy, store, lakespace) -> None:  # noqa: F811
    await _disable(store, "alice")
    code, output = await proxy.mysql("alice", PASSWORD, QUERY)
    assert code != 0 and "1045" in output, output
    code, output = await proxy.jdbc("alice", PASSWORD, QUERY)
    assert code == 2 and output.startswith("ERROR 1045"), output
    assert lakespace.opened == []


async def test_a_notebook_token_reads_through_the_gateway_over_tls(
    proxy, store, lakespace, monkeypatch  # noqa: F811
) -> None:
    """A sandbox's data token signs in over TLS as the web session it was minted for."""
    import fakeredis.aioredis

    from app.core.config import settings
    from app.core.redis import session_store
    from app.modules.access_control import data_tokens

    redis = fakeredis.aioredis.FakeRedis(decode_responses=True)
    monkeypatch.setattr(session_store, "_redis", redis)
    monkeypatch.setattr(settings, "NOTEBOOK_SANDBOX_NETWORKS", "127.0.0.0/8")
    try:
        session_id = await session_store.create(
            # On the gateway engine the web session holds no password (D3.3).
            "alice", "", ["analyst"],
            default_role="analyst", active_role="analyst",
        )
        await redis.set(f"{data_tokens.NOTEBOOK.subject_key_prefix}rt-1", "live")
        issued = await data_tokens.mint(
            await data_tokens.resolve_session(session_id), purpose=data_tokens.NOTEBOOK,
            ttl=300, max_per_principal=4, subject="rt-1",
        )
        code, output = await proxy.mysql("alice", issued.token, QUERY)
        assert code == 0, output
        assert output.splitlines() == EXPECTED
        assert [opened[:2] for opened in lakespace.opened] == [("alice", "analyst")]

        await redis.delete(f"{data_tokens.NOTEBOOK.subject_key_prefix}rt-1")
        code, output = await proxy.mysql("alice", issued.token, QUERY)
        assert code != 0 and "1045" in output, output  # the runtime stopped
    finally:
        await redis.aclose()


async def test_a_scheduled_runs_token_reads_as_its_owner_only_while_its_run_lasts(
    proxy, store, lakespace, monkeypatch  # noqa: F811
) -> None:
    """A scheduled run's grant opens the owner's session for that run only.

    The run proves the gateway accepts its owner under its role, its task
    token reads through the proxy as that owner, and nothing works once the
    run ends. A role the gateway does not grant the owner fails the run
    before any session exists.
    """
    import fakeredis.aioredis

    from app.core.config import settings
    from app.core.redis import session_store
    from app.modules.access_control import data_tokens
    from app.modules.task_orchestration.execution import NodeExecutionError
    from app.modules.task_orchestration.python_task import _granted_run

    redis = fakeredis.aioredis.FakeRedis(decode_responses=True)
    monkeypatch.setattr(session_store, "_redis", redis)
    monkeypatch.setattr(settings, "NOTEBOOK_SANDBOX_NETWORKS", "127.0.0.0/8")
    run = "task-run-e2e"
    try:
        with pytest.raises(NodeExecutionError, match="cannot run it as role"):
            async with _granted_run("alice", "reader", run, 300):
                pytest.fail("the gateway accepted a role alice does not hold")

        async with _granted_run("alice", "analyst", run, 300) as session:
            await redis.set(f"{data_tokens.TASK.subject_key_prefix}{run}", "live")
            issued = await data_tokens.mint(
                session, purpose=data_tokens.TASK, ttl=300, max_per_principal=4, subject=run,
            )
            code, output = await proxy.mysql("alice", issued.token, QUERY)
            assert code == 0, output
            assert output.splitlines() == EXPECTED
            assert [opened[:2] for opened in lakespace.opened][-1] == ("alice", "analyst")
        code, output = await proxy.mysql("alice", issued.token, QUERY)
        assert code != 0 and "1045" in output, output  # the run ended
    finally:
        await redis.aclose()


async def test_a_notebook_sandbox_reads_through_the_gateway_with_its_token(
    proxy, store, lakespace, monkeypatch  # noqa: F811
) -> None:
    """The sandbox's own client (DuckDB ``mysql``) signs in over TLS with a data token.

    ``_attach_lakespace`` verifies the proxy against the CA the worker sends and
    authenticates with ``caching_sha2_password`` full authentication; the
    query runs as the session the token was minted for. A stopped runtime's
    token no longer attaches.
    """
    import fakeredis.aioredis

    from app.core.config import settings
    from app.core.redis import session_store
    from app.modules.access_control import data_tokens

    redis = fakeredis.aioredis.FakeRedis(decode_responses=True)
    monkeypatch.setattr(session_store, "_redis", redis)
    monkeypatch.setattr(settings, "NOTEBOOK_SANDBOX_NETWORKS", "127.0.0.0/8")
    try:
        session_id = await session_store.create(
            "alice", "", ["analyst"], default_role="analyst", active_role="analyst",
        )
        await redis.set(f"{data_tokens.NOTEBOOK.subject_key_prefix}rt-2", "live")
        issued = await data_tokens.mint(
            await data_tokens.resolve_session(session_id), purpose=data_tokens.NOTEBOOK,
            ttl=300, max_per_principal=4, subject="rt-2",
        )
        code, output = await proxy.sandbox("alice", issued.token, QUERY)
        assert code == 0, output
        assert output.splitlines() == EXPECTED
        # A notebook saved before the rename reads through the earlier name.
        code, output = await proxy.sandbox(
            "alice", issued.token, QUERY, "nova"  # rebrand-r8a: keep, rebrand-r8: keep
        )
        assert code == 0, output
        assert output.splitlines() == EXPECTED
        # DuckDB opens a connection to attach and another to query; each is
        # the token's session.
        opened = {tuple(item[:2]) for item in lakespace.opened}
        assert lakespace.opened and opened == {("alice", "analyst")}

        await redis.delete(f"{data_tokens.NOTEBOOK.subject_key_prefix}rt-2")
        code, output = await proxy.sandbox("alice", issued.token, QUERY)
        assert code == 2 and "Access denied" in output, output  # the runtime stopped
        assert issued.token not in output
    finally:
        await redis.aclose()
