"""Query history's table filter (Explorer Insights "View all")."""

from __future__ import annotations

import contextlib
from typing import Any

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.modules.monitoring import repository as repo_module
from app.modules.monitoring import router as router_module
from app.modules.monitoring.repository import MonitoringRepository


class _Reader:
    selections: list[Any] = []

    def __init__(self, connection: Any) -> None:
        pass

    async def count(self, selection: Any) -> int:
        self.selections.append(selection)
        return 0

    async def events(self, selection: Any, columns: Any, **kwargs: Any) -> list[dict]:
        return []


@pytest.fixture
def history(monkeypatch):
    _Reader.selections = []

    @contextlib.asynccontextmanager
    async def transaction(actor, read_only=False):
        yield type("Scope", (), {"connection": None})()

    monkeypatch.setattr(repo_module, "metadata_transaction", transaction)
    monkeypatch.setattr(repo_module, "AuditReader", _Reader)
    return _Reader


async def test_the_table_narrows_to_statements_naming_it(history):
    await MonitoringRepository().get_query_history(actor=None, relation=("sales_db", "orders"))
    where, params = history.selections[0].where()
    assert "sql_text ~*" in where and "sales_db" in params


def test_the_route_refuses_a_malformed_table(monkeypatch):
    seen: dict = {}

    async def get_query_history(**kwargs):
        seen.update(kwargs)
        return {"items": [], "total": 0, "limit": 50, "offset": 0}

    monkeypatch.setattr(router_module.monitoring_service, "get_query_history", get_query_history)
    monkeypatch.setattr(router_module, "actor_for", lambda user: None)
    app = FastAPI()
    app.include_router(router_module.router)
    app.dependency_overrides = {
        dep.dependency: (lambda: {"username": "a"})
        for dep in [router_module.require_read] if hasattr(dep, "dependency")
    }
    client = TestClient(app)
    assert client.get("/queries/history?table=sales_db.orders").status_code == 200
    assert seen["relation"] == ("sales_db", "orders")
    assert client.get("/queries/history?table=sales_db").status_code == 422
    assert client.get("/queries/history?table=a.b;drop").status_code == 422
