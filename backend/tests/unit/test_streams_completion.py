"""Streams, second round: MERGE and TRUNCATE capture, SHOW_INITIAL_ROWS,
CREATE OR REPLACE, retention (STALE), maintenance and the trigger view."""

from __future__ import annotations

import contextlib
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.modules.streams import capture as capture_module
from app.modules.streams import service as service_module
from app.modules.streams.namespace import StreamName
from app.modules.streams.repository import StreamRecord
from app.modules.streams.schemas import ChangeCursor, StreamError, StreamMode
from app.modules.streams.sources import SourceHead, journal_digest
from app.sql_frontend.binding.models import BoundColumn, BoundTable, TableName
from tests.unit.test_streams_runtime import SOURCE

# ── MERGE planning ──────────────────────────────────────────────────────

ORDERS = BoundTable(
    TableName("orders", "shop"),
    "BASE TABLE",
    columns=(
        BoundColumn("id", "bigint", 1, False),
        BoundColumn("v", "varchar(10)", 2, True, "new", default_sql="'new'"),
    ),
    key_type="PRIMARY",
    primary_key_columns=("id",),
)
GENERATED = BoundTable(
    TableName("orders", "shop"),
    "BASE TABLE",
    columns=(
        BoundColumn("id", "bigint", 1, False),
        BoundColumn("v", "varchar(10)", 2, True),
        BoundColumn("w", "varchar(20)", 3, True, generated_expression="concat(v, v)"),
    ),
    key_type="PRIMARY",
    primary_key_columns=("id",),
)
MERGE = (
    "MERGE INTO shop.orders AS t USING shop.incoming AS s ON t.id = s.id "
    "WHEN MATCHED AND s.gone THEN DELETE "
    "WHEN MATCHED THEN UPDATE SET v = s.v"
)
UPSERT = (
    "MERGE INTO shop.orders AS t USING shop.incoming AS s ON t.id = s.id "
    "WHEN MATCHED THEN UPDATE SET v = s.v "
    "WHEN NOT MATCHED THEN INSERT (id) VALUES (s.id)"
)


# ── reads: SHOW_INITIAL_ROWS snapshots ──────────────────────────────────


def _row(seq, ordinal, commit_id, row_id, op, before, after):
    digest = journal_digest([seq, ordinal, commit_id, 1, row_id, op, "k", before, after, 10])
    return (seq, ordinal, commit_id, 1, row_id, op, "k", before, after, 10, digest)


@pytest.fixture
def snapshot_env(monkeypatch):
    commits = {"rows": [[1, "snap", 1], [2, "c2", 1]]}
    journal = [
        _row(1, 1, "snap", "r1", "INITIAL", None, '{"id":1,"v":"a"}'),
        _row(2, 1, "c2", "r1", "UPDATE", '{"id":1,"v":"a"}', '{"id":1,"v":"b"}'),
    ]

    async def read_commits(source, after, through):
        return [dict(zip(("commit_seq", "commit_id", "row_count"), row, strict=True))
                for row in commits["rows"]]

    async def writer_query(conn, sql, params=None):
        return journal

    @contextlib.asynccontextmanager
    async def writer_conn():
        yield object()

    monkeypatch.setattr(service_module, "writer_query", writer_query)
    monkeypatch.setattr(service_module, "writer_conn", writer_conn)
    service = service_module.StreamService()
    monkeypatch.setattr(service_module.source_registry, "commits", read_commits)
    return service


async def test_the_snapshot_owner_sees_initial_rows_netted_with_later_changes(snapshot_env):
    resolved = service_module.ResolvedStream(
        SimpleNamespace(), SOURCE, StreamMode.STANDARD, 0, SourceHead(2, 11), initial_commit=1
    )
    rows = await snapshot_env.rows(resolved)
    assert [(r.action, r.is_update, r.values["v"]) for r in rows] == [("INSERT", False, "b")]


async def test_other_streams_skip_a_snapshot_but_still_count_its_rows(snapshot_env):
    resolved = service_module.ResolvedStream(
        SimpleNamespace(), SOURCE, StreamMode.STANDARD, 0, SourceHead(2, 11)
    )
    rows = await snapshot_env.rows(resolved)
    assert [(r.action, r.is_update, r.values["v"]) for r in rows] == [
        ("DELETE", True, "a"), ("INSERT", True, "b"),
    ]


async def test_a_snapshot_journals_current_rows_without_moving_the_engine(monkeypatch):
    registry = SimpleNamespace(
        get=AsyncMock(return_value=SOURCE),
        verify=AsyncMock(return_value=SourceHead(4, 10)),
        record_commit=AsyncMock(),
    )
    written: list[str] = []

    async def writer_query(conn, sql, params=None):
        if sql.startswith("SELECT `id`, `v` FROM"):
            return [(1, "a"), (2, "b")]
        if "__nova_stream_lineage" in sql:
            return []
        written.append(sql)
        return []

    @contextlib.asynccontextmanager
    async def writer_conn():
        yield object()

    @contextlib.asynccontextmanager
    async def lock(_source_id):
        yield

    for module in (service_module, capture_module):
        monkeypatch.setattr(module, "writer_query", writer_query)
    monkeypatch.setattr(service_module, "writer_conn", writer_conn)
    monkeypatch.setattr(service_module, "source_registry", registry)
    monkeypatch.setattr(service_module, "source_lock", lock)
    start, snapshot = await service_module.StreamService()._snapshot(
        SOURCE, service_module.StreamCaller("alice", "analyst")
    )
    assert (start, snapshot) == (4, 5)
    assert written[0].startswith("DELETE FROM `shop`.`__nova_stream_changes_x`")
    assert written[1].count("'INITIAL'") == 2
    args = registry.record_commit.await_args.args
    assert args[1] == 5 and args[3:6] == (10, 10, 2)


# ── CREATE OR REPLACE, retention ────────────────────────────────────────

NAME = StreamName("shop", "orders_changes")


def record(status="READY", owner="analyst"):
    return StreamRecord(
        NAME, 3, "sid", StreamName("shop", "orders"), SOURCE.source_id, owner,
        ChangeCursor(1, 4), status,
    )


async def test_replacing_needs_the_owner_role(monkeypatch):
    service = service_module.StreamService()
    monkeypatch.setattr(service.repository, "current", AsyncMock(return_value=record()))
    monkeypatch.setattr(service, "authorize_read", AsyncMock())
    with pytest.raises(StreamError) as caught:
        await service.create(
            NAME, StreamName("shop", "orders"), StreamMode.STANDARD,
            service_module.StreamCaller("bob", "other"), or_replace=True,
        )
    assert caught.value.code == "STREAM_ACCESS_DENIED"


async def test_a_stale_stream_must_be_replaced_or_dropped(monkeypatch):
    service = service_module.StreamService()
    monkeypatch.setattr(service.repository, "current", AsyncMock(return_value=record("STALE")))
    monkeypatch.setattr(service, "authorize_read", AsyncMock())
    with pytest.raises(StreamError) as caught:
        await service.current(NAME)
    assert caught.value.code == "STREAM_STALE"
    with pytest.raises(StreamError) as caught:
        await service.create(
            NAME, StreamName("shop", "orders"), StreamMode.STANDARD,
            service_module.StreamCaller("alice", "analyst"),
        )
    assert caught.value.code == "STREAM_ALREADY_EXISTS"


async def test_an_expired_backlog_marks_the_stream_stale(monkeypatch):
    service = service_module.StreamService()
    monkeypatch.setattr(service, "stale_after", AsyncMock(return_value=("2026-01-01", True)))
    monkeypatch.setattr(service.repository, "current", AsyncMock(return_value=record()))
    publish = AsyncMock()
    monkeypatch.setattr(service.repository, "publish", publish)
    with pytest.raises(StreamError) as caught:
        await service._check_retention(record(), SOURCE, 4, 9)
    assert caught.value.code == "STREAM_STALE"
    published = publish.await_args.args[0]
    assert published.status == "STALE" and published.generation == 4


async def test_nothing_pending_is_never_stale(monkeypatch):
    service = service_module.StreamService()
    execute = AsyncMock()
    monkeypatch.setattr(service, "_execute", execute)
    assert await service.stale_after(SOURCE, 4, 4) == (None, False)
    execute.assert_not_awaited()


async def test_retention_uses_the_clock_that_recorded_control_commits(monkeypatch):
    from app.modules.access_control.security_context import SecurityContext
    from app.modules.streams.metadata_repository import StreamMetadataRepository
    from tests.unit.stream_metadata_fakes import metadata_scope

    store = StreamMetadataRepository(None, SecurityContext("alice", "ANALYST"))
    store._bound = AsyncMock()
    store._one = AsyncMock(return_value={
        "stale_after": "2026-11-25 10:00:00", "expired": False, "remaining_seconds": 3600,
    })
    scope, _ = metadata_scope(store)
    monkeypatch.setattr(service_module.source_registry, "_metadata", scope)
    service = service_module.StreamService()
    assert await service._retention(SOURCE, 4, 6) == ("2026-11-25 10:00:00", False, 3600)
    sql, params = store._one.await_args.args
    assert "clock_timestamp()" in sql and "min(recorded_at)" in sql
    assert params == (14, 14, 14, SOURCE.source_id, 4, 6)


async def test_maintenance_marks_stale_streams_and_collects_journals(monkeypatch):
    service = service_module.StreamService()

    monkeypatch.setattr(service.repository, "current_generations", AsyncMock(return_value=[{
        "catalog_name": "default_catalog", "database_name": "shop", "schema_name": "default",
        "name": "orders_changes", "source_id": SOURCE.source_id, "status": "READY",
    }]))
    monkeypatch.setattr(service.repository, "current", AsyncMock(return_value=record()))
    monkeypatch.setattr(service.journal, "committed_cursor",
                        AsyncMock(return_value=ChangeCursor(1, 4)))
    monkeypatch.setattr(service, "_retention", AsyncMock(return_value=(None, True, None)))
    mark = AsyncMock()
    monkeypatch.setattr(service, "_mark_stale", mark)
    collect = AsyncMock()
    monkeypatch.setattr(service, "collect_source", collect)
    registry = SimpleNamespace(
        get=AsyncMock(return_value=SOURCE), head_commit=AsyncMock(return_value=(9, 20)),
        sources=AsyncMock(return_value=[SOURCE]),
    )
    monkeypatch.setattr(service_module, "source_registry", registry)
    summary = await service.maintain()
    assert summary["streams"] == {"READY": 0, "STALE": 1}
    assert summary["backlog_commits_max"] == 5
    mark.assert_awaited_once()
    collect.assert_awaited_once()


# ── trigger view ────────────────────────────────────────────────────────


async def test_trigger_facts_show_streams_runs_and_the_not_consumed_warning(monkeypatch):
    from app.modules.task_orchestration import views
    from app.modules.task_orchestration.stream_when import dump

    async def trigger_state(stream_id, name):
        return True, [4, 6]

    monkeypatch.setattr(service_module.stream_service, "trigger_state", trigger_state)
    run = {
        "id": "run1", "state": "success", "started_at": None, "finished_at": None,
        "wal_marks": json.dumps({"stream_trigger": "d",
                                 "streams": {"shop.orders_changes": ["sid", 4, 6]}}),
    }
    monkeypatch.setattr(views.task_orchestration_repository, "latest_stream_runs",
                        AsyncMock(return_value=[run]))
    task = {
        "name": "apply", "lifecycle_state": "STARTED", "schedule_kind": "stream",
        "when_expr": "SYSTEM$STREAM_HAS_DATA('shop.orders_changes')",
        "when_ast": dump({"op": "has_data", "stream": "shop.orders_changes"},
                         {"shop.orders_changes": "sid"}),
    }
    facts = await views.trigger_facts(task, "shop.public.apply")
    assert facts["streams"] == [
        {"stream": "shop.orders_changes", "offset": 4, "head": 6, "has_data": True}
    ]
    assert facts["recent_triggered_runs"][0]["observed"] == {
        "shop.orders_changes": {"offset": 4, "head": 6}
    }
    assert facts["warning"].startswith("STREAM_NOT_CONSUMED")
