"""A web session that holds no password (ADR-003 D3.3).

On the gateway engine sign-in stores no password in the Redis session: the
app opens the caller's engine session by identity assertion. Such a session
is valid there and nowhere else; a StarRocks session without its password is
expired, as an unreadable one is.
"""

from __future__ import annotations

import fakeredis.aioredis
import pytest
from fastapi.security import HTTPAuthorizationCredentials

from app.core import deps
from app.core.exceptions import SessionExpiredError
from app.core.redis import session_store
from app.core.security import create_access_token
from app.modules.access_control import data_tokens


class _Engine:
    def __init__(self, by_identity: bool) -> None:
        self.signs_in_by_identity = by_identity


GATEWAY, STARROCKS = True, False


@pytest.fixture
async def redis(monkeypatch):
    fake = fakeredis.aioredis.FakeRedis(decode_responses=True)
    monkeypatch.setattr(session_store, "_redis", fake)
    try:
        yield fake
    finally:
        await fake.aclose()


def _on(monkeypatch, by_identity: bool) -> None:
    monkeypatch.setattr("app.sql_frontend.engine.current_engine", lambda: _Engine(by_identity))


async def _session() -> str:
    return await session_store.create(
        "alice", "", ["analyst"], default_role="analyst", active_role="analyst"
    )


async def _request_user(session_id: str) -> dict:
    token = create_access_token("alice", session_id)
    return await deps.get_current_user(
        HTTPAuthorizationCredentials(scheme="Bearer", credentials=token)
    )


async def test_a_gateway_session_without_a_password_authenticates_requests(
    redis, monkeypatch
) -> None:
    _on(monkeypatch, GATEWAY)
    session_id = await _session()
    user = await _request_user(session_id)
    assert (user["username"], user["active_role"]) == ("alice", "analyst")
    assert user["encrypted_password"] == ""


async def test_a_starrocks_session_without_a_password_is_expired(redis, monkeypatch) -> None:
    _on(monkeypatch, STARROCKS)
    session_id = await _session()
    with pytest.raises(SessionExpiredError):
        await _request_user(session_id)
    assert await session_store.get(session_id) is None  # and removed


async def test_a_data_token_binds_to_a_gateway_session_without_a_password(
    redis, monkeypatch
) -> None:
    _on(monkeypatch, GATEWAY)
    session = await data_tokens.resolve_session(await _session())
    assert (session.username, session.active_role) == ("alice", "analyst")
    assert session.encrypted_password == ""


async def test_no_data_token_for_a_starrocks_session_without_a_password(
    redis, monkeypatch
) -> None:
    _on(monkeypatch, STARROCKS)
    with pytest.raises(data_tokens.DataTokenError):
        await data_tokens.resolve_session(await _session())


@pytest.mark.parametrize(
    ("engine", "usable"), [(GATEWAY, True), (STARROCKS, False)], ids=["gateway", "starrocks"]
)
def test_a_tool_runs_as_a_password_less_caller_only_on_the_gateway(
    monkeypatch, engine, usable
) -> None:
    from types import SimpleNamespace

    from app.modules.assistant.tools import catalog_search

    _on(monkeypatch, engine)
    context = SimpleNamespace(
        user={"username": "alice", "encrypted_password": "", "active_role": "analyst"},
        role="analyst", audit_session_id="s1",
    )
    caller = catalog_search._user(context)
    assert (caller is not None) is usable
    if caller is not None:
        assert (caller["username"], caller["active_role"]) == ("alice", "analyst")


def test_a_session_with_its_password_can_connect_on_either_engine(monkeypatch) -> None:
    from app.core.security import session_can_connect

    for engine in (GATEWAY, STARROCKS):
        _on(monkeypatch, engine)
        assert session_can_connect("sealed")
    _on(monkeypatch, STARROCKS)
    assert not session_can_connect("") and not session_can_connect(None)
