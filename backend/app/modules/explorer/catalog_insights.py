"""An external catalog's insights and access (LakeSpace frame 04i).

* **Most queried tables** count the statements of the caller's statement audit
  (their own, or every statement for an administration role; see
  :mod:`.usage`) that name a relation of the catalog fully qualified
  (``catalog.schema.table``). Only relations the caller's own session lists are
  ranked, so the card never names one they could not open.
* **Access** lists the roles that enabled Data Access rules (Ranger) grant
  privileges on the catalog, a schema of it, or a table in it. A security
  administration role sees every role; anyone else only their own.
"""

from __future__ import annotations

import fnmatch
import re
from collections import Counter
from datetime import UTC, datetime, timedelta
from typing import Any

from pydantic import BaseModel

from app.common.metadata_audit import AuditReader, audit_filter
from app.core.metadata_scope import actor_for, metadata_transaction

from .schemas import AccessGrant, RankedItem, TableAccessResponse
from .usage import MAX_EVENTS, scope_of

_IDENT = r"`?([A-Za-z_][\w$]*)`?"


class CatalogInsightsResponse(BaseModel):
    days: int
    #: ``all`` for an administration role, ``own`` otherwise (see :mod:`.usage`).
    scope: str
    #: ``SCHEMA.TABLE`` with its statement count, most queried first.
    most_queried: list[RankedItem]
    #: The caller may refresh the catalog's metadata: a security administration
    #: role, the role that owns the catalog, or a role granted REFRESH on it.
    can_refresh: bool = False


def catalog_references(sql: str, catalog: str) -> set[tuple[str, str]]:
    """``(schema, table)`` pairs ``sql`` names as ``catalog.schema.table``."""
    pattern = re.compile(
        rf"(?<![\w.`])`?{re.escape(catalog)}`?\s*\.\s*{_IDENT}\s*\.\s*{_IDENT}", re.IGNORECASE
    )
    return {(match.group(1), match.group(2)) for match in pattern.finditer(sql)}


async def _statements(user: dict, catalog: str, since: datetime) -> list[dict]:
    async with metadata_transaction(actor_for(user), read_only=True) as scope:
        return await AuditReader(scope.connection).events(
            audit_filter(event_type="query", since=since, sql_contains_any=(catalog,),
                         sql_present=True),
            ("event_time", "user_name", "sql_text", "status"),
            limit=MAX_EVENTS,
        )


def rank(
    rows: list[dict], catalog: str, visible: dict[str, set[str]], top: int = 5
) -> list[RankedItem]:
    """Statements per relation the caller lists; each statement counts once per relation."""
    lookup = {
        (schema.casefold(), name.casefold()): (schema, name)
        for schema, names in visible.items()
        for name in names
    }
    counts: Counter[tuple[str, str]] = Counter()
    for row in rows:
        if str(row.get("status") or "").upper() == "ERROR":
            continue
        named = {
            lookup.get((schema.casefold(), name.casefold()))
            for schema, name in catalog_references(str(row.get("sql_text") or ""), catalog)
        }
        for key in named - {None}:
            counts[key] += 1  # type: ignore[index]
    return [
        RankedItem(label=f"{schema}.{name}", count=count)
        for (schema, name), count in sorted(counts.items(), key=lambda item: (-item[1], item[0]))[
            :top
        ]
    ]


async def visible_inventory(user: dict, catalog: str) -> dict[str, set[str]] | None:
    """Schemas and relations of ``catalog`` the caller's session lists, or
    ``None`` when it does not list the catalog."""
    from app.modules.catalog import visibility

    from .repository import caller_metadata

    listed = next((item for item in await visibility.visible_catalogs(user, caller_metadata)
                   if item["name"] == catalog), None)
    if listed is None:
        return None
    return {
        database: set(await visibility.visible_relations(user, catalog, database,
                                                         caller_metadata))
        for database in listed.get("databases") or []
    }


async def catalog_insights(
    user: dict,
    catalog: str,
    visible: dict[str, set[str]],
    days: int,
    now: datetime | None = None,
) -> CatalogInsightsResponse:
    """Most queried relations of ``catalog``; ``visible`` is what the caller lists."""
    since = (now or datetime.now(UTC)) - timedelta(days=days)
    rows = await _statements(user, catalog, since)
    return CatalogInsightsResponse(days=days, scope=scope_of(user),
                                   most_queried=rank(rows, catalog, visible))


def _matches(values: list[str], expected: str) -> bool:
    return any(fnmatch.fnmatchcase(expected.casefold(), value.casefold()) for value in values)


def _values(resources: dict, key: str) -> list[str]:
    return [str(value) for value in (resources.get(key) or {}).get("values") or []]


def catalog_grants(
    policies: list[dict[str, Any]],
    roles: list[dict[str, Any]],
    catalog: str,
    database: str | None = None,
) -> list[AccessGrant]:
    """Roles enabled access rules grant privileges on ``catalog`` or anything in it.

    ``how`` names the widest level that grants the role something: ``Catalog
    rule`` (every schema), ``Schema rule · A, B`` or ``Table rule · A``. With
    ``database`` only rules reaching that schema count, and a table rule names
    its tables (frame 04h, Access).
    """
    members = {str(role.get("name")): len(role.get("users") or []) for role in roles}
    found: dict[str, dict[str, Any]] = {}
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
        schemas = [value for value in _values(resources, "database") if value != "*"]
        tables = [value for value in _values(resources, "table") if value != "*"]
        if database is not None and schemas and (
            (resources.get("database") or {}).get("isExcludes")
            or not _matches(schemas, database)
        ):
            continue
        level = 0 if not schemas else (1 if not tables else 2)
        if database is not None:
            schemas = tables
        for item in policy.get("policyItems") or []:
            privileges = {
                str(access.get("type", "")).upper()
                for access in item.get("accesses") or []
                if access.get("isAllowed", True)
            }
            for role in item.get("roles") or []:
                entry = found.setdefault(str(role), {"privileges": set(), "level": 3,
                                                     "schemas": set(), "by": None})
                entry["privileges"] |= privileges
                if level < entry["level"]:
                    entry["level"] = level
                entry["schemas"].update(schemas)
                entry["by"] = entry["by"] or policy.get("updatedBy") or policy.get("createdBy")
    grants = []
    for role, entry in found.items():
        names = ", ".join(sorted(entry["schemas"], key=str.casefold))
        kind = ("Catalog rule" if entry["level"] == 0
                else "Schema rule" if entry["level"] == 1 else "Table rule")
        how = f"{kind} · {names}" if names and entry["level"] else kind
        grants.append(AccessGrant(role=role, privileges=sorted(entry["privileges"]), how=how,
                                  members=members.get(role), granted_by=entry["by"]))
    return sorted(grants, key=lambda grant: grant.role)


async def catalog_access(
    user: dict, catalog: str, database: str | None = None
) -> TableAccessResponse:
    """Who may use the catalog (or one schema in it).

    Anyone but a security admin sees their own role only.
    """
    from app.modules.access_control.service import access_control_service

    from .access import _is_security_admin

    grants = catalog_grants(
        await access_control_service.list_managed_policies(),
        await access_control_service.list_roles(),
        catalog,
        database,
    )
    if _is_security_admin(user):
        return TableAccessResponse(scope="all", grants=grants, rules=[])
    role = str(user.get("active_role") or "")
    return TableAccessResponse(
        scope="own", grants=[grant for grant in grants if grant.role == role], rules=[]
    )
