"""Who owns one explorer object, as the caller's role sees it (object header).

The owner of an engine object is the role the policy store records for it.
The engine creates it with the creating role and keeps its catalog's
``owner_role`` in step with ``GRANT OWNERSHIP``, and its ``SHOW`` statements
return that column to a role that may see the object. This module reads those
``SHOW`` rows on the caller's own gateway session, so a role that cannot see
an object learns nothing about it. An internal catalog's owner is the role
that created it with ``CREATE DATABASE``, which ``SHOW DATABASES`` returns.

Entities and feature views record the role that owns them in LakeSpace's
metadata store. A Semantic View records the user who owns it.

The owner is descriptive: anything unknown, unreadable or refused is ``None``
and the header shows a dash.
"""

from __future__ import annotations

import logging
from typing import Literal

from pydantic import BaseModel

from app.modules.intelligence.entities import entity_registry
from app.modules.intelligence.feature_store import feature_store
from app.modules.intelligence.semantic_views import semantic_view_service

from .repository import caller_metadata, quoted, schema_scope

log = logging.getLogger(__name__)

ObjectKind = Literal[
    "catalog",
    "database",
    "table",
    "view",
    "materialized_view",
    "function",
    "pipe",
    "stream",
    "stage",
    "task",
    "entity",
    "semantic_view",
    "feature_view",
]

#: The ``SHOW`` statement whose rows name each schema object kind's owner.
_SCHEMA_SHOW: dict[str, str] = {
    "table": "TABLES",
    "materialized_view": "TABLES",
    "view": "VIEWS",
    "function": "USER FUNCTIONS",
    "pipe": "PIPES",
    "stage": "STAGES",
    "task": "TASKS",
    "stream": "STREAMS",
}


class ObjectOwnerResponse(BaseModel):
    """The object's owner: a role, or for a Semantic View its owning user."""

    owner: str | None = None
    owner_type: Literal["role", "user"] | None = None


def _text(value: object) -> str | None:
    text = str(value).strip() if value is not None else ""
    return text or None


def _owner_of(rows: list[dict], name: str) -> str | None:
    for row in rows:
        if str(row.get("name") or "") == name:
            return _text(row.get("owner_role"))
    return None


async def _shown_owner(user: dict, sql: str, name: str) -> str | None:
    async with caller_metadata(user) as caller:
        return _owner_of(await caller.show(sql), name)


async def _engine_owner(
    user: dict, kind: str, catalog: str, database: str | None, name: str
) -> str | None:
    if kind == "catalog":
        return await _shown_owner(user, "SHOW DATABASES", name)
    if kind == "database":
        return await _shown_owner(user, f"SHOW SCHEMAS IN DATABASE {quoted(catalog)}", name)
    if not database:
        return None
    statement = _SCHEMA_SHOW[kind]
    return await _shown_owner(user, f"SHOW {statement} {schema_scope(catalog, database)}", name)


async def _intelligence_owner(
    user: dict, kind: str, catalog: str, database: str | None, name: str
) -> ObjectOwnerResponse:
    if kind == "semantic_view":
        for view in await semantic_view_service.list(user):
            if (view.get("catalog_name"), view.get("database_name")) == (catalog, database) and (
                name in (view.get("name"), view.get("id"))
            ):
                owner = _text(view.get("owner_name"))
                return ObjectOwnerResponse(owner=owner, owner_type="user" if owner else None)
        return ObjectOwnerResponse()
    entities = [
        entity
        for entity in await entity_registry.list(user)
        if entity.catalog == catalog and entity.database == database
    ]
    if kind == "entity":
        for entity in entities:
            if name in (entity.name, entity.id):
                owner = _text(entity.owner_role)
                return ObjectOwnerResponse(owner=owner, owner_type="role" if owner else None)
        return ObjectOwnerResponse()
    entity_ids = {entity.id for entity in entities}
    for view in await feature_store.list_views(user):
        if view.get("entity_id") in entity_ids and view.get("name") == name:
            owner = _text(view.get("owner_role"))
            return ObjectOwnerResponse(owner=owner, owner_type="role" if owner else None)
    return ObjectOwnerResponse()


async def object_owner(
    user: dict,
    kind: ObjectKind,
    catalog: str,
    database: str | None,
    name: str,
    *,
    internal: bool,
) -> ObjectOwnerResponse:
    """The owner of one object the caller's role sees; empty when unknown.

    ``internal`` is whether ``catalog`` is one of LakeSpace's own. A source
    catalog only provides data: LakeSpace records no owner for it or its
    objects.
    """
    if not internal:
        return ObjectOwnerResponse()
    try:
        if kind in ("entity", "semantic_view", "feature_view"):
            return await _intelligence_owner(user, kind, catalog, database, name)
        owner = await _engine_owner(user, kind, catalog, database, name)
    except Exception:  # noqa: BLE001 - the owner is descriptive; the header shows a dash
        log.info("Explorer: owner of %s %s unavailable", kind, name, exc_info=True)
        return ObjectOwnerResponse()
    return ObjectOwnerResponse(owner=owner, owner_type="role" if owner else None)
