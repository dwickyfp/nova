from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi import HTTPException

from app.modules.users import router
from app.modules.users.schemas import UserLockChange


async def test_starrocks_lock_request_leaves_inactive_store_untouched(monkeypatch):
    monkeypatch.setattr(router, "current_engine", lambda: SimpleNamespace(name="starrocks"))
    transaction = Mock()
    monkeypatch.setattr(router, "metadata_transaction", transaction)
    with pytest.raises(HTTPException) as refused:
        await router.set_account_lock("sara", UserLockChange(locked=True, expected_revision=3), {})
    assert refused.value.status_code == 409
    transaction.assert_not_called()


@pytest.mark.parametrize("protected", [False, True])
async def test_serving_store_lock_preserves_revision_and_protected_accounts(monkeypatch, protected):
    monkeypatch.setattr(router, "current_engine", lambda: SimpleNamespace(name="nova"))
    repo = AsyncMock()
    repo.user.return_value = {
        "user_name": "sara", "roles": ["accountadmin" if protected else "analyst"],
        "default_role": "analyst", "locked": False, "revision": 6, "has_password": True,
    }
    repo.set_locked.return_value = 7

    @asynccontextmanager
    async def transaction(actor):
        assert actor.principal == "jon"
        yield SimpleNamespace(connection=object())

    monkeypatch.setattr(router, "metadata_transaction", transaction)
    monkeypatch.setattr(router, "LakeSpaceUserRepository", lambda conn, actor: repo)
    change = UserLockChange(locked=True, expected_revision=6)
    user = {"username": "jon", "roles": ["SECURITYADMIN"], "active_role": "SECURITYADMIN"}
    if protected:
        with pytest.raises(HTTPException) as refused:
            await router.set_account_lock("sara", change, user)
        assert refused.value.status_code == 403
        repo.set_locked.assert_not_awaited()
    else:
        assert await router.set_account_lock("sara", change, user) == {
            "locked": True, "lock_revision": 7,
        }
        repo.set_locked.assert_awaited_once_with("sara", True, expected_revision=6)
