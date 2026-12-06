"""Adopt pre-R5c notebook runtime keys before serving notebook work (remove in R5d)."""

from __future__ import annotations

import asyncio
import logging
import time
from dataclasses import dataclass
from typing import Any

from redis.exceptions import ResponseError

from app.core import legacy_redis_keys
from app.core.redis import session_store
from app.modules.notebooks.runtime import state
from app.modules.task_orchestration.transport import LeaderLock

logger = logging.getLogger(__name__)

SCAN_BATCH = 500
SWEEP_LOCK = "lakespace:rebrand:r5c:notebook-leader"
SWEEP_DONE = "lakespace:rebrand:r5c:notebooks-moved"


@dataclass(frozen=True)
class SweepResult:
    moved: int = 0
    skipped: int = 0


async def sweep_legacy_keys(client: Any | None = None, *, batch: int = SCAN_BATCH) -> SweepResult:
    """Rename every old notebook runtime key to its new name."""
    client = client if client is not None else session_store._redis
    if client is None:  # Redis not configured in this process (tests)
        return SweepResult()
    lock = LeaderLock(client, key=SWEEP_LOCK, ttl_seconds=60)
    while not await client.exists(SWEEP_DONE):
        if await lock.acquire():
            try:
                if await client.exists(SWEEP_DONE):
                    break
                return await _move_keys(client, lock, batch)
            finally:
                await lock.release()
        await asyncio.sleep(0.1)
    return SweepResult()


async def _move_keys(client: Any, lock: LeaderLock, batch: int) -> SweepResult:
    renew_at = time.monotonic() + lock.ttl_seconds / 3
    old_prefix = legacy_redis_keys.legacy_key(state.PREFIX)
    if old_prefix is None:  # pragma: no cover - the prefix is lakespace:
        return SweepResult()
    moved = skipped = 0
    async for raw in client.scan_iter(match=f"{old_prefix}*", count=batch):
        if time.monotonic() >= renew_at:
            if not await lock.renew():
                raise RuntimeError("Notebook key sweep lost its leader lock")
            renew_at = time.monotonic() + lock.ttl_seconds / 3
        old = raw.decode() if isinstance(raw, bytes) else raw
        new = state.PREFIX + old[len(old_prefix):]
        try:
            renamed = await client.renamenx(old, new)
        except ResponseError as exc:
            if str(exc) != "no such key":
                raise
            continue  # The key expired during the scan.
        if renamed:
            moved += 1
        else:
            skipped += 1
            logger.warning(
                "Notebook key %s was not moved: %s already exists and is kept", old, new
            )
    if not await lock.renew():
        raise RuntimeError("Notebook key sweep lost its leader lock")
    await client.set(SWEEP_DONE, "1")
    if moved or skipped:
        logger.info("Moved %d notebook runtime keys to %s (%d kept)", moved, state.PREFIX, skipped)
    return SweepResult(moved=moved, skipped=skipped)
