"""Feature Store schedules, scheduled runs and the run read models (frames 19-19c)."""

from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException
from pydantic import ValidationError

from app.modules.intelligence import feature_runs as runs_module
from app.modules.intelligence import feature_store as store_module
from app.modules.intelligence.feature_runs import feature_runs, next_run, schedule_text
from app.modules.intelligence.feature_store import FeatureRunRefused, FeatureSchedule, feature_store
from tests.unit.single_engine import starrocks_path

NOW = datetime(2026, 11, 30, 3, 0, tzinfo=UTC)
VIEW = {
    "id": "0f9c6c55-6d8b-4e3f-a3c5-5a2b7c9d1e00",
    "name": "store_traffic_v2",
    "entity_id": "e-store",
    "source_relation": "ops_db.store_visits",
    "entity_keys": ["store_id"],
    "event_timestamp": "visit_date",
    "feature_columns": ["visits_7d", "visits_30d"],
    "freshness_seconds": 86400,
    "ttl_seconds": 604800,
    "owner_name": "dwicky",
    "owner_role": "ANALYST",
    "status": "ACTIVE",
    "active_version": 4,
    "metadata_revision": 7,
}


def test_schedule_text_reads_like_the_frame():
    assert schedule_text(None) == "Manual"
    assert schedule_text({"every_minutes": 15}) == "Every 15 min"
    assert schedule_text({"every_minutes": 60}) == "Hourly"
    assert schedule_text({"every_minutes": 360}) == "Every 6 h"
    assert schedule_text({"daily_at": "02:00"}) == "Daily 02:00"


def test_schedule_takes_one_supported_kind():
    assert FeatureSchedule(every_minutes=15).stored() == {"every_minutes": 15}
    assert FeatureSchedule(daily_at="06:00").stored() == {"daily_at": "06:00"}
    for bad in (
        {"every_minutes": 7},
        {"daily_at": "25:00"},
        {},
        {"every_minutes": 15, "daily_at": "02:00"},
    ):
        with pytest.raises(ValidationError):
            FeatureSchedule(**bad)


def test_next_run_for_intervals():
    assert next_run(None, NOW, NOW) is None
    assert next_run({"every_minutes": 15}, None, NOW) == NOW
    assert next_run({"every_minutes": 15}, NOW - timedelta(minutes=5), NOW) == NOW + timedelta(
        minutes=10
    )
    assert next_run({"every_minutes": 15}, NOW - timedelta(hours=2), NOW) == NOW


def test_next_run_daily_in_the_display_timezone(monkeypatch):
    monkeypatch.setattr(runs_module.settings, "LAKESPACE_TIMEZONE", "UTC")
    daily = {"daily_at": "02:00"}
    # Already ran today at 02:00: tomorrow.
    assert next_run(daily, NOW.replace(hour=2), NOW) == datetime(2026, 12, 1, 2, 0, tzinfo=UTC)
    # Last run yesterday and today's slot passed: due now.
    assert next_run(daily, NOW - timedelta(days=1), NOW) == NOW
    # Slot later today.
    assert next_run({"daily_at": "06:00"}, NOW - timedelta(days=1), NOW) == NOW.replace(hour=6)


class FakeRepo:
    def __init__(self, views, versions):
        self.views = views
        self.versions = versions
        self.added = []
        self.finished = []

    async def list_feature_views(self):
        return self.views

    async def feature_view_versions(self, name):
        return self.versions.get(name, [])

    async def add_feature_view_version(
        self, name, relation, definition, *, expected_latest, trigger
    ):
        self.added.append((name, expected_latest + 1, trigger))
        return {"version": expected_latest + 1}

    async def finish_feature_view_version(self, name, version, **outcome):
        self.finished.append((name, version, outcome))
        return True


def _install(monkeypatch, repo):
    actors = []

    @asynccontextmanager
    async def metadata(actor, read_only=False):
        actors.append(actor)
        yield repo

    monkeypatch.setattr(runs_module, "intelligence_metadata", metadata)
    return actors


async def test_tick_runs_due_schedule_as_the_scheduler(monkeypatch):
    view = {**VIEW, "schedule": {"every_minutes": 15}}
    repo = FakeRepo(
        [view],
        {
            view["name"]: [
                {"version": 4, "status": "READY", "created_at": NOW - timedelta(minutes=20)}
            ]
        },
    )
    actors = _install(monkeypatch, repo)
    materialize = AsyncMock(return_value={})
    monkeypatch.setattr(feature_store, "_materialize", materialize)

    assert await feature_runs.tick(NOW) == ["store_traffic_v2"]

    assert repo.added == [("store_traffic_v2", 5, "schedule")]
    assert {actor.principal for actor in actors} == {"lakespace-service:feature-scheduler"}
    kwargs = materialize.await_args.kwargs
    assert kwargs["activate"] is True and kwargs["refuse_empty"] is None
    assert kwargs["actor"].principal_type == "SERVICE"


async def test_tick_skips_runs_not_due_and_manual_views(monkeypatch):
    due_later = {**VIEW, "name": "a", "schedule": {"every_minutes": 60}}
    manual = {**VIEW, "name": "b", "schedule": None}
    repo = FakeRepo(
        [due_later, manual],
        {"a": [{"version": 1, "status": "READY", "created_at": NOW - timedelta(minutes=10)}]},
    )
    _install(monkeypatch, repo)
    materialize = AsyncMock()
    monkeypatch.setattr(feature_store, "_materialize", materialize)

    assert await feature_runs.tick(NOW) == []
    materialize.assert_not_awaited()


@starrocks_path
async def test_daily_run_refuses_a_day_without_rows(monkeypatch):
    monkeypatch.setattr(runs_module.settings, "LAKESPACE_TIMEZONE", "UTC")
    view = {**VIEW, "schedule": {"daily_at": "03:00"}}
    repo = FakeRepo(
        [view],
        {view["name"]: [{"version": 4, "status": "READY", "created_at": NOW - timedelta(days=1)}]},
    )
    _install(monkeypatch, repo)
    admin = SimpleNamespace(execute=AsyncMock(return_value={"rows": [[0]]}))
    monkeypatch.setattr(runs_module, "_admin", lambda: admin)
    materialize = AsyncMock(side_effect=FeatureRunRefused("refused"))
    monkeypatch.setattr(feature_store, "_materialize", materialize)

    await feature_runs.tick(NOW)

    assert materialize.await_args.kwargs["refuse_empty"] == (
        "The source table ops_db.store_visits had no rows for Nov 29."
    )


@starrocks_path
async def test_stalled_run_is_verified_not_rebuilt(monkeypatch):
    view = {**VIEW, "schedule": {"every_minutes": 15}}
    repo = FakeRepo(
        [view],
        {
            view["name"]: [
                {"version": 5, "status": "BUILDING", "created_at": NOW - timedelta(hours=3)}
            ]
        },
    )
    _install(monkeypatch, repo)
    admin = SimpleNamespace(
        execute=AsyncMock(
            side_effect=[
                {"rows": [[1]]},  # the table exists
                {"rows": [[120, 120, 108]]},  # rows and non-null counts
            ]
        )
    )
    monkeypatch.setattr(runs_module, "_admin", lambda: admin)
    monkeypatch.setattr(feature_store, "_starrocks_types", AsyncMock(return_value={}))
    monkeypatch.setattr(runs_module, "_column_stats", lambda *_: {"visits_7d": {}})
    materialize = AsyncMock()
    monkeypatch.setattr(feature_store, "_materialize", materialize)

    assert await feature_runs.tick(NOW) == []

    materialize.assert_not_awaited()
    assert repo.added == []
    assert repo.finished == [
        (
            "store_traffic_v2",
            5,
            {
                "row_count": 120,
                "error": None,
                "column_stats": {"visits_7d": {}},
            },
        )
    ]
    statements = [call.args[0] for call in admin.execute.await_args_list]
    assert not any("CREATE" in sql or "DROP" in sql for sql in statements)


@starrocks_path
async def test_stalled_run_without_a_table_fails_with_a_reason(monkeypatch):
    view = {**VIEW, "schedule": {"every_minutes": 15}}
    repo = FakeRepo(
        [view],
        {
            view["name"]: [
                {"version": 5, "status": "BUILDING", "created_at": NOW - timedelta(hours=3)}
            ]
        },
    )
    _install(monkeypatch, repo)
    admin = SimpleNamespace(execute=AsyncMock(return_value={"rows": [[0]]}))
    monkeypatch.setattr(runs_module, "_admin", lambda: admin)
    discard = AsyncMock()
    monkeypatch.setattr(feature_store, "_discard", discard)

    await feature_runs.tick(NOW)

    assert repo.finished[0][2]["row_count"] is None
    assert repo.finished[0][2]["error"] == "The run stopped before it finished."
    discard.assert_awaited_once()


async def test_refresh_refused_returns_conflict_with_the_reason(monkeypatch):
    monkeypatch.setattr(feature_store, "_authorized_view", AsyncMock(return_value=VIEW))
    monkeypatch.setattr(store_module, "can_manage", lambda owner, user: True)

    class Repo:
        async def get_feature_view(self, name):
            return VIEW

        async def latest_feature_view_version(self, name):
            return 4

        async def add_feature_view_version(self, *args, **kwargs):
            return {}

    @asynccontextmanager
    async def metadata(actor, read_only=False):
        yield Repo()

    monkeypatch.setattr(store_module, "intelligence_metadata", metadata)
    monkeypatch.setattr(store_module, "user_actor", lambda user: None)
    monkeypatch.setattr(
        feature_store,
        "_materialize",
        AsyncMock(side_effect=FeatureRunRefused("The source table x had no rows.")),
    )
    monkeypatch.setattr(store_module, "_audit", AsyncMock())

    with pytest.raises(HTTPException) as raised:
        await feature_store.refresh_view("store_traffic_v2", {"username": "dwicky"}, activate=True)
    assert raised.value.status_code == 409
    assert raised.value.detail == "The source table x had no rows."


async def test_materialization_reports_runs_and_the_failed_reason(monkeypatch):
    view = {**VIEW, "schedule": {"daily_at": "03:00"}}
    monkeypatch.setattr(feature_runs, "_visible", AsyncMock(return_value=[view]))
    monkeypatch.setattr(runs_module, "can_manage", lambda owner, user: True)
    now = datetime.now(UTC)

    class Repo:
        async def feature_runs(self):
            return [
                {
                    "view_name": view["name"],
                    "version": 5,
                    "status": "FAILED",
                    "row_count": None,
                    "created_at": now - timedelta(minutes=30),
                    "completed_at": now - timedelta(minutes=29),
                    "error": "The source table ops_db.store_visits had no rows for Nov 29.",
                },
                {
                    "view_name": view["name"],
                    "version": 4,
                    "status": "READY",
                    "row_count": 2400,
                    "created_at": now - timedelta(days=3, minutes=1),
                    "completed_at": now - timedelta(days=3),
                    "error": None,
                },
            ]

        async def online_feature_views(self):
            return {}

    @asynccontextmanager
    async def metadata(actor, read_only=False):
        yield Repo()

    monkeypatch.setattr(runs_module, "intelligence_metadata", metadata)
    monkeypatch.setattr(runs_module, "user_actor", lambda user: None)

    page = await feature_runs.materialization({"username": "dwicky"})

    assert page["runs_24h"] == 1 and page["failed_24h"] == 1 and page["rows_24h"] == 0
    row = page["schedules"][0]
    assert row["status"] == "failed" and row["rows"] == 0
    assert 3 * 86400 <= row["serving_age_seconds"] < 3 * 86400 + 60
    assert row["error"].startswith("The source table ops_db.store_visits")
