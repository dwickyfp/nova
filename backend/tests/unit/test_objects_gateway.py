"""The worksheet's object tree on the LakeSpace engine.

Schemas, a schema's tables and views, and a table's columns come from one
``GetTables`` listing on the caller's own gateway session; nothing reaches
StarRocks and a role other than the session's active role is refused.
"""

from __future__ import annotations

from contextlib import asynccontextmanager

import pyarrow as pa
import pytest

from app.core.exceptions import InsufficientRoleError, StarRocksError
from app.modules.objects import repository as repository_module
from app.modules.objects import router
from app.modules.objects import service as service_module
from app.sql_frontend.engine.gateway import GatewayTable

USER = {
    "username": "alice",
    "encrypted_password": "",
    "active_role": "analyst",
    "assigned_roles": ["analyst"],
    "roles": ["analyst"],
    "default_role": "analyst",
    "security_context_version": 3,
    "session_id": "sid-1",
}
ORDERS = pa.schema([
    pa.field("order_id", pa.int64(), nullable=False),
    pa.field("amount", pa.decimal128(12, 2)),
    pa.field("email", pa.string()),
])
LISTING = [
    GatewayTable("sales", "public", "orders", "TABLE", ORDERS),
    GatewayTable("sales", "public", "v_orders", "VIEW", pa.schema([pa.field("n", pa.int32())])),
    GatewayTable("sales", "raw", "orders", "TABLE", pa.schema([pa.field("line", pa.string())])),
    GatewayTable("finance", "public", "ledger", "TABLE", pa.schema([])),
]


class Caller:
    def __init__(self, listing, unreachable=False):
        self.listing = listing
        self.unreachable = unreachable

    async def tables(self):
        return self.listing


@pytest.fixture
def gateway(monkeypatch):
    opened: list[str] = []
    state = {"listing": LISTING, "unreachable": False}

    @asynccontextmanager
    async def caller_metadata(user):
        opened.append(user["active_role"])
        yield Caller(state["listing"], state["unreachable"])

    def refuse(*_args, **_kwargs):  # pragma: no cover - must never be reached
        raise AssertionError("StarRocks metadata on LakeSpace")

    monkeypatch.setattr(service_module, "on_gateway", lambda: True, raising=False)
    monkeypatch.setattr(service_module, "caller_metadata", caller_metadata)
    monkeypatch.setattr(repository_module.ObjectRepository, "_execute_user", refuse)
    monkeypatch.setattr(repository_module.ObjectRepository, "get_database", refuse, raising=False)
    state["opened"] = opened
    return state


async def test_schemas_are_those_holding_a_relation_the_role_may_read(gateway) -> None:
    answer = await router.list_schemas(USER, "sales")
    assert answer == {"schemas": [{"name": "public"}, {"name": "raw"}], "count": 2}
    assert (await router.list_schemas(USER, "nowhere"))["schemas"] == []
    assert gateway["opened"] == ["analyst", "analyst"]


async def test_a_schema_tree_lists_its_tables_and_views(gateway) -> None:
    tree = await router.get_schema_tree(USER, "sales", "public")
    assert tree == {
        "database": "sales",
        "schema": "public",
        "tables": [{"name": "orders", "database": "sales", "type": "TABLE"}],
        "views": [{"name": "v_orders", "database": "sales", "type": "VIEW"}],
        "materialized_views": [],
        "stages": [],
        "tasks": [],
    }
    raw = await router.get_schema_tree(USER, "sales", "raw")
    assert [t["name"] for t in raw["tables"]] == ["orders"] and raw["views"] == []


async def test_columns_are_what_select_star_returns_under_the_policy(gateway) -> None:
    answer = await router.get_columns(USER, "sales", "orders", schema=None)
    assert answer["columns"] == [
        {"name": "order_id", "type": "BIGINT", "null": "NO", "key": "", "default": None,
         "extra": ""},
        {"name": "amount", "type": "DECIMAL(12,2)", "null": "YES", "key": "",
         "default": None, "extra": ""},
        {"name": "email", "type": "VARCHAR", "null": "YES", "key": "", "default": None,
         "extra": ""},
    ]
    raw = await router.get_columns(USER, "sales", "orders", schema="raw")
    assert [c["name"] for c in raw["columns"]] == ["line"]
    # A table the role may not read is not listed, so it has no columns.
    assert (await router.get_columns(USER, "sales", "secret", schema=None))["count"] == 0


async def test_another_role_is_refused_not_switched_to(gateway) -> None:
    with pytest.raises(InsufficientRoleError):
        await router.list_schemas(USER, "sales", role="admin")
    with pytest.raises(InsufficientRoleError):
        await router.get_schema_tree(USER, "sales", "public", role="admin")
    with pytest.raises(InsufficientRoleError):
        await router.get_columns(USER, "sales", "orders", role="admin", schema=None)
    assert gateway["opened"] == []


async def test_an_unreachable_listing_is_an_error_not_an_empty_tree(gateway) -> None:
    gateway["unreachable"] = True
    with pytest.raises(StarRocksError) as raised:
        await router.get_schema_tree(USER, "sales", "public")
    assert raised.value.status_code == 503


async def test_object_lists_are_the_listed_tables_and_views_of_every_schema(gateway) -> None:
    orders = {"name": "orders", "database": "sales", "schema": "public", "type": "TABLE"}
    raw = {"name": "orders", "database": "sales", "schema": "raw", "type": "TABLE"}
    view = {"name": "v_orders", "database": "sales", "schema": "public", "type": "VIEW"}
    assert await router.list_objects(USER, "sales", schema=None) == {
        "tables": [orders, raw], "views": [view], "materialized_views": []}
    assert await router.list_tables(USER, "sales", schema=None) == {
        "tables": [orders, raw], "count": 2}
    assert await router.list_views(USER, "sales", schema=None) == {"views": [view], "count": 1}
    # ``schema`` narrows the listing; the gateway has no materialized views.
    assert (await router.list_tables(USER, "sales", schema="raw"))["tables"] == [raw]
    only_views = await router.list_objects(USER, "sales", type="view", schema=None)
    assert only_views == {"tables": [], "views": [view], "materialized_views": []}
    mvs = await router.list_objects(USER, "sales", type="materialized_view", schema=None)
    assert mvs == {"tables": [], "views": [], "materialized_views": []}
    assert (await router.list_tables(USER, "nowhere", schema=None))["count"] == 0


async def test_database_detail_counts_what_the_session_lists(gateway) -> None:
    assert await router.get_database(USER, "sales") == {
        "name": "sales", "ddl": None, "table_count": 2, "view_count": 1, "mv_count": 0}
    # A database the role lists nothing in is not found, as in the Explorer.
    with pytest.raises(router.HTTPException) as missing:
        await router.get_database(USER, "nowhere")
    assert missing.value.status_code == 404


async def test_object_lists_refuse_another_role_and_an_unreachable_listing(gateway) -> None:
    with pytest.raises(InsufficientRoleError):
        await router.list_objects(USER, "sales", role="admin", schema=None)
    with pytest.raises(InsufficientRoleError):
        await router.get_database(USER, "sales", role="admin")
    gateway["unreachable"] = True
    with pytest.raises(StarRocksError):
        await router.list_tables(USER, "sales", schema=None)
    with pytest.raises(StarRocksError):
        await router.get_database(USER, "sales")
