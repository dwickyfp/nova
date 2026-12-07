"""Administrator guards accept the role in any case.

A LakeSpace session folds its active role to lower case, so every guard
compares role names through ``app.common.roles``: a lowercase
``accountadmin`` or ``securityadmin`` session passes each guard the uppercase
spelling passes, and other roles stay refused.
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest
from fastapi import HTTPException

from app.common import roles
from app.core.exceptions import InsufficientRoleError
from app.modules.access_control.security_context import SecurityContext

ACCOUNT = ("accountadmin", "ACCOUNTADMIN", "AccountAdmin")
SECURITY = ("securityadmin", "SECURITYADMIN", "security_admin")
OTHERS = ("analyst", "public", "", None)


def user(role):
    return {"username": "ana", "active_role": role, "roles": [role] if role else [],
            "security_context_version": 1, "session_id": "s"}


def actor(role):
    return SecurityContext("ana", role or "public")


def test_the_helpers_fold_names():
    for role in ACCOUNT:
        assert roles.is_account_admin(role) and roles.is_security_admin(role)
        assert roles.is_user_admin(role)
    for role in SECURITY:
        assert roles.is_security_admin(role) and roles.is_user_admin(role)
        assert not roles.is_account_admin(role)
    assert roles.is_user_admin("USER_ADMIN") and not roles.is_security_admin("user_admin")
    for role in OTHERS:
        assert not roles.is_user_admin(role) and not roles.is_account_admin(role)
    assert roles.is_any_role("Cluster_Admin", ("CLUSTER_ADMIN",))
    assert not roles.is_any_role("", ("",))


async def test_active_role_gate():
    from app.core.role_gates import require_active_role

    check = require_active_role("ACCOUNTADMIN", "SECURITYADMIN")
    for role in (*ACCOUNT, "securityadmin", "SecurityAdmin"):
        assert await check(user(role))
    for role in ("analyst", None):
        with pytest.raises(InsufficientRoleError):
            await check(user(role))


async def test_granted_role_gate():
    from app.core.deps import require_role

    check = require_role("ACCOUNTADMIN")
    assert await check(user("accountadmin"))
    with pytest.raises(InsufficientRoleError):
        await check(user("analyst"))


def test_account_admin_guards():
    from app.modules.agents.studio_router import _require_connector_admin
    from app.modules.intelligence.access import can_manage
    from app.modules.ontology.access import is_admin as ontology_admin
    from app.modules.query.router import _history_subject

    for role in ACCOUNT:
        _require_connector_admin(user(role))
        assert can_manage("bob", user(role))
        assert ontology_admin(user(role))
        assert _history_subject(user(role), "bob") == "bob"
    for role in ("securityadmin", "analyst"):
        with pytest.raises(HTTPException):
            _require_connector_admin(user(role))
        assert not can_manage("bob", user(role))
        with pytest.raises(HTTPException):
            _history_subject(user(role), "bob")


async def test_account_admin_route_guards():
    from app.modules.query_autopilot import router as autopilot

    async def audit(*args, **kwargs):
        return None

    original = autopilot.service.audit
    autopilot.service.audit = audit
    try:
        for role in ACCOUNT:
            assert await autopilot.account_admin(user(role))
        with pytest.raises(HTTPException):
            await autopilot.account_admin(user("securityadmin"))
    finally:
        autopilot.service.audit = original


def test_security_admin_guards():
    from app.modules.access_control.service import AccessControlService
    from app.modules.catalog.refresh_access import is_security_admin
    from app.modules.routine_load.service import is_admin as routine_load_admin

    for role in (*ACCOUNT, *SECURITY):
        assert is_security_admin(actor(role))
        assert routine_load_admin(role)
        AccessControlService.require_security_admin(actor(role))
    for role in ("analyst", "user_admin"):
        assert not is_security_admin(actor(role))
        assert not routine_load_admin(role)
        with pytest.raises(Exception):  # noqa: B017 - the service's refusal type
            AccessControlService.require_security_admin(actor(role))


def test_administrator_scopes():
    from app.modules.explorer.usage import scope_of
    from app.modules.navigation.service import ADMINISTRATION_SECTIONS, available
    from app.modules.pipes.control import PipeCaller
    from app.modules.task_orchestration.access import is_task_admin

    for role in (*ACCOUNT, "securityadmin", "SecurityAdmin", "USER_ADMIN"):
        assert scope_of(user(role)) == "all"
        assert set(available(role)) >= ADMINISTRATION_SECTIONS
    for role in (*ACCOUNT, "Security_Admin", "USER_ADMIN"):
        assert PipeCaller("ana", role).is_admin
        assert is_task_admin(user(role))
    assert scope_of(user("analyst")) == "own"
    assert not ADMINISTRATION_SECTIONS & set(available("analyst"))
    assert not PipeCaller("ana", "analyst").is_admin
    assert not is_task_admin(user("analyst"))


def test_operational_rule_managers():
    from app.modules.monitoring.operational_rules import authorize

    for role in ("accountadmin", "securityadmin", "ops_admin"):
        authorize(actor(role))
    with pytest.raises(HTTPException):
        authorize(actor("analyst"))


def test_backup_statements_need_account_admin():
    from app.sql_frontend.ast.builder import ast_builders
    from app.sql_frontend.backup_restore import require_backup_admin
    from app.sql_frontend.parser import parse_statement

    statement = ast_builders.build(parse_statement("SHOW REPOSITORIES"))
    for role in ACCOUNT:
        require_backup_admin(statement, role)


#: A role name compared as written: ``== "ACCOUNTADMIN"``, ``"ACCOUNTADMIN" in``,
#: or an active role tested against a set with ``in``.
_DIRECT = re.compile(
    r"""(==|!=)\s*["'](ACCOUNTADMIN|SECURITYADMIN|accountadmin|securityadmin|user_admin|security_admin)["']"""
    r"""|["'](ACCOUNTADMIN|SECURITYADMIN)["']\s+(not\s+)?in\s*[{(\[]"""
    r"""|active_role\b["')\]]*\)?\s+(not\s+)?in\s+[A-Z_{(]"""
)
#: Files another lane deletes; their checks go with them.
_LEAVING = {"app/sql_frontend/execution/adapters.py"}


def test_no_role_name_is_compared_as_written():
    app = Path(__file__).resolve().parents[2] / "app"
    found = []
    for path in sorted(app.rglob("*.py")):
        name = path.relative_to(app.parent).as_posix()
        if name in _LEAVING or name.startswith("app/integrations/ranger/"):
            continue
        for number, line in enumerate(path.read_text().splitlines(), 1):
            if _DIRECT.search(line) and "event_type" not in line:
                found.append(f"{name}:{number}: {line.strip()}")
    assert not found, "compare role names through app.common.roles:\n" + "\n".join(found)
