"""What a tool card says when the engine refuses a table to the active role.

The engine names the object it refused (``... privilege(s) on TABLE orders
for this operation``). This module turns that refusal into a small,
credential-free record for the tool step: the table as the query named it,
the active role, and which of the caller's *own* assigned roles can read it
according to the gateway. Other users' roles are never listed, and nothing here
grants or switches anything; the card offers a switch the user confirms.
"""

from __future__ import annotations

import asyncio
import re
from typing import Any

from app.common.identifiers import InvalidIdentifierError, check_identifier

#: ``on TABLE orders for this operation`` / ``on VIEW v`` in the engine refusal.
_REFUSED_OBJECT = re.compile(
    r"privilege\(s\)\s+on\s+(TABLE|VIEW|MATERIALIZED VIEW)\s+`?([\w.]+?)`?\s+for this operation",
    re.IGNORECASE,
)
#: Bounded policy store reads per refusal: a user rarely holds more roles than this.
_MAX_ROLES = 8
_LOOKUP_TIMEOUT_SECONDS = 2.0


def refused_table(message: str | None, sql: str | None, database: str | None) -> str | None:
    """The refused table as ``database.table``, or ``None`` when it is not a table.

    The engine names the table alone; the query's own qualified reference, or
    the session database, supplies the database.
    """
    if not message:
        return None
    match = _REFUSED_OBJECT.search(message)
    if match is None:
        return None
    name = match.group(2).split(".")
    table = name[-1]
    qualified: str | None = ".".join(name) if len(name) > 1 else None
    if qualified is None and sql:
        reference = re.search(
            r"`?(\w+)`?\s*\.\s*`?" + re.escape(table) + r"`?(?![\w.])", sql, re.IGNORECASE,
        )
        if reference is not None:
            qualified = f"{reference.group(1)}.{table}"
    if qualified is None and database:
        qualified = f"{database}.{table}"
    if qualified is None:
        return None
    try:
        for part in qualified.split("."):
            check_identifier(part, field="table")
    except InvalidIdentifierError:
        return None
    return qualified


async def roles_that_can_read(user: dict[str, Any], resource: str) -> list[str]:
    """The caller's other assigned roles whose policy store grants allow SELECT.

    Best effort: a policy store outage or a slow answer leaves the list empty, and
    the card then offers only a request for access.
    """
    from app.modules.access_control.security_context import SecurityContext
    from app.modules.access_control.service import access_control_service

    try:
        security = SecurityContext.from_session(user)
    except (TypeError, ValueError):
        return []

    async def lookup() -> list[str]:
        roles = await access_control_service.available_roles(security)
        readable: list[str] = []
        for role in [r for r in roles if r != security.active_role][:_MAX_ROLES]:
            effective = await access_control_service.effective_access(
                principal=security.principal, active_role=role, resource=resource,
            )
            rights = {str(item).upper() for item in effective.get("object_access") or []}
            if rights & {"SELECT", "ALL"}:
                readable.append(role)
        return readable

    try:
        return await asyncio.wait_for(lookup(), _LOOKUP_TIMEOUT_SECONDS)
    except Exception:  # noqa: BLE001 - the card degrades to "Request access"
        return []


async def access_denied_detail(
    user: dict[str, Any] | None, message: str | None, sql: str | None, database: str | None,
) -> dict[str, Any] | None:
    """``{"object", "role", "roles_with_access"}`` for the tool step, or ``None``."""
    if not isinstance(user, dict):
        return None
    resource = refused_table(message, sql, database)
    if resource is None:
        return None
    return {
        "object": resource,
        "role": user.get("active_role"),
        "roles_with_access": await roles_that_can_read(user, resource),
    }
