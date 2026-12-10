"""The StarRocks administrative pool opens on first use.

Under ``LAKESPACE_ENGINE=lakespace`` nothing opens it at startup, so a process starts
without StarRocks; a StarRocks surface opens it when first used, once for
concurrent users, and a failed open fails that use and lets the next retry.
"""

import asyncio
from contextlib import asynccontextmanager

import pytest

from app.core import database
from app.core.database import StarRocksConnectionFactory


class Pool:
    def __init__(self):
        self.closed = False

    @asynccontextmanager
    async def acquire(self):
        yield "connection"

    def close(self):
        self.closed = True

    async def wait_closed(self):
        pass


async def test_the_first_use_opens_the_pool_once(monkeypatch):
    opened = []

    async def create_pool(**_options):
        await asyncio.sleep(0.01)
        opened.append(Pool())
        return opened[-1]

    monkeypatch.setattr(database.asyncmy, "create_pool", create_pool)
    factory = StarRocksConnectionFactory()

    async def use():
        async with factory.system_conn() as connection:
            return connection

    assert await asyncio.gather(*(use() for _ in range(5))) == ["connection"] * 5
    assert len(opened) == 1
    await factory.close_system_pool()
    assert opened[0].closed


async def test_an_unreachable_starrocks_fails_the_use_and_the_next_use_retries(monkeypatch):
    attempts = []

    async def create_pool(**_options):
        attempts.append(1)
        if len(attempts) == 1:
            raise ConnectionRefusedError("StarRocks is not there")
        return Pool()

    monkeypatch.setattr(database.asyncmy, "create_pool", create_pool)
    factory = StarRocksConnectionFactory()
    with pytest.raises(ConnectionRefusedError):
        async with factory.system_conn():
            pass
    async with factory.system_conn() as connection:
        assert connection == "connection"
    assert len(attempts) == 2


async def test_stop_without_a_pool_is_a_no_op():
    await StarRocksConnectionFactory().close_system_pool()
