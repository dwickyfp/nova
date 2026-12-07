"""Stream conditions of app-scheduler tasks on the LakeSpace engine (W5 R7).

A Python task's ``WHEN STREAM s HAS DATA`` names a gateway stream. It is
bound in the creator's own gateway session, and checked each scheduler tick
and before each run in the stream trigger check: the task worker's account
acting as the task's owner under the task's role for ``task:<id>``, which the
gateway confines to ``SHOW STREAMS``. The app's stream registry is never read.
"""

from __future__ import annotations

from contextlib import asynccontextmanager
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.modules.query.repository import QueryResult
from app.modules.streams.schemas import StreamError
from app.modules.task_orchestration import gateway_streams
from app.modules.task_orchestration.stream_when import dump
from app.sql_frontend.engine.port import ActingAs, ServicePrincipalRefused

COLUMNS = [
    "name", "database_name", "schema_name", "table_name", "mode", "initial_rows", "state",
    "stale", "reason", "offset_snapshot_id", "current_snapshot_id", "pending_commits",
    "owner_role", "created_at", "comment",
]
CREATED = datetime(2026, 12, 7, 1, 2, 3, tzinfo=UTC)
BOUND = "lakespace:shop.raw.orders_changes@2026-12-07T01:02:03+00:00"
NOW = datetime(2026, 12, 7, 3, 0, tzinfo=UTC)


def _row(**changes):
    row = dict(
        name="orders_changes", database_name="shop", schema_name="raw",
        table_name="shop.raw.orders", mode="STANDARD", initial_rows=False, state="ACTIVE",
        stale=False, reason=None, offset_snapshot_id=4, current_snapshot_id=6,
        pending_commits=2, owner_role="analyst", created_at=CREATED, comment=None,
    )
    row.update(changes)
    return [row[c] for c in COLUMNS]


class _Session:
    def __init__(self, rows, *, fails=False):
        self.rows, self.fails = rows, fails
        self.ran: list[tuple[str, str]] = []

    async def execute(self, sql, *, role, database=None, max_rows=None, **_):
        self.ran.append((sql, role))
        if self.fails:
            raise RuntimeError("gateway said: secret detail")
        return QueryResult(columns=COLUMNS, rows=self.rows, row_count=len(self.rows))


class _Engine:
    """Records each service sign-in; answers with one session."""

    def __init__(self, session, *, refuse=False):
        self.session, self.refuse = session, refuse
        self.service: list[dict] = []
        self.callers: list[tuple[str, str]] = []

    def connect_as_service_principal(self, principal, password, *, purpose, role, acting_as):
        self.service.append(
            dict(principal=principal, purpose=purpose, role=role, acting_as=acting_as)
        )
        if self.refuse:
            raise ServicePrincipalRefused("refused")

        @asynccontextmanager
        async def opened():
            yield self.session

        return opened()

    def connect_as_caller(self, principal, password, *, identity=None, database=None):
        self.callers.append((principal, identity.active_role))

        @asynccontextmanager
        async def opened():
            yield self.session

        return opened()


@pytest.fixture
def worker_account(monkeypatch):
    from app.core.config import settings

    monkeypatch.setattr(settings, "WORKER_IMPERSONATION_USER", "task_worker")
    monkeypatch.setattr(settings, "WORKER_IMPERSONATION_PASSWORD", "")
    monkeypatch.setattr(settings, "WORKER_IMPERSONATION_ROLE", "task_role")


def _engine(monkeypatch, session, **kwargs) -> _Engine:
    engine = _Engine(session, **kwargs)
    monkeypatch.setattr("app.sql_frontend.engine.current_engine", lambda: engine)
    return engine


def _task(**changes):
    task = {
        "id": "t1", "name": "apply", "database_name": "shop", "schema_name": "raw",
        "schedule_kind": "stream", "lifecycle_state": "STARTED", "owner_role": "analyst",
        "created_by": "alice", "overlap_policy": "skip", "when_expr": None,
        "when_ast": dump({"op": "has_data", "stream": "shop.raw.orders_changes"},
                         {"shop.raw.orders_changes": BOUND}),
    }
    task.update(changes)
    return task


# ── names, binding and state ────────────────────────────────────────────


@pytest.mark.parametrize("text", ["orders", "shop.orders", 'shop.raw."Orders"', "a.b.c.d"])
def test_a_condition_names_a_plain_three_part_stream(text) -> None:
    with pytest.raises(StreamError) as refused:
        gateway_streams.stream_parts(text)
    assert refused.value.code == "STREAM_DEPENDENCY_INVALID"


async def test_binding_reads_the_creators_show_streams_and_keeps_its_identity() -> None:
    session = _Session([_row(name="other"), _row()])
    assert await gateway_streams.bind(session, "analyst", "shop.raw.orders_changes") == BOUND
    assert session.ran == [("SHOW STREAMS IN SCHEMA shop.raw", "analyst")]
    # A stream the role holds no grant on is not listed: the same as a missing one.
    with pytest.raises(StreamError) as missing:
        await gateway_streams.bind(_Session([]), "analyst", "shop.raw.orders_changes")
    assert missing.value.code == "STREAM_NOT_FOUND"


async def test_the_trigger_state_is_the_pending_commits_and_offsets() -> None:
    pending, observed = await gateway_streams.trigger_state(
        _Session([_row()]), "analyst", BOUND, "shop.raw.orders_changes"
    )
    assert pending and observed == [4, 6]
    assert not await gateway_streams.has_data(
        _Session([_row(pending_commits=0)]), "analyst", BOUND, "shop.raw.orders_changes"
    )


@pytest.mark.parametrize(("row", "code"), [
    (_row(created_at=datetime(2026, 12, 8, tzinfo=UTC)), "STREAM_STALE"),  # created again
    (_row(state="STALE"), "STREAM_STALE"),
    (_row(state="BROKEN_SOURCE"), "STREAM_STALE"),
])
async def test_a_stream_created_again_or_stale_is_an_error_not_no_data(row, code) -> None:
    with pytest.raises(StreamError) as refused:
        await gateway_streams.trigger_state(
            _Session([row]), "analyst", BOUND, "shop.raw.orders_changes"
        )
    assert refused.value.code == code


async def test_an_engine_error_is_an_error_that_names_nothing_it_said() -> None:
    with pytest.raises(StreamError) as failed:
        await gateway_streams.has_data(
            _Session([], fails=True), "analyst", BOUND, "shop.raw.orders_changes"
        )
    assert failed.value.code == "STREAM_UNAVAILABLE" and "secret" not in str(failed.value)


# ── the confined stream trigger check ───────────────────────────────────


async def test_the_check_acts_as_the_owner_for_the_task_with_the_trigger_check(
    monkeypatch, worker_account,
) -> None:
    session = _Session([_row()])
    engine = _engine(monkeypatch, session)
    async with gateway_streams.trigger_check_session(_task()) as opened:
        assert opened is session
    (signed,) = engine.service
    assert (signed["principal"], signed["purpose"], signed["role"]) == (
        "task_worker", "task_worker_impersonation", "task_role",
    )
    assert signed["acting_as"] == ActingAs(
        "alice", "analyst", "task:t1", stream_trigger_check=True
    )


@pytest.mark.parametrize("task", [
    _task(created_by=None), _task(owner_role=None), _task(id=None),
])
async def test_a_task_without_owner_role_or_id_is_not_checked(
    monkeypatch, worker_account, task,
) -> None:
    engine = _engine(monkeypatch, _Session([_row()]))
    with pytest.raises(StreamError):
        async with gateway_streams.trigger_check_session(task):
            pass
    assert engine.service == []


async def test_no_worker_account_or_a_refused_sign_in_is_an_error(
    monkeypatch, worker_account,
) -> None:
    from app.core.config import settings

    _engine(monkeypatch, _Session([_row()]), refuse=True)
    with pytest.raises(StreamError) as refused:
        async with gateway_streams.trigger_check_session(_task()):
            pass
    assert refused.value.code == "STREAM_ACCESS_DENIED"
    monkeypatch.setattr(settings, "WORKER_IMPERSONATION_USER", "")
    with pytest.raises(StreamError, match="no task worker account"):
        async with gateway_streams.trigger_check_session(_task()):
            pass


def test_only_task_work_carries_the_trigger_check() -> None:
    with pytest.raises(ServicePrincipalRefused):
        ActingAs("alice", "analyst", "automation:9", stream_trigger_check=True)


def test_starrocks_refuses_a_trigger_check_it_cannot_confine() -> None:
    from app.sql_frontend.engine.starrocks import StarRocksEngine

    with pytest.raises(ServicePrincipalRefused, match="LakeSpace engine"):
        StarRocksEngine().connect_as_service_principal(
            "task_worker", "x", purpose="task_worker_impersonation", role="task_role",
            acting_as=ActingAs("alice", "analyst", "task:t1", stream_trigger_check=True),
        )


async def test_lakespace_signs_the_trigger_check_into_act(monkeypatch) -> None:
    from app.sql_frontend.engine import lakespace as lakespace_module

    signed: list[dict] = []
    engine = lakespace_module.LakeSpaceEngine.__new__(lakespace_module.LakeSpaceEngine)

    def open_service(principal, role, purpose, act, security_context_version=1):
        signed.append(act)
        raise lakespace_module.AssertionRefused("stop here")

    monkeypatch.setattr(engine, "_open_service", open_service, raising=False)
    with pytest.raises(ServicePrincipalRefused):
        async with engine._service(
            "task_worker", "task_worker_impersonation", "task_role",
            ActingAs("alice", "analyst", "task:t1", stream_trigger_check=True),
        ):
            pass
    assert signed == [{
        "sub": "alice", "role": "analyst", "task": "task:t1", "check": "stream_trigger",
    }]


# ── the scheduler and the worker ────────────────────────────────────────


@pytest.fixture
def no_app_registry(monkeypatch):
    from app.modules.streams.service import stream_service

    async def refuse(*_args, **_kwargs):
        raise AssertionError("the app's stream registry was read for a gateway stream")

    for name in ("trigger_state", "has_data", "current", "authorize_read"):
        monkeypatch.setattr(stream_service, name, refuse)


async def _plan(task):
    from app.modules.task_orchestration.stream_triggers import plan_stream_triggers

    repo = SimpleNamespace(latest_stream_runs=AsyncMock(return_value=[]))
    return await plan_stream_triggers([task], [], NOW, repo)


async def test_the_scheduler_starts_a_run_when_the_gateway_stream_has_data(
    monkeypatch, worker_account, no_app_registry,
) -> None:
    session = _Session([_row()])
    engine = _engine(monkeypatch, session)
    (due,) = await _plan(_task())
    assert due.trigger_type == "stream" and due.root_task == "apply"
    assert due.wal_marks["streams"] == {"shop.raw.orders_changes": [BOUND, 4, 6]}
    assert engine.service[0]["acting_as"].stream_trigger_check
    assert session.ran == [("SHOW STREAMS IN SCHEMA shop.raw", "analyst")]
    # The same observation is one run; new commits are another.
    assert (await _plan(_task()))[0].run_id == due.run_id
    session.rows = [_row(current_snapshot_id=7, pending_commits=3)]
    assert (await _plan(_task()))[0].run_id != due.run_id


async def test_the_scheduler_starts_nothing_without_data_or_when_it_cannot_check(
    monkeypatch, worker_account, no_app_registry,
) -> None:
    _engine(monkeypatch, _Session([_row(pending_commits=0)]))
    assert await _plan(_task()) == []
    _engine(monkeypatch, _Session([_row(state="STALE")]))
    assert await _plan(_task()) == []
    _engine(monkeypatch, _Session([_row()]), refuse=True)
    assert await _plan(_task()) == []


async def test_the_worker_checks_the_condition_as_the_owner_before_a_run(
    monkeypatch, worker_account, no_app_registry,
) -> None:
    from app.modules.task_orchestration.worker import _stream_when_allows

    engine = _engine(monkeypatch, _Session([_row()]))
    assert await _stream_when_allows(_task(), "alice")
    assert engine.service[0]["acting_as"] == ActingAs(
        "alice", "analyst", "task:t1", stream_trigger_check=True
    )
    _engine(monkeypatch, _Session([_row(pending_commits=0)]))
    assert not await _stream_when_allows(_task(), "alice")
    _engine(monkeypatch, _Session([_row(state="STALE")]))
    with pytest.raises(StreamError):
        await _stream_when_allows(_task(), "alice")


async def test_a_task_with_a_gateway_condition_and_no_sql_text_is_still_checked(
    monkeypatch,
) -> None:
    from app.modules.task_orchestration import worker as worker_module

    checked: list[str] = []

    async def allows(task, owner):
        checked.append(owner)
        return False

    finalized: list[str] = []

    async def finalize(self, job, task, run_id, lease, owner, state, error=None):
        finalized.append(state.value)

    monkeypatch.setattr(worker_module, "_stream_when_allows", allows)
    monkeypatch.setattr(worker_module.GraphRunWorker, "_finalize", finalize, raising=False)
    worker = worker_module.GraphRunWorker.__new__(worker_module.GraphRunWorker)
    assert not await worker._when_allows(SimpleNamespace(), _task(), "r1", 1)
    assert checked == ["alice"] and finalized == ["skipped"]


# ── CREATE TASK binds in the creator's session ──────────────────────────


async def test_create_task_binds_the_gateway_stream_as_the_creator(
    monkeypatch, no_app_registry,
) -> None:
    from app.modules.task_orchestration.ddl import LoweredTask
    from app.modules.task_orchestration.gateway_ddl import _gateway_stream_binder
    from app.modules.task_orchestration.lowering import TaskLoweringError

    user = {
        "username": "alice", "active_role": "analyst", "assigned_roles": ["analyst"],
        "session_id": "s1", "security_context_version": 2,
    }
    engine = _engine(monkeypatch, _Session([_row()]))
    tree = {"op": "has_data", "stream": "shop.raw.orders_changes"}
    task = SimpleNamespace(
        when_tree=tree, stream_names=LoweredTask.stream_names.fget(SimpleNamespace(when_tree=tree)),
    )
    stored = await _gateway_stream_binder(user)(task)
    assert stored == dump(tree, {"shop.raw.orders_changes": BOUND})
    assert engine.callers == [("alice", "analyst")]
    _engine(monkeypatch, _Session([]))
    with pytest.raises(TaskLoweringError, match="WHEN reads stream shop.raw.orders_changes"):
        await _gateway_stream_binder(user)(task)
