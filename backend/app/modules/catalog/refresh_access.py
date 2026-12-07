"""Who may refresh one catalog's metadata.

A security administration role may refresh any catalog and reconcile all of
them. Anyone else may refresh one catalog when their active role owns it (the
owner recorded on the catalog's securable) or an enabled Data Access rule
grants that role ``refresh`` on the catalog itself. A rule on a schema or a
table of the catalog does not count, and anything uncertain refuses.
"""

from __future__ import annotations

import logging
from typing import Any

from app.common import roles
from app.modules.access_control.security_context import SecurityContext

from . import securables
from .metadata_repository import catalog_transaction

log = logging.getLogger(__name__)

REFRESH = "REFRESH"


def is_security_admin(security: SecurityContext) -> bool:
    return roles.is_security_admin(security.active_role)


async def _owner_role(security: SecurityContext, catalog: str) -> str | None:
    key = securables.catalog_id(catalog)
    async with catalog_transaction(security, read_only=True) as repo:
        annotation = (await repo.annotations_for([key])).get(key) or {}
    if str(annotation.get("owner_type") or "").upper() != "ROLE":
        return None
    return str(annotation.get("owner_name") or "") or None


def refresh_granted(grants: list[dict[str, Any]], role: str, catalog: str) -> bool:
    """A ``REFRESH`` grant on the LakeSpace database ``catalog`` itself."""
    from app.modules.explorer.access import same_name

    return any(
        str(grant["PRIVILEGE_TYPE"]).upper() == REFRESH and grant["OBJECT_TYPE"] == "CATALOG"
        and same_name(grant["OBJECT_CATALOG"], catalog) and same_name(grant["GRANTEE"], role)
        for grant in grants
    )


async def _granted_refresh(security: SecurityContext, catalog: str) -> bool:
    from app.modules.access_control.service import access_control_service

    grants = await access_control_service.visible_grants(security)
    return refresh_granted(grants, security.active_role, catalog)


async def may_refresh(security: SecurityContext, catalog: str | None) -> bool:
    """True when ``security`` may refresh ``catalog`` (``None``: every catalog)."""
    if is_security_admin(security):
        return True
    role = security.active_role or ""
    if catalog is None or not role:
        return False
    try:
        owner = await _owner_role(security, catalog)
        if owner is not None and roles.is_role(owner, role):
            return True
        return await _granted_refresh(security, catalog)
    except Exception:  # noqa: BLE001 - an unreadable owner or rule refuses
        log.warning("Refresh permission for catalog %s could not be read", catalog, exc_info=True)
        return False
