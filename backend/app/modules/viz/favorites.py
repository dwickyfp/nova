"""Per-person dashboard favourites, kept as the caller's own preference.

The list lives in ``lakespace_meta.config_user_preferences`` under
``dataviz.favorite_dashboards`` as a JSON array of dashboard IDs, most recently
starred first. Starring needs view access to the dashboard; the list never
grants access and never reveals a dashboard the caller cannot see. Writes use
the preference revision, so two concurrent changes end in one success and one
metadata conflict (409) instead of a lost update.
"""

from __future__ import annotations

import json
from typing import Any
from uuid import UUID

import psycopg

from app.common.preference_store import read_value, write_values
from app.core.exceptions import LakeSpaceException
from app.core.metadata_scope import actor_for

from .contracts.http import MAX_FAVORITES, FavoriteDashboards

FAVORITES_KEY = "dataviz.favorite_dashboards"


def _parse(stored: str | None) -> list[UUID]:
    if not stored:
        return []
    try:
        values = json.loads(stored)
    except ValueError:
        # A malformed value is treated as empty, never as a reason to fail the home page.
        return []
    identities: list[UUID] = []
    for value in values if isinstance(values, list) else []:
        try:
            identities.append(UUID(str(value)))
        except ValueError:
            continue
    seen: set[UUID] = set()
    unique: list[UUID] = []
    for item in identities:
        if item not in seen:
            seen.add(item)
            unique.append(item)
    return unique[:MAX_FAVORITES]


async def favorites(user: dict[str, Any]) -> FavoriteDashboards:
    actor = actor_for(user)
    stored = await read_value(actor, actor.principal, FAVORITES_KEY)
    return FavoriteDashboards(dashboard_ids=tuple(_parse(stored)))


async def set_favorite(
    user: dict[str, Any], dashboard_id: UUID, favorite: bool
) -> FavoriteDashboards:
    """Star or unstar one dashboard; repeating the same change is a no-op."""
    actor = actor_for(user)
    current = _parse(await read_value(actor, actor.principal, FAVORITES_KEY))
    if favorite:
        if dashboard_id in current:
            return FavoriteDashboards(dashboard_ids=tuple(current))
        if len(current) >= MAX_FAVORITES:
            raise LakeSpaceException(
                f"You can keep up to {MAX_FAVORITES} favorites. Remove one first.",
                status_code=422,
            )
        updated = [dashboard_id, *current]
    else:
        if dashboard_id not in current:
            return FavoriteDashboards(dashboard_ids=tuple(current))
        updated = [item for item in current if item != dashboard_id]
    value = json.dumps([str(item) for item in updated]) if updated else None
    try:
        await write_values(actor, actor.principal, {FAVORITES_KEY: value})
    except psycopg.errors.InsufficientPrivilege:
        # The metadata revision that lets a person write this key is not applied yet.
        raise LakeSpaceException(
            "Favorites cannot be saved yet. "
            "Ask an administrator to apply the latest metadata update.",
            status_code=503,
        ) from None
    return FavoriteDashboards(dashboard_ids=tuple(updated))
