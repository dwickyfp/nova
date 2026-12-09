"""Securables of gateway objects, registered on their first governed write.

LakeSpace's own databases are read live in the caller's session, never
harvested (W5 R19 B2). A tag or comment still attaches to a securable id, so
the first such write registers the object, after the caller's own gateway
session shows that it exists and that their active role may see it
(:func:`live`). Nothing is registered on a read: :func:`live` alone lets a
caller see what they could tag before anything is stored.

A registration writes the gateway database (the catalog), the schema (the
database) and the relation with the columns the role's ``SELECT *`` returns.
They are kept under a catalog row marked :data:`GOVERNED`, so the store's sync
fence orders these writes as it orders a harvest's, and reconcile leaves them
in place. A catalog made from a connection is registered by its sync, not here.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import Any

from app.core.metadata_db import MetadataConflict
from app.modules.access_control.security_context import SecurityContext

from .errors import CatalogError
from .metadata_repository import CatalogMetadataRepository, catalog_transaction
from .securables import Securable, catalog_id, column_id, database_id, relation_id

log = logging.getLogger(__name__)

#: The catalog row property that marks a gateway database registered for governance.
GOVERNED = "lakespace.governed"


@dataclass(frozen=True)
class ObjectName:
    """A gateway object as the Explorer names it: database, schema, relation, column."""

    catalog: str
    database: str | None = None
    object: str | None = None
    column: str | None = None

    @property
    def id(self) -> str:
        if self.column:
            return column_id(self.catalog, self.database or "", self.object or "", self.column)
        if self.object:
            return relation_id(self.catalog, self.database or "", self.object)
        if self.database:
            return database_id(self.catalog, self.database)
        return catalog_id(self.catalog)


def is_governed(row: dict[str, Any] | None) -> bool:
    """Whether a stored catalog row was registered for a gateway database."""
    return bool(row) and (row or {}).get("properties", {}).get(GOVERNED) == "true"


def _chain(name: ObjectName, table: Any | None) -> list[Securable]:
    root = Securable(id=catalog_id(name.catalog), securable_type="catalog",
                     catalog_name=name.catalog)
    rows = [root]
    if not name.database:
        return rows
    database = Securable(
        id=database_id(name.catalog, name.database), securable_type="database",
        catalog_name=name.catalog, database_name=name.database, parent_id=root.id,
    )
    rows.append(database)
    if table is None or not name.object:
        return rows
    relation = Securable(
        id=relation_id(name.catalog, name.database, name.object),
        securable_type="view" if str(table.table_type).upper() == "VIEW" else "table",
        catalog_name=name.catalog, database_name=name.database, object_name=name.object,
        parent_id=database.id,
    )
    rows.append(relation)
    for ordinal, field in enumerate(table.columns, start=1):
        rows.append(Securable(
            id=column_id(name.catalog, name.database, name.object, field.name),
            securable_type="column", catalog_name=name.catalog,
            database_name=name.database, object_name=name.object, column_name=field.name,
            parent_id=relation.id, data_type=str(field.type), ordinal=ordinal,
        ))
    return rows


async def live(user: dict, name: ObjectName) -> list[Securable] | None:
    """The securables ``name`` stands for, as the caller's own session lists them.

    ``None`` when the session does not list the object under the active role,
    or the listing could not be read: this fails closed. The rows run from the
    catalog down to ``name``'s own (``name.id``); a relation brings its columns.
    """
    from app.modules.explorer.repository import caller_metadata

    if (name.column and not name.object) or (name.object and not name.database):
        return None
    async with caller_metadata(user) as caller:
        table = None
        if name.object:
            table = await caller.table(name.catalog, name.database or "", name.object)
            found = table is not None
        elif name.database:
            found = name.database in await caller.databases(name.catalog)
        else:
            found = name.catalog in {item["name"] for item in await caller.catalogs()}
        if caller.unreachable:
            log.info("The gateway listing could not be read; %s stays unregistered", name.id)
            return None
    if not found:
        return None
    rows = _chain(name, table)
    # A column the role's SELECT * does not return is not listed.
    return rows if any(row.id == name.id for row in rows) else None


async def _govern_catalog(repo: CatalogMetadataRepository, catalog: str) -> None:
    """Keep a governed catalog row for ``catalog``; an earlier harvest's inventory goes."""
    from .sync import _connection_of

    stored = await repo.get_catalog(catalog)
    if stored is None:
        await repo.create_catalog({
            "name": catalog, "kind": "native", "catalog_type": "internal", "managed": False,
            "source": "engine", "properties": {GOVERNED: "true"},
        })
        return
    if _connection_of(stored):
        raise CatalogError(
            f"Catalog '{catalog}' is made from a connection; refresh it to register its objects"
        )
    if is_governed(stored) and stored.get("dropped_at") is None:
        return
    if not is_governed(stored):
        # A row an earlier engine harvest kept: what it recorded is not this
        # database's, so it is retired before anything is registered.
        generation = await repo.claim_sync(catalog)
        await repo.retire_catalog_objects(catalog, generation=generation)
        await repo.mark_securables_dropped(catalog, None, generation=generation)
    await repo.update_catalog(
        catalog,
        {"kind": "native", "catalog_type": "internal",
         "properties": {**(stored.get("properties") or {}), GOVERNED: "true"}},
        expected_revision=stored["metadata_revision"],
        revive=stored.get("dropped_at") is not None,
    )


async def register(actor: SecurityContext, rows: list[Securable]) -> None:
    """Register ``rows`` (from :func:`live`) under their catalog's sync fence.

    Two first writes at once both try to create the catalog row; the one that
    loses retries once and finds it.
    """
    catalog = rows[0].catalog_name
    for attempt in (1, 2):
        try:
            async with catalog_transaction(actor) as repo:
                await _govern_catalog(repo, catalog)
                generation = await repo.claim_sync(catalog)
                if generation is None:
                    raise CatalogError(f"Catalog '{catalog}' could not be registered")
                await repo.write_securables(
                    catalog, [row.as_row() for row in rows], generation=generation
                )
            return
        except MetadataConflict:
            if attempt == 2:
                raise
