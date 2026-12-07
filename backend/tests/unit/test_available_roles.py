"""SHOW AVAILABLE ROLES lists the roles this session can switch to.

The list follows the role switch: the session's assigned roles (or a held
connection's grants), limited to roles the policy store has. A person who is
not a role administrator reads only the roles their session reaches (metadata
0122), never the whole role graph.
"""

from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.modules.access_control import service as service_module
from app.modules.access_control.security_context import SecurityContext
from app.modules.access_control.service import AccessControlService
from app.sql_frontend.security import SecurityOperation, execute_security_operation

STORE_ROLES = ("accountadmin", "finance", "marketing", "analyst")


def _security(session_id="sid", role="analyst"):
    return SecurityContext(principal="alice", active_role=role, session_id=session_id)


@pytest.fixture
def store(monkeypatch):
    reads: list[str] = []

    class Repository:
        def __init__(self, connection, security):
            self.security = security

        async def roles(self):
            reads.append("roles")
            return SimpleNamespace(revision=7, roles=tuple(
                SimpleNamespace(name=name, comment=None, inherits=()) for name in STORE_ROLES))

        async def session_roles(self):
            reads.append("session_roles")
            return SimpleNamespace(revision=7, roles=tuple(
                SimpleNamespace(name=name, comment=None, inherits=())
                for name in STORE_ROLES if name != "marketing"))

    class Database:
        @asynccontextmanager
        async def transaction(self, security, read_only=False):
            yield object()

    monkeypatch.setattr(service_module, "LakeSpacePolicyRepository", Repository)
    monkeypatch.setattr(service_module, "metadata_db", lambda: Database())
    return reads


@pytest.fixture
def sessions(monkeypatch):
    stored = {"sid": {"assigned_roles": ["analyst", "finance", "retired_role"]}}

    async def get(session_id):
        return stored.get(session_id)

    monkeypatch.setattr("app.core.redis.session_store.get", get)
    return stored


async def test_session_roles_the_store_has(sessions, store):
    roles = await AccessControlService().available_roles(_security())
    # retired_role is assigned but missing from the store, so activation
    # would refuse it.
    assert roles == ["analyst", "finance"]
    assert store == ["session_roles"]


async def test_held_connection_uses_its_grants(sessions, store, monkeypatch):
    from app.modules.access_control.role_activation import (
        RoleAssignments,
        role_activation_service,
    )

    assignments = AsyncMock(return_value=RoleAssignments(("analyst", "finance"), "analyst"))
    monkeypatch.setattr(role_activation_service, "assignments", assignments)
    connection = object()
    roles = await AccessControlService().available_roles(
        _security(session_id=None), connection=connection,
    )
    assert roles == ["analyst", "finance"]
    assignments.assert_awaited_once_with(connection)


async def test_without_a_session_only_the_active_role(sessions, store):
    roles = await AccessControlService().available_roles(_security(session_id="gone"))
    assert roles == ["analyst"]


async def test_a_role_administrator_reads_the_whole_store(sessions, store):
    roles = await AccessControlService().available_roles(_security(role="ACCOUNTADMIN"))
    assert roles == ["ACCOUNTADMIN", "analyst", "finance"]
    assert store == ["roles"]


async def test_show_available_roles_executes_the_session_list(sessions, store):
    result = await execute_security_operation(
        SecurityOperation("available_roles"), _security(), "SHOW AVAILABLE ROLES"
    )
    assert result.columns == ["Role", "Authorization"]
    assert result.rows == [["analyst", "LakeSpace"], ["finance", "LakeSpace"]]
    listed = await execute_security_operation(
        SecurityOperation("list_roles"), _security(), "SHOW ROLES"
    )
    # Someone who is not a role administrator lists only the roles they reach.
    assert [row[0] for row in listed.rows] == ["accountadmin", "finance", "analyst"]
