"""The app scheduler's SQL nodes on the LakeSpace engine (W5 R7).

A SQL task the app scheduler keeps (one after a Python task, in a mixed graph)
runs on the gateway: there is no ``SUBMIT TASK``, ``SET ROLE`` or ``USE``. The
node's session is signed in as the run's user (a manual run's starter, or the
owner through the task worker's ``act`` claim) under the task's role, which is
checked, never switched; its database and schema are selected on the session.
"""

from __future__ import annotations

from contextlib import asynccontextmanager
from types import SimpleNamespace

import pytest

from app.modules.access_control.role_activation import RoleActivationError
from app.modules.access_control.security_context import SecurityContext
from app.modules.task_orchestration import execution, worker
from app.modules.task_orchestration.credentials import CredentialUnavailable
from app.modules.task_orchestration.execution import (
    DelegateExecutor,
    NodeExecutionError,
    TaskSpec,
)
from app.sql_frontend.engine.lakespace import LakeSpaceCursor
from tests.unit.single_engine import starrocks_path_in_part


class GatewaySession:
    """The parts of a ``LakeSpaceSession`` a task node uses; its role is fixed."""

    is_engine_session = True

    def __init__(self, role: str = "analyst") -> None:
        self.role = role
        self.calls: list[tuple[str, str]] = []

    async def activate_role(self, requested_role, *, known_default_role=None):
        if requested_role.lower() != self.role:
            raise RoleActivationError("This session's active role is fixed")
        self.calls.append(("role", requested_role))
        return self.role, None

    async def select_database(self, name: str) -> None:
        self.calls.append(("database", name))

    async def select_schema(self, name: str) -> None:
        self.calls.append(("schema", name))

    def cursor(self, *, streaming: bool = False, dicts: bool = False) -> LakeSpaceCursor:
        return LakeSpaceCursor(self, dicts=dicts)  # type: ignore[arg-type]


def _spec(**changes) -> TaskSpec:
    values = {
        "name": "score", "body": "INSERT INTO etl.public.scores SELECT 1",
        "database": "etl", "active_role": "analyst", "schema": "public", "work": "task:7",
    }
    values.update(changes)
    return TaskSpec(**values)


def _executor() -> DelegateExecutor:
    return DelegateExecutor(
        None, impersonation_user="task_worker", impersonation_password="unused",
        impersonation_role="task_role",
    )


async def test_a_gateway_session_is_checked_and_scoped_never_switched() -> None:
    session = GatewaySession()
    await _executor()._prepare_task_session(session.cursor(dicts=True), _spec())
    assert session.calls == [("role", "analyst"), ("database", "etl"), ("schema", "public")]


@pytest.mark.parametrize(
    ("spec", "message"),
    [
        (_spec(active_role="admin"), "is not this run's active role"),
        (_spec(active_role=""), "has no execution role"),
    ],
)
async def test_a_role_the_session_does_not_have_fails_the_node(spec, message) -> None:
    session = GatewaySession()
    with pytest.raises(NodeExecutionError, match=message):
        await _executor()._prepare_task_session(session.cursor(dicts=True), spec)
    assert ("database", "etl") not in session.calls


async def test_a_manual_run_signs_the_starter_in_by_identity(monkeypatch) -> None:
    opened: list[tuple[str, str, SecurityContext | None]] = []

    class Engine:
        signs_in_by_identity = True

        def connect_as_caller(self, username, password, *, database=None, identity=None):
            opened.append((username, password, identity))

            @asynccontextmanager
            async def session():
                yield GatewaySession()

            return session()

    async def stored(session_id):
        return {
            "username": "alice", "active_role": "analyst", "assigned_roles": ["analyst"],
            "security_context_version": 5, "encrypted_password": "never-decrypted",
        }

    def no_password(_):  # pragma: no cover - must never be reached
        raise AssertionError("the gateway never needs the stored password")

    monkeypatch.setattr(execution, "current_engine", Engine, raising=False)
    monkeypatch.setattr(execution.session_store, "get", stored)
    monkeypatch.setattr(execution, "session_password", no_password, raising=False)
    async with _executor()._owner_conn("alice", "sid-9") as conn:
        assert isinstance(conn, GatewaySession)
    assert opened == [(
        "alice", "",
        SecurityContext("alice", "analyst", session_id="sid-9", security_context_version=5),
    )]


async def test_a_manual_run_from_a_session_without_a_role_is_refused(monkeypatch) -> None:
    class Engine:
        signs_in_by_identity = True

        def connect_as_caller(self, *args, **kwargs):  # pragma: no cover
            raise AssertionError("no session opens without the starter's role")

    async def stored(session_id):
        return {"username": "alice", "active_role": None, "assigned_roles": []}

    monkeypatch.setattr(execution, "current_engine", Engine, raising=False)
    monkeypatch.setattr(execution.session_store, "get", stored)
    with pytest.raises(CredentialUnavailable, match="no active role"):
        async with _executor()._owner_conn("alice", "sid-9"):
            pass


@starrocks_path_in_part
@pytest.mark.parametrize(("identity", "expected"), [(True, "sql_script"), (False, "submit")])
async def test_a_single_statement_node_runs_on_the_gateway_not_submit_task(
    monkeypatch, identity, expected
) -> None:
    from app.sql_frontend import engine as engine_package

    monkeypatch.setattr(
        engine_package, "current_engine",
        lambda: SimpleNamespace(signs_in_by_identity=identity), raising=False)
    ran: list[str] = []

    class Executor:
        async def execute(self, spec, owner, *, heartbeat=None):
            ran.append("submit")
            raise NodeExecutionError("stop here")

    graph = worker.GraphRunWorker(SimpleNamespace(), Executor())  # type: ignore[arg-type]

    async def script(job, task, run_id, lease, owner, handler):
        ran.append(handler)

    async def finalize(*args, **kwargs):
        return None

    monkeypatch.setattr(graph, "_execute_script", script)
    monkeypatch.setattr(graph, "_finalize", finalize)
    task = {
        "id": "7", "name": "score", "handler": "sql", "created_by": "alice",
        "owner_role": "analyst", "database_name": "etl", "schema_name": "public",
        "definition": "INSERT INTO etl.public.scores SELECT 1",
    }
    await graph._execute_one(worker.GraphRunJob("gr1", "g1"), task, "run-1", 1)
    assert ran == [expected]
