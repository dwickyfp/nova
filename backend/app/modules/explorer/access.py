"""Who can use a relation, from the policy store (frame 04d).

The engine decides access; this module only describes the grants, row
conditions and masks that cover a relation. A security-administration role
sees every role's grants and the rules Access Control keeps on the table.
Anyone else sees only their own active role: its grants (and those it
inherits) and how the engine filters and masks the table for it, so the page
never lists another role's privileges or exceptions to a caller who could
not read them in Access Control.
"""

from __future__ import annotations

import asyncio
from collections.abc import Iterable
from typing import Any

from app.common import roles as role_names
from app.modules.access_control.security_context import SecurityContext, SecurityContextError
from app.modules.access_control.service import (
    DEFAULT_CATALOG,
    AccessControlError,
    access_control_service,
)

from .schemas import AccessGrant, AccessRule, TableAccessResponse

#: Tables whose badges one page answers at most, and at once.
_BADGE_LIMIT = 200
_BADGE_CONCURRENCY = 8


def _is_security_admin(user: dict) -> bool:
    try:
        access_control_service.require_security_admin(SecurityContext.from_session(user))
    except (AccessControlError, SecurityContextError, TypeError, ValueError):
        return False
    return True


def same_name(value: Any, expected: str | None) -> bool:
    return expected is None or role_names.folded(value) == role_names.folded(expected)


def in_catalog(grant: dict, catalog: str) -> bool:
    """Whether a grant is in ``catalog`` (the LakeSpace database; any for
    ``default_catalog``, the session's own)."""
    return catalog == DEFAULT_CATALOG or same_name(grant["OBJECT_CATALOG"], catalog)


def table_level(grant: dict, catalog: str, database: str, table: str) -> str | None:
    """How a grant reaches one table: ``Direct grant``, ``Database rule``
    (on its schema, or all tables in it) or ``Catalog rule``; ``None`` when
    it does not."""
    if not in_catalog(grant, catalog):
        return None
    kind = str(grant["OBJECT_TYPE"])
    if not grant["OBJECT_DATABASE"]:
        return "Catalog rule" if kind == "CATALOG" or kind.startswith(("ALL ", "FUTURE ")) else None
    if not same_name(grant["OBJECT_DATABASE"], database):
        return None
    if grant["OBJECT_NAME"]:
        return "Direct grant" if same_name(grant["OBJECT_NAME"], table) else None
    return "Database rule"


def merge_grants(
    grants: Iterable[tuple[dict, str]], members: dict[str, int],
    inherits: dict[str, tuple[str, ...]] | None = None,
) -> list[AccessGrant]:
    """One entry per role from ``(grant, how)`` pairs; with ``inherits``,
    every role that inherits a granted role is listed ``Via`` it."""
    found: dict[str, AccessGrant] = {}
    for grant, how in grants:
        role = str(grant["GRANTEE"])
        how = f"Via {grant['VIA']}" if grant.get("VIA") else how
        current = found.get(role)
        found[role] = AccessGrant(
            role=role,
            privileges=sorted({str(grant["PRIVILEGE_TYPE"]).upper(),
                               *(current.privileges if current else [])}),
            how=current.how if current else how,
            members=members.get(role),
        )
    for role, inherited in (inherits or {}).items():
        via = next((name for name in inherited if name in found), None)
        if role not in found and via is not None:
            found[role] = AccessGrant(role=role, privileges=found[via].privileges,
                                      how=f"Via {via}", members=members.get(role))
    return sorted(found.values(), key=lambda grant: grant.role)


async def _admin_view(security: SecurityContext) -> tuple[list[dict], dict[str, int],
                                                           dict[str, tuple[str, ...]]]:
    grants = await access_control_service.visible_grants(security)
    listed = await access_control_service.list_roles(security)
    members = {str(role["name"]): len(role.get("users") or []) for role in listed}
    inherits = await access_control_service.role_inheritance(security)
    return grants, members, inherits


def _rules(found: list[dict]) -> list[AccessRule]:
    rules = []
    for rule in found:
        if rule["kind"] == "mask":
            rules.append(AccessRule(
                name=rule["name"], kind="mask", target=rule["column"],
                roles=sorted(set(rule["roles"]) - set(rule["except_roles"])),
                except_roles=list(rule["except_roles"])))
        else:
            values = ", ".join(str(v) for v in rule["values"])
            rules.append(AccessRule(
                name=rule["name"], kind="row_filter", target=f"{rule['column']} IN ({values})",
                roles=[rule["role"]]))
    return rules


def _own_rules(effective: dict, role: str) -> list[AccessRule]:
    """The engine's answer for one role, as rules that apply to it."""
    rules = [AccessRule(name="Row filter", kind="row_filter",
                        target=expression if expression != "filtered" else "Rows",
                        roles=[role])
             for expression in effective.get("row_restrictions") or []]
    rules.extend(AccessRule(name=f"Mask on {column}", kind="mask", target=column, roles=[role])
                 for column in sorted(effective.get("column_restrictions") or {}))
    return rules


async def table_access(user: dict, catalog: str, database: str, table: str) -> TableAccessResponse:
    """Grants and rules covering a relation the caller has already been shown."""
    security = SecurityContext.from_session(user)
    if _is_security_admin(user):
        grants, members, inherits = await _admin_view(security)
        covering = [(g, how) for g in grants
                    if (how := table_level(g, catalog, database, table)) is not None]
        rules = await access_control_service.table_rules(security, catalog, database, table)
        return TableAccessResponse(scope="all", grants=merge_grants(covering, members, inherits),
                                   rules=_rules(rules))
    role = role_names.folded(security.active_role)
    grants = await access_control_service.visible_grants(security)
    covering = [(g, how) for g in grants
                if (how := table_level(g, catalog, database, table)) is not None]
    effective = await access_control_service.effective_access(
        principal=security.principal, active_role=security.active_role,
        resource=f"{catalog}.{database}.{table}")
    return TableAccessResponse(scope="own", grants=merge_grants(covering, {}),
                               rules=_own_rules(effective, role))


async def policy_badges(
    user: dict,
    catalog: str,
    database: str,
    tables: list[str],
) -> dict[str, list[str]]:
    """``Masked`` / ``Row filter`` per table, from rules the caller may see."""
    security = SecurityContext.from_session(user)
    admin = _is_security_admin(user)
    gate = asyncio.Semaphore(_BADGE_CONCURRENCY)

    async def labels(table: str) -> tuple[str, list[str]]:
        async with gate:
            try:
                if admin:
                    kinds = {rule["kind"] for rule in await access_control_service.table_rules(
                        security, catalog, database, table)}
                else:
                    effective = await access_control_service.effective_access(
                        principal=security.principal, active_role=security.active_role,
                        resource=f"{catalog}.{database}.{table}")
                    kinds = {"mask"} if effective["column_restrictions"] else set()
                    kinds |= {"row_filter"} if effective["row_restrictions"] else set()
            except Exception:  # noqa: BLE001 - an unanswered table shows no badge, never a guess
                return table, []
        return table, [label for kind, label in (("mask", "Masked"), ("row_filter", "Row filter"))
                       if kind in kinds]

    answers = await asyncio.gather(*(labels(table) for table in tables[:_BADGE_LIMIT]))
    return {table: found for table, found in answers if found}
