"""The users router's role endpoints on the LakeSpace engine.

On LakeSpace the role endpoints answer from the PG policy store
(``lakespace_roles``) and never reach StarRocks or Ranger; privileges are
listed and changed through the caller's engine session (``SHOW GRANTS TO
ROLE``, ``GRANT``, ``REVOKE``) in the Ranger request and response shapes; a
refusal keeps its own status. On StarRocks nothing changes.
"""

from __future__ import annotations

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
    monkeypatch.setattr(
        router, "current_engine", lambda: SimpleNamespace(signs_in_by_identity=True)
    )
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
    never = AsyncMock(side_effect=AssertionError("StarRocks or Ranger was asked"))
    for name in ("create_role", "drop_role", "assign_role", "revoke_role", "grant_role_to_role",
                 "revoke_role_from_role", "role_privileges", "grant_access", "revoke_access"):
        monkeypatch.setattr(router.access_control_service, name, never)
    for name in ("list_roles", "get_role_detail", "get_role_members"):
        monkeypatch.setattr(router.user_service, name, never)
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


async def test_starrocks_keeps_its_own_path(monkeypatch) -> None:
    monkeypatch.setattr(
        router, "current_engine", lambda: SimpleNamespace(signs_in_by_identity=False)
    )
    listed = AsyncMock(return_value=[])
    monkeypatch.setattr(router.user_service, "list_roles", listed)
    monkeypatch.setattr(router.access_control_service, "list_roles", AsyncMock(return_value=[]))
    monkeypatch.setattr(router, "lakespace_role_admin", SimpleNamespace())
    assert await router.list_roles(user=ADMIN) == {"roles": [], "count": 0}
    listed.assert_awaited_once()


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
    never = AsyncMock(side_effect=AssertionError("StarRocks was asked"))
    for name in ("list_users", "create_user", "update_user", "drop_user", "get_user_detail",
                 "get_user_grants", "get_user_properties", "get_user_authentication",
                 "get_user_default_roles", "reset_password", "set_default_roles"):
        monkeypatch.setattr(router.user_service, name, never)
    monkeypatch.setattr(router, "is_news_enabled", AsyncMock(return_value=False))
    # Directory names and audit history come from metadata, left out here.
    monkeypatch.setattr(router, "_directory_fields", AsyncMock())
    monkeypatch.setattr(router, "_audit_fields", AsyncMock())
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
