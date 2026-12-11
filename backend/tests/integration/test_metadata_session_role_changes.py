"""Open sessions follow role changes on PG17 (USER_STORE.md, "Sessions and role changes").

An administrator revokes a role from a user (on the Users page or as a role
member), revokes a role from a role above one the user holds, or drops a role
inherited by one they hold. Each of the user's open sessions then re-reads the
user store and its security context version advances: a session whose active
role was revoked has none and must choose another, and one on another role
continues under the new version. A session that missed the publication, or
was signed in while the change committed, re-reads the store at its next
request; until then it reports no active role.
"""

from __future__ import annotations

import pytest
from fakeredis.aioredis import FakeRedis

from app.core import metadata_scope
from app.core.redis import session_store
from app.modules.access_control import data_tokens
from app.modules.auth import session_roles
from app.modules.auth.user_store import LakeSpaceUserRepository
from app.modules.users import lakespace_roles, lakespace_users
from app.modules.users.lakespace_roles import LakeSpaceRoleAdmin
from app.modules.users.lakespace_users import LakeSpaceUserAdmin
from app.modules.users.schemas import UserCreate, UserUpdate
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401
from tests.integration.test_metadata_policy_roles import (  # noqa: F401
    ADMIN,
    store,
)

pytestmark = pytest.mark.metadata_pg

PASSWORD = "session role change 7"


class _NoGrants:
    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False


@pytest.fixture
async def admins(store, monkeypatch):  # noqa: F811
    web = await store.database("web")
    for module in (lakespace_users, lakespace_roles, metadata_scope, session_roles):
        monkeypatch.setattr(module, "metadata_db", lambda: web)
    monkeypatch.setattr(lakespace_roles, "_caller_session", lambda actor: _NoGrants())

    async def no_logins(self):
        return {}

    monkeypatch.setattr(LakeSpaceUserAdmin, "_last_logins", no_logins)
    for role in ("analyst", "reader", "senior", "temp"):
        await store.create(role)
    async with FakeRedis(decode_responses=True) as redis:
        monkeypatch.setattr(session_store, "_redis", redis)
        yield LakeSpaceUserAdmin(), LakeSpaceRoleAdmin()


async def _ana(users, roles=("analyst", "reader"), default="reader"):
    await users.create(ADMIN, UserCreate(
        username="ana", password=PASSWORD, granted_roles=list(roles),
        default_role_mode="explicit", default_roles=[default]))


async def _signed_in(active, roles=("analyst", "reader"), default="reader"):
    """A session as sign-in opens it: the role epoch read before the roles."""
    epoch = await session_store.role_epoch("ana")
    return await session_store.create(
        "ana", "", sorted(roles), default_role=default, active_role=active, role_epoch=epoch)


async def test_revoking_the_active_role_clears_it_and_other_sessions_continue(admins):
    users, _ = admins
    await _ana(users)
    on_analyst, on_reader = await _signed_in("analyst"), await _signed_in("reader")

    assert await users.update(ADMIN, "ana", UserUpdate(granted_roles_remove=["analyst"])) == [
        "REVOKE ROLE analyst"]

    revoked = await session_store.get(on_analyst)
    assert (revoked["roles"], revoked["active_role"], revoked["security_context_version"]) == (
        ["reader"], None, 2)
    assert revoked["roles_confirmed"] is True
    other = await session_store.get(on_reader)
    assert (other["roles"], other["active_role"], other["security_context_version"]) == (
        ["reader"], "reader", 2)
    # The session without a role chooses one it still holds.
    assert await session_store.set_active_role(on_analyst, "reader") == 3
    with pytest.raises(ValueError, match="not assigned"):
        await session_store.set_active_role(on_reader, "analyst")


async def test_revoking_a_role_member_reaches_the_session(admins):
    users, roles = admins
    await _ana(users)
    session = await _signed_in("analyst")
    await roles.remove_member(ADMIN, "analyst", member_type="user", member="ana")
    state = await session_store.get(session)
    assert (state["active_role"], state["roles"], state["security_context_version"]) == (
        None, ["reader"], 2)


async def test_a_hierarchy_change_advances_the_version_of_sessions_above_it(admins, store):  # noqa: F811
    users, roles = admins
    await store.grant("analyst", "senior")  # senior inherits analyst
    await store.grant("temp", "analyst")  # analyst inherits temp
    await _ana(users, roles=("senior", "reader"), default="reader")
    session = await _signed_in("senior", roles=("senior", "reader"))
    bob = await session_store.create(
        "bob", "", ["reader"], default_role="reader", active_role="reader")

    await roles.remove_member(ADMIN, "senior", member_type="role", member="analyst")
    state = await session_store.get(session)
    # Still holds senior, which no longer inherits analyst: same role, new version.
    assert (state["active_role"], state["security_context_version"]) == ("senior", 2)
    # Nobody else's session moved.
    assert (await session_store.get(bob))["security_context_version"] == 1

    # temp is no longer reached from senior; dropping it touches nobody's roles,
    # but holders of roles that inherit it (analyst: nobody now) are re-read.
    await roles.drop_role(ADMIN, "temp")
    assert (await session_store.get(session))["security_context_version"] == 2


async def test_dropping_an_inherited_role_reaches_holders_above_it(admins, store):  # noqa: F811
    users, roles = admins
    await store.grant("temp", "senior")  # senior inherits temp
    await _ana(users, roles=("senior", "reader"), default="reader")
    session = await _signed_in("senior", roles=("senior", "reader"))
    await roles.drop_role(ADMIN, "temp")
    state = await session_store.get(session)
    assert (state["active_role"], state["security_context_version"]) == ("senior", 2)


async def test_a_session_that_missed_the_change_rereads_the_store(admins):
    users, roles = admins
    await _ana(users)
    session = await _signed_in("analyst")

    async def lost(*_args, **_kwargs):
        raise ConnectionError("Redis went away after the commit")

    session_store.apply_roles = lost  # type: ignore[method-assign]
    try:
        await roles.remove_member(ADMIN, "analyst", member_type="user", member="ana")
    finally:
        del session_store.apply_roles

    # Not published: the session is unconfirmed and has no active role.
    stale = await session_store.get(session)
    assert stale["roles_confirmed"] is False and stale["active_role"] is None
    # A data token bound to it is refused.
    with pytest.raises(data_tokens.DataTokenError):
        await data_tokens.resolve_session(session)
    # Its next request re-reads the store as the user.
    refreshed = await session_roles.refresh_session(session, stale)
    assert (refreshed["roles"], refreshed["active_role"], refreshed["roles_confirmed"]) == (
        ["reader"], None, True)
    confirmed = await session_store.get(session)
    assert confirmed["roles_confirmed"] is True and confirmed["security_context_version"] == 2


async def test_a_sign_in_during_the_change_rereads_its_roles(admins, store):  # noqa: F811
    users, _ = admins
    await _ana(users)
    # Sign-in read the epoch and the roles; the revoke began and committed before
    # its session was stored.
    epoch = await session_store.role_epoch("ana")
    async with session_roles.role_change(ADMIN) as change:
        await change.affect(["ana"])
        async with (await store.database("web")).transaction(ADMIN) as connection:
            await LakeSpaceUserRepository(connection, ADMIN).revoke_role("ana", "analyst")
    late = await session_store.create(
        "ana", "", ["analyst", "reader"], default_role="reader", active_role="analyst",
        role_epoch=epoch)
    state = await session_store.get(late)
    assert state["roles_confirmed"] is False and state["active_role"] is None
    refreshed = await session_roles.refresh_session(late, state)
    assert (refreshed["roles"], refreshed["active_role"]) == (["reader"], None)
