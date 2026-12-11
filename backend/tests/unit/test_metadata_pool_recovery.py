"""The metadata pool recovers after PostgreSQL was away (UI QA defect D1).

psycopg_pool 3.3 gives up its connections when PostgreSQL stays unreachable
longer than ``reconnect_timeout`` and keeps timed-out requests in its waiting
queue, so it refuses every later request and never grows again. The database
replaces such an empty pool with a freshly admitted one.
"""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from typing import Any

import pytest
from psycopg_pool import TooManyRequests

from app.core import metadata_db
from app.core.metadata_db import (
    MetadataDatabase,
    MetadataPoolConfig,
    MetadataSchemaMismatch,
    MetadataUnavailable,
)

DSN = "host=metadata.internal dbname=lakespace_control sslmode=verify-full user=web"


class FakePool:
    """A pool that is either stuck (no connections) or serves one row."""

    def __init__(self, *, size: int, opens: bool = True) -> None:
        self.size = size
        self.opens = opens
        self.closed = False
        self.opened = False

    def get_stats(self) -> dict[str, int]:
        return {"pool_size": self.size}

    async def open(self, wait: bool = False, timeout: float = 0) -> None:
        if not self.opens:
            raise metadata_db.PoolTimeout("still unreachable")
        self.opened = True
        self.size = 1

    async def close(self, timeout: float = 0) -> None:
        self.closed = True

    @asynccontextmanager
    async def connection(self) -> Any:
        if self.size == 0:
            raise TooManyRequests("the pool has already 40 requests waiting")
        yield _Connection()


class _Connection:
    async def execute(self, *_: Any) -> Any:
        return self

    async def fetchone(self) -> dict[str, Any]:
        return {"schema_version": 1, "metadata_epoch": "epoch-1", "maintenance": False}


class Database(MetadataDatabase):
    def __init__(self, pools: list[FakePool], *, admit_error: Exception | None = None) -> None:
        self._pools = pools
        self.admit_error = admit_error
        self.admitted: list[FakePool] = []
        super().__init__(MetadataPoolConfig(DSN, acquire_timeout=0.05))
        self._ready = True
        self._schema_version = 1
        self._metadata_epoch = "epoch-1"

    def _new_pool(self) -> Any:
        return self._pools.pop(0)

    async def _admit(self, pool: Any, *_: Any) -> None:
        if self.admit_error is not None:
            raise self.admit_error
        self.admitted.append(pool)


@pytest.fixture(autouse=True)
def _no_migration_files(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(metadata_db, "load_migrations", lambda: ())


async def _settle(db: Database) -> None:
    if db._recovery is not None:
        await db._recovery


@pytest.mark.asyncio
async def test_an_empty_pool_is_replaced_and_requests_succeed_again() -> None:
    stuck, fresh = FakePool(size=0), FakePool(size=0)
    db = Database([stuck, fresh])
    with pytest.raises(MetadataUnavailable):
        await db.probe()
    await _settle(db)
    assert db._pool is fresh and db.admitted == [fresh]
    assert stuck.closed and not fresh.closed
    assert await db.probe() is False


@pytest.mark.asyncio
async def test_a_pool_that_still_holds_connections_is_kept() -> None:
    busy = FakePool(size=3)

    @asynccontextmanager
    async def refused() -> Any:
        raise TooManyRequests("queue full under load")
        yield

    busy.connection = refused  # type: ignore[method-assign]
    db = Database([busy])
    with pytest.raises(MetadataUnavailable):
        await db.probe()
    assert db._recovery is None and db._pool is busy


@pytest.mark.asyncio
async def test_while_postgres_is_away_the_old_pool_stays_and_attempts_are_spaced() -> None:
    stuck = FakePool(size=0)
    unreachable = FakePool(size=0, opens=False)
    db = Database([stuck, unreachable, FakePool(size=0)])
    with pytest.raises(MetadataUnavailable):
        await db.probe()
    await _settle(db)
    assert db._pool is stuck and unreachable.closed and db._ready
    # A second failure within acquire_timeout starts no new attempt.
    db._recovery = None
    with pytest.raises(MetadataUnavailable):
        await db.probe()
    assert db._recovery is None
    await asyncio.sleep(0.06)
    with pytest.raises(MetadataUnavailable):
        await db.probe()
    await _settle(db)
    assert db._pool is not stuck


@pytest.mark.asyncio
async def test_a_changed_deployment_stops_the_process_from_serving() -> None:
    stuck, fresh = FakePool(size=0), FakePool(size=0)
    db = Database([stuck, fresh], admit_error=MetadataSchemaMismatch())
    with pytest.raises(MetadataUnavailable):
        await db.probe()
    await _settle(db)
    assert db._pool is stuck and fresh.closed
    assert not db._ready
    with pytest.raises(MetadataUnavailable):
        await db.probe()


@pytest.mark.asyncio
async def test_close_cancels_a_running_recovery() -> None:
    gate = asyncio.Event()

    class Slow(FakePool):
        async def open(self, wait: bool = False, timeout: float = 0) -> None:
            await gate.wait()

    stuck, slow = FakePool(size=0), Slow(size=0)
    db = Database([stuck, slow])
    with pytest.raises(MetadataUnavailable):
        await db.probe()
    assert db._recovery is not None
    await asyncio.sleep(0.01)  # the attempt is waiting for PostgreSQL
    await db.close()
    assert db._recovery is None and stuck.closed and slow.closed
