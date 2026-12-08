"""A reader's own News arrangement and reading record, kept as their preferences.

Both values live in ``lakespace_meta.config_user_preferences`` under the reader's
own name, written in the reader's actor-bound metadata transaction:

- ``news.preferences``: the "Your desks" arrangement (``NewsPreferences``);
- ``news.read``: the stories the reader opened, per edition day, so the end of
  an edition can say what is still unread.

Neither value widens access. A story id is recorded only after the reader
proves the story, and the newspaper only ever matches these ids against
stories the reader proves again on that read.

The keys must be in ``lakespace_meta.preference_is_personal`` for the runtime login
to read and write them (see the News row in the LakeSpace implementation
report). Until then a read answers the defaults and a write fails with the
store's error, so the paper keeps working unpersonalised.
"""

from __future__ import annotations

import json
import logging
from datetime import date
from typing import Any

from pydantic import ValidationError

from app.common.preference_store import read_value, write_values
from app.core.metadata_scope import actor_for
from app.modules.intelligence.newsroom_contracts import NewsPreferences

logger = logging.getLogger(__name__)

PREFERENCES_KEY = "news.preferences"
READ_KEY = "news.read"
#: Edition days whose reading record is kept, newest first.
_READ_DAYS = 7
#: Stories remembered per edition day; an edition holds at most 24 per view.
_READ_PER_DAY = 192


def _reads(stored: str | None) -> dict[str, list[str]]:
    try:
        value = json.loads(stored) if stored else {}
    except ValueError:
        return {}
    if not isinstance(value, dict):
        return {}
    return {
        str(day): [str(item) for item in ids][:_READ_PER_DAY]
        for day, ids in value.items()
        if isinstance(ids, list)
    }


class PreferenceStore:
    """Reads and writes one reader's News preferences as that reader."""

    async def get(self, user: dict[str, Any]) -> NewsPreferences:
        actor = actor_for(user)
        try:
            stored = await read_value(actor, actor.principal, PREFERENCES_KEY)
        except Exception as exc:  # noqa: BLE001 - the paper reads unpersonalised
            logger.warning("News preferences are unavailable: %s", type(exc).__name__)
            return NewsPreferences()
        if not stored:
            return NewsPreferences()
        try:
            return NewsPreferences.model_validate_json(stored)
        except ValidationError:
            return NewsPreferences()

    async def save(self, user: dict[str, Any], preferences: NewsPreferences) -> NewsPreferences:
        actor = actor_for(user)
        await write_values(
            actor, actor.principal, {PREFERENCES_KEY: preferences.model_dump_json()}
        )
        return preferences

    async def read(self, user: dict[str, Any], day: date) -> set[str]:
        """Story ids this reader opened in the edition of ``day``."""
        actor = actor_for(user)
        try:
            stored = await read_value(actor, actor.principal, READ_KEY)
        except Exception as exc:  # noqa: BLE001 - an outage shows every story unread
            logger.warning("News reading record is unavailable: %s", type(exc).__name__)
            return set()
        return set(_reads(stored).get(day.isoformat(), []))

    async def mark(self, user: dict[str, Any], day: date, story_id: str) -> None:
        actor = actor_for(user)
        reads = _reads(await read_value(actor, actor.principal, READ_KEY))
        key = day.isoformat()
        ids = reads.get(key, [])
        if story_id in ids:
            return
        reads[key] = [*ids, story_id][-_READ_PER_DAY:]
        kept = dict(sorted(reads.items(), reverse=True)[:_READ_DAYS])
        await write_values(
            actor, actor.principal, {READ_KEY: json.dumps(kept, separators=(",", ":"))}
        )


class DefaultPreferences:
    """No stored preferences: the paper as the edition ranks it, nothing read."""

    async def get(self, user: dict[str, Any]) -> NewsPreferences:
        return NewsPreferences()

    async def save(self, user: dict[str, Any], preferences: NewsPreferences) -> NewsPreferences:
        return preferences

    async def read(self, user: dict[str, Any], day: date) -> set[str]:
        return set()

    async def mark(self, user: dict[str, Any], day: date, story_id: str) -> None:
        return None


preference_store = PreferenceStore()
