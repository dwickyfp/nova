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
    session = StarRocksSession("analyst", _Connection())
    result = await session.execute("SELECT 1", role="analyst_role", database="sales", max_rows=10)
    assert result.executed_sql == "SELECT 1"
    assert seen["conn"] is session  # the executor drives the session, not its handle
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
#: grants with its own short timeout, before any LakeSpace session exists.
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


#: Modules whose engine administration goes through ``current_engine().admin``.
#: Later administration groups add their modules here.
ADMIN_MIGRATED = (
    "main.py",
    "sql_frontend/capabilities/starrocks.py",
    "modules/users/service.py",
    "modules/llm_functions/service.py",
    "modules/migration/repository.py",
    "core/metadata_export.py",
    "modules/monitoring/repository.py",
    "modules/explorer/repository.py",
    "modules/explorer/service.py",
    "modules/catalog/service.py",
    "modules/catalog/sync.py",
    "modules/functions/service.py",
    "common/nova_system.py",
    "common/history_sort_keys.py",
    "modules/ontology/repository.py",
    "modules/intelligence/feature_store.py",
    "modules/intelligence/search.py",
    "modules/intelligence/vector_backend.py",
    "modules/intelligence/examples/seed_intelligence.py",
    "modules/access_control/service.py",
    "modules/auth/service.py",
    "modules/query/repository.py",
    "modules/routine_load/service.py",
    "modules/routine_load/reconciler.py",
    "modules/streams/service.py",
    "modules/streams/sources.py",
    "modules/streams/privileges.py",
    "modules/streams/verification.py",
    "modules/task_orchestration/native.py",
    "modules/task_orchestration/execution.py",
    "modules/task_orchestration/repository.py",
    "proxy/__main__.py",
    "scheduler/__main__.py",
    "worker/__main__.py",
    "modules/agents/examples/seed_demo.py",
)

#: Documented exceptions (C1 exit report): the monitoring security probe opens
#: its own root login with an empty password to check that it is rejected.
#: The intelligence example seed is a development CLI that calls the services
#: with the root account as its user; that is not engine administration.
ADMIN_ALLOWED_BYPASS = {
    "modules/monitoring/repository.py": {"asyncmy.connect("},
    "modules/intelligence/examples/seed_intelligence.py": {"STARROCKS_ROOT_PASSWORD"},
    # Sign-in credential check and grant read stay with ADR-003 D3 (PG user store).
    "modules/auth/service.py": {"asyncmy.connect("},
}


@pytest.mark.parametrize("module", ADMIN_MIGRATED)
def test_migrated_modules_administer_the_engine_through_the_port(module: str) -> None:
    source = (APP / module).read_text(encoding="utf-8")
    for bypass in (
        "db.system_conn(", "db.execute_system(", "execute_as_system(", "asyncmy.connect(",
        "init_system_pool(", "close_system_pool(", "STARROCKS_ROOT_PASSWORD",
    ):
        if bypass in ADMIN_ALLOWED_BYPASS.get(module, ()):
            continue
        assert bypass not in source, f"{module} administers the engine past the port: {bypass}"


def test_admin_purposes_are_a_closed_set() -> None:
    from app.sql_frontend.engine.admin import ADMIN_PURPOSES, StarRocksAdmin

    with pytest.raises(ValueError, match="Unknown engine administration purpose"):
        current_engine().admin("caller_data")
    for purpose in ADMIN_PURPOSES:
        admin = current_engine().admin(purpose)
        assert isinstance(admin, StarRocksAdmin) and admin.purpose == purpose
        assert repr(admin) == f"StarRocksAdmin(purpose={purpose!r})"


def _admin_uses(purpose: str, operation: str) -> float:
    from app.sql_frontend.engine.admin import ENGINE_ADMIN_USES

    return ENGINE_ADMIN_USES.labels(purpose, operation)._value.get()


async def test_admin_delegates_to_the_existing_owners_and_counts_each_use(monkeypatch) -> None:
    from app.core.database import db

    calls: list = []

    async def execute_system(sql, params=None):
        calls.append(("execute", sql, params))
        return {"columns": [], "rows": [], "affected": 0}

    @asynccontextmanager
    async def system_conn():
        calls.append(("connection",))
        yield _Connection()

    async def init_system_pool():
        calls.append(("start",))

    async def close_system_pool():
        calls.append(("stop",))

    for name, value in {
        "execute_system": execute_system, "system_conn": system_conn,
        "init_system_pool": init_system_pool, "close_system_pool": close_system_pool,
    }.items():
        monkeypatch.setattr(db, name, value)

    admin = current_engine().admin("engine_monitoring")
    before = _admin_uses("engine_monitoring", "execute")
    assert await admin.execute("SHOW FRONTENDS", None) == {
        "columns": [], "rows": [], "affected": 0}
    async with admin.connection() as conn:
        assert isinstance(conn, _Connection)
    lifecycle = current_engine().admin("engine_lifecycle")
    await lifecycle.start()
    await lifecycle.stop()
    assert await admin.execute("SELECT ?", [1]) == {"columns": [], "rows": [], "affected": 0}
    assert calls == [
        ("execute", "SHOW FRONTENDS", None), ("connection",), ("start",), ("stop",),
        ("execute", "SELECT ?", [1]),
    ]
    assert _admin_uses("engine_monitoring", "execute") == before + 2


async def test_dedicated_admin_connection_keeps_the_owners_options(monkeypatch) -> None:
    import asyncmy

    from app.core.config import settings

    seen: dict = {}

    async def connect(**options):
        seen.update(options)
        return _Connection()

    monkeypatch.setattr(asyncmy, "connect", connect)
    conn = await current_engine().admin("ai_functions").open_root_connection(
        autocommit=True, connect_timeout=10
    )
    assert isinstance(conn, _Connection)
    assert seen["user"] == settings.STARROCKS_ROOT_USER
    assert seen["autocommit"] is True and seen["connect_timeout"] == 10


async def test_access_administration_changes_write_an_audit_row_without_sql(monkeypatch) -> None:
    from app.common import audit
    from app.core.database import db

    rows: list[dict] = []

    async def write_audit_log(**event):
        rows.append(event)
        return "qid"

    async def execute_system(sql, params=None):
        if "FAIL" in sql:
            raise RuntimeError("engine said no to 'secret'")
        return {"columns": [], "rows": [], "affected": 0}

    monkeypatch.setattr(audit, "write_audit_log", write_audit_log)
    monkeypatch.setattr(db, "execute_system", execute_system)
    admin = current_engine().admin("access_administration")
    await admin.change(
        "CREATE USER 'bob'@'%' IDENTIFIED BY 'secret'",
        action="create_user", object_type="user", object_name="'bob'@'%'",
    )
    with pytest.raises(RuntimeError):
        await admin.change(
            "DROP USER FAIL", action="drop_user", object_type="user", object_name="'x'@'%'"
        )
    assert [(r["event_type"], r["action"], r["status"], r["error_message"]) for r in rows] == [
        ("security_admin", "create_user", "SUCCESS", None),
        ("security_admin", "drop_user", "ERROR", "RuntimeError"),
    ]
    assert all("secret" not in repr(row) for row in rows)  # no SQL text, no engine message

    rows.clear()
    await current_engine().admin("engine_monitoring").change(
        "ADMIN SET FRONTEND CONFIG ('x'='1')", action="set_config", object_type="engine",
        object_name="fe",
    )
    assert rows == []  # only access administration and migration target are audited


async def test_a_failed_audit_write_does_not_fail_a_completed_change(monkeypatch) -> None:
    from app.common import audit
    from app.core.database import db

    async def write_audit_log(**_event):
        raise ConnectionError("metadata down")

    async def execute_system(sql, params=None):
        return {"columns": [], "rows": [], "affected": 1}

    monkeypatch.setattr(audit, "write_audit_log", write_audit_log)
    monkeypatch.setattr(db, "execute_system", execute_system)
    result = await current_engine().admin("migration_target").change(
        "CREATE DATABASE d", action="create_database", object_type="database", object_name="d"
    )
    assert result["affected"] == 1


#: Owners that no longer drive the engine driver through ``EngineSession.handle``.
HANDLE_FREE = (
    "modules/objects/repository.py",
    "modules/explorer/repository.py",
    "modules/ml_engine/data/mysql_fallback.py",
    "modules/auth/service.py",
    "modules/task_orchestration/access.py",
    "core/deps.py",
    "modules/tasks/service.py",
    "modules/indexes/repository.py",
    "sql_frontend/execution/adapters.py",
    "sql_frontend/execution/transactions.py",
    "modules/query/worksheet_session.py",
    "modules/viz/dataset_service.py",
    "modules/task_orchestration/execution.py",
    "modules/task_orchestration/delegation.py",
    "proxy/auth.py",
    "proxy/connection.py",
    "modules/streams/sources.py",
    "modules/query_autopilot/runtime.py",
    "modules/query/repository.py",
)


@pytest.mark.parametrize("module", HANDLE_FREE)
def test_migrated_owners_use_port_methods_instead_of_the_handle(module: str) -> None:
    source = (APP / module).read_text(encoding="utf-8")
    assert ".handle" not in source, f"{module} drives the engine driver past the port"


async def test_session_cursor_and_role_activation_stay_on_the_session(monkeypatch) -> None:
    import asyncmy.cursors

    from app.modules.access_control import role_activation
    from app.sql_frontend.engine.starrocks import StarRocksSession

    calls: list[tuple] = []

    class Handle:
        def cursor(self, *args):
            calls.append(("cursor", args))
            return "cursor"

    async def activate(connection, *, principal, requested_role, known_default_role=None):
        calls.append(("activate", connection is handle, principal, requested_role))
        return requested_role or "DEFAULT", "assignments"

    handle = Handle()
    session = StarRocksSession("alice", handle)
    monkeypatch.setattr(role_activation.role_activation_service, "activate", activate)

    assert session.cursor() == "cursor"
    assert session.cursor(streaming=True) == "cursor"
    assert session.cursor(dicts=True) == "cursor"
    assert session.cursor(streaming=True, dicts=True) == "cursor"
    assert await session.activate_role(None) == ("DEFAULT", "assignments")
    assert await session.activate_role("ANALYST") == ("ANALYST", "assignments")
    assert calls == [
        ("cursor", ()),
        ("cursor", (asyncmy.cursors.SSCursor,)),
        ("cursor", (asyncmy.cursors.DictCursor,)),
        ("cursor", (asyncmy.cursors.SSDictCursor,)),
        ("activate", True, "alice", None),
        ("activate", True, "alice", "ANALYST"),
    ]


async def test_sessions_select_a_database_and_discard() -> None:
    from app.sql_frontend.engine.starrocks import StarRocksSession

    class Handle:
        def __init__(self) -> None:
            self.calls: list[tuple] = []

        async def select_db(self, name):
            self.calls.append(("select_db", name))

        def close(self):
            self.calls.append(("close",))

    handle = Handle()
    session = StarRocksSession("alice", handle)
    await session.select_database("sales")
    session.discard()
    assert handle.calls == [("select_db", "sales"), ("close",)]


async def test_executor_checks_identity_on_the_held_session_and_drives_that_session(
    monkeypatch,
) -> None:
    from app.modules.query.repository import QueryRepository
    from app.modules.query.worksheet_session import holding
    from app.sql_frontend.engine.starrocks import StarRocksSession

    seen: list[tuple] = []

    async def execute_on(conn, sql, **options):
        seen.append((conn, options["binary_results"]))
        return "result"

    monkeypatch.setattr(QueryRepository, "_execute_on", staticmethod(execute_on))
    handle = object()
    session = StarRocksSession("alice", handle)
    repo = QueryRepository()
    with holding(session):  # a worksheet run holds the session itself
        await repo.execute_as_user("SELECT 1", "alice", "", role="analyst", connected=session)
    await repo.execute_as_user("SELECT 1", "alice", "", role="analyst", connected=session)
    assert seen == [(session, False), (session, True)]  # JSON for the worksheet, wire otherwise


def test_task_dict_cursor_serves_owner_sessions_and_observer_connections() -> None:
    import asyncmy.cursors

    from app.modules.task_orchestration.execution import _dict_cursor
    from app.sql_frontend.engine.starrocks import StarRocksSession

    class Raw:
        def cursor(self, *args):
            return args

    raw = Raw()
    assert _dict_cursor(StarRocksSession("bob", raw)) == (asyncmy.cursors.DictCursor,)
    assert _dict_cursor(raw) == (asyncmy.cursors.DictCursor,)  # an observer connection


async def test_proxy_login_closes_its_adopted_session_through_the_port() -> None:
    from unittest.mock import MagicMock

    from app.proxy.auth import StarRocksLogin

    session = MagicMock()
    writer = MagicMock()
    login = StarRocksLogin(
        scramble=b"x" * 20, plugin=b"", capabilities=0, reader=MagicMock(), writer=writer
    )
    login._session = session
    await login.close()
    session.discard.assert_called_once_with()  # the socket closes with the session
    writer.close.assert_not_called()


def test_wire_values_apply_only_to_a_live_driver_connection() -> None:
    from unittest.mock import MagicMock

    from app.sql_frontend.engine.starrocks import StarRocksSession

    double = MagicMock()
    with StarRocksSession("alice", double).wire_values(True) as applied:
        assert applied is False  # a test double or another engine decodes as usual
    assert not double.mock_calls
    with StarRocksSession("alice", object()).wire_values(False) as applied:
        assert applied is False
