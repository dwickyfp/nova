"""An administrator account created before the rename stays protected (rebrand R8)."""

from __future__ import annotations

from app.common import legacy_principals
from app.modules.task_orchestration import delegation
from app.modules.users import lakespace_users, router


def test_the_current_and_the_earlier_administrator_are_privileged():
    assert legacy_principals.ADMIN == "lakespace_admin"
    assert {"root", legacy_principals.ADMIN, legacy_principals.LEGACY_ADMIN} == (
        legacy_principals.PRIVILEGED
    )


def test_every_guard_protects_the_earlier_administrator():
    for protected in (router.PROTECTED_USERS, lakespace_users.PROTECTED_USERS,
                      delegation._PRIVILEGED):
        assert legacy_principals.LEGACY_ADMIN in protected
        assert legacy_principals.ADMIN in protected
