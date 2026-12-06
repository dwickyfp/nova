"""The request's engine session dependencies (``app.core.deps``).

``get_user_connection`` opens the caller's own session: on an engine that
signs in by identity it carries the caller's security context and no
password. ``get_starrocks_user_connection`` serves routes whose SQL is
StarRocks syntax, and on such an engine refuses before any session opens.
"""

from __future__ import annotations

from contextlib import asynccontextmanager

import pytest

from app.core import deps
from app.core.exceptions import InsufficientRoleError, LakeSpaceException

USER = {
    "username": "alice",
    "session_id": "sid-alice",
    "roles": ["analyst"],
    "assigned_roles": ["analyst"],
    "active_role": "analyst",
    "security_context_version": 5,
    "encrypted_password": "",
}


class Engine:
    def __init__(self, *, by_identity: bool) -> None:
        self.signs_in_by_identity = by_identity
        self.opened: list[tuple] = []

    def connect_as_caller(self, username, password, *, identity=None):
        self.opened.append((username, password, identity))

        @asynccontextmanager
        async def session():
            yield "session"

        return session()


@pytest.fixture
def engine(request, monkeypatch) -> Engine:
    engine = Engine(by_identity=request.param)
    monkeypatch.setattr(deps, "current_engine", lambda: engine)
    monkeypatch.setattr(deps, "session_password", lambda encrypted: "pw")
    return engine


@pytest.mark.parametrize("engine", [True], indirect=True)
async def test_on_the_gateway_the_session_carries_the_callers_identity(engine) -> None:
    sessions = [s async for s in deps.get_user_connection(USER)]
    assert sessions == ["session"]
    [(username, password, identity)] = engine.opened
    assert (username, password) == ("alice", "")
    assert (
        identity.principal, identity.active_role, identity.security_context_version,
        identity.session_id,
    ) == ("alice", "analyst", 5, "sid-alice")


@pytest.mark.parametrize("engine", [True], indirect=True)
async def test_on_the_gateway_a_session_without_a_valid_role_opens_nothing(engine) -> None:
    stale = {**USER, "active_role": "admin"}  # not one of the assigned roles
    with pytest.raises(InsufficientRoleError):
        _ = [s async for s in deps.get_user_connection(stale)]
    assert engine.opened == []


@pytest.mark.parametrize("engine", [True], indirect=True)
async def test_on_the_gateway_starrocks_routes_refuse_before_a_session(engine) -> None:
    with pytest.raises(LakeSpaceException) as refused:
        _ = [s async for s in deps.get_starrocks_user_connection(USER)]
    assert refused.value.status_code == 501
    assert engine.opened == []


@pytest.mark.parametrize("engine", [False], indirect=True)
async def test_on_starrocks_both_open_the_callers_password_session(engine) -> None:
    assert [s async for s in deps.get_user_connection(USER)] == ["session"]
    assert [s async for s in deps.get_starrocks_user_connection(USER)] == ["session"]
    assert engine.opened == [("alice", "pw", None), ("alice", "pw", None)]
