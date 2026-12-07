"""Scheduled Feature View runs on the LakeSpace gateway (W5 R7).

A scheduled build, the daily empty-source check and the verification of a
stalled run sign in as the task worker acting for the view's owner under the
role the view records, with ``feature_view:<view uuid>``. They never use the
administrative connection, and a view that records no owner role is refused
rather than built under the owner's default role.
"""

from __future__ import annotations

from contextlib import asynccontextmanager
from datetime import timedelta
from types import SimpleNamespace

import pytest

from app.core.config import settings
from app.core.exceptions import StarRocksError
from app.modules.intelligence import feature_runs as runs_module
from app.modules.intelligence import feature_store as store_module
from app.modules.intelligence import gateway_store
from app.modules.intelligence.feature_runs import feature_runs
from app.modules.intelligence.feature_store import FeatureRunRefused, feature_store
from app.sql_frontend.engine.assertion import TASK_WORKER_IMPERSONATION
from tests.unit.single_engine import starrocks_path
from tests.unit.test_feature_runs import NOW, VIEW, FakeRepo
from tests.unit.test_intelligence_gateway_stores import _Engine, _Session

WORK = f"feature_view:{VIEW['id']}"


@pytest.fixture
def gateway(monkeypatch):
    engine = _Engine(_Session())
    monkeypatch.setattr("app.sql_frontend.engine.current_engine", lambda: engine)
    monkeypatch.setattr(settings, "LAKESPACE_ENGINE_DATABASE", "lake")
    monkeypatch.setattr(settings, "WORKER_IMPERSONATION_USER", "svc_task_worker")
    monkeypatch.setattr(settings, "WORKER_IMPERSONATION_PASSWORD", "")
    monkeypatch.setattr(settings, "WORKER_IMPERSONATION_ROLE", "task_worker")
    monkeypatch.setattr(settings, "LAKESPACE_TIMEZONE", "UTC")

    def admin():
        raise AssertionError("a scheduled run on the gateway used the administrative connection")

    monkeypatch.setattr(runs_module, "_admin", admin)
    monkeypatch.setattr(store_module, "_admin", admin)
    return engine


def _metadata(monkeypatch, repo):
    @asynccontextmanager
    async def metadata(actor, read_only=False):
        yield repo

    monkeypatch.setattr(runs_module, "intelligence_metadata", metadata)
    monkeypatch.setattr(store_module, "intelligence_metadata", metadata)


def _acting(engine):
    """Who each service sign-in acted as: (principal, purpose, role, owner, role, work)."""
    return [
        (principal, purpose, role, acting.owner, acting.role, acting.work)
        for principal, _password, purpose, role, acting in engine.services
    ]


@starrocks_path
async def test_a_scheduled_build_runs_as_the_owner_for_the_view(gateway, monkeypatch):
    gateway.session.answers = {"SELECT COUNT(*)": [[12, 12, 10]]}
    relation = feature_store._physical(VIEW["id"], 5)

    counts = await feature_store._materialize_on_gateway(
        relation, ["store_id", "visit_date", "visits_7d", "visits_30d"],
        ["visits_7d", "visits_30d"], VIEW["source_relation"], {}, scheduled=VIEW,
    )

    assert counts == [12, 12, 10]
    assert gateway.callers == []
    assert _acting(gateway) == [
        ("svc_task_worker", TASK_WORKER_IMPERSONATION, "task_worker", "dwicky", "ANALYST", WORK)
    ]
    # Every statement runs under the role the view records, on its own table.
    assert {role for _sql, role in gateway.session.statements} == {"ANALYST"}
    assert gateway.session.statements[2][0].startswith(f"CREATE TABLE {relation} AS SELECT")


@starrocks_path
@pytest.mark.parametrize(
    ("view", "worker", "reason"),
    [
        ({**VIEW, "owner_role": None}, "svc_task_worker",
         "The Feature View records no owner role for scheduled runs."),
        (VIEW, "", "No task worker account is configured for scheduled runs."),
    ],
)
async def test_a_scheduled_build_that_cannot_act_as_the_owner_fails_with_the_reason(
    gateway, monkeypatch, view, worker, reason
):
    monkeypatch.setattr(settings, "WORKER_IMPERSONATION_USER", worker)
    monkeypatch.setattr(gateway_store, "on_gateway", lambda: True, raising=False)
    repo = FakeRepo([view], {})
    _metadata(monkeypatch, repo)
    definition = {key: view[key] for key in (
        "entity_keys", "event_timestamp", "feature_columns", "source_relation")}

    with pytest.raises(FeatureRunRefused, match=reason):
        await feature_store._materialize(
            view["name"], view["id"], 5, definition, {},
            actor=SimpleNamespace(), activate=True, scheduled=view,
        )

    assert repo.finished == [(view["name"], 5, {"row_count": None, "error": reason})]
    assert gateway.services == [] and gateway.callers == []
    assert gateway.session.statements == []


async def test_tick_hands_the_view_to_its_scheduled_build(monkeypatch):
    view = {**VIEW, "schedule": {"every_minutes": 15}}
    repo = FakeRepo(
        [view],
        {view["name"]: [{"version": 4, "status": "READY",
                         "created_at": NOW - timedelta(minutes=20)}]},
    )
    _metadata(monkeypatch, repo)
    seen = {}

    async def materialize(*args, **kwargs):
        seen.update(kwargs)
        return {}

    monkeypatch.setattr(feature_store, "_materialize", materialize)

    assert await feature_runs.tick(NOW) == [view["name"]]
    assert seen["scheduled"] is view


@starrocks_path
async def test_the_daily_empty_day_check_reads_the_source_as_the_owner(gateway, monkeypatch):
    monkeypatch.setattr(gateway_store, "on_gateway", lambda: True, raising=False)
    gateway.session.answers = {"SELECT COUNT(*)": [[0]]}
    view = {**VIEW, "schedule": {"daily_at": "03:00"}}

    refused = await feature_runs._empty_day(view, NOW)

    assert refused == "The source table ops_db.store_visits had no rows for Nov 29."
    assert _acting(gateway)[0][3:] == ("dwicky", "ANALYST", WORK)
    assert gateway.session.statements == [(
        'SELECT COUNT(*) FROM "ops_db"."store_visits" '
        """WHERE "visit_date">=CAST('2026-11-29' AS TIMESTAMP) """
        """AND "visit_date"<CAST('2026-11-30' AS TIMESTAMP)""",
        "ANALYST",
    )]


@starrocks_path
async def test_a_stalled_run_is_finished_from_what_the_owner_reads(gateway, monkeypatch):
    monkeypatch.setattr(gateway_store, "on_gateway", lambda: True, raising=False)
    gateway.session.answers = {"SELECT COUNT(*)": [[120, 120, 108]]}
    repo = FakeRepo([VIEW], {})
    _metadata(monkeypatch, repo)

    await feature_runs._verify(VIEW, {"version": 5}, SimpleNamespace())

    assert repo.finished[0][:2] == ("store_traffic_v2", 5)
    assert repo.finished[0][2]["row_count"] == 120
    assert repo.finished[0][2]["error"] is None
    assert not any(
        sql.startswith(("CREATE", "DROP")) for sql, _role in gateway.session.statements
    )
    assert _acting(gateway)[0][3:] == ("dwicky", "ANALYST", WORK)


@starrocks_path
async def test_a_stalled_run_without_its_table_is_finished_as_stopped(gateway, monkeypatch):
    monkeypatch.setattr(gateway_store, "on_gateway", lambda: True, raising=False)
    repo = FakeRepo([VIEW], {})
    _metadata(monkeypatch, repo)
    relation = feature_store._physical(VIEW["id"], 5)

    async def execute(sql, *, role, max_rows=None):
        gateway.session.statements.append((sql, role))
        if sql.startswith("SELECT"):
            raise StarRocksError(
                "SQL error: table does not exist (LAKESPACE_OBJECT_NOT_FOUND, SQLSTATE 42P01)"
            )
        return SimpleNamespace(error=None, columns=[], rows=[])

    monkeypatch.setattr(gateway.session, "execute", execute)

    await feature_runs._verify(VIEW, {"version": 5}, SimpleNamespace())

    assert repo.finished == [("store_traffic_v2", 5, {
        "row_count": None, "error": "The run stopped before it finished.", "column_stats": None,
    })]
    assert gateway.session.statements[-1] == (f"DROP TABLE IF EXISTS {relation}", "ANALYST")


@starrocks_path
async def test_a_stalled_run_stays_building_when_the_engine_cannot_answer(gateway, monkeypatch):
    monkeypatch.setattr(gateway_store, "on_gateway", lambda: True, raising=False)
    repo = FakeRepo([VIEW], {})
    _metadata(monkeypatch, repo)

    async def execute(sql, *, role, max_rows=None):
        raise StarRocksError("SQL error: the gateway is busy (LAKESPACE_UNAVAILABLE)")

    monkeypatch.setattr(gateway.session, "execute", execute)

    await feature_runs._verify(VIEW, {"version": 5}, SimpleNamespace())

    assert repo.finished == []
