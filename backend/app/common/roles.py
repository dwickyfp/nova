"""Role names compared as a LakeSpace session carries them.

A LakeSpace session folds its active role to lower case (ADR-002 Q1,
``fold_role``), and the policy store keeps role names folded. A role name
from a session, a request or a stored row is therefore compared folded:
``ACCOUNTADMIN``, ``AccountAdmin`` and ``accountadmin`` are one role. Compare
role names only through these helpers, never with ``==`` or ``in`` on the
names as written.
"""

from __future__ import annotations

from collections.abc import Iterable

ACCOUNTADMIN = "accountadmin"
#: Roles that administer access control, as ``lakespace_meta.apb_security_admin()``
#: (metadata 0024, 0121) admits them.
SECURITY_ADMIN_ROLES = frozenset({"accountadmin", "securityadmin", "security_admin"})
#: Roles that administer users and roles, as
#: ``lakespace_meta.user_store_administrator()`` (metadata 0065) admits them.
USER_ADMIN_ROLES = frozenset({"accountadmin", "securityadmin", "user_admin", "security_admin"})


def folded(role: object) -> str:
    """``role`` as the session and the policy store name it; ``''`` when it
    is not a name."""
    return role.lower() if isinstance(role, str) else ""


def is_role(role: object, expected: str) -> bool:
    """Whether ``role`` names ``expected``, in any case."""
    name = folded(role)
    return bool(name) and name == folded(expected)


def is_any_role(role: object, roles: Iterable[str]) -> bool:
    """Whether ``role`` names one of ``roles``, in any case."""
    name = folded(role)
    return bool(name) and name in {folded(r) for r in roles}


def is_account_admin(role: object) -> bool:
    return is_role(role, ACCOUNTADMIN)


def is_security_admin(role: object) -> bool:
    return is_any_role(role, SECURITY_ADMIN_ROLES)


def is_user_admin(role: object) -> bool:
    return is_any_role(role, USER_ADMIN_ROLES)
