"""Share a skill with roles (frames 12 and 12b, "Share with"; migration 0077).

A skill is instructions plus reference files. Sharing lets people whose active
role is listed read the skill and attach it to their agents; it never adds
access, because whoever uses the skill still reads data and calls tools under
the active role of the person asking. Only the owner shares a skill, with
roles they hold themselves, and a security admin may change any skill's
sharing. Every change is written to the audit log.
"""

from __future__ import annotations

import re
from collections.abc import Iterable

from fastapi import HTTPException

from app.common.audit import write_audit_log
from app.core.metadata_db import MetadataPermissionDenied
from app.modules.access_control.security_context import SecurityContext

#: The active roles the 0077 policies accept as a security admin
#: (nova_meta.apb_security_admin, 0024).
SECURITY_ADMIN_ROLES = frozenset({"ACCOUNTADMIN", "SECURITYADMIN", "security_admin"})
_ROLE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,127}$")
MAX_ROLES = 32


def held_roles(user: dict) -> list[str]:
    """The roles the person holds, which they may share their skills with."""
    roles = user.get("assigned_roles") or user.get("roles") or []
    active = user.get("active_role")
    return sorted({str(role) for role in [*roles, active] if role})


def clean_roles(roles: Iterable[str]) -> list[str]:
    cleaned = sorted({str(role).strip() for role in roles if str(role).strip()})
    if len(cleaned) > MAX_ROLES:
        raise HTTPException(422, f"Share a skill with up to {MAX_ROLES} roles.")
    bad = [role for role in cleaned if not _ROLE.fullmatch(role)]
    if bad:
        raise HTTPException(422, f"{bad[0]} is not a role name.")
    return cleaned


async def share_skill(
    skill_id: str, roles: Iterable[str], user: dict, *, owner_name: str | None = None,
) -> list[str]:
    """Share ``skill_id`` with exactly ``roles`` and return them."""
    from app.modules.agents.repository import agent_repository

    security = SecurityContext.from_session(user)
    owner = (owner_name or security.principal).strip()
    admin = security.active_role in SECURITY_ADMIN_ROLES
    if owner != security.principal and not admin:
        raise HTTPException(404, "Skill not found")
    wanted = clean_roles(roles)
    if not admin:
        outside = sorted(set(wanted) - set(held_roles(user)))
        if outside:
            raise HTTPException(
                422,
                f"You can share a skill only with roles you hold. You do not hold {outside[0]}.",
            )
    if owner == security.principal and not await agent_repository.get_skill(
            skill_id, owner_name=owner):
        raise HTTPException(404, "Skill not found")
    prior = (await agent_repository.skill_roles([skill_id])).get(skill_id, [])
    try:
        shared = await agent_repository.set_skill_roles(skill_id, owner_name=owner, roles=wanted)
    except MetadataPermissionDenied as exc:
        raise HTTPException(404, "Skill not found") from exc
    if shared != sorted(prior):
        await write_audit_log(
            event_type="SKILL",
            action="SHARE",
            object_type="SKILL",
            object_name=skill_id,
            sql_text=f"owner {owner}; shared with {', '.join(shared) or 'no roles'}",
            user_name=security.principal,
            status="SUCCESS",
            session_id=user.get("session_id"),
            active_role=security.active_role,
        )
    return shared
