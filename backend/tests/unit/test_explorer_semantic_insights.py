"""Frame 04q: a Semantic View read from the Explorer, with the caller's metric usage."""

from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta

from fastapi import HTTPException

from app.modules.explorer import semantic_insights
from app.modules.explorer.semantic_insights import most_used

NOW = datetime(2026, 12, 5, 12, 0, tzinfo=UTC)
USER = {
    "username": "analyst",
    "session_id": "s",
    "roles": ["ANALYST"],
    "assigned_roles": ["ANALYST"],
    "active_role": "ANALYST",
    "security_context_version": 1,
}

DEFINITION = {
    "name": "sales_analytics",
    "datasets": [
        {
            "name": "orders",
            "source": "sales_db.orders",
            "primary_key": ["order_id"],
            "fields": [
                {"name": "order_id", "expression": "order_id", "kind": "dimension"},
                {"name": "region", "expression": "region", "kind": "dimension"},
                {"name": "amount", "expression": "amount", "kind": "fact"},
            ],
        }
    ],
    "metrics": [
        {"name": "net_revenue", "expression": "SUM(amount)", "base_dataset": "orders"},
        {"name": "orders", "expression": "COUNT(order_id)", "base_dataset": "orders"},
    ],
}


def test_most_used_counts_known_metrics_in_the_period():
    rows = [
        {"created_at": NOW - timedelta(days=1), "metric_names": ["net_revenue", "orders"]},
        {"created_at": NOW - timedelta(days=2), "metric_names": '["net_revenue"]'},
        {"created_at": NOW - timedelta(days=40), "metric_names": ["orders"]},
        {"created_at": NOW, "metric_names": ["dropped_metric"]},
    ]
    ranked = most_used(rows, NOW - timedelta(days=30), {"net_revenue", "orders"})
    assert [(item.label, item.count) for item in ranked] == [("net_revenue", 2), ("orders", 1)]


def _patch(monkeypatch, described, usage):
    from app.modules.intelligence import metadata_repository, semantic_views

    async def describe(view_id, user):
        if described is None:
            raise HTTPException(status_code=404)
        return described

    class Repo:
        async def semantic_usage_for_models(self, ids):
            assert ids == ["sv1", "sv2"]
            return usage

    @asynccontextmanager
    async def metadata(actor, read_only=False):
        assert read_only
        yield Repo()

    async def listed(user):
        return [
            {"id": "sv1", "database_name": "sales_db"},
            {"id": "sv2", "database_name": "sales_db"},
            {"id": "sv3", "database_name": "finance_db"},
        ]

    monkeypatch.setattr(semantic_views.semantic_view_service, "describe", describe)
    monkeypatch.setattr(semantic_views.semantic_view_service, "list", listed)
    monkeypatch.setattr(metadata_repository, "intelligence_metadata", metadata)


async def test_insights_read_the_active_version_and_own_usage(monkeypatch):
    described = {
        "id": "sv1",
        "name": "sales_analytics",
        "database_name": "sales_db",
        "status": "ACTIVE",
        "owner_name": "ANALYST",
        "active_version": 2,
        "versions": [
            {"version": 1, "definition": {"datasets": []}},
            {"version": 2, "definition": DEFINITION},
        ],
    }
    _patch(
        monkeypatch,
        described,
        [
            {"semantic_model_id": "sv1", "created_at": NOW, "metric_names": ["orders"]},
            {"semantic_model_id": "sv2", "created_at": NOW, "metric_names": ["x"]},
            {"semantic_model_id": "sv2", "created_at": NOW, "metric_names": ["x"]},
        ],
    )
    result = await semantic_insights.semantic_view_insights(USER, "sales_db", "sv1", now=NOW)
    assert result is not None
    assert (result.owner, result.version, result.table_count, result.scope) == (
        "ANALYST",
        2,
        1,
        "own",
    )
    assert [m.name for m in result.metrics] == ["net_revenue", "orders"]
    assert [d.name for d in result.dimensions] == ["order_id", "region"]
    assert "net_revenue" in result.yaml and result.yaml.startswith("name: sales_analytics")
    assert [(i.label, i.count) for i in result.most_used_metrics] == [("orders", 1)]
    assert result.asked_through == []
    assert result.popularity == 2


async def test_a_view_the_caller_cannot_describe_or_of_another_database_is_not_found(monkeypatch):
    _patch(monkeypatch, None, [])
    assert await semantic_insights.semantic_view_insights({}, "sales_db", "sv1") is None
    _patch(monkeypatch, {"database_name": "finance_db", "versions": []}, [])
    assert await semantic_insights.semantic_view_insights({}, "sales_db", "sv1") is None


async def test_asked_through_groups_channels_and_names_only_what_the_caller_opens(monkeypatch):
    rows = [
        *[{"created_at": NOW, "asked_via": "chat", "asked_via_id": "agent-1"}] * 3,
        *[{"created_at": NOW, "asked_via": "dashboard", "asked_via_id": "d-1"}] * 2,
        {"created_at": NOW, "asked_via": "chat", "asked_via_id": "hidden-agent"},
        {"created_at": NOW, "asked_via": "astro", "asked_via_id": None},
        {"created_at": NOW, "asked_via": "sql", "asked_via_id": None},
        {"created_at": NOW, "asked_via": None},  # before 0087: not recorded
        {"created_at": NOW - timedelta(days=40), "asked_via": "astro"},
    ]
    seen: dict[str, set[str]] = {}

    async def agents(user, ids):
        seen["agents"] = ids
        return {"agent-1": "Revenue Analyst"}

    async def boards(user, ids):
        seen["boards"] = ids
        return {"d-1": "Regional sales"}

    monkeypatch.setattr(semantic_insights, "_agent_names", agents)
    monkeypatch.setattr(semantic_insights, "_dashboard_names", boards)
    ranked = await semantic_insights.asked_through(USER, rows, NOW - timedelta(days=30))
    assert [(i.label, i.count, i.channel) for i in ranked] == [
        ("Revenue Analyst", 3, "chat"),
        ("Regional sales", 2, "dashboard"),
        ("Another agent", 1, "chat"),
        ("Astro", 1, "astro"),
        ("SQL (SEMANTIC_VIEW)", 1, "sql"),
    ]
    assert seen == {"agents": {"agent-1", "hidden-agent"}, "boards": {"d-1"}}


def test_semantic_usage_records_where_the_question_came_from():
    from types import SimpleNamespace

    from app.modules.agents.dataviz_assistant import DATAVIZ_ASSISTANT_ID
    from app.modules.agents.tools.semantic_query import asked_through

    board = {"native_dashboard": {"dashboard_id": "0f0e", "revision": 1}}
    assert asked_through(SimpleNamespace(dataviz=board, agent_id=DATAVIZ_ASSISTANT_ID)) == {
        "asked_via": "dashboard", "asked_via_id": "0f0e"}
    assert asked_through(SimpleNamespace(dataviz=None, agent_id="agent-1")) == {
        "asked_via": "chat", "asked_via_id": "agent-1"}
    assert asked_through(SimpleNamespace(agent_id=None, readable_views=lambda c: [])) == {
        "asked_via": "astro", "asked_via_id": None}
    assert asked_through(SimpleNamespace(agent_id=DATAVIZ_ASSISTANT_ID, dataviz=None)) == {
        "asked_via": None, "asked_via_id": None}
    assert asked_through(None) == {"asked_via": None, "asked_via_id": None}
