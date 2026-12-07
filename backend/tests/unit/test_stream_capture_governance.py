"""A captured write to an app-journal source is refused before the lock.

The app-kept journal's governance check fails closed on the LakeSpace engine
(``sources.require_governance_supported``), so no captured write reads,
locks or writes anything; the caller's access is still checked first.
"""

from __future__ import annotations

import contextlib
from unittest.mock import AsyncMock

import pytest

from app.modules.streams import capture as capture_module
from app.modules.streams.capture import Caller, CaptureCoordinator
from app.modules.streams.codec import Column
from app.modules.streams.schemas import StreamError
from app.modules.streams.sources import READY, SourceRecord
from app.sql_frontend.parser import parse_statement

SOURCE = SourceRecord(
    "s" * 32, 1, "shop", "customers", 42, ("id",),
    (Column("id", "bigint"), Column("email", "varchar(64)"), Column("status", "varchar(8)")),
    "f" * 64, "__nova_stream_changes_x", "__nova_stream_lineage_x", READY,
)


@pytest.fixture
def env(monkeypatch):
    from app.modules.access_control.service import access_control_service

    state = {"locked": False, "writer": False}
    monkeypatch.setattr(access_control_service, "role_allows", AsyncMock(return_value=[True]))

    @contextlib.asynccontextmanager
    async def lock(_source_id):
        state["locked"] = True
        yield

    @contextlib.asynccontextmanager
    async def writer_conn():
        state["writer"] = True
        yield None

    monkeypatch.setattr(capture_module, "source_lock", lock)
    monkeypatch.setattr(capture_module, "writer_conn", writer_conn)
    return state


def _caller():
    return Caller("support", "SUPPORT", AsyncMock(return_value=([], [])), AsyncMock())


@pytest.mark.parametrize("sql,kind", [
    ("UPDATE shop.customers SET status = 'vip' WHERE id = 7", "update"),
    ("DELETE FROM shop.customers WHERE id = 7", "delete"),
    ("INSERT INTO shop.customers VALUES (8, 'a@b.c', 'new')", "insert"),
])
async def test_every_captured_write_is_refused_before_the_lock(env, sql, kind):
    parsed = parse_statement(sql)
    caller = _caller()
    with pytest.raises(StreamError) as exc:
        await CaptureCoordinator().write(
            SOURCE, parsed.statement_context, parsed.normalized_sql, kind, caller
        )
    assert exc.value.code == "STREAM_NOT_SERVED"
    assert "shop.customers" in str(exc.value) and "Drop its streams" in str(exc.value)
    caller.query.assert_not_awaited()
    caller.run_native.assert_not_awaited()
    assert not env["locked"] and not env["writer"]


async def test_access_is_checked_before_governance(monkeypatch, env):
    from app.modules.access_control.service import access_control_service

    monkeypatch.setattr(access_control_service, "role_allows", AsyncMock(return_value=[False]))
    parsed = parse_statement("DELETE FROM shop.customers WHERE id = 7")
    with pytest.raises(StreamError) as exc:
        await CaptureCoordinator().write(
            SOURCE, parsed.statement_context, parsed.normalized_sql, "delete", _caller()
        )
    assert exc.value.code == "STREAM_ACCESS_DENIED"
