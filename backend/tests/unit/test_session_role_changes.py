"""Open sessions follow role changes (USER_STORE.md, "Sessions and role changes").

The session store side, with fakeredis: the role epoch fence, the one-session
update that clears a revoked active role and advances the security context
version, the fail-closed read of an unconfirmed session, the request that
re-reads the store, choosing a role again, sign-in reading the epoch first,
and a notebook token bound to the earlier version.
"""

from __future__ import annotations

import fakeredis.aioredis
import pytest
from fastapi.security import HTTPAuthorizationCredentials

from app.core import deps
from app.core.exceptions import SessionExpiredError
from app.core.redis import ROLE_EPOCH_PREFIX, SESSION_PREFIX, WORKSHEET_SESSION_PREFIX, SessionStore
from app.modules.access_control import data_tokens
from app.modules.auth import service as service_module
from app.modules.auth import session_roles
from app.modules.auth.service import AuthService


@pytest.fixture
async def store():
    instance = SessionStore()
    instance._redis = fakeredis.aioredis.FakeRedis(decode_responses=True)
    try:
        yield instance
    finally:
        await instance.close()


async def _session(store, active="analyst", roles=("analyst", "reader"), epoch=None):
    return await store.create(
        "ana", "", sorted(roles), default_role="reader", active_role=active,
        role_epoch=epoch if epoch is not None else await store.role_epoch("ana"),
    )


async def test_a_revoked_active_role_is_cleared_and_the_version_advances(store):
    sid = await _session(store)
    await store._redis.hset(WORKSHEET_SESSION_PREFIX + sid, "file", "state of analyst")
    token = await store.begin_role_change(["ana"])
    assert await store.finish_role_change("ana", token)
    epoch = await store.role_epoch("ana")
    assert await store.apply_roles(
        sid, "ana", roles=["reader"], default_role="reader", epoch=epoch) == (2, None)
    state = await store.get(sid)
    assert (state["roles"], state["active_role"], state["security_context_version"],
            state["roles_confirmed"]) == (["reader"], None, 2, True)
    # The worksheet state belonged to the revoked role.
    assert not await store._redis.exists(WORKSHEET_SESSION_PREFIX + sid)
    # Applying the same state again changes nothing.
    assert await store.apply_roles(
        sid, "ana", roles=["reader"], default_role="reader", epoch=epoch) == (2, None)


async def test_a_session_on_another_role_keeps_it_under_a_new_version(store):
    sid = await _session(store, active="reader")
    token = await store.begin_role_change(["ana"])
    await store.finish_role_change("ana", token)
    assert await store.apply_roles(
        sid, "ana", roles=["reader"], default_role="reader",
        epoch=await store.role_epoch("ana")) == (2, "reader")
    assert (await store.get(sid))["active_role"] == "reader"


async def test_an_unconfirmed_session_has_no_active_role(store):
    sid = await _session(store)
    other = await store.create("bob", "", ["analyst"], default_role="analyst",
                               active_role="analyst")
    token = await store.begin_role_change(["ana"])
    # While the change commits, and after it until the session takes it.
    for _ in range(2):
        state = await store.get(sid)
        assert state["roles_confirmed"] is False and state["active_role"] is None
        assert state["roles"] == ["analyst", "reader"]
        await store.finish_role_change("ana", token)
    # Another user's session is untouched.
    assert (await store.get(other))["active_role"] == "analyst"


async def test_a_session_from_before_role_epochs_is_confirmed(store):
    sid = await _session(store)
    await store._redis.hdel(SESSION_PREFIX + sid, "role_epoch")
    assert (await store.get(sid))["active_role"] == "analyst"


async def test_a_newer_change_keeps_its_own_fence(store):
    older = await store.begin_role_change(["ana"])
    newer = await store.begin_role_change(["ana"])
    assert not await store.finish_role_change("ana", older)
    assert await store.role_epoch("ana") == f"pending:{newer}"
    assert await store.finish_role_change("ana", newer)
    assert await store.role_epoch("ana") == newer
    # A session that read the epoch while the change was pending never confirms it.
    sid = await _session(store, epoch=f"pending:{newer}")
    assert (await store.get(sid))["roles_confirmed"] is False


async def test_apply_roles_reports_a_missing_session(store):
    assert await store.apply_roles(
        "gone", "ana", roles=["reader"], default_role="reader", epoch="0") is None
    sid = await _session(store)
    # Another user's name never changes the session.
    assert await store.apply_roles(
        sid, "bob", roles=["reader"], default_role="reader", epoch="0") is None
    assert sorted(await store.sessions_of("ana")) == [sid]


async def test_a_data_token_bound_to_the_earlier_version_is_refused(store, monkeypatch):
    monkeypatch.setattr(data_tokens, "session_store", store)
    monkeypatch.setattr(data_tokens, "session_password", lambda value: "")
    sid = await _session(store, active="reader")
    before = await data_tokens.resolve_session(sid)
    token = await store.begin_role_change(["ana"])
    with pytest.raises(data_tokens.DataTokenError):
        await data_tokens.resolve_session(sid)  # unconfirmed: no active role
    await store.finish_role_change("ana", token)
    await store.apply_roles(sid, "ana", roles=["reader"], default_role="reader",
                            epoch=await store.role_epoch("ana"))
    after = await data_tokens.resolve_session(sid)
    assert (after.active_role, after.security_context_version) == ("reader", 2)
    # A token minted for version 1 no longer matches its session (verify_binding).
    assert before.security_context_version == 1


async def test_a_request_on_an_unconfirmed_session_rereads_the_store(store, monkeypatch):
    monkeypatch.setattr(deps, "session_store", store)
    monkeypatch.setattr(deps, "decode_token", lambda token: {"sub": "ana", "sid": token})
    monkeypatch.setattr(deps, "session_password", lambda value: "")
    sid = await _session(store)
    await store.begin_role_change(["ana"])
    seen = []

    async def refresh(session_id, session):
        seen.append((session_id, session["active_role"]))
        return {**session, "roles": ["reader"], "assigned_roles": ["reader"],
                "active_role": None, "security_context_version": 2}

    monkeypatch.setattr(session_roles, "refresh_session", refresh)
    user = await deps.get_current_user(HTTPAuthorizationCredentials(
        scheme="Bearer", credentials=sid))
    assert seen == [(sid, None)]
    assert (user["roles"], user["active_role"], user["security_context_version"]) == (
        ["reader"], None, 2)

    async def gone(session_id, session):
        return None

    monkeypatch.setattr(session_roles, "refresh_session", gone)
    with pytest.raises(SessionExpiredError):
        await deps.get_current_user(HTTPAuthorizationCredentials(
            scheme="Bearer", credentials=sid))


async def test_refresh_session_reads_the_users_own_row(store, monkeypatch):
    monkeypatch.setattr(session_roles, "session_store", store)
    sid = await _session(store)
    token = await store.begin_role_change(["ana"])
    await store.finish_role_change("ana", token)
    bound = []

    class Repository:
        def __init__(self, connection, actor):
            bound.append(actor)

        async def user(self, name):
            assert name == "ana"
            return {"roles": ["accountadmin", "reader"], "default_role": "reader"}

    class Database:
        def transaction(self, actor, read_only=False):
            assert read_only
            return _Nothing()

    monkeypatch.setattr(session_roles, "LakeSpaceUserRepository", Repository)
    monkeypatch.setattr(session_roles, "metadata_db", lambda: Database())
    refreshed = await session_roles.refresh_session(sid, await store.get(sid))
    # Bound as the user themself; roles named as a session names them.
    assert (bound[0].principal, bound[0].principal_type) == ("ana", "USER")
    assert (refreshed["roles"], refreshed["active_role"], refreshed["roles_confirmed"]) == (
        ["ACCOUNTADMIN", "reader"], None, True)

    class Gone(Repository):
        async def user(self, name):
            return None

    monkeypatch.setattr(session_roles, "LakeSpaceUserRepository", Gone)
    assert await session_roles.refresh_session(sid, await store.get(sid)) is None
    assert await store.get(sid) is None


class _Nothing:
    async def __aenter__(self):
        return object()

    async def __aexit__(self, *exc):
        return False


async def test_a_failed_publication_leaves_sessions_fenced(store, monkeypatch):
    monkeypatch.setattr(session_roles, "session_store", store)
    sid = await _session(store)

    async def broken(self):
        raise ConnectionError("metadata unavailable")

    monkeypatch.setattr(session_roles.RoleChange, "publish", broken)
    from app.modules.access_control.security_context import SecurityContext

    async with session_roles.role_change(SecurityContext("admin", "ACCOUNTADMIN")) as change:
        await change.affect(["ana", "ana"])
    assert (await store.role_epoch("ana")).startswith("pending:")
    assert (await store.get(sid))["active_role"] is None


async def test_choosing_a_role_after_the_active_one_was_revoked(store, monkeypatch):
    monkeypatch.setattr(service_module, "session_store", store)
    sid = await _session(store)
    await store.apply_roles(sid, "ana", roles=["reader"], default_role="reader", epoch="0")
    confirmed = []

    async def confirm(identity):
        confirmed.append((identity.principal, identity.active_role,
                          identity.security_context_version))

    monkeypatch.setattr(AuthService, "_confirm_on_gateway", staticmethod(confirm))
    result = await AuthService().switch_role(sid, "reader")
    assert confirmed == [("ana", "reader", 2)]
    assert (result["active_role"], result["security_context_version"]) == ("reader", 3)


async def test_sign_in_records_the_role_epoch_it_read_first(store, monkeypatch):
    monkeypatch.setattr(service_module, "session_store", store)
    await store._redis.set(ROLE_EPOCH_PREFIX + "ana", "seen-before")
    recorded = {}

    async def login(self, username, password, credential_epoch, role_epoch="0"):
        recorded["epoch"] = role_epoch
        return {}

    monkeypatch.setattr(AuthService, "_login_lakespace", login)
    await AuthService().login("ana", "a password 1234")
    assert recorded == {"epoch": "seen-before"}
