"""Gateway readiness and the session time zone under ``LAKESPACE_ENGINE=nova``.

The stand-in answers lakespace-gateway's ``Ready`` action as the gateway does
(engine/crates/lakespace-gateway/src/flight.rs): no session, ``Unavailable`` until
it serves, the canonical name of a known time zone, ``InvalidArgument`` for an
unknown one. StarRocks stays the default engine and its lifecycle is unchanged.
LakeSpace's lifecycle needs no StarRocks: it neither starts nor asks the StarRocks
administration.
"""

from __future__ import annotations

import shutil
import tempfile
from contextlib import asynccontextmanager

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from app.sql_frontend.engine import lakespace
from app.sql_frontend.engine.admin import StarRocksAdmin
from app.sql_frontend.engine.assertion import AssertionKey
from app.sql_frontend.engine.gateway import GatewayClient, GatewayFailure
from app.sql_frontend.engine.lakespace import (
    GatewayNotReady,
    LakeSpaceEngine,
    LakeSpaceLifecycleAdmin,
)
from tests.unit.test_gateway_client import FakeGateway


@pytest.fixture
def server():
    fake = FakeGateway()  # runs from construction; see test_gateway_client.server
    try:
        yield fake
    finally:
        fake.shutdown()
        shutil.rmtree(fake._directory, ignore_errors=True)


@pytest.fixture
def client(server):
    connected = GatewayClient(server.uri, timeout_seconds=5)
    try:
        yield connected
    finally:
        connected.close()


class SystemAdmin:
    """The StarRocks administration LakeSpace still uses for ``NOVA_SYSTEM``."""

    def __init__(self, purpose: str = "engine_lifecycle") -> None:
        self.purpose = purpose
        self.calls: list[str] = []

    async def start(self) -> None:
        self.calls.append("start")

    async def stop(self) -> None:
        self.calls.append("stop")

    async def apply_global_time_zone(self) -> None:
        self.calls.append("global_time_zone")

    async def execute(self, sql, params=None) -> dict:
        self.calls.append(f"execute {sql}")
        return {"rows": [[1]]}


class SystemEngine:
    def __init__(self) -> None:
        self.admins: dict[str, SystemAdmin] = {}

    def admin(self, purpose: str) -> SystemAdmin:
        return self.admins.setdefault(purpose, SystemAdmin(purpose))


def _engine(client: GatewayClient) -> tuple[LakeSpaceEngine, SystemEngine]:
    system = SystemEngine()
    key = AssertionKey("k1", Ed25519PrivateKey.generate())
    return LakeSpaceEngine(client, key, system=system), system  # type: ignore[arg-type]


@pytest.fixture
def quick_wait(monkeypatch):
    monkeypatch.setattr(lakespace, "GATEWAY_READY_WAIT_SECONDS", 0.2)
    monkeypatch.setattr(lakespace, "GATEWAY_READY_INTERVAL_SECONDS", 0.02)


@pytest.fixture
def jakarta(monkeypatch):
    from app.core.config import settings

    monkeypatch.setattr(settings, "LAKESPACE_TIMEZONE", "Asia/Jakarta", raising=False)


# ── the client ─────────────────────────────────────────────────────────


def test_ready_needs_no_session_and_answers_the_zone_name(server, client) -> None:
    assert client.ready() == ""
    assert client.ready("Asia/Jakarta") == "Asia/Jakarta"
    assert server.sessions == set()


def test_a_gateway_not_ready_is_unreachable_and_an_unknown_zone_is_refused(
    server, client
) -> None:
    server.not_ready = "not listening yet"
    with pytest.raises(GatewayFailure) as not_ready:
        client.ready("UTC")
    assert not_ready.value.unreachable
    assert "not listening yet" in not_ready.value.message

    server.not_ready = None
    with pytest.raises(GatewayFailure) as unknown:
        client.ready("Mars/Olympus")
    assert not unknown.value.unreachable


def test_an_unreachable_gateway_is_not_ready() -> None:
    # A short socket path (Unix sockets allow ~100 bytes) that nothing serves.
    directory = tempfile.mkdtemp(prefix="nova-")
    absent = GatewayClient(f"grpc+unix://{directory}/none.sock", timeout_seconds=1)
    try:
        with pytest.raises(GatewayFailure) as failure:
            absent.ready()
        assert failure.value.unreachable
    finally:
        absent.close()
        shutil.rmtree(directory, ignore_errors=True)


# ── the lifecycle ──────────────────────────────────────────────────────


def test_only_the_lifecycle_purpose_asks_the_gateway(client) -> None:
    engine, system = _engine(client)
    assert isinstance(engine.admin("engine_lifecycle"), LakeSpaceLifecycleAdmin)
    assert engine.admin("engine_lifecycle").purpose == "engine_lifecycle"
    assert engine.admin("system_metadata") is system.admins["system_metadata"]


def test_starrocks_lifecycle_is_unchanged() -> None:
    from app.sql_frontend.engine.starrocks import StarRocksEngine

    assert type(StarRocksEngine().admin("engine_lifecycle")) is StarRocksAdmin


async def test_scheduler_reads_the_gateway_session_timezone(client, jakarta, monkeypatch) -> None:
    from app.modules.task_orchestration.repository import task_orchestration_repository

    engine, system = _engine(client)
    monkeypatch.setattr("app.sql_frontend.engine.current_engine", lambda: engine)
    assert await task_orchestration_repository.get_engine_timezone() == "Asia/Jakarta"
    assert system.admins["engine_lifecycle"].calls == []


async def test_start_fails_closed_while_the_gateway_is_not_ready(
    server, client, quick_wait, jakarta
) -> None:
    server.not_ready = "policy store unreachable"
    engine, system = _engine(client)
    with pytest.raises(GatewayNotReady, match="is not ready: .*policy store unreachable"):
        await engine.admin("engine_lifecycle").start()
    # It asked more than once within the bound, and never touched StarRocks.
    assert len(server.ready_asked) > 1
    assert system.admins["engine_lifecycle"].calls == []


async def test_start_waits_for_the_gateway_and_checks_the_configured_zone(
    server, client, quick_wait, jakarta, monkeypatch
) -> None:
    server.not_ready = "not listening yet"
    real = client.ready

    def becomes_ready(zone: str = "") -> str:
        if len(server.ready_asked) == 2:
            server.not_ready = None
        return real(zone)

    monkeypatch.setattr(client, "ready", becomes_ready)
    engine, system = _engine(client)
    await engine.admin("engine_lifecycle").start()
    assert server.ready_asked[-1] == "Asia/Jakarta"
    assert system.admins["engine_lifecycle"].calls == []


async def test_start_refuses_a_zone_the_gateway_does_not_know_without_waiting(
    server, client, quick_wait, monkeypatch
) -> None:
    from app.core.config import settings

    monkeypatch.setattr(settings, "LAKESPACE_TIMEZONE", "Mars/Olympus", raising=False)
    engine, system = _engine(client)
    with pytest.raises(GatewayNotReady, match="refuses the configured time zone") as refused:
        await engine.admin("engine_lifecycle").start()
    assert not refused.value.waiting
    assert server.ready_asked == ["Mars/Olympus"]
    assert system.admins["engine_lifecycle"].calls == []


async def test_the_time_zone_check_asks_the_gateway_not_the_frontend(
    server, client, jakarta
) -> None:
    engine, system = _engine(client)
    await engine.admin("engine_lifecycle").apply_global_time_zone()
    assert server.ready_asked == ["Asia/Jakarta"]
    assert "global_time_zone" not in system.admins["engine_lifecycle"].calls

    server.not_ready = "draining"
    with pytest.raises(GatewayNotReady):
        await engine.admin("engine_lifecycle").apply_global_time_zone()


async def test_readiness_is_the_gateways_alone(server, client) -> None:
    from app.core.exceptions import StarRocksError

    engine, system = _engine(client)
    lifecycle = engine.admin("engine_lifecycle")
    assert (await lifecycle.execute("select  1"))["rows"] == [[1]]
    server.not_ready = "draining"
    with pytest.raises(GatewayNotReady):
        await lifecycle.execute("SELECT 1")
    # Lifecycle administration runs nothing else, and never on StarRocks.
    for sql, params in (("SHOW DATABASES", None), ("SELECT 1", [1])):
        with pytest.raises(StarRocksError):
            await lifecycle.execute(sql, params)
    assert system.admins["engine_lifecycle"].calls == []


async def test_stop_closes_the_starrocks_pool_a_surface_opened(client) -> None:
    engine, system = _engine(client)
    await engine.admin("engine_lifecycle").stop()
    assert system.admins["engine_lifecycle"].calls == ["stop"]


async def test_the_api_does_not_start_while_the_gateway_is_not_ready(
    server, client, quick_wait, monkeypatch
) -> None:
    from fastapi import FastAPI

    from app import main

    server.not_ready = "not listening yet"
    engine, system = _engine(client)
    later: list[str] = []

    async def resolve() -> None:
        later.append("capabilities")

    async def init() -> None:
        later.append("session store")

    monkeypatch.setattr(main, "current_engine", lambda: engine)
    monkeypatch.setattr(engine, "capabilities", resolve)
    monkeypatch.setattr(main.session_store, "init", init)

    @asynccontextmanager
    async def serving():
        async with main._serve(FastAPI(), "api", "api"):
            later.append("serving")
            yield

    with pytest.raises(GatewayNotReady):
        async with serving():
            pass
    assert later == []
    assert system.admins["engine_lifecycle"].calls == []


# ── the session time zone ─────────────────────────────────────────────


def _open(server, client, monkeypatch, zone: str | None):
    monkeypatch.setattr(lakespace, "sign_assertion", lambda *a, **k: server.accepted_assertion)
    return lakespace.open_lakespace_session(
        client, AssertionKey("k1", Ed25519PrivateKey.generate()),
        principal="alice", role="ANALYST", security_context_version=7, session="sid-1",
        time_zone=zone,
    )


def test_a_session_takes_the_time_zone_when_it_opens(server, client, monkeypatch) -> None:
    _open(server, client, monkeypatch, "Asia/Jakarta")
    assert server.statements == [
        ("CommandStatementUpdate", "ALTER SESSION SET TIMEZONE = 'Asia/Jakarta'")
    ]


def test_the_zone_is_a_quoted_string(server, client, monkeypatch) -> None:
    _open(server, client, monkeypatch, "it's")
    assert server.statements[-1][1] == "ALTER SESSION SET TIMEZONE = 'it''s'"


def test_a_session_that_cannot_take_the_zone_is_closed(server, client, monkeypatch) -> None:
    def refuse(context, descriptor, reader, writer):
        raise GatewayFailure("TIMEZONE needs a time zone name")

    monkeypatch.setattr(server, "do_put", refuse)
    with pytest.raises(GatewayFailure):
        _open(server, client, monkeypatch, "Mars/Olympus")
    assert server.closed and not server.sessions


def test_without_a_zone_nothing_is_pinned(server, client, monkeypatch) -> None:
    _open(server, client, monkeypatch, None)
    assert server.statements == []


def test_the_engine_opens_each_session_in_the_configured_zone(
    client, jakarta, monkeypatch
) -> None:
    from app.modules.access_control.security_context import SecurityContext

    opened: list[dict] = []

    def record(*args, **kwargs):
        opened.append(kwargs)
        return lakespace.LakeSpaceSession(kwargs["principal"], kwargs["role"], object())  # type: ignore[arg-type]

    monkeypatch.setattr(lakespace, "open_lakespace_session", record)
    engine, _ = _engine(client)
    engine._open(SecurityContext(principal="alice", active_role="ANALYST", session_id="sid-1",
                                 security_context_version=4))
    assert opened[0]["time_zone"] == "Asia/Jakarta"
