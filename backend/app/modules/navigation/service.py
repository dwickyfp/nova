"""Which sidebar sections the active role may use, and the caller's own layout.

A role sees only the sections it can use (RULES §10c): Governance and Admin
hold pages that only an administration role can work in, so they are offered
to those roles alone. The rule matches ``lakespace_meta.actor_is_administrator()``.
Every other section is offered to every role; each page still checks access
itself. Hiding a section or page in Customize sidebar is the person's own
preference (``sidebar.layout``) and never widens what they can open.
"""

from __future__ import annotations

import json
import logging

from pydantic import ValidationError

from app.common import roles
from app.common.preference_store import read_value, write_values
from app.core.exceptions import LakeSpaceException
from app.core.metadata_db import MetadataPermissionDenied
from app.core.metadata_scope import actor_for

from .schemas import SECTIONS, SectionId, Sidebar, SidebarLayout

log = logging.getLogger(__name__)

LAYOUT_KEY = "sidebar.layout"
# OPS_ADMIN works in Monitor, Governance and Admin (frames S2/S3, coordinator
# decision 2026-12-05). Only which sections are drawn depends on this; every
# page still checks the caller's own permission.
ADMINISTRATION_ROLES = frozenset(
    {"ACCOUNTADMIN", "SECURITYADMIN", "OPS_ADMIN", "user_admin", "security_admin"}
)
ADMINISTRATION_SECTIONS = frozenset({"governance", "admin"})


class SidebarPreferencesUnavailable(LakeSpaceException):
    """The preference store refused the sidebar key (its access rule is not installed)."""

    def __init__(self) -> None:
        super().__init__(
            "Sidebar choices cannot be saved yet. An administrator must apply the latest "
            "metadata update.",
            status_code=503,
        )


def available(active_role: str | None) -> list[SectionId]:
    administrator = roles.is_any_role(active_role, ADMINISTRATION_ROLES)
    return [key for key in SECTIONS if administrator or key not in ADMINISTRATION_SECTIONS]


async def get(user: dict) -> Sidebar:
    actor = actor_for(user)
    layout = SidebarLayout()
    try:
        stored = await read_value(actor, actor.principal, LAYOUT_KEY)
    except Exception:  # noqa: BLE001 - the default layout is safe for a missing or refused key
        log.warning("Sidebar: could not read the saved layout")
        stored = None
    if stored:
        try:
            layout = SidebarLayout.model_validate(json.loads(stored))
        except (ValueError, ValidationError):
            layout = SidebarLayout()
    return Sidebar(layout=layout, available=available(actor.active_role), role=actor.active_role)


async def put(user: dict, layout: SidebarLayout) -> Sidebar:
    actor = actor_for(user)
    try:
        await write_values(actor, actor.principal, {LAYOUT_KEY: layout.model_dump_json()})
    except MetadataPermissionDenied:
        raise SidebarPreferencesUnavailable() from None
    return Sidebar(layout=layout, available=available(actor.active_role), role=actor.active_role)
