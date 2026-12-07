"""Streams on the LakeSpace engine: the gateway's streams, served by the Streams API.

A gateway stream's changes are its source table's own commits, so the change
record commits in the same engine transaction as the data (W5 R1). The API
reads ``SHOW STREAMS`` in the caller's own gateway session under the active
role; the app's journal, capture and stream writer are never reached, and the
writer refuses to open on LakeSpace.
"""

from __future__ import annotations

from contextlib import asynccontextmanager
from datetime import UTC, datetime

import pytest
from fastapi import HTTPException

from app.core.exceptions import StarRocksError
from app.modules.access_control.security_context import SecurityContext
from app.modules.query.repository import QueryResult
from app.modules.streams import gateway, router, sources
from app.modules.streams.schemas import StreamError

USER = {
    "username": "alice",
    "encrypted_password": "never-used-on-the-gateway",
    "session_id": "sid-1",
    "active_role": "ANALYST",
    "assigned_roles": ["ANALYST"],
    "roles": ["ANALYST"],
    "default_role": "ANALYST",
    "security_context_version": 3,
}
ACTOR = SecurityContext.from_session(USER)
# The columns of SHOW STREAMS (lakespace-sql plan/streams.rs `schema`).
COLUMNS = [
    "name",
    "database_name",
    "schema_name",
    "table_name",
    "mode",
    "initial_rows",
    "state",
    "stale",
    "reason",
    "offset_snapshot_id",
    "current_snapshot_id",
    "pending_commits",
    "owner_role",
    "created_at",
    "comment",
]
CREATED = datetime(2026, 12, 7, 8, 0, tzinfo=UTC)


def stream_row(
    name: str,
    *,
    schema: str = "public",
    state: str = "ACTIVE",
    pending: int | None = 2,
    reason: str | None = None,
) -> list:
    return [
        name,
        "sales",
        schema,
        "sales.public.orders",
        "APPEND_ONLY",
        False,
        state,
        state == "STALE",
        reason,
        101,
        103,
        pending,
        "ANALYST",
        CREATED,
        None,
    ]


class Session:
    def __init__(self, engine: Engine) -> None:
        self.engine = engine

    async def execute(self, sql: str, *, role: str, **_: object) -> QueryResult:
        self.engine.statements.append((sql, role))
        if self.engine.refuse:
            raise StarRocksError(self.engine.refuse)
        result = QueryResult(executed_sql=sql)
        result.columns = COLUMNS
        result.rows = self.engine.streams
        return result


class Engine:
    name = "nova"
    signs_in_by_identity = True

    def __init__(self) -> None:
        self.statements: list[tuple[str, str]] = []
        self.opened: list[tuple[str, str, SecurityContext | None]] = []
        self.streams: list[list] = []
        self.refuse = ""

    def connect_as_caller(self, username, password, *, database=None, identity=None):
        self.opened.append((username, password, identity))

        @asynccontextmanager
        async def session():
            yield Session(self)

        return session()

    def connect_as_service_principal(self, *_a, **_k):  # pragma: no cover
        raise AssertionError("the stream writer signed in on LakeSpace")

    def admin(self, purpose):  # pragma: no cover - must never be reached
        raise AssertionError(f"admin({purpose}) on LakeSpace")


class NoStreamService:
    """The app's stream records and journal: never reached on LakeSpace."""

    def __getattr__(self, name: str):
        raise AssertionError(f"stream_service.{name} on LakeSpace")


@pytest.fixture
def engine(monkeypatch) -> Engine:
    from app.sql_frontend import engine as engine_package

    fake = Engine()
    monkeypatch.setattr(engine_package, "current_engine", lambda: fake)
    monkeypatch.setattr(router, "stream_service", NoStreamService())
    return fake


async def test_the_list_is_the_callers_show_streams_in_the_database(engine) -> None:
    engine.streams = [stream_row("orders_changes"), stream_row("audit", schema="ops")]

    answer = await router.list_streams("sales", USER)

    assert engine.statements == [('SHOW STREAMS IN DATABASE "sales"', "ANALYST")]
    assert engine.opened == [("alice", "", ACTOR)]
    assert answer["count"] == 2
    assert [s["name"] for s in answer["streams"]] == ["ops.audit", "public.orders_changes"]
    first = answer["streams"][1]
    assert first == {
        "name": "public.orders_changes",
        "database": "sales",
        "source": "sales.public.orders",
        "stream_id": "sales.public.orders_changes",
        "owner_role": "ANALYST",
        "created_at": CREATED,
        "mode": "APPEND_ONLY",
        "status": "READY",
    }


async def test_a_stale_stream_lists_as_stale(engine) -> None:
    engine.streams = [stream_row("old", state="STALE", reason="history expired")]

    answer = await router.list_streams("sales", USER)

    assert answer["streams"][0]["status"] == "STALE"


async def test_status_reads_offset_head_and_pending_commits(engine) -> None:
    engine.streams = [stream_row("orders_changes")]

    answer = await router.stream_status("sales", "public.orders_changes", USER)

    assert answer == {
        "name": "sales.public.orders_changes",
        "source": "sales.public.orders",
        "mode": "APPEND_ONLY",
        "owner_role": "ANALYST",
        "stream_id": "sales.public.orders_changes",
        "show_initial_rows": False,
        "status": "READY",
        "offset": 101,
        "head": 103,
        "pending_commits": 2,
        "has_data": True,
    }


async def test_a_bare_name_resolves_when_one_schema_holds_it(engine) -> None:
    engine.streams = [stream_row("orders_changes", pending=0), stream_row("audit", schema="ops")]

    answer = await router.stream_status("sales", "orders_changes", USER)

    assert answer["stream_id"] == "sales.public.orders_changes"
    assert answer["has_data"] is False


async def test_a_bare_name_in_several_schemas_is_ambiguous(engine) -> None:
    engine.streams = [stream_row("changes"), stream_row("changes", schema="ops")]

    with pytest.raises(HTTPException) as refused:
        await router.stream_status("sales", "changes", USER)

    assert refused.value.status_code == 409
    assert refused.value.detail["code"] == "STREAM_NAME_AMBIGUOUS"
    # The qualified name picks one.
    answer = await router.stream_status("sales", "ops.changes", USER)
    assert answer["stream_id"] == "sales.ops.changes"


async def test_a_stream_the_role_cannot_see_is_not_found(engine) -> None:
    engine.streams = [stream_row("orders_changes")]

    with pytest.raises(HTTPException) as refused:
        await router.stream_status("sales", "public.hidden", USER)

    assert refused.value.status_code == 404
    assert refused.value.detail["code"] == "STREAM_NOT_FOUND"


async def test_backlog_counts_source_commits_and_refuses_a_stale_stream(engine) -> None:
    engine.streams = [
        stream_row("orders_changes"),
        stream_row("old", state="STALE", reason="history expired"),
    ]

    answer = await router.stream_backlog("sales", "orders_changes", USER)
    assert answer["name"] == "sales.public.orders_changes"
    assert answer["pending_commits"] == 2
    assert "pending_row_changes" not in answer

    with pytest.raises(HTTPException) as gone:
        await router.stream_backlog("sales", "old", USER)
    assert gone.value.status_code == 410
    assert str(gone.value.detail["message"]) == "history expired"


async def test_consumptions_are_refused_rather_than_answered_empty(engine) -> None:
    with pytest.raises(HTTPException) as refused:
        await router.stream_consumptions("sales", "orders_changes", user=USER)

    assert refused.value.status_code == 501
    assert refused.value.detail["code"] == "STREAM_NOT_SERVED"
    assert engine.statements == []


@pytest.mark.parametrize(
    ("message", "status", "code"),
    [
        ("LAKESPACE_OBJECT_NOT_FOUND: database sales", 404, "STREAM_NOT_FOUND"),
        ("LAKESPACE_PERMISSION_DENIED: USAGE on sales", 403, "STREAM_ACCESS_DENIED"),
        ("LAKESPACE_INTERNAL: password='hunter2' failed", 502, "STREAM_ENGINE_REFUSED"),
    ],
)
async def test_gateway_refusals_map_to_the_api_errors(engine, message, status, code) -> None:
    engine.refuse = message

    with pytest.raises(HTTPException) as refused:
        await router.list_streams("sales", USER)

    assert refused.value.status_code == status
    assert refused.value.detail["code"] == code
    assert "hunter2" not in str(refused.value.detail)


async def test_an_unsafe_database_name_is_refused_before_the_engine(engine) -> None:
    with pytest.raises(Exception):  # noqa: B017 - the identifier check's own error
        await gateway.list_streams('sales"; DROP', ACTOR)
    assert engine.statements == []


async def test_the_app_stream_writer_refuses_to_open_on_lakespace(engine) -> None:
    with pytest.raises(StreamError) as refused:
        async with sources.writer_conn():
            pass  # pragma: no cover

    assert refused.value.code == "STREAM_NOT_SERVED"
    assert engine.opened == []


def test_off_lakespace_the_app_streams_serve(monkeypatch) -> None:
    from app.sql_frontend import engine as engine_package

    class StarRocks:
        name = "starrocks"

    monkeypatch.setattr(engine_package, "current_engine", lambda: StarRocks())
    assert gateway.on_gateway() is False
