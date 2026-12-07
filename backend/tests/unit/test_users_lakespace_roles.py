"""The users router's role endpoints on the LakeSpace engine.

On LakeSpace the role endpoints answer from the PG policy store
(``lakespace_roles``) and never reach another authorization path; privileges are
listed and changed through the caller's engine session (``SHOW GRANTS TO
ROLE``, ``GRANT``, ``REVOKE``) in the Access Control request and response
shapes; a refusal keeps its own status.
"""

from __future__ import annotations

from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from app.core.exceptions import ForbiddenSQLError
from app.core.metadata_db import MetadataConflict
from app.modules.users import router
from app.modules.users.schemas import RoleCreate, RoleMemberChange, UserRoleAssign

ADMIN = {
    "username": "nova_admin",
    "active_role": "ACCOUNTADMIN",
    "roles": ["ACCOUNTADMIN"],
    "session_id": "sid-admin",
    "security_context_version": 1,
}


@pytest.fixture
def lakespace(monkeypatch):
    admin = SimpleNamespace(
        list_roles=AsyncMock(return_value=[{"name": "accountadmin", "is_builtin": True,
                                            "is_protected": True, "is_mutable": False}]),
        create_role=AsyncMock(return_value="analyst"),
        drop_role=AsyncMock(),
        detail=AsyncMock(return_value={"name": "analyst"}),
        privileges=AsyncMock(return_value=[]),
        members=AsyncMock(return_value={"users": [], "nested_roles": [], "parent_roles": []}),
        add_member=AsyncMock(),
        remove_member=AsyncMock(),
        change_privilege=AsyncMock(return_value="GRANT SELECT ON TABLE ..."),
    )
    monkeypatch.setattr(router, "lakespace_role_admin", admin)
    never = AsyncMock(side_effect=AssertionError("Another authorization path was asked"))
    for name in ("list_roles", "get_role_detail", "get_role_members"):
        monkeypatch.setattr(router.user_service, name, never, raising=False)
    return admin


async def test_role_endpoints_answer_from_the_policy_store(lakespace) -> None:
    assert (await router.list_roles(user=ADMIN))["count"] == 1
    created = await router.create_role(RoleCreate(role_name="Analyst"), user=ADMIN)
    assert created["role"] == "analyst"
    assert await router.get_role_detail("analyst", user=ADMIN) == {
        "name": "analyst", "authorization_provider": "LakeSpace"}
    assert (await router.get_role_privileges("analyst", user=ADMIN))["count"] == 0
    assert (await router.get_role_members("analyst", user=ADMIN))["role"] == "analyst"
    await router.drop_role("analyst", user=ADMIN)

    role_member = RoleMemberChange(member_type="role", member_name="reader")
    await router.grant_role_member("analyst", role_member, user=ADMIN)
    await router.revoke_role_member("analyst", role_member, user=ADMIN)
    await router.assign_role("ana", UserRoleAssign(role="analyst"), user=ADMIN)
    await router.revoke_role("ana", "analyst", user=ADMIN)

    actor = lakespace.create_role.await_args.args[0]
    assert (actor.principal, actor.active_role) == ("nova_admin", "ACCOUNTADMIN")
    assert lakespace.add_member.await_args_list[0].kwargs == {
        "member_type": "role", "member": "reader"
    }
    assert lakespace.add_member.await_args_list[1].args[1:] == ("analyst",)
    assert lakespace.add_member.await_args_list[1].kwargs == {
        "member_type": "user", "member": "ana"
    }
    assert lakespace.remove_member.await_count == 2


async def test_table_privilege_changes_run_in_the_engine_on_lakespace(lakespace) -> None:
    from app.modules.users.schemas import RolePrivilegeChange

    body = RolePrivilegeChange(
        scope="TABLE", selector_mode="specific", catalog="sales", database="public",
        object_name="orders", privilege="SELECT",
    )
    granted = await router.grant_privilege("analyst", body, user=ADMIN)
    assert granted == {"message": "Privilege granted to role 'analyst'",
                       "sql": "GRANT SELECT ON TABLE ..."}
    revoked = await router.revoke_privilege("analyst", body, user=ADMIN)
    assert revoked["message"] == "Privilege revoked from role 'analyst'"
    calls = lakespace.change_privilege.await_args_list
    assert [c.kwargs["grant"] for c in calls] == [True, False]
    assert all(c.args[1:] == ("analyst", body) for c in calls)
    lakespace.change_privilege.side_effect = PermissionError("not permitted")
    with pytest.raises(ForbiddenSQLError):
        await router.grant_privilege("analyst", body, user=ADMIN)
    lakespace.change_privilege.side_effect = ValueError("A schema is required")
    with pytest.raises(HTTPException) as refused:
        await router.revoke_privilege("analyst", body, user=ADMIN)
    assert refused.value.status_code == 400


async def test_refusals_keep_their_status_on_lakespace(lakespace) -> None:
    lakespace.drop_role.side_effect = MetadataConflict()
    with pytest.raises(MetadataConflict):
        await router.drop_role("analyst", user=ADMIN)
    lakespace.drop_role.side_effect = PermissionError("ACCOUNTADMIN is immutable")
    with pytest.raises(ForbiddenSQLError):
        await router.drop_role("accountadmin", user=ADMIN)
    lakespace.create_role.side_effect = ValueError("Role 'analyst' already exists")
    with pytest.raises(HTTPException) as refused:
        await router.create_role(RoleCreate(role_name="analyst"), user=ADMIN)
    assert refused.value.status_code == 400


@pytest.fixture
def lakespace_users(lakespace, monkeypatch):
    stored = {"username": "ana", "host": "%", "identity": "'ana'@'%'", "is_protected": False,
              "roles": ["reader"], "default_roles": ["reader"], "default_role_mode": "explicit",
              "auth_plugin": None, "auth_mode": "native_password", "password_enabled": True,
              "last_login": None, "properties": {}}
    admin = SimpleNamespace(
        list_users=AsyncMock(return_value=[stored]),
        create=AsyncMock(return_value=stored),
        update=AsyncMock(return_value=["SET PASSWORD"]),
        drop=AsyncMock(),
        detail=AsyncMock(return_value={**stored, "grants": []}),
        grants=AsyncMock(return_value=["GRANT ROLE reader TO USER ana"]),
        authentication=AsyncMock(return_value={
            "username": "ana", "host": "%", "identity": "'ana'@'%'", "password_enabled": True,
        }),
        default_roles=AsyncMock(return_value={
            "username": "ana", "host": "%", "identity": "'ana'@'%'", "mode": "explicit",
            "roles": ["reader"],
        }),
        reset_password=AsyncMock(return_value="Generated12345"),
    )
    monkeypatch.setattr(router, "lakespace_user_admin", admin)
    never = AsyncMock(side_effect=AssertionError("Another user path was asked"))
    for name in ("list_users", "create_user", "update_user", "drop_user", "get_user_detail",
                 "get_user_grants", "get_user_properties", "get_user_authentication",
                 "get_user_default_roles", "reset_password", "set_default_roles"):
        monkeypatch.setattr(router.user_service, name, never, raising=False)
    monkeypatch.setattr(router, "is_news_enabled", AsyncMock(return_value=False))
    # Directory names and audit history come from metadata, left out here.
    monkeypatch.setattr(router, "_directory_fields", AsyncMock())
    monkeypatch.setattr(router, "_audit_fields", AsyncMock())
    admin.transactions = []

    @asynccontextmanager
    async def transaction(actor, read_only=False):
        admin.transactions.append({"actor": actor, "open": True})
        try:
            yield SimpleNamespace(connection=object(), actor=actor)
        finally:
            admin.transactions[-1]["open"] = False

    monkeypatch.setattr(router, "metadata_transaction", transaction)
    return admin


async def test_user_endpoints_answer_from_the_user_store(lakespace_users) -> None:
    from app.modules.users.schemas import UserCreate, UserUpdate

    assert (await router.list_users(user=ADMIN)).count == 1
    body = UserCreate(username="ana", password="correct horse battery",
                      default_role_mode="explicit", default_roles=["reader"])
    assert (await router.create_user(body, user=ADMIN)).username == "ana"
    updated = await router.update_user("ana", UserUpdate(password="a new passphrase"),
                                       host="%", user=ADMIN)
    assert updated["updated"] == ["SET PASSWORD"]
    await router.drop_user("ana", host="%", user=ADMIN)
    assert (await router.get_user_detail("ana", host="%", user=ADMIN)).roles == ["reader"]
    assert (await router.get_user_grants("ana", host="%", user=ADMIN))["count"] == 1
    assert (await router.get_user_properties("ana", user=ADMIN))["properties"] == {}
    assert (await router.get_user_authentication("ana", host="%", user=ADMIN)).password_enabled
    assert (await router.get_user_default_roles("ana", host="%", user=ADMIN)).roles == [
        "reader"
    ]
    reset = await router.reset_user_password("ana", host="%", user=ADMIN)
    assert reset.password == "Generated12345"
    actor = lakespace_users.create.await_args.args[0]
    assert (actor.principal, actor.active_role) == ("nova_admin", "ACCOUNTADMIN")


async def test_user_refusals_keep_their_status(lakespace_users) -> None:
    from app.modules.users.lakespace_users import UserAdminError

    lakespace_users.drop.side_effect = PermissionError("Cannot modify protected user 'root'")
    with pytest.raises(ForbiddenSQLError):
        await router.drop_user("root", host="%", user=ADMIN)
    lakespace_users.drop.side_effect = MetadataConflict()
    with pytest.raises(MetadataConflict):
        await router.drop_user("ana", host="%", user=ADMIN)
    lakespace_users.detail.side_effect = UserAdminError("User 'nobody@%' not found")
    with pytest.raises(HTTPException) as missing:
        await router.get_user_detail("nobody", host="%", user=ADMIN)
    assert missing.value.status_code == 404


async def test_a_new_user_keeps_their_display_name_password_change_and_news(
    lakespace_users, monkeypatch,
) -> None:
    from app.modules.users.schemas import UserCreate

    written: list[tuple] = []

    async def write_values(actor, owner, values):
        assert lakespace_users.transactions[-1]["open"], "settings commit with the account"
        written.append(("preference", owner, values))

    async def set_news_enabled(username, *, enabled, actor):
        assert lakespace_users.transactions[-1]["open"], "News commits with the account"
        written.append(("news", username, enabled, actor["username"]))

    monkeypatch.setattr(router, "write_values", write_values)
    monkeypatch.setattr(router, "set_news_enabled", set_news_enabled)
    body = UserCreate(username="ana", password="correct horse battery", display_name=" Ana ",
                      require_password_change=True, news_enabled=True,
                      default_role_mode="explicit", default_roles=["reader"])
    assert (await router.create_user(body, user=ADMIN)).username == "ana"
    assert lakespace_users.create.await_args.args[1].require_password_change is True
    assert written == [("preference", "ana", {"studio.preferred_name": "Ana"}),
                       ("news", "ana", True, "nova_admin")]
    assert len(lakespace_users.transactions) == 1

    # Nothing to set: no settings are written.
    written.clear()
    plain = UserCreate(username="bo", password="correct horse battery",
                       default_role_mode="explicit", default_roles=["reader"])
    await router.create_user(plain, user=ADMIN)
    assert written == []


async def test_a_failed_setting_fails_the_whole_creation(lakespace_users, monkeypatch) -> None:
    from app.modules.users.schemas import UserCreate

    monkeypatch.setattr(router, "set_news_enabled",
                        AsyncMock(side_effect=RuntimeError("store unavailable")))
    body = UserCreate(username="ana", password="correct horse battery", news_enabled=True,
                      default_role_mode="explicit", default_roles=["reader"])
    with pytest.raises(HTTPException) as refused:
        await router.create_user(body, user=ADMIN)
    assert refused.value.status_code == 400
    assert "correct horse" not in str(refused.value.detail)


@pytest.mark.parametrize("required", [True, False])
async def test_the_user_store_records_the_password_change_choice(monkeypatch, required) -> None:
    from app.modules.access_control.security_context import SecurityContext
    from app.modules.users import lakespace_users
    from app.modules.users.schemas import UserCreate

    repository = SimpleNamespace(create_user=AsyncMock(return_value={
        "user_name": "ana", "roles": ["reader"], "default_role": "reader", "locked": False,
        "has_password": True, "revision": 1, "must_change_password": required,
    }))

    @asynccontextmanager
    async def transaction(actor, read_only=False):
        yield SimpleNamespace(connection=object(), actor=actor)

    monkeypatch.setattr(lakespace_users, "metadata_transaction", transaction)
    monkeypatch.setattr(lakespace_users, "LakeSpaceUserRepository",
                        lambda connection, actor: repository)
    body = UserCreate(username="ana", password="correct horse battery",
                      require_password_change=required,
                      default_role_mode="explicit", default_roles=["reader"])
    await lakespace_users.lakespace_user_admin.create(
        SecurityContext(principal="nova_admin", active_role="accountadmin"), body)
    assert repository.create_user.await_args.kwargs["must_change_password"] is required
