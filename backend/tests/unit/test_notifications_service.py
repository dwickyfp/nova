"""The bell's feed: wording of each item and what counts as read."""

from __future__ import annotations

import json
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta

import pytest

from app.modules.notifications import service
from app.modules.notifications.schemas import MarkRead

NOW = datetime(2026, 11, 30, 1, 12, tzinfo=UTC)
USER = {"username": "dwicky", "roles": ["ANALYST", "FINANCE"], "active_role": "ANALYST"}


def test_a_failed_run_names_the_task_that_failed_and_its_role():
    item = service._task_item(
        {
            "id": "r1",
            "graph_id": "g1",
            "graph_name": "daily_revenue_rollup",
            "failed_task": "extract_orders",
            "execution_role": "FINANCE",
            "at": NOW,
        }
    )
    assert (item.id, item.title, item.source, item.detail, item.target_id) == (
        "task:r1",
        "daily_revenue_rollup failed at extract_orders",
        "Task",
        "runs as FINANCE",
        "g1",
    )
    alone = service._task_item(
        {
            "id": "r2",
            "graph_id": "g2",
            "graph_name": "solo",
            "failed_task": "solo",
            "execution_role": None,
            "at": NOW,
        }
    )
    assert (alone.title, alone.detail) == ("solo failed", None)


def test_a_share_reads_as_a_sentence_with_the_access_given():
    item = service._share_item(
        {
            "id": 7,
            "namespace": "~ws/w1",
            "event_type": "shared",
            "actor": "priya",
            "detail": json.dumps({"permission": "edit"}),
            "at": NOW,
            "workspace": "Sales analytics",
        }
    )
    assert (item.title, item.detail, item.target_id) == (
        "priya shared Sales analytics with you. You can edit.",
        None,
        "w1",
    )
    changed = service._share_item(
        {
            "id": 8,
            "namespace": "~ws/w1",
            "event_type": "access",
            "actor": "priya",
            "detail": {"permission": "view"},
            "at": NOW,
            "workspace": None,
        }
    )
    assert changed.title == "priya changed your access to a workspace. You can view."


@pytest.mark.parametrize("stored", [None, "", "not json", '{"through": "yesterday"}', "[]"])
def test_an_unreadable_read_state_counts_nothing_read(stored):
    assert service._read_state(stored) == (None, set())


def test_the_roles_include_the_active_role_once():
    assert service._roles(USER) == ["ANALYST", "FINANCE"]
    assert service._roles({"roles": [], "active_role": "PUBLIC"}) == ["PUBLIC"]


class _Rows:
    def __init__(self, rows):
        self.rows = rows

    async def fetchall(self):
        return self.rows


class _Connection:
    def __init__(self, tasks, shares, agents=(), **others):
        self.rows = {service._TASKS: tasks, service._SHARES: shares, service._AGENTS: list(agents)}
        self.rows.update({getattr(service, name): rows for name, rows in others.items()})
        self.params: dict[str, tuple] = {}

    async def execute(self, sql, params):
        self.params[sql] = params
        return _Rows(self.rows.get(sql, []))


@pytest.fixture
def stored(monkeypatch):
    state: dict[str, str | None] = {"value": None}
    tasks = [
        {
            "id": "r1",
            "graph_id": "g1",
            "graph_name": "rollup",
            "failed_task": "extract",
            "execution_role": "FINANCE",
            "at": NOW,
        }
    ]
    shares = [
        {
            "id": 3,
            "namespace": "~ws/w1",
            "event_type": "shared",
            "actor": "priya",
            "detail": {"permission": "edit"},
            "at": NOW - timedelta(minutes=30),
            "workspace": "Sales",
        }
    ]

    @asynccontextmanager
    async def transaction(actor, read_only=False):
        class Scope:
            connection = _Connection(tasks, shares)

        yield Scope()

    async def read_value(actor, owner, key):
        assert key == service.READ_KEY
        return state["value"]

    async def write_values(actor, owner, values):
        state["value"] = values[service.READ_KEY]
        return {}

    monkeypatch.setattr(service, "metadata_transaction", transaction)
    monkeypatch.setattr(service, "read_value", read_value)
    monkeypatch.setattr(service, "write_values", write_values)
    return state


async def test_the_feed_is_newest_first_and_marks_read_one_by_one_or_all(stored):
    feed = await service.feed(USER)
    assert [item.id for item in feed.items] == ["task:r1", "share:3"]
    assert feed.unread == 2
    feed = await service.mark_read(USER, MarkRead(ids=["share:3"]))
    assert [(item.id, item.read) for item in feed.items] == [("task:r1", False), ("share:3", True)]
    assert feed.unread == 1
    feed = await service.mark_read(USER, MarkRead(all=True))
    assert feed.unread == 0
    assert json.loads(stored["value"])["ids"] == []


def test_a_transferred_agent_reads_as_a_share_you_now_own():
    at = NOW - timedelta(hours=2)
    item = service._agent_item({"agent_id": "a1", "name": "Revenue Analyst",
                                "transferred_from": "sara", "at": at})
    assert item.kind == "share" and item.source == "Agent" and item.target_id == "a1"
    assert item.title == "sara gave you the agent Revenue Analyst. You own it now."
    assert item.id == f"agent:a1:{at.isoformat()}"


def test_an_owned_alert_reads_as_health_and_marks_only_critical():
    row = {"id": "n1", "title": "Refund rate rose in Surabaya", "severity": "critical", "at": NOW}
    item = service._alert_item(row)
    assert (item.id, item.kind, item.source, item.detail, item.target_id) == (
        "health:n1", "health", "Monitor alerts", "critical", "n1")
    assert service._alert_item({**row, "severity": "warning"}).detail is None


def test_a_role_change_names_who_made_it_and_what_to_do():
    granted = service._access_item({"record_id": "e1", "at": NOW, "action": "GRANT_ROLE",
                                    "actor": "sara", "role": "FINANCE"})
    assert (granted.kind, granted.title, granted.source, granted.detail) == (
        "access", "sara granted you FINANCE", "Access", "switch to it from the role menu")
    revoked = service._access_item({"record_id": "e2", "at": NOW, "action": "REVOKE_ROLE",
                                    "actor": "sara", "role": "SALES"})
    assert (revoked.title, revoked.detail) == ("sara removed SALES from you", None)


def test_a_studio_run_says_who_finished_what_or_why_not():
    row = {"run_id": "r9", "agent_id": "a1", "thread_id": "t1", "status": "completed",
           "at": NOW, "agent": None, "thread": "the churn driver analysis"}
    done = service._run_item(row)
    assert (done.kind, done.title, done.source, done.detail, done.target_id) == (
        "astro", "Astro finished the churn driver analysis", "Studio", None, "t1")
    stopped = service._run_item({**row, "status": "interrupted", "agent": "Revenue Analyst",
                                 "thread": None})
    assert (stopped.title, stopped.detail) == (
        "Revenue Analyst could not finish your question", "stopped")


def test_a_mention_names_the_author_and_the_dashboard():
    row = {"comment_id": "c1", "resource_id": "d1", "author": "carol", "at": NOW,
           "dashboard": None}
    item = service._mention_item(row)
    assert (item.kind, item.title, item.source, item.target_id) == (
        "mention", "carol mentioned you on a dashboard", "Dashboard", "d1")


def test_the_mention_pattern_escapes_the_name():
    assert service.mention_pattern("a.b-c") == (
        "(^|[^[:alnum:]_.@-])@a\\.b\\-c($|[^[:alnum:]_.@-]|\\.($|[^[:alnum:]_.@-]))")


async def test_the_feed_merges_every_source_for_the_caller_only(monkeypatch):
    connection = _Connection(
        [], [],
        _ALERTS=[{"id": "n1", "title": "Disk alert", "severity": "critical",
                  "at": NOW - timedelta(minutes=5)}],
        _ACCESS=[{"record_id": "e1", "at": NOW - timedelta(hours=3), "action": "GRANT_ROLE",
                  "actor": "sara", "role": "FINANCE"}],
        _RUNS=[{"run_id": "r1", "agent_id": "a", "thread_id": "t", "status": "failed",
                "at": NOW - timedelta(hours=1), "agent": None, "thread": "Churn"}],
        _MENTIONS=[{"comment_id": "c1", "resource_id": "d1", "author": "carol",
                    "at": NOW - timedelta(minutes=1), "dashboard": "Weekly sales"}],
        _AUTOPILOT=[{"id": "h1", "opportunity_id": "cand-1", "kind": "APPLICATION_SQL",
                     "targets": ["sales.orders"], "sender": "admin",
                     "at": NOW - timedelta(minutes=2)}],
    )

    @asynccontextmanager
    async def transaction(actor, read_only=False):
        assert read_only

        class Scope:
            pass

        Scope.connection = connection
        yield Scope()

    async def read_value(actor, owner, key):
        return None

    monkeypatch.setattr(service, "metadata_transaction", transaction)
    monkeypatch.setattr(service, "read_value", read_value)
    feed = await service.feed(USER)
    assert [item.kind for item in feed.items] == [
        "mention", "autopilot", "health", "astro", "access"]
    assert feed.unread == 5
    sent = feed.items[1]
    assert (sent.id, sent.title, sent.source, sent.detail, sent.target_id) == (
        "autopilot:h1",
        "admin sent you a suggestion: Change the query that reads sales.orders",
        "Autopilot",
        "it changes a query you run",
        "cand-1",
    )
    assert connection.params[service._AUTOPILOT] == ("dwicky", "dwicky", service.LIMIT)
    assert connection.params[service._ALERTS] == ("dwicky", service.LIMIT)
    assert connection.params[service._ACCESS] == ("dwicky", "dwicky", service.LIMIT)
    assert connection.params[service._RUNS] == ("dwicky", ["ANALYST", "FINANCE"], service.LIMIT)
    assert connection.params[service._MENTIONS] == (
        "dwicky", service.mention_pattern("dwicky"), service.LIMIT)


async def test_firing_operational_rules_reach_only_the_active_ops_role(monkeypatch, stored):
    from unittest.mock import AsyncMock

    from app.modules.monitoring import operational_rules

    query = AsyncMock(return_value=[{
        "rule_id": "disk", "revision": 2, "state": {"firing_since": NOW},
        "definition": {"name": "Backend disk usage", "severity": "warning"},
    }])
    monkeypatch.setattr(operational_rules, "list_rules", query)
    roles = ["OPS_ADMIN", "ANALYST"]
    for active in roles:
        result = await service.feed({**USER, "roles": roles, "active_role": active})
        matches = [item for item in result.items if item.source == "Operational alerts"]
        if active == "OPS_ADMIN":
            assert len(matches) == 1 and matches[0].title == "Backend disk usage"
            assert matches[0].at == NOW and matches[0].target_id == "disk"
        else:
            assert not matches
    query.assert_awaited_once()
