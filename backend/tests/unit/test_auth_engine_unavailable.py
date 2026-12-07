"""A wrong password and an unreachable engine are different answers at sign-in."""

from __future__ import annotations

import asyncmy.errors
import pytest

from app.core.exceptions import StarRocksError
from app.modules.auth import service as auth_service
from app.modules.auth.exceptions import SignInUnavailableError


def connect_failing(error):
    async def connect(**_):
        raise error

    return connect


async def test_a_wrong_password_is_invalid_credentials(monkeypatch):
    monkeypatch.setattr(auth_service.asyncmy, "connect", connect_failing(
        asyncmy.errors.OperationalError(1045, "Access denied")))
    assert await auth_service.AuthService().verify_credentials("alice", "wrong") is False


@pytest.mark.parametrize("error", [
    asyncmy.errors.OperationalError(2003, "Can't connect to MySQL server"),
    asyncmy.errors.OperationalError(1203, "too many connections"),
    ConnectionRefusedError(61, "Connection refused"),
    TimeoutError(),
])
async def test_an_unreachable_engine_is_not_a_wrong_password(monkeypatch, error):
    monkeypatch.setattr(auth_service.asyncmy, "connect", connect_failing(error))
    with pytest.raises(SignInUnavailableError) as raised:
        await auth_service.AuthService().verify_credentials("alice", "right")
    assert raised.value.status_code == 503
    assert "password" not in raised.value.message.lower()


@pytest.mark.parametrize(("error", "unavailable"), [
    (StarRocksError("Connection error: lost"), True),
    (StarRocksError("SQL error: (1203) x", engine_code=1203), True),
    (StarRocksError("SQL error: (1040) x", engine_code=1040), True),
    (StarRocksError("SQL error: (1142) denied", engine_code=1142), False),
    (StarRocksError("SQL error: (1064) syntax", engine_code=1064), False),
    (StarRocksError("SQL error: something"), False),
])
def test_engine_unavailable_is_connection_or_capacity_only(error, unavailable):
    assert error.engine_unavailable is unavailable
