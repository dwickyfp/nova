"""One-shot operator command: index the SQL files saved before migration 0096.

Migration 0096 indexes existing agents and dashboards from their definitions in
PG. A SQL file's text lives in workspace object storage, which a migration does
not read, so files saved before 0096 are indexed once by this command. Files
saved afterwards are indexed by the save itself.

Run it once, outside application processes, with the migrator login
(`LAKESPACE_METADATA_MIGRATOR_DSN`) while metadata is frozen for maintenance:

    python -m app.modules.intelligence.metric_reference_backfill

Each file is re-indexed from scratch, so running the command again is safe.
A file whose object cannot be read is reported by entry ID and left unindexed.
"""

from __future__ import annotations

import asyncio
import json
import sys
from collections.abc import Awaitable, Callable
from typing import Any

import psycopg
from psycopg.rows import dict_row

from app.core.metadata_db import MetadataPermissionDenied, MetadataPoolConfig
from app.modules.intelligence.metric_references import (
    INDEX_FILE_REFERENCES,
    extract_metric_references,
    reference_rows,
)

#: Largest SQL file read for references; larger files are skipped and reported.
MAX_FILE_BYTES = 4 * 1024 * 1024

ReadObject = Callable[[str], Awaitable[bytes]]


async def _admit(conn: psycopg.AsyncConnection[dict[str, Any]]) -> None:
    """Act only as the migrator, through the owner role, during maintenance."""
    cursor = await conn.execute(
        "SELECT session_user='lakespace_meta_migrator' "
        "AND pg_has_role(session_user,'lakespace_meta_owner','SET') AS allowed"
    )
    identity = await cursor.fetchone()
    if not identity or not identity["allowed"]:
        raise MetadataPermissionDenied()
    await conn.execute("SET LOCAL ROLE lakespace_meta_owner")
    await conn.execute("SET LOCAL search_path = pg_catalog")
    cursor = await conn.execute(
        "SELECT maintenance FROM lakespace_meta.deployment_state WHERE singleton"
    )
    state = await cursor.fetchone()
    if not state or state["maintenance"] is not True:
        raise MetadataPermissionDenied()


async def backfill(
    conn: psycopg.AsyncConnection[dict[str, Any]], read_object: ReadObject,
) -> dict[str, Any]:
    """Index every live SQL file; one transaction per file. Returns a summary."""
    async with conn.transaction():
        await _admit(conn)
        cursor = await conn.execute(
            "SELECT id,object_key,size_bytes FROM lakespace_meta.config_workspace_entries "
            "WHERE NOT is_deleted AND entry_type='file' AND object_key IS NOT NULL "
            "AND lower(name) LIKE '%%.sql' ORDER BY id"
        )
        entries = await cursor.fetchall()
    indexed = references = 0
    skipped: list[str] = []
    for entry in entries:
        if (entry["size_bytes"] or 0) > MAX_FILE_BYTES:
            skipped.append(entry["id"])
            continue
        try:
            text = (await read_object(entry["object_key"])).decode("utf-8", "replace")
        except Exception:  # noqa: BLE001 - reported by ID; the rest still run
            skipped.append(entry["id"])
            continue
        found = extract_metric_references(text)
        async with conn.transaction():
            await _admit(conn)
            await conn.execute(
                "DELETE FROM lakespace_meta.semantic_metric_references "
                "WHERE place_kind='sql_file' AND place_id=%s", (entry["id"],),
            )
            if found:
                cursor = await conn.execute(INDEX_FILE_REFERENCES, (
                    entry["id"], reference_rows((r.view, r.database, r.metric) for r in found),
                ))
                references += cursor.rowcount
        indexed += 1
    return {"files": len(entries), "indexed": indexed, "references": references,
            "skipped": skipped}


async def _run(config: MetadataPoolConfig) -> dict[str, Any]:
    from app.modules.workspaces.metadata_service import WorkspaceObjectStore
    from app.modules.workspaces.service import workspace_service

    store = WorkspaceObjectStore(workspace_service)
    conn = await psycopg.AsyncConnection.connect(
        config.dsn, autocommit=True, row_factory=dict_row, prepare_threshold=None,
        application_name="lakespace-metric-reference-backfill",
        options=(
            f"-c statement_timeout={config.statement_timeout_ms} "
            f"-c lock_timeout={config.lock_timeout_ms} -c timezone=UTC"
        ),
    )
    try:
        return await backfill(conn, store.get)
    finally:
        await conn.close()


def main() -> int:
    from pydantic import ValidationError

    from app.core.config import MetadataMigratorSettings

    try:
        settings = MetadataMigratorSettings()  # type: ignore[call-arg]
        config = MetadataPoolConfig(
            settings.dsn.get_secret_value(),
            statement_timeout_ms=settings.statement_timeout_ms,
            lock_timeout_ms=settings.lock_timeout_ms,
        )
    except (ValidationError, ValueError):
        print(json.dumps({"status": "REFUSED", "error": "invalid_configuration"}))
        return 2
    try:
        summary = asyncio.run(_run(config))
    except MetadataPermissionDenied:
        print(json.dumps({"status": "REFUSED", "error": "requires_migrator_in_maintenance"}))
        return 3
    print(json.dumps({"status": "DONE", **summary}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
