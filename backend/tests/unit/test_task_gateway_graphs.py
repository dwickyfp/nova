"""Tasks made with plain CREATE TASK on the Tasks page.

The gateway's own tasks are read with ``SHOW TASKS`` and ``SHOW TASK RUNS``
in the caller's session and grouped into graphs by root; changes are
statements on the governed SQL path. The gateway itself is replaced here; the
stack test runs the same routes on a real one.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any
from unittest.mock import AsyncMock

import pytest

from app.modules.task_orchestration import gateway_graphs
from app.modules.task_orchestration import router as orch_router
from app.modules.task_orchestration.gateway_graphs import (
    GatewayTask,
    group,
    quoted,
    schedule_of,
    split_names,
)
from tests.unit.test_task_orchestration_api import (  # noqa: F401 - fixtures
    FakeRepository,
    alice,
    engine_role_check,
    make_client,
    restore_repository,
)

BASE = "/api/v1/task-orchestration"
NOW = datetime.now(UTC)


def _task(name: str, **row: Any) -> GatewayTask:
    defaults: dict[str, Any] = {
        "database_name": "lake", "schema_name": "etl", "state": "STARTED", "schedule": None,
        "condition": None, "overlap": "skip", "owner_role": "analyst", "definition": "SELECT 1",
        "created_at": None, "next_run_at": None, "last_run_state": None,
    }
    return GatewayTask(name=name, **{**defaults, **row})


def _row(name: str, **values: Any) -> dict[str, Any]:
    row: dict[str, Any] = {
        "name": name, "database_name": "lake", "schema_name": "etl", "state": "STARTED",
        "schedule": None, "condition": None, "overlap": "SKIP", "owner_role": "analyst",
        "definition": f"INSERT INTO lake.etl.log SELECT '{name}'", "created_at": NOW,
        "next_run_at": None, "last_run_state": None, "after": None, "finalizer_of": None,
    }
    row.update(values)
    return row


def _run(name: str, run_id: str, state: str, *, minutes_ago: int = 5, **values: Any) -> dict:
    started = NOW - timedelta(minutes=minutes_ago)
    run: dict[str, Any] = {
        "run_id": run_id, "name": name, "database_name": "lake", "schema_name": "etl",
        "state": state, "trigger": "schedule", "run_as_user": "alice", "run_as_role": "analyst",
        "scheduled_at": started, "started_at": started,
        "finished_at": started + timedelta(seconds=2) if state != "running" else None,
        "error_code": None, "reason": None,
    }
    run.update(values)
    return run


@pytest.fixture
def gateway(monkeypatch):
    """A gateway listing ``nightly`` -> ``publish`` with finalizer ``notify``,
    and a standalone ``cleanup``; each statement it ran is kept."""
    state: dict[str, Any] = {
        "tasks": [
            _row("nightly", schedule="CRON '0 6 * * *' TIMEZONE 'Asia/Jakarta'"),
            _row("publish", after="lake.etl.nightly"),
            _row("notify", finalizer_of="lake.etl.nightly"),
            _row("cleanup", schedule="EVERY 1 HOUR", state="SUSPENDED"),
        ],
        "runs": [
            _run("nightly", "r2", "failed", minutes_ago=5, error_code="E1", reason="boom"),
            _run("nightly", "r1", "succeeded", minutes_ago=60),
            _run("publish", "r3", "succeeded", minutes_ago=50),
        ],
        "shown": [],
        "statements": [],
    }

    async def show(user, statements):
        state["shown"].append((user["username"], tuple(statements)))
        answers = {"SHOW TASKS IN ACCOUNT": state["tasks"],
                   "SHOW TASK RUNS IN ACCOUNT": state["runs"]}
        return [answers[statement] for statement in statements]

    async def statement(sql, user, *, destructive=False):
        state["statements"].append((sql, destructive))
        if sql.startswith("EXECUTE TASK"):
            return [{"columns": ["task", "run_id"], "rows": [["lake.etl.nightly", "r9"]]}]
        return [{"columns": ["status"], "rows": [["ok"]]}]

    monkeypatch.setattr(gateway_graphs, "_show", show)
    monkeypatch.setattr(orch_router, "_gateway_statement", statement)
    return state


def _client(user: dict[str, Any] | None = None):
    return make_client(FakeRepository(), user or alice())


class TestNames:
    def test_a_name_list_is_split_and_unquoted(self):
        assert split_names('lake.etl.a, lake."my schema".b') == [
            "lake.etl.a", "lake.my schema.b"
        ]
        assert split_names('"a""b".s.t') == ['a"b.s.t']
        assert split_names(None) == [] and split_names("") == []

    def test_a_name_is_quoted_for_sql(self):
        assert quoted('lake.etl.a"b') == '"lake"."etl"."a""b"'


class TestSchedules:
    def test_each_schedule_shape(self):
        assert schedule_of(_task("t", schedule="CRON '0 6 * * *' TIMEZONE 'UTC'")) == (
            "cron", "0 6 * * *", "UTC"
        )
        assert schedule_of(_task("t", schedule="EVERY 5 MINUTES")) == (
            "interval", "5 MINUTES", None
        )
        assert schedule_of(_task("t", condition="STREAM lake.etl.s HAS DATA")) == (
            "stream", "STREAM lake.etl.s HAS DATA", None
        )
        assert schedule_of(_task("t")) == ("manual", None, None)


class TestGrouping:
    def test_followers_and_finalizers_join_their_root(self):
        graphs = group([
            _task("root"),
            _task("child", after=("lake.etl.root",)),
            _task("grandchild", after=("lake.etl.child",)),
            _task("finish", finalizer_of="lake.etl.root"),
            _task("alone"),
        ])
        assert {key: sorted(t.name for t in g.tasks) for key, g in graphs.items()} == {
            "lake.etl.root": ["child", "finish", "grandchild", "root"],
            "lake.etl.alone": ["alone"],
        }

    def test_a_task_after_an_unseen_task_stands_alone(self):
        graphs = group([_task("child", after=("lake.private.root",))])
        assert list(graphs) == ["lake.etl.child"]


class TestList:
    def test_gateway_graphs_are_listed_with_runs_and_schedule(self, gateway):
        response = _client().get(f"{BASE}/graphs")
        assert response.status_code == 200
        graphs = {g["graph_id"]: g for g in response.json()["graphs"]}
        assert set(graphs) == {"lake.etl.nightly", "lake.etl.cleanup"}
        nightly = graphs["lake.etl.nightly"]
        assert (nightly["root_task"], nightly["node_count"], nightly["can_run"]) == (
            "nightly", 3, True
        )
        assert (nightly["schedule_kind"], nightly["schedule_expr"], nightly["timezone"]) == (
            "cron", "0 6 * * *", "Asia/Jakarta"
        )
        assert nightly["last_run"]["id"] == "r2" and nightly["last_run"]["state"] == "failed"
        counts = nightly["run_counts"]
        assert (counts["total"], counts["success"], counts["failed"], counts["runs_day"]) == (
            2, 1, 1, 2
        )
        assert graphs["lake.etl.cleanup"]["lifecycle_state"] == "SUSPENDED"
        assert graphs["lake.etl.cleanup"]["schedule_kind"] == "interval"
        # One caller session, as the caller, for both statements.
        assert gateway["shown"] == [
            ("alice", ("SHOW TASKS IN ACCOUNT", "SHOW TASK RUNS IN ACCOUNT"))
        ]

    def test_another_role_cannot_run_a_graph_it_sees(self, gateway):
        gateway["tasks"] = [_row("nightly", owner_role="engineer")]
        graph = _client().get(f"{BASE}/graphs").json()["graphs"][0]
        assert graph["can_run"] is False

    def test_an_app_task_is_not_listed_twice(self, gateway):
        repo = FakeRepository()
        repo.add_task("nightly", owner="alice", database_name="lake", schema_name="etl")
        graphs = make_client(repo, alice()).get(f"{BASE}/graphs").json()["graphs"]
        assert [g["graph_id"] for g in graphs].count("lake.etl.nightly") == 1
        # cleanup is still the gateway's.
        assert "lake.etl.cleanup" in [g["graph_id"] for g in graphs]

    def test_an_unreachable_gateway_leaves_the_app_graphs(self, monkeypatch):
        monkeypatch.setattr(gateway_graphs, "_show", AsyncMock(side_effect=OSError("down")))
        response = _client().get(f"{BASE}/graphs")
        assert response.status_code == 200 and response.json()["graphs"] == []
        detail = _client().get(f"{BASE}/graphs/lake.etl.nightly")
        assert detail.status_code == 503


class TestDetail:
    def test_nodes_edges_and_sql(self, gateway):
        detail = _client().get(f"{BASE}/graphs/lake.etl.nightly").json()
        assert [n["name"] for n in detail["nodes"]] == ["nightly", "notify", "publish"]
        assert {(e["parent_task"], e["child_task"], e["edge_kind"]) for e in detail["edges"]} == {
            ("nightly", "publish", "after"), ("nightly", "notify", "finalize"),
        }
        assert next(n for n in detail["nodes"] if n["name"] == "notify")["is_finalizer"]
        sql = _client().get(f"{BASE}/graphs/lake.etl.nightly/nodes/lake.etl.publish/sql")
        assert sql.json()["sql"] == "INSERT INTO lake.etl.log SELECT 'publish'"

    def test_an_unknown_graph_is_404(self, gateway):
        assert _client().get(f"{BASE}/graphs/lake.etl.publish").status_code == 404
        assert _client().get(f"{BASE}/graphs/lake.etl.nope/runs").status_code == 404

    def test_runs_of_a_graph_are_its_roots_runs(self, gateway):
        runs = _client().get(f"{BASE}/graphs/lake.etl.nightly/runs").json()
        assert [r["id"] for r in runs["runs"]] == ["r2", "r1"] and runs["count"] == 2
        detail = _client().get(f"{BASE}/runs/r2").json()
        assert detail["run"]["graph_id"] == "lake.etl.nightly"
        assert detail["node_runs"][0]["error_message"] == "E1: boom"
        assert _client().get(f"{BASE}/runs/unknown").status_code == 404


class TestChanges:
    def test_run_now_executes_the_root(self, gateway):
        response = _client().post(f"{BASE}/graphs/lake.etl.nightly/runs")
        assert response.status_code == 202
        assert response.json()["id"] == "r9"
        assert gateway["statements"] == [('EXECUTE TASK "lake"."etl"."nightly"', False)]

    def test_suspend_alters_the_root(self, gateway):
        response = _client().post(
            f"{BASE}/graphs/lake.etl.nightly/lifecycle", json={"state": "SUSPENDED"}
        )
        assert response.status_code == 200
        assert response.json()["lifecycle_state"] == "SUSPENDED"
        assert gateway["statements"] == [('ALTER TASK "lake"."etl"."nightly" SUSPEND', False)]

    def test_delete_drops_followers_before_the_root(self, gateway):
        response = _client().post(f"{BASE}/graphs/lake.etl.nightly/drop")
        assert response.json()["dropped"] == ["notify", "publish", "nightly"]
        assert all(destructive for _, destructive in gateway["statements"])

    def test_a_refusal_names_what_was_already_dropped(self, gateway, monkeypatch):
        from fastapi import HTTPException

        done: list[str] = []

        async def statement(sql, user, *, destructive=False):
            if "nightly" in sql:
                raise HTTPException(409, "Insufficient privileges")
            done.append(sql)

        monkeypatch.setattr(orch_router, "_gateway_statement", statement)
        response = _client().post(f"{BASE}/graphs/lake.etl.nightly/drop")
        assert response.status_code == 409
        assert response.json()["detail"] == (
            "Could not drop nightly: Insufficient privileges Already dropped: notify, publish."
        )
