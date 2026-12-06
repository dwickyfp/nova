"""User DDL on the LakeSpace engine (W5 R11): CREATE, ALTER and DROP USER from
the gateway's analysis, applied through the user store as the caller."""

from __future__ import annotations

from contextlib import asynccontextmanager

import pytest

from app.core.metadata_db import MetadataPermissionDenied
from app.modules.access_control.security_context import SecurityContext
from app.modules.auth import user_ddl
from app.modules.auth.user_ddl import UserStatementRefused, apply_user_statement
from app.sql_frontend.engine.analysis import UserStatement

ADMIN = SecurityContext.from_session({
    "username": "root_admin", "session_id": "s1", "roles": ["ACCOUNTADMIN"],
    "assigned_roles": ["ACCOUNTADMIN"], "active_role": "ACCOUNTADMIN",
    "security_context_version": 1,
})


class _Store:
    def __init__(self, users: dict[str, dict]) -> None:
        self.users = users
        self.calls: list[tuple] = []

    async def user(self, name):
        return self.users.get(name)

    async def create_user(self, name, *, roles, default_role, must_change_password=True):
        self.calls.append(("create", name, tuple(roles), default_role, must_change_password))
        self.users[name] = {"revision": 1}
        return self.users[name]

    async def set_locked(self, name, locked, *, expected_revision):
        self.calls.append(("locked", name, locked, expected_revision))
        return expected_revision + 1

    async def set_default_role(self, name, role, *, expected_revision):
        self.calls.append(("default_role", name, role, expected_revision))
        return expected_revision + 1

    async def set_must_change_password(self, name, required, *, expected_revision):
        self.calls.append(("must_change", name, required, expected_revision))
        return expected_revision + 1

    async def remove_user(self, name, *, expected_revision):
        self.calls.append(("remove", name, expected_revision))


@pytest.fixture
def store(monkeypatch):
    held = _Store({"carol": {"revision": 4}})
    actors = []

    class _Database:
        @asynccontextmanager
        async def transaction(self, actor):
            actors.append(actor)
            yield object()

    monkeypatch.setattr("app.core.metadata_runtime.metadata_db", lambda: _Database())
    monkeypatch.setattr(
        "app.modules.auth.user_store.LakeSpaceUserRepository", lambda connection, actor: held,
    )
    held.actors = actors
    return held


def _user(action: str, name: str = "bob", **kwargs) -> UserStatement:
    return UserStatement(action=action, name=name, properties=kwargs.pop("properties", {}),
                         **kwargs)


async def test_create_needs_a_default_role_and_requires_a_password_change(store) -> None:
    with pytest.raises(UserStatementRefused, match="DEFAULT_ROLE"):
        await apply_user_statement(_user("create"), ADMIN)
    summary = await apply_user_statement(
        _user("create", properties={"DEFAULT_ROLE": "analyst", "DISABLED": True}), ADMIN,
    )
    assert "set a password on the Users page" in summary
    assert store.calls == [
        ("create", "bob", ("analyst",), "analyst", True), ("locked", "bob", True, 1),
    ]
    assert store.actors[-1] is ADMIN


async def test_existing_users_and_quoted_names(store) -> None:
    assert "already exists" in await apply_user_statement(
        _user("create", "CAROL", if_not_exists=True, properties={"DEFAULT_ROLE": "a"}), ADMIN,
    )
    with pytest.raises(UserStatementRefused, match="already exists"):
        await apply_user_statement(_user("create", "carol", properties={"DEFAULT_ROLE": "a"}),
                                   ADMIN)
    store.users['Mixed'] = {"revision": 2}
    await apply_user_statement(_user("drop", '"Mixed"'), ADMIN)
    assert store.calls[-1] == ("remove", "Mixed", 2)


async def test_alter_sets_only_what_the_store_holds(store) -> None:
    await apply_user_statement(_user("set", "carol", properties={
        "MUST_CHANGE_PASSWORD": True, "DEFAULT_ROLE": "viewer",
    }), ADMIN)
    assert store.calls == [
        ("default_role", "carol", "viewer", 4), ("must_change", "carol", True, 5),
    ]
    with pytest.raises(UserStatementRefused, match="TIMEZONE"):
        await apply_user_statement(
            _user("set", "carol", properties={"TIMEZONE": "UTC"}), ADMIN,
        )
    with pytest.raises(UserStatementRefused, match="TRUE or FALSE"):
        await apply_user_statement(
            _user("set", "carol", properties={"DISABLED": "yes"}), ADMIN,
        )
    for action in ("reset_password", "unset", "rename"):
        with pytest.raises(UserStatementRefused, match="Users page"):
            await apply_user_statement(_user(action, "carol"), ADMIN)


async def test_a_missing_user_reads_like_a_hidden_one(store) -> None:
    with pytest.raises(MetadataPermissionDenied):
        await apply_user_statement(_user("drop", "nobody"), ADMIN)
    assert "does not exist" in await apply_user_statement(
        _user("drop", "nobody", if_exists=True), ADMIN,
    )
    with pytest.raises(UserStatementRefused, match="one part"):
        await apply_user_statement(_user("drop", "a.b"), ADMIN)
    assert user_ddl.__all__
