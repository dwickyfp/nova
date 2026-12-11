"""Scheduled runs on the gateway engine: a signed grant for one run only.

A scheduled Python task run acts as its owner without a password. On the
gateway engine the app signs a grant for the owner, the run's role, the
delegated session and the run (``run_delegation``); the delegated session
holds only while that grant verifies, and a task token only for its own run.
The proxy then opens the owner's gateway session as for any token. Every way
the grant can fail to authorize the run is refused here. The user store and
the gateway are replaced at their boundaries.
"""

from __future__ import annotations

import base64
import time
from unittest.mock import AsyncMock

import fakeredis.aioredis
import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import (
    Encoding,
    NoEncryption,
    PrivateFormat,
)
from pydantic import SecretStr

from app.core.config import settings
from app.core.exceptions import StarRocksError
from app.core.redis import session_store
from app.modules.access_control import data_tokens
from app.modules.access_control.run_delegation import (
    GrantRefused,
    max_lifetime,
    sign_grant,
    verify_grant,
)
from app.modules.task_orchestration import python_task
from app.modules.task_orchestration.execution import NodeExecutionError
from app.proxy import connection as connection_module
from app.proxy.protocol import encode_packet
from app.sql_frontend.engine.assertion import AssertionKey, sign_assertion
from app.sql_frontend.engine.lakespace import EngineIdentityRefused
from tests.unit.test_proxy_engine_login import (  # noqa: F401
    Refused,
    _error,
    certificate,
    engine,
    proxy,
    store,
)
from tests.unit.test_proxy_token_tls_login import _sign_in

RUN = "task-run-1"


def _raw_key(private: Ed25519PrivateKey) -> str:
    return base64.b64encode(
        private.private_bytes(Encoding.Raw, PrivateFormat.Raw, NoEncryption())
    ).decode()


@pytest.fixture
def key(monkeypatch) -> AssertionKey:
    private = Ed25519PrivateKey.generate()
    monkeypatch.setattr(settings, "LAKESPACE_ASSERTION_SIGNING_KEY", SecretStr(_raw_key(private)))
    monkeypatch.setattr(settings, "LAKESPACE_ASSERTION_KEY_ID", "k1")
    return AssertionKey("k1", private)


@pytest.fixture
async def redis(monkeypatch):
    fake = fakeredis.aioredis.FakeRedis(decode_responses=True)
    monkeypatch.setattr(session_store, "_redis", fake)
    monkeypatch.setattr(settings, "NOTEBOOK_SANDBOX_NETWORKS", "127.0.0.0/8")
    try:
        yield fake
    finally:
        await fake.aclose()


@pytest.fixture
def audit(monkeypatch) -> AsyncMock:
    recorded = AsyncMock()
    monkeypatch.setattr(connection_module, "write_audit_log", recorded)
    return recorded


async def _run_token(redis, *, owner="alice", role="finance", run=RUN, subject=None):
    """A scheduled run's delegated session and its task token for ``subject``."""
    session_id = await data_tokens.create_delegated_session(owner, role, 300, run=run)
    subject = subject or run
    await redis.set(f"{data_tokens.TASK.subject_key_prefix}{subject}", "live")
    issued = await data_tokens.mint(
        await data_tokens.resolve_session(session_id), purpose=data_tokens.TASK,
        ttl=300, max_per_principal=4, subject=subject,
    )
    return session_id, issued.token


def _record(session_id: str) -> str:
    return data_tokens.DELEGATED_PREFIX + session_id[len(data_tokens.DELEGATED):]


# ── The grant ────────────────────────────────────────────────────────────


def _grant(key, **overrides) -> str:
    claims = {"owner": "alice", "role": "finance", "session": "delegated:s", "run": RUN,
              "lifetime": 300}
    claims.update(overrides)
    return sign_grant(key, **claims)


def _verify(key, grant, **overrides) -> None:
    claims = {"owner": "alice", "role": "finance", "session": "delegated:s", "run": RUN}
    claims.update(overrides)
    verify_grant(key, grant, **claims)


def test_a_grant_authorizes_exactly_its_run(key) -> None:
    _verify(key, _grant(key))


@pytest.mark.parametrize(
    "claim", [{"owner": "bob"}, {"role": "admin"}, {"session": "delegated:t"}, {"run": "r2"}]
)
def test_a_grant_never_authorizes_another_owner_role_session_or_run(key, claim) -> None:
    with pytest.raises(GrantRefused, match="another run"):
        _verify(key, _grant(key), **claim)


def test_an_expired_grant_is_refused(key) -> None:
    grant = _grant(key, now=int(time.time()) - 400)
    with pytest.raises(GrantRefused, match="expired"):
        _verify(key, grant)


def test_a_grant_from_the_future_is_refused(key) -> None:
    grant = _grant(key, now=int(time.time()) + 60)
    with pytest.raises(GrantRefused, match="not valid yet"):
        _verify(key, grant)


def test_a_grant_signed_with_another_key_is_refused(key) -> None:
    other = AssertionKey("k1", Ed25519PrivateKey.generate())
    with pytest.raises(GrantRefused, match="signature"):
        _verify(key, _grant(other))


def test_a_grant_under_a_retired_kid_is_refused(key) -> None:
    with pytest.raises(GrantRefused, match="key"):
        _verify(key, _grant(AssertionKey("k0", key.private_key)))


def test_an_identity_assertion_is_not_a_grant(key) -> None:
    assertion = sign_assertion(
        key, principal="alice", role="finance", security_context_version=1,
        session="delegated:s",
    )
    with pytest.raises(GrantRefused):
        _verify(key, assertion)


@pytest.mark.parametrize("grant", ["", "a.b", "a.b.c", "x" * 40])
def test_a_malformed_grant_is_refused(key, grant) -> None:
    with pytest.raises(GrantRefused):
        _verify(key, grant)


def test_a_grant_outliving_a_run_is_never_signed(key) -> None:
    with pytest.raises(GrantRefused):
        _grant(key, lifetime=max_lifetime() + 1)
    with pytest.raises(GrantRefused):
        _grant(key, run="")


# ── The proxy login ──────────────────────────────────────────────────────


async def test_a_scheduled_runs_token_opens_the_owners_gateway_session(
    redis, key, proxy, certificate, store, engine, audit  # noqa: F811
) -> None:
    session_id, token = await _run_token(redis)
    raw = await _sign_in(proxy, certificate, "alice", token)
    raw.writer.close()
    assert engine.opened == [("alice", "finance", session_id)]
    assert engine.sessions[0].pinned
    assert store.attempts == []  # a token never reaches the user store


async def _refused(proxy, certificate, store, engine, audit, token, reason) -> None:  # noqa: F811
    with pytest.raises(Refused) as refused:
        await _sign_in(proxy, certificate, "alice", token)
    assert refused.value.code == 1045
    assert engine.opened == [] and store.attempts == []
    assert audit.await_args.kwargs["status"] == "DENIED"
    assert reason in audit.await_args.kwargs["error_message"]


async def test_a_session_record_without_its_grant_is_refused(
    redis, key, proxy, certificate, store, engine, audit  # noqa: F811
) -> None:
    session_id, token = await _run_token(redis)
    await redis.hdel(_record(session_id), "grant")
    await _refused(proxy, certificate, store, engine, audit, token, "malformed")


@pytest.mark.parametrize(
    ("change", "reason"),
    [
        ({"owner": "bob"}, "another run"),
        ({"run": "task-run-2"}, "another run"),
        ({"now": int(time.time()) - 400}, "expired"),
    ],
)
async def test_a_rewritten_grant_is_refused(
    redis, key, proxy, certificate, store, engine, audit, change, reason  # noqa: F811
) -> None:
    session_id, token = await _run_token(redis)
    claims = {"owner": "alice", "role": "finance", "session": session_id, "run": RUN,
              "lifetime": 300, **change}
    await redis.hset(_record(session_id), "grant", sign_grant(key, **claims))
    await _refused(proxy, certificate, store, engine, audit, token, reason)


async def test_a_grant_signed_outside_the_deployment_is_refused(
    redis, key, proxy, certificate, store, engine, audit  # noqa: F811
) -> None:
    session_id, token = await _run_token(redis)
    forged = sign_grant(AssertionKey("k1", Ed25519PrivateKey.generate()), owner="alice",
                        role="finance", session=session_id, run=RUN, lifetime=300)
    await redis.hset(_record(session_id), "grant", forged)
    await _refused(proxy, certificate, store, engine, audit, token, "signature")


async def test_a_token_for_another_run_than_its_grant_is_refused(
    redis, key, proxy, certificate, store, engine, audit  # noqa: F811
) -> None:
    _, token = await _run_token(redis, subject="task-run-2")
    await _refused(proxy, certificate, store, engine, audit, token, "another run")


async def test_a_token_after_its_run_ended_is_refused(
    redis, key, proxy, certificate, store, engine, audit  # noqa: F811
) -> None:
    session_id, token = await _run_token(redis)
    await data_tokens.end_delegated_session(session_id)
    await _refused(proxy, certificate, store, engine, audit, token, "ended")


async def test_a_privileged_owner_is_never_delegated_to(
    redis, key, proxy, certificate, store, engine, audit  # noqa: F811
) -> None:
    _, token = await _run_token(redis, owner="lakespace_admin", role="accountadmin")
    with pytest.raises(Refused):
        await _sign_in(proxy, certificate, "lakespace_admin", token)
    assert engine.opened == []
    assert "Privileged" in audit.await_args.kwargs["error_message"]


async def test_an_open_connection_ends_when_its_grant_stops_holding(
    redis, key, proxy, certificate, store, engine, audit  # noqa: F811
) -> None:
    session_id, token = await _run_token(redis)
    raw = await _sign_in(proxy, certificate, "alice", token)
    try:
        await redis.hdel(_record(session_id), "grant")
        raw.writer.write(encode_packet(b"\x03SELECT 1", 0))  # COM_QUERY
        await raw.writer.drain()
        _, answer = await raw.read()
        assert _error(answer)[0] == 1045
        assert await raw.reader.read() == b""
    finally:
        raw.writer.close()


async def test_no_delegated_session_without_a_signing_key(redis, monkeypatch, engine) -> None:  # noqa: F811
    monkeypatch.setattr(settings, "LAKESPACE_ASSERTION_SIGNING_KEY", SecretStr(""))
    with pytest.raises(data_tokens.DataTokenError):
        await data_tokens.create_delegated_session("alice", "finance", 300, run=RUN)
    assert await redis.keys(data_tokens.DELEGATED_PREFIX + "*") == []


# ── The scheduled run ────────────────────────────────────────────────────


async def test_a_scheduled_run_proves_the_owner_on_the_gateway_first(
    redis, key, engine  # noqa: F811
) -> None:
    async with python_task._granted_run("alice", "finance", RUN, 300) as session:
        assert (session.username, session.active_role, session.run) == ("alice", "finance", RUN)
        assert engine.opened == [("alice", "finance", session.session_id)]
    with pytest.raises(data_tokens.DataTokenError):  # the run's session ends with it
        await data_tokens.resolve_session(session.session_id)


@pytest.mark.parametrize(
    ("failure", "message"),
    [(EngineIdentityRefused(), "cannot run it as role"),
     (StarRocksError("gateway unreachable"), "unavailable")],
)
async def test_a_run_the_gateway_does_not_accept_never_gets_a_session(
    redis, key, engine, failure, message  # noqa: F811
) -> None:
    engine.refuse = failure
    with pytest.raises(NodeExecutionError, match=message):
        async with python_task._granted_run("alice", "finance", RUN, 300):
            pytest.fail("the run went ahead")
    assert await redis.keys(data_tokens.DELEGATED_PREFIX + "*") == []


@pytest.mark.parametrize("owner", ["root", "lakespace_admin", "not a name"])
async def test_privileged_or_invalid_owners_are_refused_before_any_session(
    redis, key, engine, owner  # noqa: F811
) -> None:
    with pytest.raises(NodeExecutionError):
        async with python_task._granted_run(owner, "finance", RUN, 300):
            pytest.fail("the run went ahead")
    assert engine.opened == []
    assert await redis.keys(data_tokens.DELEGATED_PREFIX + "*") == []
