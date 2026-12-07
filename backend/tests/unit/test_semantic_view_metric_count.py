"""Semantic view lists carry the metric count for Home pin captions (frame 01)."""

from __future__ import annotations

from unittest.mock import AsyncMock

from app.modules.intelligence import semantic_views as module

DEFINITION = {
    "datasets": [{"name": "orders", "source": "sales_db.orders",
                  "fields": [{"name": "amount", "expression": "amount"}]}],
    "metrics": [
        {"name": "revenue", "expression": "SUM(orders.amount)", "base_dataset": "orders"},
        {"name": "order_count", "expression": "COUNT(*)", "base_dataset": "orders"},
    ],
}


async def test_a_visible_view_reports_how_many_metrics_it_defines(monkeypatch):
    service = module.SemanticViewService()
    view = {"id": "v1", "status": "ACTIVE", "visibility": "SHARED", "owner_name": "sara",
            "active_version": 1}
    monkeypatch.setattr(service, "_get", AsyncMock(return_value=view))
    monkeypatch.setattr(service, "_version", AsyncMock(return_value={"definition": DEFINITION}))
    monkeypatch.setattr(service, "_source_access", AsyncMock(return_value=True))
    monkeypatch.setattr(service, "_entity_access", AsyncMock(return_value=True))
    visible = await service._visible("v1", {"username": "dwicky"})
    assert visible["metric_count"] == 2
    assert "metric_count" not in view
