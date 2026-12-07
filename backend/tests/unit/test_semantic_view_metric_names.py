"""Semantic view lists carry metric names for the Studio @ menu (frame L2)."""

from __future__ import annotations

from unittest.mock import AsyncMock

from app.modules.intelligence import semantic_views as module


def _definition(count: int) -> dict:
    return {
        "datasets": [{"name": "orders", "source": "sales_db.orders",
                      "fields": [{"name": "amount", "expression": "amount"}]}],
        "metrics": [
            {"name": f"metric_{index}", "expression": "SUM(orders.amount)",
             "base_dataset": "orders"}
            for index in range(count)
        ],
    }


def _service(monkeypatch, definition: dict, *, accessible: bool = True):
    service = module.SemanticViewService()
    view = {"id": "v1", "status": "ACTIVE", "visibility": "SHARED", "owner_name": "sara",
            "active_version": 1}
    monkeypatch.setattr(service, "_get", AsyncMock(return_value=view))
    monkeypatch.setattr(service, "_version", AsyncMock(return_value={"definition": definition}))
    monkeypatch.setattr(service, "_source_access", AsyncMock(return_value=accessible))
    monkeypatch.setattr(service, "_entity_access", AsyncMock(return_value=True))
    return service


async def test_a_visible_view_lists_its_metric_names_in_order(monkeypatch):
    visible = await _service(monkeypatch, _definition(2))._visible("v1", {"username": "dwicky"})
    assert visible["metric_names"] == ["metric_0", "metric_1"]


async def test_the_listing_is_bounded(monkeypatch):
    visible = await _service(monkeypatch, _definition(80))._visible("v1", {"username": "dwicky"})
    assert len(visible["metric_names"]) == module.MAX_LISTED_METRICS


async def test_a_view_the_caller_cannot_read_is_not_listed_at_all(monkeypatch):
    import pytest
    from fastapi import HTTPException

    service = _service(monkeypatch, _definition(2), accessible=False)
    with pytest.raises(HTTPException):
        await service._visible("v1", {"username": "dwicky"})
