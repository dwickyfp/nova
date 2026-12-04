"""A sandbox's data token on the gateway engine's TLS login.

Notebook and task sandboxes sign in to the proxy with a data token bound to a
web session. On the gateway engine the login is TLS with the password sent in
full, so the proxy compares the token itself, before the user store: a token
never counts as a failed sign-in. The gateway session is opened for the
token's own identity, its role is pinned, and each command re-checks the
binding. The user store and the gateway are replaced at their boundaries.
"""

from __future__ import annotations

from unittest.mock import AsyncMock

import fakeredis.aioredis
import pytest

from app.core.config import settings
from app.core.redis import session_store
from app.core.security import encrypt_password
from app.modules.access_control import data_tokens
from app.proxy import connection as connection_module
from app.proxy.protocol import encode_packet
from app.sql_frontend.engine.nova import EngineIdentityRefused
from tests.unit.test_proxy_engine_login import (  # noqa: F401
    PASSWORD,
    Raw,
    Refused,
    _error,
    _raw,
    _response,
    certificate,
    engine,
    proxy,
    store,
)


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


async def _web_session(role: str = "finance") -> str:
    return await session_store.create(
        "alice", encrypt_password("unused"), ["finance", "marketing"],
        default_role="marketing", active_role=role,
    )


async def _token(redis, session_id: str, *, purpose=data_tokens.NOTEBOOK) -> str:
    await redis.set(f"{purpose.subject_key_prefix}rt-1", "live")
    issued = await data_tokens.mint(
        await data_tokens.resolve_session(session_id), purpose=purpose,
        ttl=300, max_per_principal=4, subject="rt-1",
    )
    return issued.token


async def _sign_in(proxy, certificate, user: str, password: str) -> Raw:  # noqa: F811
    """Sign in over TLS with the password in full; the open connection, or ``Refused``."""
    raw, _ = await _raw(proxy, certificate)
    await raw.write(_response(user, b"\x07" * 32, b"caching_sha2_password"), 2)
    await raw.read()  # perform_full_authentication
    await raw.write(password.encode() + b"\x00", 4)
    _, answer = await raw.read()
    if answer[0] == 0xFF:
        raw.writer.close()
        raise Refused(*_error(answer))
    assert answer[0] == 0x00, answer
    return raw


async def test_a_notebook_token_opens_the_web_sessions_identity(
    redis, proxy, certificate, store, engine  # noqa: F811
):
    session_id = await _web_session()
    raw = await _sign_in(proxy, certificate, "alice", await _token(redis, session_id))
    raw.writer.close()
    assert engine.opened == [("alice", "finance", session_id)]
    assert store.attempts == []  # the user store never saw the token
    assert engine.sessions[0].pinned  # never renewed under the sandbox's transaction


async def test_a_task_token_signs_in_the_same_way(
    redis, proxy, certificate, store, engine  # noqa: F811
):
    session_id = await _web_session()
    token = await _token(redis, session_id, purpose=data_tokens.TASK)
    (await _sign_in(proxy, certificate, "alice", token)).writer.close()
    assert engine.opened == [("alice", "finance", session_id)]


async def test_a_token_from_outside_the_sandbox_networks_goes_to_the_user_store(
    redis, proxy, certificate, store, engine, monkeypatch  # noqa: F811
):
    token = await _token(redis, await _web_session())
    monkeypatch.setattr(settings, "NOTEBOOK_SANDBOX_NETWORKS", "10.99.0.0/16")
    with pytest.raises(Refused) as refused:
        await _sign_in(proxy, certificate, "alice", token)
    assert refused.value.code == 1045
    assert store.attempts == [("alice", False)] and engine.opened == []


async def test_a_users_own_password_still_signs_in_from_a_sandbox(
    redis, proxy, certificate, store, engine  # noqa: F811
):
    await _token(redis, await _web_session())
    (await _sign_in(proxy, certificate, "alice", PASSWORD)).writer.close()
    assert store.attempts == [("alice", True)]
    assert engine.opened[0][:2] == ("alice", "analyst")


async def test_a_token_from_a_changed_session_is_refused_and_audited(
    redis, proxy, certificate, store, engine, audit  # noqa: F811
):
    session_id = await _web_session()
    token = await _token(redis, session_id)
    await session_store.set_active_role(session_id, "marketing")
    with pytest.raises(Refused) as refused:
        await _sign_in(proxy, certificate, "alice", token)
    assert refused.value.code == 1045 and "alice" in refused.value.message
    assert engine.opened == [] and store.attempts == []
    assert audit.await_args.kwargs["status"] == "DENIED"
    assert "changed" in audit.await_args.kwargs["error_message"]


async def test_a_token_of_a_stopped_runtime_is_refused(
    redis, proxy, certificate, store, engine, audit  # noqa: F811
):
    token = await _token(redis, await _web_session())
    await redis.delete(f"{data_tokens.NOTEBOOK.subject_key_prefix}rt-1")
    with pytest.raises(Refused):
        await _sign_in(proxy, certificate, "alice", token)
    assert engine.opened == []


async def test_a_background_runs_token_is_refused_on_the_gateway_engine(
    redis, proxy, certificate, store, engine, audit  # noqa: F811
):
    delegated = await data_tokens.create_delegated_session("alice", "finance", 300)
    token = await _token(redis, delegated, purpose=data_tokens.TASK)
    with pytest.raises(Refused) as refused:
        await _sign_in(proxy, certificate, "alice", token)
    assert refused.value.code == 1045
    assert engine.opened == [] and store.attempts == []
    assert "Background runs" in audit.await_args.kwargs["error_message"]


async def test_a_role_the_gateway_refuses_ends_the_token_login(
    redis, proxy, certificate, store, engine, audit  # noqa: F811
):
    engine.refuse = EngineIdentityRefused()
    with pytest.raises(Refused) as refused:
        await _sign_in(proxy, certificate, "alice", await _token(redis, await _web_session()))
    assert refused.value.code == 1045
    assert audit.await_args.kwargs["status"] == "DENIED"


async def test_another_users_token_is_not_accepted_for_alice(
    redis, proxy, certificate, store, engine  # noqa: F811
):
    bob = await session_store.create(
        "bob", encrypt_password("unused"), ["finance"], default_role="finance",
        active_role="finance",
    )
    token = await _token(redis, bob)
    with pytest.raises(Refused):
        await _sign_in(proxy, certificate, "alice", token)
    assert store.attempts == [("alice", False)] and engine.opened == []


async def test_a_role_switch_ends_an_open_token_connection_at_its_next_command(
    redis, proxy, certificate, store, engine, audit  # noqa: F811
):
    session_id = await _web_session()
    raw = await _sign_in(proxy, certificate, "alice", await _token(redis, session_id))
    try:
        await session_store.set_active_role(session_id, "marketing")
        raw.writer.write(encode_packet(b"\x03SELECT 1", 0))  # COM_QUERY
        await raw.writer.drain()
        _, answer = await raw.read()
        assert _error(answer)[0] == 1045
        assert await raw.reader.read() == b""  # and the connection is closed
    finally:
        raw.writer.close()
