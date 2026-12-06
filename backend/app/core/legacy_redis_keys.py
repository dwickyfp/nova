"""Redis keys written under the old ``nova:`` prefix, for one release.

Rebrand R5c moved every Redis key to the ``lakespace:`` prefix. Live state
that a signed-in person or a running job still depends on after the upgrade
(sign-in sessions, worksheet state, data tokens, delegated sessions and the
ML and migration job sessions) is read through this module: when the new key
is missing, the old key is renamed to it with ``RENAMENX``, which keeps the
value and the TTL and never overwrites a key that a new process already wrote.
Nobody has to sign in again.

Notebook runtime keys move by :mod:`app.modules.notebooks.runtime.key_sweep`
instead. Locks, caches, cursors and the wakeup and task streams move without
a fallback: their authority is in PostgreSQL or they rebuild themselves.

Rebrand phase R5d removes this module and its callers.
"""

from __future__ import annotations

from typing import Any

from redis.exceptions import ResponseError

PREFIX = "lakespace:"
LEGACY_PREFIX = "nova:"


def legacy_key(key: str) -> str | None:
    """The key's name before R5c, or ``None`` for a key outside the prefix."""
    if not key.startswith(PREFIX):
        return None
    return LEGACY_PREFIX + key[len(PREFIX):]


async def adopt(client: Any, key: str) -> bool:
    """Move the old key to ``key`` when only the old one exists.

    Returns True when a key moved. Safe to call concurrently: ``RENAMENX`` is
    atomic, keeps the TTL and leaves an existing new key alone.
    """
    old = legacy_key(key)
    if old is None:
        return False
    try:
        return bool(await client.renamenx(old, key))
    except ResponseError as exc:
        if str(exc) != "no such key":
            raise
        return False


def with_legacy(*keys: str) -> tuple[str, ...]:
    """The keys followed by their old names, for a delete that clears both."""
    return keys + tuple(old for key in keys if (old := legacy_key(key)) is not None)
