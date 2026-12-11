"""User administration on the LakeSpace engine (``LakeSpaceUserAdmin``) on PG17.

The users router sends its user endpoints here on LakeSpace. These tests drive
it as an administrator through the web login against the real user and policy
stores: create with roles and one default role, list and detail in the
StarRocks response shapes, update in one transaction, password reset with a
forced change that ends the user's sessions, drop, and the refusals (protected users, StarRocks-only
properties, a host, the last accountadmin, a non-administrator).
"""

from __future__ import annotations

import pytest
from fakeredis.aioredis import FakeRedis

from app.core import metadata_scope
from app.core.metadata_db import MetadataIntegrityViolation, MetadataPermissionDenied
from app.core.redis import session_store
from app.modules.auth import session_roles
from app.modules.auth.user_store import LakeSpaceUserRepository
from app.modules.users import lakespace_users
from app.modules.users.lakespace_users import LakeSpaceUserAdmin, UserAdminError
from app.modules.users.schemas import UserCreate, UserUpdate
from tests.integration.test_metadata_bootstrap import environment  # noqa: F401
from tests.integration.test_metadata_policy_roles import (  # noqa: F401
    ADMIN,
    person,
    store,
)

pytestmark = pytest.mark.metadata_pg

PASSWORD = "correct horse battery 7"


@pytest.fixture
async def admin(store, monkeypatch):  # noqa: F811
    web = await store.database("web")
    monkeypatch.setattr(lakespace_users, "metadata_db", lambda: web)
    # Creating a user joins or opens a metadata transaction on the same store.
    monkeypatch.setattr(metadata_scope, "metadata_db", lambda: web)
    # A revoked role is published to the user's open sessions, read on the same store.
    monkeypatch.setattr(session_roles, "metadata_db", lambda: web)

    async def no_logins(self):
        return {"ana": "2026-12-06 09:00:00+00:00"}

    monkeypatch.setattr(LakeSpaceUserAdmin, "_last_logins", no_logins)
    for role in ("analyst", "reader"):
        await store.create(role)
    # A password change ends the user's sessions in the session store.
    async with FakeRedis(decode_responses=True) as redis:
        monkeypatch.setattr(session_store, "_redis", redis)
        yield LakeSpaceUserAdmin()


def _create(name="ana", roles=("reader",), default="analyst", **extra):
    return UserCreate(username=name, password=PASSWORD, granted_roles=list(roles),
                      default_role_mode="explicit", default_roles=[default], **extra)


async def test_a_user_is_created_listed_and_read_in_the_starrocks_shapes(admin) -> None:
    created = await admin.create(ADMIN, _create())
    assert created == {
        "username": "ana", "host": "%", "identity": "'ana'@'%'", "is_protected": False,
        "roles": ["analyst", "reader"], "default_roles": ["analyst"],
        "default_role_mode": "explicit", "auth_plugin": None, "auth_mode": "native_password",
        "password_enabled": True, "last_login": None, "properties": {},
        # The account lock and the revision a lock change is checked against.
        "locked": False, "lock_revision": 1,
    }
    listed = {u["username"]: u for u in await admin.list_users(ADMIN)}
    assert listed["ana"] == {**created, "last_login": "2026-12-06 09:00:00+00:00"}

    detail = await admin.detail(ADMIN, "ana")
    assert [g["name"] for g in detail["grants"]] == ["analyst", "reader"]
    assert await admin.grants(ADMIN, "ana") == [
        "GRANT ROLE analyst TO USER ana", "GRANT ROLE reader TO USER ana",
    ]
    assert (await admin.default_roles(ADMIN, "ana"))["roles"] == ["analyst"]
    assert (await admin.authentication(ADMIN, "ana"))["password_enabled"] is True
    with pytest.raises(UserAdminError, match="not found"):
        await admin.detail(ADMIN, "nobody")


async def test_an_update_is_one_transaction(admin, store) -> None:  # noqa: F811
    # ana starts with analyst only, so READER is a new grant.
    await admin.create(ADMIN, _create(roles=()))
    done = await admin.update(ADMIN, "ana", UserUpdate(
        granted_roles_add=["READER"], granted_roles_remove=["analyst"],
        default_role_mode="explicit", default_roles=["reader"], password="a new passphrase 8",
    ))
    assert done == ["GRANT ROLE reader", "SET DEFAULT ROLE reader", "REVOKE ROLE analyst",
                    "SET PASSWORD"]
    async with store.transaction(ADMIN) as connection:
        row = await LakeSpaceUserRepository(connection, ADMIN).user("ana")
    assert (row["roles"], row["default_role"], row["must_change_password"]) == (
        ["reader"], "reader", True
    )
    # Removing the default role without moving it is refused at commit, and
    # nothing of the update stays.
    with pytest.raises(MetadataIntegrityViolation):
        await admin.update(ADMIN, "ana", UserUpdate(
            granted_roles_add=["analyst"], granted_roles_remove=["reader"],
        ))
    async with store.transaction(ADMIN) as connection:
        assert (await LakeSpaceUserRepository(connection, ADMIN).user("ana"))["roles"] == [
            "reader"
        ]


async def test_reset_and_drop(admin, store) -> None:  # noqa: F811
    await admin.create(ADMIN, _create())
    async with store.transaction(ADMIN) as connection:
        repo = LakeSpaceUserRepository(connection, ADMIN)
        user = await repo.user("ana")
        # Not the creation password: a password may not repeat one of the last three.
        await repo.set_password("ana", "another passphrase 9",
                                expected_revision=int(user["revision"]),
                                must_change_password=False)
    session = await session_store.create(
        "ana", "", ["analyst"], default_role="analyst", active_role="analyst"
    )
    password = await admin.reset_password(ADMIN, "ana")
    assert len(password) == 16 and password.isalnum()
    # The reset ended the user's session, and sign-in is open again.
    assert await session_store.get(session) is None
    assert not (await session_store.credential_epoch("ana")).startswith("pending:")
    async with store.transaction(ADMIN) as connection:
        assert (await LakeSpaceUserRepository(connection, ADMIN).user("ana"))[
            "must_change_password"
        ] is True
    await admin.drop(ADMIN, "ana")
    assert "ana" not in {u["username"] for u in await admin.list_users(ADMIN)}
    with pytest.raises(UserAdminError):
        await admin.drop(ADMIN, "ana")


async def test_refusals(admin) -> None:
    with pytest.raises(PermissionError):
        await admin.create(ADMIN, _create(name="lakespace_admin"))
    with pytest.raises(UserAdminError, match="session properties"):
        await admin.create(ADMIN, _create(database="sales"))
    with pytest.raises(UserAdminError, match="no host"):
        await admin.create(ADMIN, _create(host="10.0.0.1"))
    with pytest.raises(PermissionError):
        await admin.reset_password(ADMIN, "root")
    with pytest.raises(MetadataPermissionDenied):
        await admin.create(person("pat", "analyst"), _create(name="pat2"))
    # The last unlocked accountadmin holder is never dropped.
    await admin.create(ADMIN, _create(name="ada", roles=(), default="accountadmin"))
    with pytest.raises(MetadataPermissionDenied):
        await admin.drop(ADMIN, "ada")
