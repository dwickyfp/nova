"""The Engine Port (ADR-001 S4): one StarRocks implementation, no behavior change."""

from __future__ import annotations

import ast
from contextlib import asynccontextmanager
from pathlib import Path

import pytest

from app.core.exceptions import StarRocksError
from app.modules.query.repository import QueryRepository, QueryResult
from app.sql_frontend.engine import (
    EngineSession,
    StarRocksEngine,
    StarRocksSession,
    current_engine,
)
from app.sql_frontend.execution.transactions import TransactionRunner

APP = Path(__file__).resolve().parents[2] / "app"

#: Modules whose caller sessions go through the port. A later group PR adds its
#: modules here when it migrates them.
MIGRATED = (
    "modules/query/repository.py",
    "modules/query/worksheet_session.py",
    "sql_frontend/execution/adapters.py",
    "proxy/auth.py",
    "modules/viz/dataset_service.py",
    "core/deps.py",
    "modules/explorer/repository.py",
    "modules/objects/repository.py",
    "modules/task_orchestration/access.py",
    "modules/ml_engine/data/mysql_fallback.py",
    "modules/query_autopilot/runtime.py",
    "modules/task_orchestration/execution.py",
    "modules/streams/sources.py",
)


class _Connection:
    closed = False


def _patch_user_conn(monkeypatch, opened: list):
    from app.core.database import db

    @asynccontextmanager
    async def user_conn(username, password, database=None):
        connection = _Connection()
        opened.append((username, password, database, connection))
        try:
            yield connection
        finally:
            connection.closed = True

    monkeypatch.setattr(db, "user_conn", user_conn)


def test_one_engine_and_it_is_starrocks() -> None:
    engine = current_engine()
    assert isinstance(engine, StarRocksEngine)
    assert engine is current_engine()
    assert engine.name == "starrocks"


async def test_connect_as_caller_opens_the_callers_own_login(monkeypatch) -> None:
    opened: list = []
    _patch_user_conn(monkeypatch, opened)

    async with current_engine().connect_as_caller("analyst", "secret", database="sales") as s:
        assert isinstance(s, EngineSession)
        assert s.principal == "analyst"
        handle = s.handle
        assert not handle.closed

    assert opened == [("analyst", "secret", "sales", handle)]
    assert handle.closed


async def test_session_closes_when_the_caller_fails(monkeypatch) -> None:
    opened: list = []
    _patch_user_conn(monkeypatch, opened)

    with pytest.raises(RuntimeError):
        async with current_engine().connect_as_caller("analyst", "secret"):
            raise RuntimeError("caller failed")
    assert opened[0][3].closed


def test_session_never_shows_its_handle_or_password() -> None:
    session = StarRocksSession("analyst", object())
    assert repr(session) == "StarRocksSession(principal='analyst')"
    assert not hasattr(session, "__dict__")


async def test_execute_requires_exactly_one_role() -> None:
    session = StarRocksSession("analyst", _Connection())
    with pytest.raises(StarRocksError, match="explicit active role"):
        await session.execute("SELECT 1", role="")


async def test_execute_runs_the_existing_statement_path(monkeypatch) -> None:
    seen: dict = {}

    async def execute_on(conn, sql, **kwargs):
        seen.update(conn=conn, sql=sql, **kwargs)
        return QueryResult(executed_sql=sql)

    monkeypatch.setattr(QueryRepository, "_execute_on", staticmethod(execute_on))
    handle = _Connection()
    result = await StarRocksSession("analyst", handle).execute(
        "SELECT 1", role="analyst_role", database="sales", max_rows=10
    )
    assert result.executed_sql == "SELECT 1"
    assert seen["conn"] is handle
    assert (seen["role"], seen["database"], seen["max_rows"]) == ("analyst_role", "sales", 10)
    assert seen["row_sink"] is None and seen["parameters"] is None


def test_output_schema_and_transactions_use_the_existing_owners() -> None:
    from app.sql_frontend.errors import SemanticError

    engine = current_engine()
    with pytest.raises(SemanticError, match="Query output schema is unavailable"):
        engine.output_schema(QueryResult(error="refused"))

    async def audit(*_args):
        return None

    @asynccontextmanager
    async def open_session(_context):
        yield _Connection()

    runner = engine.transaction_runner(open_session, audit)
    assert isinstance(runner, TransactionRunner)
    assert runner.open_connection is open_session and runner.audit is audit


async def test_capabilities_come_from_the_existing_resolver(monkeypatch) -> None:
    from app.sql_frontend.capabilities import starrocks as capabilities

    marker = capabilities.capability_provider.for_version("4.1.4")

    async def resolve():
        return marker

    monkeypatch.setattr(capabilities, "resolve_engine_capabilities", resolve)
    assert await current_engine().capabilities() is marker


def test_catalog_is_the_callers_catalog_provider() -> None:
    from app.sql_frontend.binding.starrocks import StarRocksCatalogProvider
    from app.sql_frontend.context import ExecutionContext

    context = ExecutionContext(username="analyst", role="analyst_role")
    provider = current_engine().catalog(context, lambda: "secret")
    assert isinstance(provider, StarRocksCatalogProvider)
    assert provider.context is context


def _calls_user_conn(source: str) -> list[int]:
    lines = []
    for node in ast.walk(ast.parse(source)):
        if (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and node.func.attr == "user_conn"
        ):
            lines.append(node.lineno)
    return lines


#: Modules whose caller sessions go through the port but which still open a
#: driver connection for another purpose: sign-in verifies credentials and reads
#: grants with its own short timeout, before any Nova session exists.
CALLER_SESSIONS_ONLY = ("modules/auth/service.py",)


@pytest.mark.parametrize("module", CALLER_SESSIONS_ONLY)
def test_role_activation_sessions_go_through_the_port(module: str) -> None:
    source = (APP / module).read_text(encoding="utf-8")
    assert _calls_user_conn(source) == [], f"{module} opens a caller session past the port"


@pytest.mark.parametrize("module", MIGRATED)
def test_migrated_modules_open_caller_sessions_through_the_port(module: str) -> None:
    source = (APP / module).read_text(encoding="utf-8")
    assert _calls_user_conn(source) == [], f"{module} opens a caller session past the port"
    assert "asyncmy.connect(" not in source
    assert "asyncmy.Connection(" not in source


async def test_adopted_session_reuses_the_relayed_socket_as_the_caller() -> None:
    import asyncio

    from app.sql_frontend.engine.starrocks import SERVER_STATUS_AUTOCOMMIT

    reader = asyncio.StreamReader()

    class _Writer:
        def close(self) -> None:
            pass

    writer = _Writer()
    session = current_engine().adopt_authenticated("analyst", reader, writer)  # type: ignore[arg-type]
    conn = session.handle
    assert session.principal == "analyst"
    assert conn.connected and conn.autocommit_mode
    assert conn._reader is reader and conn._writer is writer
    assert conn.server_status == SERVER_STATUS_AUTOCOMMIT
    assert conn._password in ("", b"")  # the proxy never holds the caller's password


async def test_service_principal_sessions_are_named_and_limited(monkeypatch) -> None:
    from app.core.database import db
    from app.sql_frontend.engine.starrocks import SERVICE_PURPOSES

    logins = []

    @asynccontextmanager
    async def user_conn(user, password):  # positional, like the original call sites
        logins.append((user, password))
        yield _Connection()

    monkeypatch.setattr(db, "user_conn", user_conn)
    engine = current_engine()
    async with engine.connect_as_service_principal(
        "nova_task_worker", "secret", purpose="task_worker_impersonation"
    ) as session:
        assert session.principal == "nova_task_worker"
    assert logins == [("nova_task_worker", "secret")]
    assert {"task_worker_impersonation", "stream_writer"} == SERVICE_PURPOSES

    with pytest.raises(ValueError, match="Unknown service-principal purpose"):
        async with engine.connect_as_service_principal("root", "pw", purpose="admin"):
            pass
    assert len(logins) == 1  # an unknown purpose never logs in
