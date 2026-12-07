"""The application starts and serves a query on the LakeSpace engine with no StarRocks.

After the W5 cutover StarRocks is gone, so the API process selected with
``LAKESPACE_ENGINE=nova`` must start, report ready and answer a query from the
gateway and the PostgreSQL 17 metadata store alone. The process runs its real
lifespan here: metadata admitted with its own workload login, the session store,
the parser warm-up, the control-plane bootstrap and the gateway readiness.

Redis is held in memory and the managed payload bucket is not prepared; both
have their own tests. StarRocks points at a closed port, and every StarRocks
connection attempt is recorded and refused, so the test fails if startup,
readiness, sign-in or the query reaches for it.
"""

from __future__ import annotations

import secrets
import socket

import asyncmy
import pytest
from fakeredis.aioredis import FakeRedis
from httpx import ASGITransport, AsyncClient

from app.core.metadata_db import MetadataDatabase
from app.core.metadata_runtime import install_metadata_db
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401
from tests.integration.test_metadata_nova_users import VERSION, store  # noqa: F401
from tests.integration.test_nova_gateway_e2e import (  # noqa: F401
    audited,
    gateway,
    gateway_audit,
    gateway_extra,
    gateway_ttl,
    nova,
    session_key,
)

pytestmark = [pytest.mark.gateway, pytest.mark.metadata_pg]

PASSWORD = "alice chose this password 2"


def _closed_port() -> int:
    """A loopback port nothing listens on once this returns."""
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


@pytest.fixture
def no_starrocks(monkeypatch) -> list[str]:
    """StarRocks is absent: its address is closed and every attempt is recorded."""
    from app.core.config import settings

    monkeypatch.setattr(settings, "STARROCKS_HOST", "127.0.0.1")
    monkeypatch.setattr(settings, "STARROCKS_FE_MYSQL_PORT", _closed_port())
    attempts: list[str] = []

    def refused(kind: str):
        async def attempt(*_args, **_kwargs):
            attempts.append(kind)
            raise ConnectionRefusedError("StarRocks is not part of this deployment")

        return attempt

    monkeypatch.setattr(asyncmy, "connect", refused("connect"))
    monkeypatch.setattr(asyncmy, "create_pool", refused("create_pool"))
    return attempts


@pytest.fixture
def process(monkeypatch, store):  # noqa: F811
    """The single-process API role, admitted to the store's published epoch."""
    import app.main as main
    from app.core import redis as redis_module
    from app.core.config import settings
    from app.modules.workspaces import storage_bootstrap

    monkeypatch.setattr(settings, "SECRET_KEY", secrets.token_urlsafe(32))  # this run only
    monkeypatch.setattr(settings, "LAKESPACE_PROCESS_ROLE", "all")
    monkeypatch.setattr(settings, "PROXY_ENABLED", False)
    monkeypatch.setattr(
        redis_module.aioredis, "from_url", lambda *_a, **_k: FakeRedis(decode_responses=True)
    )
    monkeypatch.setattr(storage_bootstrap, "ensure_workspace_bucket", lambda: None)

    async def open_process_metadata(role: str) -> MetadataDatabase:
        # The web workload login, as the `all` role opens it in production.
        database = MetadataDatabase(store.environment.role_config("nova_meta_web"))
        await database.open(schema_version=VERSION, metadata_epoch=store.epoch)
        install_metadata_db(database)
        return database

    monkeypatch.setattr(main, "open_process_metadata", open_process_metadata)
    return main.create_app()


async def test_the_app_starts_and_serves_a_query_without_starrocks(
    store, nova, audited, no_starrocks, process  # noqa: F811
) -> None:
    await store.create("alice", ["analyst"], "analyst", password=PASSWORD,
                       must_change_password=False)

    async with (
        process.router.lifespan_context(process),
        AsyncClient(transport=ASGITransport(app=process),
                    base_url="http://lakespace.test") as client,
    ):
            ready = await client.get("/ready")
            assert ready.status_code == 200, ready.text
            assert ready.json()["status"] == "ready"

            signed_in = await client.post(
                "/api/v1/auth/login", json={"username": "alice", "password": PASSWORD}
            )
            assert signed_in.status_code == 200, signed_in.text
            assert signed_in.json()["status"] == "AUTHENTICATED"
            token = signed_in.json()["access_token"]

            answered = await client.post(
                "/api/v1/query/execute",
                json={"sql": "SELECT name, salary FROM nova.public.emp ORDER BY name"},
                headers={"Authorization": f"Bearer {token}"},
            )
            assert answered.status_code == 200, answered.text
            [result] = answered.json()
            assert result["success"], result
            assert result["rows"] == [["ana", None], ["bo", None]]  # eng only, salary masked

    assert nova.opened and set(nova.opened) == {("alice", "analyst", 1)}  # confirmed by assertion
    assert no_starrocks == []
