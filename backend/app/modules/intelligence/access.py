"""Management authority for LakeSpace Intelligence metadata objects."""

from __future__ import annotations

from app.common import roles


def can_manage(owner_name: str, user: dict) -> bool:
    """The owner or the caller's active ACCOUNTADMIN role may manage an object."""
    return owner_name == user.get("username") or roles.is_account_admin(
        user.get("active_role")
    )
