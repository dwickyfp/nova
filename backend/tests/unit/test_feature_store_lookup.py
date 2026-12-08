"""Feature lookup reads through the caller's governed query path."""
from datetime import datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock

from app.core.database import db
from app.modules.intelligence.entities import entity_registry
from app.modules.intelligence.feature_store import FeatureLookup, feature_store
from app.modules.query.service import query_service
from tests.unit.single_engine import starrocks_path


@starrocks_path
async def test_lookup_queries_the_source_as_the_caller(monkeypatch):
    async def group(_name, _user, _version=None):
        return ({"entity_id": "entity-1"}, {"version": 1}, [{"view_name": "orders", "version": 1}])

    async def entity(_id, _user):
        return SimpleNamespace(key_columns=["customer_id"])

    async def view(_name, user):
        return {"ttl_seconds": 60, "freshness_seconds": 86400}

    async def version(_name, _version, user):
        return {
            "relation_name": "`_LAKESPACE_FEATURES`.`FV_abc_V1`",
            "definition": {
                "source_relation": "sales.orders",
                "feature_columns": ["orders_7d"],
                "event_timestamp": "event_ts",
            },
        }

    execute = AsyncMock(
        return_value=SimpleNamespace(error=None, rows=[[datetime(2026, 1, 1), 7]])
    )
    system = AsyncMock(side_effect=AssertionError("system identity must not read features"))
    monkeypatch.setattr(feature_store, "_authorized_group", group)
    monkeypatch.setattr(entity_registry, "get", entity)
    async def view_and_version(name, number, user):
        return await view(name, user), await version(name, number, user)
    monkeypatch.setattr(feature_store, "_view_and_version", view_and_version)
    monkeypatch.setattr(query_service, "execute", execute)
    monkeypatch.setattr(db, "execute_system", system)
    monkeypatch.setattr("app.modules.intelligence.feature_store._audit", AsyncMock())
    user = {
        "username": "alice",
        "encrypted_password": "sealed",
        "active_role": "analyst",
        "assigned_roles": ["analyst"],
        "session_id": "s1",
    }
    result = await feature_store.lookup(
        "customer", FeatureLookup(entity_key={"customer_id": 1}), user
    )
    assert result["values"] == {"orders_7d": 7}
    assert result["source"] == "offline"
    call = execute.await_args.kwargs
    assert call["username"] == "alice" and call["role"] == "analyst"
    assert call["database"] == "sales"
    assert "`sales`.`orders`" in call["sql"]


async def test_model_lineage_checks_frozen_views_and_label_columns_as_current_actor(monkeypatch):
    import importlib
    from contextlib import asynccontextmanager

    module = importlib.import_module("app.modules.intelligence.feature_store")
    repo = AsyncMock()
    repo.model_training_link.return_value = {
        "group_name": "customers", "group_version": 7, "lineage": {
            "label_relation": "sales.labels", "label_event_timestamp": "occurred",
            "label_columns": ["churned"], "label_entity_keys": ["customer"],
            "training_event_range": [None, "2026-11-29T15:00:00"],
        },
    }

    @asynccontextmanager
    async def metadata(actor):
        assert actor.principal == "sara" and actor.active_role == "ANALYST"
        yield repo

    user = {"username": "sara", "active_role": "ANALYST", "assigned_roles": ["ANALYST"],
            "tenant": "west",
            "security_context_version": 1, "session_id": "s1"}
    sources = AsyncMock(side_effect=[True, False])
    group = AsyncMock(return_value=({}, {}, [{"view_name": "orders", "version": 3}]))
    monkeypatch.setattr(module, "intelligence_metadata", metadata)
    monkeypatch.setattr(module, "_source_access", sources)
    monkeypatch.setattr(feature_store, "_authorized_group", group)
    assert await feature_store.model_lineage("model", 5, user) == {
        "views": ["orders_v3"], "label_data_through": "2026-11-29",
    }
    assert await feature_store.model_lineage("model", 5, user) is None
    repo.model_training_link.assert_awaited_with("model", 5, "west")
    group.assert_awaited_with("customers", user, 7)
    sources.assert_awaited_with("sales.labels", ["customer", "occurred", "churned"], user)
