from unittest.mock import AsyncMock

import pytest

from app.modules.access_control.security_context import SecurityContext

ADMIN = SecurityContext("jon", "SECURITYADMIN")


@pytest.mark.parametrize("password", ["12345678901", "a long passphrase", "1" * 1025])
async def test_new_password_rule_precedes_the_user_store(monkeypatch, password):
    from app.modules.auth import service
    from app.modules.auth.exceptions import WeakPasswordError
    from app.modules.auth.passwords import PASSWORD_RULE

    store = AsyncMock()
    monkeypatch.setattr(service.AuthService, "_change_own_password_in_user_store", store)
    with pytest.raises(WeakPasswordError, match=PASSWORD_RULE):
        await service.auth_service.change_password(
            "jon", "old", password, password, actor=ADMIN
        )
    store.assert_not_awaited()


class _Users:
    """The user store for one user, ``sara``, recording password writes."""

    fail = False
    written: list = []

    def __init__(self, connection, actor) -> None:
        _Users.written = []

    async def user(self, name):
        return {"revision": 3} if name == "sara" else None

    async def set_password(self, name, password, *, expected_revision):
        if _Users.fail:
            raise RuntimeError("store unavailable")
        _Users.written.append((name, expected_revision))
        return expected_revision + 1


@pytest.fixture
async def admin(monkeypatch):
    from contextlib import asynccontextmanager
    from types import SimpleNamespace

    from fakeredis.aioredis import FakeRedis

    from app.core.redis import session_store
    from app.modules.users import lakespace_users

    @asynccontextmanager
    async def transaction(actor):
        yield object()

    _Users.fail = False
    monkeypatch.setattr(
        lakespace_users, "metadata_db", lambda: SimpleNamespace(transaction=transaction)
    )
    monkeypatch.setattr(lakespace_users, "LakeSpaceUserRepository", _Users)
    async with FakeRedis(decode_responses=True) as redis:
        monkeypatch.setattr(session_store, "_redis", redis)
        session = await session_store.create(
            "sara", "", ["analyst"], default_role="analyst", active_role="analyst"
        )
        yield lakespace_users.lakespace_user_admin, session_store, session


async def test_an_admin_reset_ends_the_users_sessions(admin):
    service, store, session = admin
    await service.reset_password(ADMIN, "sara")
    assert _Users.written == [("sara", 3)]
    assert await store.get(session) is None
    # The reset finished: the user can sign in again with the new password.
    assert not (await store.credential_epoch("sara")).startswith("pending:")


async def test_a_reset_the_store_did_not_confirm_keeps_sign_in_refused(admin):
    service, store, session = admin
    _Users.fail = True
    with pytest.raises(RuntimeError):
        await service.reset_password(ADMIN, "sara")
    assert await store.get(session) is None
    assert (await store.credential_epoch("sara")).startswith("pending:")


async def test_a_password_set_by_update_ends_the_users_sessions(admin):
    from app.modules.users.schemas import UserUpdate

    service, store, session = admin
    assert await service.update(ADMIN, "sara", UserUpdate(password="a new passphrase")) == [
        "SET PASSWORD"
    ]
    assert await store.get(session) is None
    assert not (await store.credential_epoch("sara")).startswith("pending:")
