"""The Explorer and the catalog on the gateway engine: the caller's own listing.

On the gateway engine every catalog question is answered by one Flight SQL
``GetTables`` listing on the caller's gateway session, which the gateway
scopes to the session's role. Nothing is read on a service connection. The
gateway is replaced at the Engine Port; the real one runs in
``tests/integration/test_lakespace_gateway_e2e.py``.
"""

from __future__ import annotations

from contextlib import asynccontextmanager

import pyarrow as pa
import pytest

from app.core.exceptions import InsufficientRoleError, StarRocksError
from app.modules.catalog import service as catalog_service_module
from app.modules.explorer import repository as repository_module
from app.modules.explorer import service as service_module
from app.modules.explorer.service import explorer_service
from app.sql_frontend.engine.gateway import GatewayTable

USER = {
    "username": "alice",
    "session_id": "sess-1",
    "roles": ["analyst"],
    "assigned_roles": ["analyst"],
    "active_role": "analyst",
    "security_context_version": 3,
    "encrypted_password": "",
}

LISTING = [
    GatewayTable("lake", "sales", "orders", "TABLE", pa.schema([
        pa.field("id", pa.int64(), nullable=False),
        pa.field("amount", pa.decimal128(12, 2)),
    ])),
    GatewayTable("lake", "sales", "recent", "VIEW", pa.schema([pa.field("id", pa.int64())])),
    GatewayTable("lake", "hr", "emp", "TABLE", pa.schema([pa.field("name", pa.string())])),
    GatewayTable("archive", "old", "orders", "TABLE", pa.schema([pa.field("id", pa.int64())])),
]


class Session:
    def __init__(self, engine: Gateway) -> None:
        self._engine = engine

    async def _tables(self, database, schema, table):
        self._engine.listings += 1
        if self._engine.failure is not None:
            raise self._engine.failure
        return list(self._engine.listing)


class Gateway:
    name = "lakespace"
    signs_in_by_identity = True

    def __init__(self) -> None:
        self.listing = LISTING
        self.failure: Exception | None = None
        self.opened: list = []
        self.listings = 0

    def connect_as_caller(self, username, password, *, database=None, identity=None):
        assert password == ""  # the gateway signs the caller in by identity

        @asynccontextmanager
        async def opened():
            self.opened.append(identity)
            yield Session(self)

        return opened()

    def admin(self, purpose):
        raise AssertionError(f"a service connection was used for the catalog: {purpose}")


@pytest.fixture
def gateway(monkeypatch) -> Gateway:
    engine = Gateway()
    monkeypatch.setattr(repository_module, "current_engine", lambda: engine)
    monkeypatch.setattr("app.sql_frontend.engine.current_engine", lambda: engine)
    monkeypatch.setattr("app.modules.catalog.visibility._client", lambda: None)

    async def nothing_stored(*_args, **_kwargs):
        return {}

    async def nothing_listed(*_args, **_kwargs):
        return []

    monkeypatch.setattr(service_module, "_stored_catalogs", nothing_stored)
    monkeypatch.setattr(service_module, "_stored_objects", nothing_stored)
    # Streams have their own gateway reader and tests.
    monkeypatch.setattr(service_module, "_visible_streams", nothing_listed)
    for owner, name in (
        (service_module.entity_registry, "list"),
        (service_module.semantic_view_service, "list"),
        (service_module.feature_store, "list_views"),
    ):
        monkeypatch.setattr(owner, name, nothing_listed)
    return engine


async def test_the_session_is_the_callers_own_identity(gateway) -> None:
    async with repository_module.caller_metadata(USER) as caller:
        await caller.catalogs()
    [identity] = gateway.opened
    assert (identity.principal, identity.active_role, identity.session_id,
            identity.security_context_version) == ("alice", "analyst", "sess-1", 3)


async def test_gateway_databases_are_catalogs_and_their_schemas_databases(gateway) -> None:
    response = await explorer_service.get_catalogs(USER)
    assert [(c.name, c.type, c.databases) for c in response.catalogs] == [
        ("archive", "Internal", ["old"]),
        ("lake", "Internal", ["hr", "sales"]),
    ]


async def test_a_schemas_objects_are_its_listed_tables_and_views(gateway) -> None:
    objects = await explorer_service.get_database_objects("sales", catalog="lake", user=USER)
    assert objects is not None
    assert [t.name for t in objects.tables] == ["orders"]
    assert [v.name for v in objects.views] == ["recent"]
    assert objects.functions == objects.pipes == objects.stages == objects.tasks == []


async def test_a_schema_the_role_cannot_list_is_not_found(gateway) -> None:
    assert await explorer_service.get_database_objects("payroll", catalog="lake",
                                                       user=USER) is None


async def test_table_detail_is_the_listed_policy_visible_schema(gateway) -> None:
    detail = await explorer_service.get_table_detail("sales", "orders", user=USER,
                                                     catalog="lake")
    assert detail is not None and detail.catalog == "lake" and detail.object_type == "table"
    assert [(c.name, c.ordinal_position, c.is_nullable) for c in detail.columns] == [
        ("id", 1, "NO"), ("amount", 2, "YES"),
    ]
    assert all(c.data_type for c in detail.columns)


async def test_a_table_in_another_schema_is_not_described(gateway) -> None:
    assert await explorer_service.get_table_detail("hr", "orders", user=USER,
                                                   catalog="lake") is None


async def test_a_failed_listing_shows_nothing_and_is_not_cached(gateway) -> None:
    gateway.failure = StarRocksError("SQL error: gateway unreachable")
    async with repository_module.caller_metadata(USER) as caller:
        assert await caller.catalogs() == []
        assert caller.unreachable
    assert (await explorer_service.get_catalogs(USER)).catalogs == []


async def test_one_listing_answers_a_whole_tree_request(gateway) -> None:
    async with repository_module.caller_metadata(USER) as caller:
        await caller.catalogs()
        await caller.databases("lake")
        await caller.relations("lake", "sales")
    assert gateway.listings == 1


@pytest.mark.parametrize(
    "session",
    [{**USER, "active_role": ""}, {**USER, "active_role": "admin"}],
)
async def test_no_session_without_the_callers_own_active_role(gateway, session) -> None:
    with pytest.raises(InsufficientRoleError):
        async with repository_module.caller_metadata(session):
            pass
    assert gateway.opened == []


async def test_no_engine_catalog_definition_is_read_for_a_gateway_database(gateway) -> None:
    assert await catalog_service_module.redacted_create_statement("lake") is None
