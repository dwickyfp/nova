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

from app.modules.access_control.security_context import SecurityContext

from . import securables
from .metadata_repository import catalog_transaction

log = logging.getLogger(__name__)

REFRESH = "REFRESH"


def is_security_admin(security: SecurityContext) -> bool:
    from app.modules.access_control.service import AccessControlService

    return security.active_role in AccessControlService.SECURITY_ADMIN_ROLES


async def _owner_role(security: SecurityContext, catalog: str) -> str | None:
    key = securables.catalog_id(catalog)
    async with catalog_transaction(security, read_only=True) as repo:
        annotation = (await repo.annotations_for([key])).get(key) or {}
    if str(annotation.get("owner_type") or "").upper() != "ROLE":
        return None
    return str(annotation.get("owner_name") or "") or None


def refresh_granted(policies: list[dict[str, Any]], role: str, catalog: str) -> bool:
    """An enabled allow rule on ``catalog`` itself (every schema) grants ``role`` refresh."""
    from app.modules.explorer.catalog_insights import _matches, _values

    for policy in policies:
        if not policy.get("isEnabled", True) or int(policy.get("policyType", 0)) != 0:
            continue
        resources = policy.get("resources") or {}
        if "catalog" not in resources or set(resources) - {"catalog", "database", "table",
                                                           "column"}:
            continue
        if resources["catalog"].get("isExcludes") or not _matches(
            _values(resources, "catalog"), catalog
        ):
            continue
        if any(value != "*" for key in ("database", "table", "column")
               for value in _values(resources, key)):
            continue
        for item in policy.get("policyItems") or []:
            if role.casefold() not in {str(name).casefold() for name in item.get("roles") or []}:
                continue
            if any(str(access.get("type", "")).upper() == REFRESH and access.get("isAllowed", True)
                   for access in item.get("accesses") or []):
                return True
    return False


async def _granted_refresh(role: str, catalog: str) -> bool:
    from app.modules.access_control.service import access_control_service

    return refresh_granted(await access_control_service.list_managed_policies(), role, catalog)


async def may_refresh(security: SecurityContext, catalog: str | None) -> bool:
    """True when ``security`` may refresh ``catalog`` (``None``: every catalog)."""
    if is_security_admin(security):
        return True
    role = security.active_role or ""
    if catalog is None or not role:
        return False
    try:
        owner = await _owner_role(security, catalog)
        if owner is not None and owner.casefold() == role.casefold():
            return True
        return await _granted_refresh(role, catalog)
    except Exception:  # noqa: BLE001 - an unreadable owner or rule refuses
        log.warning("Refresh permission for catalog %s could not be read", catalog, exc_info=True)
        return False
