"""Global search for the command menu (frame 80).

Tables come from the catalog's governed search, which keeps only what the
caller's own engine session lists under their active role, the same view the
Database Explorer shows. Files are the caller's own workspace files, read in
the caller's metadata transaction. Nothing here widens what a person can open.
"""

from __future__ import annotations

import logging
from typing import Any

from app.modules.catalog.governance import governance_service
from app.modules.catalog.securables import RELATION_TYPES
from app.modules.workspaces.service import workspace_service

from .schemas import FileResult, SearchResults, TableResult

log = logging.getLogger(__name__)

DEFAULT_CATALOG = "default_catalog"
MIN_TERM = 2
LIMIT = 5


def _label(catalog: str, database: str, name: str) -> str:
    if catalog == DEFAULT_CATALOG:
        return f"{database}.{name}"
    return f"{catalog}.{database}.{name}"


async def _tables(user: dict, term: str) -> list[TableResult]:
    found = await governance_service.search(
        user, query=term, types=sorted(RELATION_TYPES), limit=LIMIT
    )
    return [
        TableResult(
            catalog=hit.catalog_name,
            database=hit.database_name or "",
            name=hit.object_name or "",
            kind=hit.securable_type,
            label=_label(hit.catalog_name, hit.database_name or "", hit.object_name or ""),
        )
        for hit in found.results
        if hit.database_name and hit.object_name
    ]


async def _files(user: dict, term: str) -> list[FileResult]:
    entries: list[dict[str, Any]] = await workspace_service.list_entries(user["username"])
    lowered = term.casefold()
    hits = [
        entry for entry in entries
        if entry.get("entry_type") == "file" and lowered in str(entry.get("name", "")).casefold()
    ]
    hits.sort(key=lambda entry: (not str(entry["name"]).casefold().startswith(lowered),
                                 str(entry["name"]).casefold()))
    return [
        FileResult(id=str(entry["id"]), name=str(entry["name"]), path=str(entry.get("path") or ""))
        for entry in hits[:LIMIT]
    ]


async def search(user: dict, query: str) -> SearchResults:
    """Tables and files matching ``query``. A source that fails is left out, not guessed."""
    term = query.strip()
    if len(term) < MIN_TERM:
        return SearchResults(query=term, tables=[], files=[])
    try:
        tables = await _tables(user, term)
    except Exception:  # noqa: BLE001 - the other source still answers
        log.warning("Table search failed", exc_info=True)
        tables = []
    try:
        files = await _files(user, term)
    except Exception:  # noqa: BLE001 - the other source still answers
        log.warning("File search failed", exc_info=True)
        files = []
    return SearchResults(query=term, tables=tables, files=files)
