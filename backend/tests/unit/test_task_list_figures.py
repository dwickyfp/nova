"""Frames 08–08e: the Tasks list figures, next run and Delete task.

The list carries each graph's average run time, its next scheduled start and
run counts for the last day and 30 days, so the page needs one call. Delete
drops a graph's tasks children first through the governed SQL path.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any
from unittest.mock import AsyncMock

import pytest

from app.modules.task_orchestration import router as orch_router
from tests.unit.test_task_orchestration_api import FakeRepository, alice, make_client

NOW = datetime(2026, 1, 1, 12, 0, tzinfo=UTC)


@pytest.fixture(autouse=True)
def engine_role_check(monkeypatch):
    """The engine's role check is outside these tests; the API module fakes it the same way."""
    monkeypatch.setattr(orch_router, "verify_active_role", AsyncMock())
    from app.modules.task_orchestration.repository import task_orchestration_repository

    monkeypatch.setattr(orch_router, "_repository", task_orchestration_repository)


def test_run_counts_carry_average_time_and_windows() -> None:
    counts = orch_router._run_counts(
        {
            "total": 4,
            "success": 3,
            "failed": 1,
            "avg_duration_ms": 42000,
            "runs_day": 2,
            "runs_prev_day": 1,
            "success_30d": 3,
            "finished_30d": 4,
        },
    )
    assert counts.avg_duration_ms == 42000
    assert (counts.runs_day, counts.runs_prev_day) == (2, 1)
    assert (counts.success_30d, counts.finished_30d, counts.failed_prev_day) == (3, 4, 0)


def test_a_graph_without_successful_runs_has_no_average() -> None:
    assert orch_router._run_counts(None).avg_duration_ms is None


def test_next_run_of_a_started_cron_graph_is_its_next_match() -> None:
    root = {"schedule_kind": "cron", "schedule_expr": "0 6 * * *", "timezone": "Asia/Jakarta"}
    # 12:00 UTC is 19:00 in Jakarta, so the next 06:00 there is 23:00 UTC.
    assert orch_router._next_run(root, None, NOW) == datetime(2026, 1, 1, 23, 0, tzinfo=UTC)


def test_a_paused_or_manual_graph_has_no_next_run() -> None:
    cron = {"schedule_kind": "cron", "schedule_expr": "0 6 * * *", "timezone": "UTC"}
    assert orch_router._next_run({**cron, "lifecycle_state": "SUSPENDED"}, None, NOW) is None
    assert orch_router._next_run({"schedule_kind": "manual"}, None, NOW) is None
    assert (
        orch_router._next_run({"schedule_kind": "stream", "schedule_expr": "x"}, None, NOW) is None
    )


def test_an_interval_counts_from_the_latest_run() -> None:
    root = {"schedule_kind": "interval", "schedule_expr": "15 MINUTE", "timezone": "UTC"}
    last = {"started_at": NOW - timedelta(minutes=5)}
    assert orch_router._next_run(root, last, NOW) == NOW + timedelta(minutes=10)
    # Overdue or never run: due now, never in the past.
    assert orch_router._next_run(root, {"started_at": NOW - timedelta(hours=2)}, NOW) == NOW
    assert orch_router._next_run(root, None, NOW) == NOW


def test_the_list_reports_next_run_and_average_time() -> None:
    repo = FakeRepository()
    repo.add_task("a", schedule_kind="cron", schedule_expr="0 6 * * *")
    client = make_client(repo, alice())
    graph = client.get("/api/v1/task-orchestration/graphs").json()["graphs"][0]
    assert graph["next_run_at"] is not None
    assert graph["run_counts"]["avg_duration_ms"] is None


def test_drop_order_removes_children_and_finalizers_before_their_parents() -> None:
    tasks = [
        {"name": name} for name in ("load_raw", "clean_a", "clean_b", "publish", "notify_done")
    ]
    edges = [
        {"parent_task": "load_raw", "child_task": "clean_a"},
        {"parent_task": "load_raw", "child_task": "clean_b"},
        {"parent_task": "clean_a", "child_task": "publish"},
        {"parent_task": "load_raw", "child_task": "notify_done", "edge_kind": "finalize"},
    ]
    order = [task["name"] for task in orch_router._drop_order(tasks, edges)]
    assert order.index("publish") < order.index("clean_a") < order.index("load_raw")
    assert order.index("notify_done") < order.index("load_raw")
    assert order[-1] == "load_raw"


def test_task_names_are_quoted_for_drop() -> None:
    task = {"database_name": "db1", "schema_name": "default", "name": "odd`name"}
    assert orch_router._quoted_task(task) == "`db1`.`default`.`odd``name`"


class _Result:
    def __init__(self, error: str | None = None, *, unconfirmed: bool = False) -> None:
        self.error = error
        self.needs_confirmation = unconfirmed


@pytest.fixture
def statements(monkeypatch):
    from app.modules.query import router as query_router

    sent: list[str] = []
    refuse: dict[str, str] = {}

    async def execute(req, user):
        sent.append(req.sql)
        # Like the query path: a destructive statement without confirmation does not run.
        if not req.confirm_destructive:
            return [_Result(unconfirmed=True)]
        return [_Result(next((error for name, error in refuse.items() if name in req.sql), None))]

    monkeypatch.setattr(query_router, "execute_query", execute)
    return sent, refuse


def _graph(repo: FakeRepository) -> None:
    repo.add_task("a", schedule_kind="cron", schedule_expr="0 2 * * *")
    repo.add_task("b")
    repo.add_edge("db1.default.a", "a", "b")


def test_delete_drops_children_first_as_the_caller(statements) -> None:
    sent, _ = statements
    repo = FakeRepository()
    _graph(repo)
    response = make_client(repo, alice()).post(
        "/api/v1/task-orchestration/graphs/db1.default.a/drop"
    )
    assert response.status_code == 200
    assert response.json() == {"graph_id": "db1.default.a", "dropped": ["b", "a"]}
    assert sent == ["DROP TASK `db1`.`default`.`b`", "DROP TASK `db1`.`default`.`a`"]


def test_delete_stops_at_the_first_refusal_and_says_what_was_dropped(statements) -> None:
    sent, refuse = statements
    refuse["`a`"] = "Access denied"
    repo = FakeRepository()
    _graph(repo)
    response = make_client(repo, alice()).post(
        "/api/v1/task-orchestration/graphs/db1.default.a/drop"
    )
    assert response.status_code == 409
    assert response.json()["detail"] == "Could not drop a: Access denied Already dropped: b."
    assert len(sent) == 2


def test_delete_of_a_graph_the_caller_cannot_see_is_not_found(statements) -> None:
    sent, _ = statements
    repo = FakeRepository()
    _graph(repo)
    other: dict[str, Any] = {**alice(), "username": "mallory", "roles": ["x"], "active_role": "x"}
    response = make_client(repo, other).post("/api/v1/task-orchestration/graphs/db1.default.a/drop")
    assert response.status_code == 404
    assert sent == []


def test_an_unconfirmed_or_empty_result_is_a_refusal_not_a_drop() -> None:
    assert (
        orch_router._statement_failure([_Result(unconfirmed=True)])
        == "The statement was not confirmed"
    )
    assert orch_router._statement_failure([]) == "No result was returned"
    assert orch_router._statement_failure([{"error": None, "needs_confirmation": False}]) is None
