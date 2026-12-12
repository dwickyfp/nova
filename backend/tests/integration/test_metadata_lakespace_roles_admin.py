"""Role administration on the LakeSpace engine (``LakeSpaceRoleAdmin``) on PG17.

The users router sends its role endpoints here on LakeSpace. These tests drive
it as an administrator through the web login against the real policy and user
stores: roles listed with their flags, created and dropped, the hierarchy and
users as members in the StarRocks response shape, and the ACCOUNTADMIN guards
and the store's refusals. Privileges are listed through the caller's engine
session (``SHOW GRANTS TO ROLE``), stood in for here by a session that lists
none; their shape is tested in ``tests/unit/test_users_lakespace_privileges.py``
and the engine's answer in ``lakespace-gateway``.
"""

from __future__ import annotations

import pytest
from fakeredis.aioredis import FakeRedis

from app.core.metadata_db import MetadataIntegrityViolation, MetadataPermissionDenied
from app.core.redis import session_store
from app.modules.auth import session_roles
from app.modules.auth.user_store import LakeSpaceUserRepository
from app.modules.users import lakespace_roles
from app.modules.users.lakespace_roles import LakeSpaceRoleAdmin, RoleAdminError
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401
from tests.integration.test_metadata_policy_roles import (  # noqa: F401
    ADMIN,
    person,
    store,
)

pytestmark = pytest.mark.metadata_pg


class _NoGrants:
    """The caller's engine session, listing no grants."""

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    def cursor(self, dicts: bool = False):
        return self

    async def execute(self, sql: str) -> None:
        assert sql.startswith("SHOW GRANTS TO ROLE ")

    async def fetchall(self) -> list:
        return []


@pytest.fixture
async def admin(store, monkeypatch):  # noqa: F811
    web = await store.database("web")
    monkeypatch.setattr(lakespace_roles, "metadata_db", lambda: web)
    monkeypatch.setattr(lakespace_roles, "_caller_session", lambda actor: _NoGrants())
    # A revoked role is published to the holders' open sessions.
    monkeypatch.setattr(session_roles, "metadata_db", lambda: web)
    async with FakeRedis(decode_responses=True) as redis:
        monkeypatch.setattr(session_store, "_redis", redis)
        yield LakeSpaceRoleAdmin()


async def test_roles_are_created_listed_and_dropped(admin, store) -> None:  # noqa: F811
    assert await admin.create_role(ADMIN, " Analyst ") == "analyst"
    with pytest.raises(RoleAdminError, match="already exists"):
        await admin.create_role(ADMIN, "ANALYST")
    roles = {r["name"]: r for r in await admin.list_roles(ADMIN)}
    assert roles["accountadmin"] == {"name": "accountadmin", "is_builtin": True,
                                     "is_protected": True, "is_mutable": False}
    assert roles["analyst"] == {"name": "analyst", "is_builtin": False,
                                "is_protected": False, "is_mutable": True}

    await admin.drop_role(ADMIN, "Analyst")
    assert "analyst" not in {r["name"] for r in await admin.list_roles(ADMIN)}
    with pytest.raises(RoleAdminError, match="does not exist"):
        await admin.drop_role(ADMIN, "analyst")
    with pytest.raises(PermissionError):
        await admin.drop_role(ADMIN, "ACCOUNTADMIN")


async def test_members_are_users_and_the_hierarchy(admin, store) -> None:  # noqa: F811
    for role in ("reader", "analyst", "senior"):
        await admin.create_role(ADMIN, role)
    # GRANT reader TO ROLE analyst; GRANT analyst TO ROLE senior.
    await admin.add_member(ADMIN, "analyst", member_type="role", member="reader")
    await admin.add_member(ADMIN, "senior", member_type="role", member="analyst")
    async with store.transaction(ADMIN) as connection:
        await LakeSpaceUserRepository(connection, ADMIN).create_user(
            "ana", roles=["reader"], default_role="reader"
        )
    await admin.add_member(ADMIN, "analyst", member_type="user", member="ana")

    members = await admin.members(ADMIN, "ANALYST")
    assert members == {
        "users": [{"username": "ana", "host": "%", "identity": "'ana'@'%'"}],
        "nested_roles": ["reader"],
        "parent_roles": ["senior"],
    }
    detail = await admin.detail(ADMIN, "analyst")
    assert (detail["name"], detail["is_mutable"], detail["members"]) == (
        "analyst", True, members
    )
    with pytest.raises(MetadataIntegrityViolation):  # a cycle
        await admin.add_member(ADMIN, "reader", member_type="role", member="senior")
    with pytest.raises(PermissionError):
        await admin.add_member(ADMIN, "analyst", member_type="role", member="accountadmin")

    await admin.remove_member(ADMIN, "analyst", member_type="user", member="ana")
    await admin.remove_member(ADMIN, "senior", member_type="role", member="analyst")
    with pytest.raises(RoleAdminError):
        await admin.remove_member(ADMIN, "senior", member_type="role", member="analyst")
    members = await admin.members(ADMIN, "analyst")
    assert (members["users"], members["parent_roles"]) == ([], [])
    # A role a user still holds is not dropped, and the refusal says who holds it.
    with pytest.raises(RoleAdminError, match=r"still granted to 1 user \(.+\)\. Revoke it"):
        await admin.drop_role(ADMIN, "reader")


async def test_only_administrators_change_roles(admin, store) -> None:  # noqa: F811
    with pytest.raises(MetadataPermissionDenied):
        await admin.create_role(person("pat", "analyst"), "not_allowed")
    with pytest.raises(MetadataPermissionDenied):
        await admin.list_roles(person("pat", "analyst"))
