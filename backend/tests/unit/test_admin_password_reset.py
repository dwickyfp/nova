from unittest.mock import AsyncMock

import pytest

from app.modules.access_control.security_context import SecurityContext
from app.modules.users import service

ADMIN = SecurityContext("jon", "SECURITYADMIN")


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
