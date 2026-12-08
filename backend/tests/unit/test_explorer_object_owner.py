"""``GET /explorer/owner``: the owner the object header shows, per object kind.

The engine's ``SHOW`` rows on the caller's own session carry each engine
object's ``owner_role``; the metadata store records entities', feature views'
and Semantic Views' owners. Here the caller session and those stores are
fakes, so the assertions are on which statement is read, which row answers,
and that anything unknown or refused is an empty owner rather than an error.
"""

from __future__ import annotations

import contextlib
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.modules.explorer import ownership
from app.modules.explorer import router as explorer_router
from app.modules.explorer import service as explorer_service_module

USER = {
    "username": "alice",
    "active_role": "analyst",
    "assigned_roles": ["analyst"],
    "session_id": "s-1",
    "encrypted_password": "enc",
}

#: What the fake gateway returns per statement, as the caller's role sees it.
SHOWN: dict[str, list[dict[str, Any]]] = {
    "SHOW DATABASES": [
        {"name": "lake", "owner_role": None},
        {"name": "finance", "owner_role": "finance_admin"},
    ],
    'SHOW SCHEMAS IN DATABASE "lake"': [{"name": "sales", "owner_role": "sales_eng"}],
    'SHOW TABLES IN SCHEMA "lake"."sales"': [
        {"name": "orders", "owner_role": "sales_eng"},
        {"name": "daily_totals", "owner_role": "sales_ops"},
    ],
    'SHOW VIEWS IN SCHEMA "lake"."sales"': [{"name": "orders_v", "owner_role": "analyst"}],
    'SHOW USER FUNCTIONS IN SCHEMA "lake"."sales"': [{"name": "net", "owner_role": "dev"}],
    'SHOW PIPES IN SCHEMA "lake"."sales"': [{"name": "load_orders", "owner_role": "loader"}],
    'SHOW STAGES IN SCHEMA "lake"."sales"': [{"name": "landing", "owner_role": "loader"}],
    'SHOW TASKS IN SCHEMA "lake"."sales"': [{"name": "nightly", "owner_role": "ops"}],
    'SHOW STREAMS IN SCHEMA "lake"."sales"': [{"name": "orders_s", "owner_role": "cdc"}],
}


class FakeCaller:
    def __init__(self, shown: dict[str, list[dict[str, Any]]]) -> None:
        self.shown = shown
        self.statements: list[str] = []

    async def show(self, sql: str) -> list[dict[str, Any]]:
        self.statements.append(sql)
        return self.shown.get(sql, [])


@pytest.fixture
def caller(monkeypatch: pytest.MonkeyPatch) -> FakeCaller:
    fake = FakeCaller(SHOWN)

    @contextlib.asynccontextmanager
    async def caller_metadata(user: dict):
        assert user is USER  # read on the caller's own session, never a service one
        yield fake

    monkeypatch.setattr(ownership, "caller_metadata", caller_metadata)
    monkeypatch.setattr(explorer_service_module, "_is_internal", AsyncMock(return_value=True))
    monkeypatch.setattr(
        ownership.entity_registry,
        "list",
        AsyncMock(
            return_value=[
                SimpleNamespace(
                    id="e1",
                    name="customer",
                    catalog="lake",
                    database="sales",
                    owner_role="crm_owner",
                ),
                SimpleNamespace(
                    id="e2",
                    name="supplier",
                    catalog="lake",
                    database="sales",
                    owner_role=None,
                ),
                SimpleNamespace(
                    id="e3",
                    name="customer",
                    catalog="lake",
                    database="finance",
                    owner_role="other",
                ),
            ]
        ),
    )
    monkeypatch.setattr(
        ownership.feature_store,
        "list_views",
        AsyncMock(
            return_value=[
                {"name": "customer_features", "entity_id": "e1", "owner_role": "ml_eng"},
                {"name": "customer_features", "entity_id": "e3", "owner_role": "other"},
            ]
        ),
    )
    monkeypatch.setattr(
        ownership.semantic_view_service,
        "list",
        AsyncMock(
            return_value=[
                {
                    "id": "sv1",
                    "name": "revenue",
                    "catalog_name": "lake",
                    "database_name": "sales",
                    "owner_name": "bob",
                },
            ]
        ),
    )
    return fake


def client() -> TestClient:
    app = FastAPI()
    app.include_router(explorer_router.router, prefix="/api/v1/explorer")
    app.dependency_overrides[explorer_router.get_current_user] = lambda: USER
    return TestClient(app, raise_server_exceptions=False)


def owner(**params: str) -> dict[str, Any]:
    response = client().get("/api/v1/explorer/owner", params=params)
    assert response.status_code == 200, response.text
    return response.json()


@pytest.mark.parametrize(
    ("kind", "name", "expected", "statement"),
    [
        ("table", "orders", "sales_eng", 'SHOW TABLES IN SCHEMA "lake"."sales"'),
        # A dynamic table is listed with the schema's tables.
        ("table", "daily_totals", "sales_ops", 'SHOW TABLES IN SCHEMA "lake"."sales"'),
        ("view", "orders_v", "analyst", 'SHOW VIEWS IN SCHEMA "lake"."sales"'),
        ("function", "net", "dev", 'SHOW USER FUNCTIONS IN SCHEMA "lake"."sales"'),
        ("pipe", "load_orders", "loader", 'SHOW PIPES IN SCHEMA "lake"."sales"'),
        ("stage", "landing", "loader", 'SHOW STAGES IN SCHEMA "lake"."sales"'),
        ("task", "nightly", "ops", 'SHOW TASKS IN SCHEMA "lake"."sales"'),
        ("stream", "orders_s", "cdc", 'SHOW STREAMS IN SCHEMA "lake"."sales"'),
    ],
)
def test_schema_object_owner_comes_from_the_callers_show_row(
    caller: FakeCaller, kind: str, name: str, expected: str, statement: str
) -> None:
    body = owner(kind=kind, catalog="lake", database="sales", name=name)

    assert body == {"owner": expected, "owner_type": "role"}
    assert caller.statements == [statement]


def test_schema_owner_comes_from_show_schemas(caller: FakeCaller) -> None:
    assert owner(kind="database", catalog="lake", name="sales") == {
        "owner": "sales_eng",
        "owner_type": "role",
    }
    assert caller.statements == ['SHOW SCHEMAS IN DATABASE "lake"']


def test_catalog_owner_is_the_creating_role_show_databases_returns(caller: FakeCaller) -> None:
    assert owner(kind="catalog", catalog="finance", name="finance") == {
        "owner": "finance_admin",
        "owner_type": "role",
    }
    assert caller.statements == ["SHOW DATABASES"]


def test_catalog_the_gateway_was_configured_with_has_no_owner(caller: FakeCaller) -> None:
    assert owner(kind="catalog", catalog="lake", name="lake") == {
        "owner": None,
        "owner_type": None,
    }


@pytest.mark.parametrize(
    ("kind", "name", "expected", "owner_type"),
    [
        ("entity", "customer", "crm_owner", "role"),
        ("entity", "e1", "crm_owner", "role"),
        ("feature_view", "customer_features", "ml_eng", "role"),
        ("semantic_view", "revenue", "bob", "user"),
    ],
)
def test_intelligence_object_owner_is_scoped_to_its_schema(
    caller: FakeCaller, kind: str, name: str, expected: str, owner_type: str
) -> None:
    body = owner(kind=kind, catalog="lake", database="sales", name=name)

    assert body == {"owner": expected, "owner_type": owner_type}
    assert caller.statements == []


@pytest.mark.parametrize(
    ("kind", "name"),
    [
        ("entity", "supplier"),  # recorded without an owner role
        ("entity", "missing"),
        ("feature_view", "missing"),
        ("semantic_view", "missing"),
        ("table", "hidden"),  # not in the role's SHOW: nothing about it is told
        ("view", "orders"),  # a table is not a view
    ],
)
def test_unknown_or_unseen_owner_is_empty(caller: FakeCaller, kind: str, name: str) -> None:
    assert owner(kind=kind, catalog="lake", database="sales", name=name) == {
        "owner": None,
        "owner_type": None,
    }


def test_refused_show_is_an_empty_owner_not_an_error(
    caller: FakeCaller, monkeypatch: pytest.MonkeyPatch
) -> None:
    @contextlib.asynccontextmanager
    async def refusing(user: dict):
        raise RuntimeError("gateway unavailable")
        yield  # pragma: no cover

    monkeypatch.setattr(ownership, "caller_metadata", refusing)

    assert owner(kind="table", catalog="lake", database="sales", name="orders") == {
        "owner": None,
        "owner_type": None,
    }


def test_metadata_store_failure_is_an_empty_owner(
    caller: FakeCaller, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(
        ownership.entity_registry, "list", AsyncMock(side_effect=RuntimeError("down"))
    )

    assert owner(kind="entity", catalog="lake", database="sales", name="customer") == {
        "owner": None,
        "owner_type": None,
    }


def test_source_catalog_objects_have_no_recorded_owner(
    caller: FakeCaller, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(explorer_service_module, "_is_internal", AsyncMock(return_value=False))

    assert owner(kind="table", catalog="pg", database="public", name="orders") == {
        "owner": None,
        "owner_type": None,
    }
    assert caller.statements == []


def test_quotes_names_into_the_statement(caller: FakeCaller) -> None:
    owner(kind="table", catalog='we"ird', database="s", name="t")

    assert caller.statements == ['SHOW TABLES IN SCHEMA "we""ird"."s"']


def test_schema_object_needs_its_database() -> None:
    response = client().get(
        "/api/v1/explorer/owner", params={"kind": "table", "catalog": "lake", "name": "orders"}
    )
    assert response.status_code == 400


def test_unknown_kind_is_refused() -> None:
    response = client().get(
        "/api/v1/explorer/owner",
        params={"kind": "warehouse", "catalog": "lake", "database": "sales", "name": "x"},
    )
    assert response.status_code == 422
