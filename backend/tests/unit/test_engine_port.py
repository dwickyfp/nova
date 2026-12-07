"""The Engine Port (ADR-001 S4): one StarRocks implementation, no behavior change."""

from __future__ import annotations

import ast
from contextlib import asynccontextmanager
from pathlib import Path

import pytest

from app.sql_frontend.engine import current_engine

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


def test_catalog_is_the_callers_catalog_provider() -> None:
    from app.sql_frontend.context import ExecutionContext
    from app.sql_frontend.engine.lakespace import LakeSpaceCatalogProvider

    context = ExecutionContext(username="analyst", role="analyst_role")
    provider = current_engine().catalog(context, lambda: "secret")
    assert isinstance(provider, LakeSpaceCatalogProvider)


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


#: Modules whose engine administration goes through ``current_engine().admin``.
#: Later administration groups add their modules here.
ADMIN_MIGRATED = (
    "main.py",
    "modules/users/service.py",
    "modules/llm_functions/service.py",
    "modules/migration/repository.py",
    "modules/monitoring/repository.py",
    "modules/explorer/repository.py",
    "modules/explorer/service.py",
    "modules/catalog/service.py",
    "modules/catalog/sync.py",
    "modules/functions/service.py",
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
    from app.sql_frontend.engine.admin import ADMIN_PURPOSES

    with pytest.raises(ValueError, match="Unknown engine administration purpose"):
        current_engine().admin("caller_data")
    for purpose in ADMIN_PURPOSES:
        assert current_engine().admin(purpose).purpose == purpose


def _admin_uses(purpose: str, operation: str) -> float:
    from app.sql_frontend.engine.admin import ENGINE_ADMIN_USES

    return ENGINE_ADMIN_USES.labels(purpose, operation)._value.get()


@pytest.mark.requires_gateway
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
