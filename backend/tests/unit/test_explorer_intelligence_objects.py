from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest


@pytest.mark.asyncio
async def test_explorer_scopes_intelligence_objects_to_database_and_catalog(monkeypatch):
    import app.modules.explorer.service as module

    monkeypatch.setattr(module, "_visible_streams", AsyncMock(return_value=[]))

    def entity(id, catalog, database):
        return SimpleNamespace(
            id=id,
            name=f"entity_{id}",
            catalog=catalog,
            database=database,
            schema_name="public",
            relation=f"{database}.customers",
            key_columns=["customer_id"],
        )

    monkeypatch.setattr(
        module.entity_registry,
        "list",
        AsyncMock(
            return_value=[
                entity("local", "lake", "sales"),
                entity("other_db", "lake", "finance"),
                entity("external", "remote", "sales"),
            ]
        ),
    )
    monkeypatch.setattr(
        module.semantic_view_service,
        "list",
        AsyncMock(
            return_value=[
                {
                    "id": "sv1",
                    "name": "customer_metrics",
                    "catalog_name": "lake",
                    "database_name": "sales",
                    "schema_name": "public",
                    "status": "ACTIVE",
                    "active_version": 2,
                },
                {
                    "id": "sv2",
                    "name": "finance_metrics",
                    "catalog_name": "lake",
                    "database_name": "finance",
                    "schema_name": "public",
                    "status": "ACTIVE",
                    "active_version": 1,
                },
            ]
        ),
    )
    monkeypatch.setattr(
        module.feature_store,
        "list_views",
        AsyncMock(
            return_value=[
                {
                    "name": "customer_features",
                    "entity_id": "local",
                    "status": "ACTIVE",
                    "active_version": 3,
                },
                {
                    "name": "external_features",
                    "entity_id": "external",
                    "status": "ACTIVE",
                    "active_version": 1,
                },
            ]
        ),
    )

    user = {
        "username": "analyst",
        "encrypted_password": "encrypted",
        "active_role": "analyst",
        "assigned_roles": ["analyst"],
    }
    _allow_all_caller(module, monkeypatch)
    result = await module.ExplorerService().get_database_objects(
        "sales", catalog="lake", user=user
    )

    assert [item.name for item in result.entities] == ["entity_local"]
    assert [item.name for item in result.semantic_views] == ["customer_metrics"]
    assert [item.name for item in result.feature_views] == ["customer_features"]
    assert result.summary["entities"] == 1
    module.entity_registry.list.assert_awaited_once_with(user)
    module.semantic_view_service.list.assert_awaited_once_with(user)
    module.feature_store.list_views.assert_awaited_once_with(user)


class _AllowAllCaller:
    """A LakeSpace catalog whose schemas list no relation or other object."""

    async def catalogs(self):
        return [{"name": "lake", "type": "Internal", "comment": None}]

    async def databases(self, catalog):
        return ["sales", "db"]

    async def relations(self, catalog, database):
        return {}

    async def described(self, kind, catalog, database):
        return {}

    async def functions(self, catalog, database):
        return []

    async def tasks(self, catalog, database):
        return []

    async def show(self, sql):
        return []


def _allow_all_caller(module, monkeypatch):
    import contextlib

    @contextlib.asynccontextmanager
    async def fake(user):
        yield _AllowAllCaller()

    monkeypatch.setattr(module, "caller_metadata", fake)
    monkeypatch.setattr(module.catalog_repo, "list_objects", AsyncMock(return_value=[]))
    monkeypatch.setattr(module.catalog_repo, "list_catalogs", AsyncMock(return_value=[]))
