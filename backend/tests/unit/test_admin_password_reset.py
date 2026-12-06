from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.modules.access_control.security_context import SecurityContext
from app.modules.users import service

ADMIN = SecurityContext("jon", "SECURITYADMIN")


@pytest.mark.parametrize("engine_confirms", [True, False])
async def test_reset_on_starrocks_fences_session_before_parameterized_change(
    monkeypatch, engine_confirms
):
    control = AsyncMock()
    admin = AsyncMock()
    effects = []

    @asynccontextmanager
    async def transaction(actor):
        assert actor == ADMIN
        yield SimpleNamespace(connection=control)
        effects.append("committed")

    async def begin(username):
        assert username == "sara"
        effects.append("fenced")
        return "pending"

    async def finish(username, token):
        assert (username, token) == ("sara", "pending")
        effects.append("finished")

    async def change(statement, **kwargs):
        assert kwargs["params"] == ["Example-only-123"]
        assert kwargs["params"][0] not in statement
        effects.append("changed")
        if not engine_confirms:
            raise TimeoutError()

    monkeypatch.setattr(service, "current_engine", lambda: SimpleNamespace(name="starrocks"))
    monkeypatch.setattr(service, "_admin", lambda: admin)
    admin.change.side_effect = change
    monkeypatch.setattr(service, "independent_transaction", transaction)
    monkeypatch.setattr(
        service.user_service, "get_user_detail", AsyncMock(return_value={"roles": ["FINANCE"]})
    )
    flag = AsyncMock()
    monkeypatch.setattr(service, "set_must_change_password", flag)
    monkeypatch.setattr(service.session_store, "begin_password_reset", begin)
    monkeypatch.setattr(service.session_store, "finish_password_reset", finish)
    request = service.user_service.reset_password(
        "sara", host="%", actor=ADMIN, password="Example-only-123", require_change=True
    )
    if engine_confirms:
        assert await request is None
        assert effects == ["fenced", "changed", "committed", "finished"]
    else:
        with pytest.raises(TimeoutError):
            await request
        assert effects == ["fenced", "changed"]
    flag.assert_awaited_once_with("sara", required=True, actor=ADMIN)


@pytest.mark.parametrize("password", ["12345678901", "a long passphrase", "1" * 1025])
@pytest.mark.parametrize("operation", ["create", "update", "reset", "change"])
async def test_new_password_rule_precedes_db_and_session_effects(monkeypatch, operation, password):
    from app.modules.auth.exceptions import WeakPasswordError
    from app.modules.auth.passwords import PASSWORD_RULE, PasswordRefused
    from app.modules.auth.service import auth_service

    engine = AsyncMock()
    fence = AsyncMock()
    monkeypatch.setattr(service, "_admin", lambda: engine)
    monkeypatch.setattr(service.session_store, "begin_password_reset", fence)
    with pytest.raises((WeakPasswordError, PasswordRefused), match=PASSWORD_RULE):
        if operation == "create":
            await service.user_service.create_user("sara", password)
        elif operation == "update":
            await service.user_service.update_user("sara", password=password)
        elif operation == "reset":
            await service.user_service.reset_password(
                "sara", host="%", actor=ADMIN, password=password
            )
        else:
            await auth_service.change_password("sara", "old", password, password, actor=ADMIN)
    engine.change.assert_not_awaited()
    fence.assert_not_awaited()
