"""A dataset read runs every statement on one engine session as the caller."""

from __future__ import annotations

from contextlib import asynccontextmanager

import pytest

from app.core.exceptions import SessionExpiredError, StarRocksError
from app.core.security import encrypt_password
from app.modules.query.service import delegated_connection, delegated_connection_for
from app.modules.viz import dataset_service

pytestmark = pytest.mark.engine_session


def user(name="alice"):
    return {"username": name, "encrypted_password": encrypt_password("secret")}


class IdentityEngine:
    """An engine that signs sessions in by the caller's identity (the gateway)."""

    def __init__(self) -> None:
        self.opened: list[tuple[str, str, int]] = []
        self.open = 0
        self.fail: Exception | None = None

    def connect_as_caller(self, username, password, *, database=None, identity=None):
        assert password == ""  # never the stored password

        @asynccontextmanager
        async def session():
            if self.fail is not None:
                raise self.fail
            self.opened.append(
                (identity.principal, identity.active_role, identity.security_context_version)
            )
            self.open += 1
            try:
                yield object()
            finally:
                self.open -= 1

        return session()


def gateway_user(name="alice"):
    # No stored password: the gateway engine never needs one.
    return {
        "username": name, "session_id": "sid-" + name, "assigned_roles": ["analyst"],
        "active_role": "analyst", "security_context_version": 4,
    }


@pytest.fixture
def identity_engine(monkeypatch) -> IdentityEngine:
    engine = IdentityEngine()
    monkeypatch.setattr(dataset_service, "current_engine", lambda: engine)
    return engine


async def test_a_scheduled_runs_worker_session_is_kept(identity_engine):
    worker = object()
    with delegated_connection("alice", worker):
        async with dataset_service.held_engine_session(gateway_user()):
            assert delegated_connection_for("alice") is worker
    assert identity_engine.opened == []


async def test_the_gateway_engine_holds_one_session_by_identity(identity_engine):
    async with dataset_service.held_engine_session(gateway_user()):
        held = delegated_connection_for("alice")
        assert held is not None and delegated_connection_for("bob") is None
        assert identity_engine.open == 1
    assert identity_engine.opened == [("alice", "analyst", 4)]
    assert identity_engine.open == 0 and delegated_connection_for("alice") is None


async def test_an_identity_the_gateway_refuses_ends_the_session(identity_engine):
    from app.sql_frontend.engine.lakespace import EngineIdentityRefused

    identity_engine.fail = EngineIdentityRefused()
    with pytest.raises(SessionExpiredError):
        async with dataset_service.held_engine_session(gateway_user()):
            pass
    assert delegated_connection_for("alice") is None


async def test_a_session_without_one_active_role_opens_nothing(identity_engine):
    broken = {**gateway_user(), "active_role": "admin"}  # not an assigned role
    with pytest.raises(SessionExpiredError):
        async with dataset_service.held_engine_session(broken):
            pass
    assert identity_engine.opened == []


async def test_an_unavailable_gateway_is_not_a_refusal(identity_engine):
    from app.sql_frontend.engine.gateway import GatewayFailure
    from app.sql_frontend.engine.lakespace import _engine_error

    identity_engine.fail = _engine_error(GatewayFailure("failed to connect", unreachable=True))
    with pytest.raises(StarRocksError) as raised:
        async with dataset_service.held_engine_session(gateway_user()):
            pass
    assert raised.value.engine_unavailable
