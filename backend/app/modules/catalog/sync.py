"""Sync foreign catalogs' metadata into the catalog store.

A sync describes a catalog built from a LakeSpace connection: its databases,
relations and columns, read from the source itself with the connection's
credential (:meth:`CatalogSource.harvest`). Nothing is read from the engine.
LakeSpace's own catalogs (gateway databases) are not harvested: the Explorer
and search read them live in the caller's own session. The store only
describes; every user-facing read still lists objects through the caller's
session before showing anything it holds.

* :func:`reconcile_catalogs` syncs every live connection-backed catalog, and
  retires the inventory of any other catalog, such as one an earlier engine
  harvest recorded.
* :func:`sync_catalog` refreshes one catalog: objects seen now are upserted,
  objects no longer seen get ``dropped_at``, and columns are rewritten only
  when an object's column fingerprint changed. Every run is recorded in
  ``lakespace_meta.catalog_sync_runs``; an error message is redacted before it is
  stored.
* **Fenced.** A sync first claims its catalog (``claim_sync`` advances the
  catalog's sync generation) and records its run under that generation; the
  inventory, securables, run outcome and catalog status are then written in
  one transaction naming the generation. A later claim makes every write of
  this harvest stale, so an older harvest never overwrites a newer one. The
  source is read between the two transactions, never inside one.
"""

from __future__ import annotations

import logging
import uuid
from datetime import datetime
from typing import Any
from zoneinfo import ZoneInfo

from app.common.sql_guard import CredentialsRedactionError, redact_sql_credentials
from app.core.database import configured_timezone
from app.core.metadata_db import MetadataConflict
from app.modules.access_control.security_context import SecurityContext

from . import gateway_objects, securables
from .errors import CatalogError
from .metadata_repository import CatalogMetadataRepository, catalog_transaction
from .repository import row_id
from .sources.base import Harvest, Relation

log = logging.getLogger(__name__)


_ERROR_LIMIT = 2000

#: The run error of a sync of a catalog no connection backs.
READ_LIVE = (
    "This catalog is read live in your session; only a catalog made from a connection "
    "is refreshed"
)

#: The run error of a harvest a newer claim made stale.
SUPERSEDED = "A newer sync of this catalog superseded this one"


def lakespace_now() -> datetime:
    """Now as the engine's ``NOW()`` writes it: naive, in the deployment timezone.

    Every LakeSpace engine session pins ``time_zone`` to the deployment zone, so
    naive ``DATETIME`` values read from the engine share that clock.
    """
    return datetime.now(ZoneInfo(configured_timezone())).replace(tzinfo=None)


def engine_time(value: datetime) -> datetime:
    """An engine ``DATETIME`` (naive, deployment zone) as an aware time."""
    if value.tzinfo is not None:
        return value
    return value.replace(tzinfo=ZoneInfo(configured_timezone()))


def to_engine_time(value: datetime) -> datetime:
    """An aware time as the naive deployment-zone value the engine compares."""
    if value.tzinfo is None:
        return value
    return value.astimezone(ZoneInfo(configured_timezone())).replace(tzinfo=None)


def redact_error(exc: BaseException | str) -> str:
    """An error message safe to store: credentials redacted, length bounded.

    When the redactor cannot vouch for the text it refuses it, and the stored
    message becomes a fixed one rather than the sync run failing on its own
    error handling.
    """
    try:
        return redact_sql_credentials(str(exc))[:_ERROR_LIMIT]
    except CredentialsRedactionError:
        return "The catalog could not be read; the error was withheld because it held credentials."


class SourceHarvester:
    """Reads a connection-backed catalog from its source, with the connection's credential.

    The connection and its stored credential are read in a short read-only
    transaction; the source is read after it closes.
    """

    def __init__(self, actor: SecurityContext) -> None:
        self._actor = actor

    async def harvest(self, catalog: dict) -> Harvest:
        from .connections import connection_service, endpoint_of
        from .sources import SOURCES

        name = _connection_of(catalog)
        if not name:
            raise CatalogError(READ_LIVE)
        async with catalog_transaction(self._actor, read_only=True) as repo:
            connection = await repo.get_connection(name)
            stored = (
                await connection_service.stored_credentials(connection, repo)
                if connection is not None else None
            )
        if connection is None:
            raise CatalogError(f"Connection '{name}' of this catalog no longer exists")
        source = SOURCES.get(connection["connector_type"])
        if source is None:
            raise CatalogError(
                f"Connections of type '{connection['connector_type']}' back no catalog"
            )
        credentials = await connection_service.credentials_for(connection, stored)
        try:
            return await source.harvest(endpoint_of(connection), credentials)
        except Exception as exc:
            # A driver may echo what it was given; the password never reaches the run.
            message = str(exc)
            if credentials.password and credentials.password in message:
                raise CatalogError(message.replace(credentials.password, "***")) from None
            raise


def _unrecorded(name: str, trigger: str, run_id: str, error: str) -> dict:
    """A run that could not be recorded (no catalog row to claim)."""
    return {
        "id": run_id, "catalog_name": name, "trigger": trigger, "status": "error",
        "started_at": None, "finished_at": None, "counts": {}, "error": error,
    }


async def _finish(
    actor: SecurityContext, name: str, run: dict, generation: int, error: str,
) -> dict:
    """Record a failed or superseded run and, if still current, the catalog's error."""
    try:
        async with catalog_transaction(actor) as repo:
            await repo.record_sync_status(name, generation=generation, status="error",
                                          error=error)
            await repo.finish_sync_run(run["id"], "error", error=error)
            return await repo.get_sync_run(run["id"]) or {**run, "status": "error",
                                                           "error": error}
    except Exception:  # noqa: BLE001 - the run stays 'running' and is visible as such
        log.warning("Could not record the failed sync of %s", name, exc_info=True)
        return {**run, "status": "error", "error": error, "counts": {}}


async def sync_catalog(
    name: str,
    *,
    actor: SecurityContext,
    trigger: str = "schedule",
    harvester: SourceHarvester | None = None,
) -> dict:
    """Refresh one catalog in the store and record the run. Returns the run.

    ``actor`` is the caller of a manual refresh or the refresher's service
    principal; the source is read with the catalog's connection either way.
    """
    harvester = harvester or SourceHarvester(actor)
    run_id = str(uuid.uuid4())
    async with catalog_transaction(actor) as repo:
        catalog = await repo.get_catalog(name)
        unrecorded = f"Catalog '{name}' is not recorded yet; refresh all catalogs"
        if catalog is None:
            return _unrecorded(name, trigger, run_id, unrecorded)
        if not _connection_of(catalog):
            return _unrecorded(name, trigger, run_id, READ_LIVE)
        generation = await repo.claim_sync(name)
        if generation is None:
            return _unrecorded(name, trigger, run_id, unrecorded)
        run, _ = await repo.create_sync_run_once(
            {"id": run_id, "catalog_name": name, "trigger": trigger,
             "sync_generation": generation}
        )
    try:
        harvest = await harvester.harvest(catalog)
    except Exception as exc:  # noqa: BLE001 - recorded on the run and the catalog
        error = redact_error(exc)
        log.warning("Catalog sync of %s failed: %s", name, error)
        return await _finish(actor, name, run, generation, error)
    try:
        async with catalog_transaction(actor) as repo:
            counts = await _apply(repo, name, harvest, generation)
            counts.update(await securables.record_harvest(repo, name, harvest, generation))
            await repo.record_sync_status(name, generation=generation, status="ok")
            await repo.finish_sync_run(run_id, "ok", counts=counts)
            return await repo.get_sync_run(run_id) or {**run, "status": "ok", "counts": counts}
    except MetadataConflict:
        log.info("Catalog sync of %s was superseded by a newer one", name)
        return await _finish(actor, name, run, generation, SUPERSEDED)
    except Exception as exc:  # noqa: BLE001 - recorded on the run and the catalog
        error = redact_error(exc)
        log.warning("Catalog sync of %s could not be stored: %s", name, error)
        return await _finish(actor, name, run, generation, error)


async def _apply(
    repo: CatalogMetadataRepository, catalog: str, harvest: Harvest, generation: int
) -> dict[str, Any]:
    existing = {row["id"]: row for row in await repo.list_objects(catalog, include_dropped=True)}
    seen: dict[str, dict] = {}

    for database in harvest.databases:
        seen[row_id(catalog, database, "", "database")] = {
            "database_name": database,
            "object_name": "",
            "object_type": "database",
        }
    changed_columns = 0
    added = 0
    changes: list[dict[str, Any]] = []
    first_seen_columns: list[dict] = []
    for relation in harvest.relations:
        key = row_id(catalog, relation.database, relation.name, "relation")
        fingerprint = relation.fingerprint()
        previous = existing.get(key)
        seen[key] = {
            "database_name": relation.database,
            "object_name": relation.name,
            "object_type": relation.object_type,
            "engine": relation.engine,
            "comment": relation.comment,
            "row_count": relation.row_count,
            "data_size": relation.data_size,
            "fingerprint": fingerprint,
        }
        if previous is None or previous.get("dropped_at") is not None:
            added += 1
            changes.append(_change("added", relation.database, relation.name))
        if previous is None:
            # Nothing stored for it yet: batch its columns with the others.
            first_seen_columns.extend(
                {**column, "database_name": relation.database, "object_name": relation.name}
                for column in relation.columns
            )
            changed_columns += 1
        elif (
            previous.get("fingerprint") != fingerprint
            or previous.get("dropped_at") is not None
        ):
            if previous.get("dropped_at") is None:
                before = await repo.list_columns(catalog, relation.database, relation.name)
                changes.append(_column_change(relation, before))
            await repo.replace_columns(catalog, relation.database, relation.name,
                                       relation.columns, generation=generation)
            changed_columns += 1
    if first_seen_columns:
        await repo.insert_columns(catalog, first_seen_columns, generation=generation)
    if seen:
        await repo.upsert_objects(catalog, seen.values(), generation=generation)

    gone = [
        key for key, row in existing.items()
        if key not in seen and row.get("dropped_at") is None
    ]
    if gone:
        await repo.mark_objects_dropped(catalog, gone, generation=generation)
    for key in gone:
        row = existing[key]
        if row.get("object_type") != "database":
            changes.append(_change("dropped", row["database_name"], row["object_name"]))
            await repo.replace_columns(catalog, row["database_name"], row["object_name"], [],
                                       generation=generation)

    return {
        "databases": len(harvest.databases),
        "relations": len(harvest.relations),
        "columns_rewritten": changed_columns,
        # Relations new to the store this run (or back after a drop): 04i's "Changes".
        "added": added,
        "dropped": len(gone),
        # What changed, for 04i's sync list; bounded so the run stays small.
        "changes": changes[:MAX_RECORDED_CHANGES],
        "changes_total": len(changes),
    }


#: The most object changes one sync run records.
MAX_RECORDED_CHANGES = 20


def _change(kind: str, database: str, name: str, **extra: int) -> dict[str, Any]:
    return {"change": kind, "database": database[:256], "object": name[:256], **extra}


def _column_change(relation: Relation, before: list[dict]) -> dict[str, Any]:
    """``changed`` with the columns added and removed since the stored ones."""
    old = {str(row.get("column_name")) for row in before}
    new = {str(column.get("column_name")) for column in relation.columns}
    return _change("changed", relation.database, relation.name,
                   columns_added=len(new - old), columns_removed=len(old - new))


def _connection_of(stored: dict) -> str | None:
    """The LakeSpace connection a foreign catalog was built from, if any."""
    from .connections import CONNECTION_PROPERTY

    return (stored.get("properties") or {}).get(CONNECTION_PROPERTY)


async def _heal_foreign(repo: CatalogMetadataRepository, stored: dict) -> None:
    """Restore a foreign catalog's source type and kind from its connection.

    Earlier syncs replaced them with the engine's ``jdbc``/``external``.
    """
    name = _connection_of(stored)
    if not name:
        return
    connection = await repo.get_connection(name)
    if connection is None:
        return
    source_type = connection["connector_type"]
    if (stored.get("kind"), stored.get("catalog_type")) != ("foreign", source_type):
        await repo.update_catalog(
            stored["name"], {"kind": "foreign", "catalog_type": source_type},
            expected_revision=stored["metadata_revision"],
        )


async def reconcile_catalogs(
    *,
    actor: SecurityContext,
    trigger: str = "schedule",
    harvester: SourceHarvester | None = None,
) -> list[dict]:
    """Sync every live connection-backed catalog; retire every other inventory.

    The live catalogs are the store's own rows built from a connection. Their
    rows are healed and their catalog securables registered, and the objects
    and securables of any other catalog (one dropped, or one an earlier engine
    harvest recorded) are retired, except a gateway database's registered on a
    governed write (:mod:`.gateway_objects`), in one transaction under the sync
    generation each claims. Each live catalog is then synced from its source.
    """
    async with catalog_transaction(actor) as repo:
        stored = await repo.list_catalogs(include_dropped=True)
        live = {
            row["name"]: row for row in stored
            if row.get("dropped_at") is None and _connection_of(row)
        }
        for row in live.values():
            await _heal_foreign(repo, row)
        registered = {
            str(row["catalog_name"]): row for row in await repo.securables_of_type("catalog")
        }
        # A live catalog has its catalog securable even when its sync fails.
        for name in sorted(live):
            current_securable = registered.get(name)
            if current_securable is None or current_securable.get("dropped_at") is not None:
                generation = await repo.claim_sync(name)
                if generation is not None:
                    root = securables.Securable(
                        id=securables.catalog_id(name), securable_type="catalog",
                        catalog_name=name,
                    )
                    await repo.write_securables(name, [root.as_row()], generation=generation)
        live_securables = {
            name for name, row in registered.items() if row.get("dropped_at") is None
        }
        # A gateway database registered on a governed write is not harvested.
        governed = {
            row["name"] for row in stored
            if row.get("dropped_at") is None and gateway_objects.is_governed(row)
        }
        retired = (
            (await repo.catalogs_with_live_objects() | live_securables) - live.keys() - governed
        )
        for name in sorted(retired):
            generation = await repo.claim_sync(name)
            await repo.retire_catalog_objects(name, generation=generation)
            await repo.mark_securables_dropped(name, None, generation=generation)

    runs = []
    for name in sorted(live):
        try:
            runs.append(
                await sync_catalog(name, actor=actor, trigger=trigger, harvester=harvester)
            )
        except Exception:  # noqa: BLE001 - one catalog never stops the others
            log.warning("Catalog sync of %s could not be recorded", name, exc_info=True)
    return runs
