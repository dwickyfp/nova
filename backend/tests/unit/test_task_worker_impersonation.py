"""The unattended task worker must execute as the stored owner, never itself."""

from contextlib import asynccontextmanager
from datetime import datetime

import pytest

from app.core import database as core_database
from app.modules.task_orchestration.credentials import CredentialUnavailable
from app.modules.task_orchestration.execution import (
    DelegateExecutor,
    ExecutionResult,
    TaskSpec,
)


class _Cursor:
    def __init__(self, statements: list[str], *, confirmed_user: str = "bob@%") -> None:
        self.statements = statements
        self.confirmed_user = confirmed_user
        self.last = ""
        self.current_role = "analyst"

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_):
        return False

    async def execute(self, statement: str, params=None):
        self.last = statement
        self.statements.append(statement)
        if statement.startswith("SET ROLE "):
            self.current_role = statement.removeprefix("SET ROLE ")
        elif statement.startswith("EXECUTE AS "):
            self.current_role = "NONE"
        elif statement.startswith("USE ") and self.current_role == "NONE":
            raise PermissionError("Database access requires the task owner's active role")

    async def fetchone(self):
        if "CURRENT_USER" in self.last:
            return {"nova_effective_user": self.confirmed_user}
        if "CURRENT_ROLE" in self.last:
            return {"nova_active_role": self.current_role}
        if "nova_when" in self.last:
            return {"nova_when": 1}
        return None


class _Conn:
    def __init__(self, cursor: _Cursor) -> None:
        self._cursor = cursor

    def cursor(self, *_):
        return self._cursor


def _install_conn(monkeypatch, *, confirmed_user: str = "bob@%"):
    statements: list[str] = []
    logins: list[tuple[str, str, str | None]] = []
    cursor = _Cursor(statements, confirmed_user=confirmed_user)

    @asynccontextmanager
    async def user_conn(user, password, database=None):
        logins.append((user, password, database))
        yield _Conn(cursor)

    @asynccontextmanager
    async def system_conn():
        yield _Conn(cursor)

    monkeypatch.setattr(core_database.db, "user_conn", user_conn)
    monkeypatch.setattr(core_database.db, "system_conn", system_conn)
    return statements, logins


def test_worker_requires_dedicated_account_pair():
    with pytest.raises(ValueError, match="both"):
        DelegateExecutor(None, impersonation_user="nova_task_worker")
    with pytest.raises(ValueError, match="dedicated"):
        DelegateExecutor(None, impersonation_user="root", impersonation_password="pw")


@pytest.mark.asyncio
async def test_same_second_native_run_is_not_lost_or_confused():
    created = datetime(2026, 9, 23, 12, 0, 0)

    class RowsCursor(_Cursor):
        rows: list[dict]

        async def fetchall(self):
            return self.rows

    cursor = RowsCursor([])
    conn = _Conn(cursor)
    executor = DelegateExecutor(
        None, impersonation_user="nova_task_worker", impersonation_password="private-secret"
    )
    cursor.rows = [
        {"QUERY_ID": "old-1", "CREATE_TIME": created},
        {"QUERY_ID": "old-2", "CREATE_TIME": created},
    ]
    watermark = await executor._latest_create_time(conn, "daily_load")
    assert watermark is not None
    assert watermark.query_ids == frozenset({"old-1", "old-2"})

    cursor.rows = [
        {"QUERY_ID": "old-2", "CREATE_TIME": created, "STATE": "FINISHED"},
        {"QUERY_ID": "new-1", "CREATE_TIME": created, "STATE": "RUNNING"},
    ]
    found = await executor._newest_run_after(conn, "daily_load", watermark)
    assert found is not None
    assert found.query_id == "new-1"


@pytest.mark.asyncio
async def test_native_poll_releases_system_connection_before_heartbeat(monkeypatch):
    in_use = 0
    poll_count = 0

    @asynccontextmanager
    async def system_conn():
        nonlocal in_use
        in_use += 1
        try:
            yield object()
        finally:
            in_use -= 1

    async def poll(*_):
        nonlocal poll_count
        poll_count += 1
        return ExecutionResult(query_id="q1", state="RUNNING" if poll_count == 1 else "FINISHED")

    async def heartbeat():
        assert in_use == 0, "metadata writes must not wait behind a held poll connection"

    monkeypatch.setattr(core_database.db, "system_conn", system_conn)
    executor = DelegateExecutor(
        None,
        impersonation_user="nova_task_worker",
        impersonation_password="private-secret",
        poll_interval=0,
    )
    monkeypatch.setattr(executor, "_newest_run_after", poll)

    result = await executor._await_completion(
        None, "daily_load", watermark=None, heartbeat=heartbeat
    )
    assert result.state == "FINISHED"
    assert in_use == 0
    assert poll_count == 2


@pytest.mark.asyncio
async def test_the_worker_hands_the_engine_the_owner_role_and_task_work(monkeypatch):
    from app.modules.task_orchestration import execution
    from app.sql_frontend.engine.port import ActingAs

    calls = []

    class Engine:
        signs_in_by_identity = True

        def connect_as_service_principal(self, principal, password, **options):
            calls.append((principal, options))

            @asynccontextmanager
            async def opened():
                yield _Conn(_Cursor([]))

            return opened()

    monkeypatch.setattr(execution, "current_engine", Engine)
    executor = DelegateExecutor(
        None, impersonation_user="task_worker", impersonation_password="unused",
        impersonation_role="task_role",
    )
    spec = TaskSpec("daily_load", "SELECT 1", None, "analyst", work="task:42")
    assert await executor.evaluate_when("1 = 1", spec=spec, owner="bob")
    assert calls == [("task_worker", {
        "purpose": "task_worker_impersonation", "role": "task_role",
        "acting_as": ActingAs("bob", "analyst", "task:42"),
    })]


@pytest.mark.asyncio
async def test_an_owner_connection_without_role_and_work_is_refused_on_nova(monkeypatch):
    from app.modules.task_orchestration import execution
    from app.sql_frontend.engine.port import ServicePrincipalRefused

    class Engine:
        def connect_as_service_principal(self, principal, password, **options):
            @asynccontextmanager
            async def refused():
                raise ServicePrincipalRefused(
                    "On LakeSpace, acting as an owner needs the work's recorded role and a typed "
                    "work reference"
                )
                yield  # pragma: no cover

            return refused()

    monkeypatch.setattr(execution, "current_engine", Engine)
    executor = DelegateExecutor(
        None, impersonation_user="task_worker", impersonation_password="unused"
    )
    with pytest.raises(CredentialUnavailable, match="recorded role") as error:
        async with executor.owner_connection("bob"):
            pass
    assert error.value.__cause__ is None
