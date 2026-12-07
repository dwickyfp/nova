"""Stream insights (Explorer 04l): counts by kind, changes per hour, rows applied today."""

from __future__ import annotations

import contextlib
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import Any

import pytest

from app.modules.streams import service as stream_module
from app.modules.streams.namespace import StreamName
from app.modules.streams.schemas import StreamError
from app.modules.streams.service import StreamCaller, StreamService

NOW = datetime(2026, 12, 5, 5, 30, tzinfo=UTC)  # 12:30 in Asia/Jakarta


def _resolved(has_data: bool = True) -> Any:
    source = SimpleNamespace(journal="`db`.`__nova_stream_j`")
    return SimpleNamespace(
        source=source, after=10, head=SimpleNamespace(sequence=14), has_data=has_data,
        initial_commit=None, record=SimpleNamespace(stream_id="s1"),
    )


@pytest.fixture
def service(monkeypatch) -> StreamService:
    svc = StreamService()
    seen: dict[str, Any] = {}

    async def resolve(name, caller):
        seen["resolved"] = (name, caller.role)
        return _resolved()

    @contextlib.asynccontextmanager
    async def writer():
        yield object()

    async def writer_query(_conn, sql, params):
        seen["journal"] = (sql, params)
        return [("INSERT", 11, 3), ("UPDATE", 12, 2), ("DELETE", 13, 1), ("INITIAL", 9, 50)]

    async def hourly(_source, since):
        seen["since"] = since
        return [{"hour": NOW.replace(minute=0) - timedelta(hours=1), "changes": 7}]

    async def ranges(_source, pairs):
        seen["ranges"] = pairs
        return 41

    async def recent(_stream_id, _limit):
        return [
            {"state": "OFFSET_COMMITTED", "offset_from": 8, "offset_to": 10, "at": NOW},
            {"state": "PREPARED", "offset_from": 8, "offset_to": 10, "at": NOW},
            {"state": "OFFSET_COMMITTED", "offset_from": 1, "offset_to": 8,
             "at": NOW - timedelta(days=1)},
        ]

    monkeypatch.setattr(svc, "resolve", resolve)
    monkeypatch.setattr(stream_module, "writer_conn", writer)
    monkeypatch.setattr(stream_module, "writer_query", writer_query)
    monkeypatch.setattr(stream_module.source_registry, "hourly_changes", hourly)
    monkeypatch.setattr(stream_module.source_registry, "changes_in_ranges", ranges)
    monkeypatch.setattr(svc.journal, "recent", recent)
    svc.seen = seen  # type: ignore[attr-defined]
    return svc


async def test_insights_count_changes_hours_and_todays_consumes(service) -> None:
    caller = StreamCaller("alice", "ANALYST", 1)
    body = await service.insights(
        StreamName("db", "orders_changes"), caller, zone="Asia/Jakarta", now=NOW
    )
    assert (body["inserted"], body["updated"], body["deleted"]) == (3, 2, 1)
    assert len(body["changes_per_hour"]) == 24
    assert body["changes_per_hour"][-2]["changes"] == 7
    assert body["consumes_today"] == 1
    assert body["rows_applied_today"] == 41
    assert service.seen["ranges"] == [(8, 10)]
    assert service.seen["journal"][1] == (10, 14)
    # Counts only: no row images leave the service.
    assert set(body) == {
        "name", "inserted", "updated", "deleted", "changes_per_hour", "consumes_today",
        "rows_applied_today",
    }


async def test_insights_refuse_what_the_stream_read_refuses(monkeypatch) -> None:
    svc = StreamService()

    async def resolve(name, caller):
        raise StreamError("STREAM_NOT_FOUND", "Stream does not exist or is not accessible")

    monkeypatch.setattr(svc, "resolve", resolve)
    with pytest.raises(StreamError):
        await svc.insights(StreamName("db", "s"), StreamCaller("bob", "PUBLIC", 1), now=NOW)
