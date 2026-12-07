"""Who can use a relation, from Data Access rules (frame 04d).

Ranger owns authorization; this module only describes the managed rules that
cover a relation. A security-administration role sees every rule. Anyone else
sees only the grants and rules that apply to their own active role, so the
page never lists another role's privileges or exceptions to a caller who could
not read them in Data Access.
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

from app.modules.access_control.security_context import SecurityContext, SecurityContextError
from app.modules.access_control.service import AccessControlError, access_control_service

from .schemas import AccessGrant, AccessRule, TableAccessResponse

_ACCESS, _MASK, _ROW_FILTER = 0, 1, 2


def _is_security_admin(user: dict) -> bool:
    try:
        access_control_service.require_security_admin(SecurityContext.from_session(user))
    except (AccessControlError, SecurityContextError, TypeError, ValueError):
        return False
    return True


def _values(policy: dict, key: str) -> list[str]:
    return [str(value) for value in (policy.get("resources", {}).get(key, {}).get("values") or [])]


def _level(policy: dict, table: str) -> str:
    tables = _values(policy, "table")
    if table in tables:
        return "Direct grant"
    if _values(policy, "database") and not any(value not in {"*"} for value in tables):
        return "Database rule"
    return "Catalog rule" if not _values(policy, "database") else "Database rule"


def _edited(policy: dict) -> datetime | None:
    stamp = policy.get("updateTime") or policy.get("createTime")
    if isinstance(stamp, (int, float)):
        return datetime.fromtimestamp(stamp / 1000, tz=UTC)
    return None


def _display_name(policy: dict) -> str:
    return str(policy.get("name") or "").rsplit("/", 1)[-1]


def describe(
    policies: list[dict[str, Any]],
    roles: list[dict[str, Any]],
    catalog: str,
    database: str,
    table: str,
) -> tuple[list[AccessGrant], list[AccessRule]]:
    """Grants and mask/row-filter rules of ``policies`` that cover the relation."""
    members = {str(role.get("name")): len(role.get("users") or []) for role in roles}
    # A role granted to another role inherits its access ("Via ANALYST").
    inherits: dict[str, list[str]] = {}
    for role in roles:
        for child in role.get("roles") or []:
            inherits.setdefault(str(role.get("name")), []).append(str(child.get("name")))
    grants: dict[str, AccessGrant] = {}
    rules: list[AccessRule] = []
    for policy in policies:
        if not policy.get("isEnabled", True):
            continue
        if not access_control_service.resource_may_cover(policy, catalog, database, table):
            continue
        kind = int(policy.get("policyType", 0))
        if kind == _ACCESS:
            for item in policy.get("policyItems") or []:
                privileges = [
                    str(access.get("type", "")).upper()
                    for access in item.get("accesses") or []
                    if access.get("isAllowed", True)
                ]
                for role in item.get("roles") or []:
                    current = grants.get(role)
                    merged = sorted(set(privileges) | set(current.privileges if current else []))
                    grants[role] = AccessGrant(
                        role=role,
                        privileges=merged,
                        how=current.how if current else _level(policy, table),
                        members=members.get(role),
                        granted_by=(current.granted_by if current else None)
                        or policy.get("updatedBy")
                        or policy.get("createdBy"),
                    )
        elif kind in (_MASK, _ROW_FILTER):
            items = (
                policy.get("dataMaskPolicyItems" if kind == _MASK else "rowFilterPolicyItems") or []
            )
            applied: list[str] = []
            excepted: list[str] = []
            for item in items:
                info = item.get("dataMaskInfo") or {}
                bucket = (
                    excepted
                    if kind == _MASK and info.get("dataMaskType") == "MASK_NONE"
                    else applied
                )
                bucket.extend(str(role) for role in item.get("roles") or [])
            if kind == _MASK:
                columns = _values(policy, "column")
                target = ", ".join(columns) if columns else "Columns"
            else:
                expression = next(
                    (
                        str((item.get("rowFilterInfo") or {}).get("filterExpr") or "")
                        for item in items
                    ),
                    "",
                )
                target = str(policy.get("description") or expression or "Rows")
            rules.append(
                AccessRule(
                    name=_display_name(policy),
                    kind="mask" if kind == _MASK else "row_filter",
                    target=target,
                    roles=sorted(set(applied)),
                    except_roles=sorted(set(excepted)),
                    edited=_edited(policy),
                )
            )
    for parent, children in inherits.items():
        if parent not in grants:
            continue
        for child in children:
            if child not in grants:
                grants[child] = AccessGrant(
                    role=child,
                    privileges=grants[parent].privileges,
                    how=f"Via {parent}",
                    members=members.get(child),
                    granted_by=grants[parent].granted_by,
                )
    return sorted(grants.values(), key=lambda grant: grant.role), rules


def _applies(rule: AccessRule, role: str) -> bool:
    return role in rule.roles or role in rule.except_roles


def _own(rule: AccessRule, role: str) -> AccessRule:
    return rule.model_copy(
        update={
            "roles": [r for r in rule.roles if r == role],
            "except_roles": [r for r in rule.except_roles if r == role],
        }
    )


async def table_access(user: dict, catalog: str, database: str, table: str) -> TableAccessResponse:
    """Rules covering a relation the caller has already been shown."""
    policies = await access_control_service.list_managed_policies()
    roles = await access_control_service.list_roles()
    grants, rules = describe(policies, roles, catalog, database, table)
    if _is_security_admin(user):
        return TableAccessResponse(scope="all", grants=grants, rules=rules)
    role = str(user.get("active_role") or "")
    return TableAccessResponse(
        scope="own",
        grants=[grant for grant in grants if grant.role == role],
        rules=[_own(rule, role) for rule in rules if _applies(rule, role)],
    )


async def policy_badges(
    user: dict,
    catalog: str,
    database: str,
    tables: list[str],
) -> dict[str, list[str]]:
    """``Masked`` / ``Row filter`` per table, from rules the caller may see."""
    try:
        policies = await access_control_service.list_managed_policies()
    except Exception:  # noqa: BLE001 - Ranger unreachable: show no badges, never guess
        return {}
    admin = _is_security_admin(user)
    role = str(user.get("active_role") or "")
    out: dict[str, list[str]] = {}
    for table in tables:
        _grants, rules = describe(policies, [], catalog, database, table)
        visible = [rule for rule in rules if admin or role in rule.roles]
        labels = []
        if any(rule.kind == "mask" for rule in visible):
            labels.append("Masked")
        if any(rule.kind == "row_filter" for rule in visible):
            labels.append("Row filter")
        if labels:
            out[table] = labels
    return out
