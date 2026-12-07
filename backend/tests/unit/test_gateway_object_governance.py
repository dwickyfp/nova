"""Tags and comments on gateway objects, registered on their first write.

LakeSpace's own databases are not harvested (W5 R19 B2), so a table made in a
worksheet has no securable until someone tags or comments it. The first write
registers it, after the caller's own gateway session lists it and after the
same authorization as any write. Nothing is registered on a read. The gateway
session and the metadata store are in memory here; the stack test runs the
same path on a real gateway and PostgreSQL.
"""

from __future__ import annotations

from contextlib import asynccontextmanager
from datetime import datetime

import pyarrow as pa
import pytest

from app.modules.access_control.security_context import SecurityContext
from app.modules.catalog import gateway_objects, sync
from app.modules.catalog.connections import CONNECTION_PROPERTY
from app.modules.catalog.errors import CatalogError
from app.modules.catalog.gateway_objects import GOVERNED, ObjectName
from app.modules.catalog.governance import MetadataDenied, MetadataNotFound
from app.modules.catalog.metadata_schemas import AnnotationWrite, TagWrite
from app.modules.catalog.securables import catalog_id, column_id, database_id, relation_id
from app.sql_frontend.engine.gateway import GatewayTable
from tests.unit import test_catalog_metadata as base
from tests.unit.test_catalog_metadata import (
    ADMIN,
    ANALYST,
    GovernanceService,
    MemoryLinks,
    MemoryMetadata,
    MemorySecurables,
)

# The governance tests' fixtures: the cached listing, the audit log and the policy store.
engine, audits, policy = base.engine, base.audits, base.policy

NOW = datetime(2026, 12, 7, 9, 0, 0)
ADMIN_ACTOR = SecurityContext(ADMIN["username"], "ACCOUNTADMIN")
ORDERS = ObjectName("lake", "sales", "orders")
EMAIL = ObjectName("lake", "sales", "orders", "email")


class Store(MemorySecurables):
    """The securable registry and the catalog rows, as one metadata repository."""

    def __init__(self, catalogs=None) -> None:
        super().__init__()
        self.now = NOW
        self.catalogs: dict[str, dict] = {row["name"]: row for row in (catalogs or [])}
        self.generation = 0
        self.retired: list[str] = []

    async def get_catalog(self, name):
        return self.catalogs.get(name)

    async def create_catalog(self, data):
        assert data["name"] not in self.catalogs
        self.catalogs[data["name"]] = {**data, "metadata_revision": 1, "dropped_at": None}
        return self.catalogs[data["name"]]

    async def update_catalog(self, name, changes, *, expected_revision, revive=False):
        row = self.catalogs[name]
        assert row["metadata_revision"] == expected_revision
        row.update(changes, metadata_revision=expected_revision + 1)
        if revive:
            row["dropped_at"] = None
        return row

    async def claim_sync(self, name):
        if name not in self.catalogs:
            return None
        self.generation += 1
        return self.generation

    async def retire_catalog_objects(self, name, *, generation):
        self.retired.append(name)

    async def write_securables(self, catalog, rows, *, generation):
        assert generation == self.generation
        self.generation = 1  # MemorySecurables checks generation 1
        await super().write_securables(catalog, rows, generation=1)

    async def mark_securables_dropped(self, catalog, ids, *, generation):
        self.generation = 1
        await super().mark_securables_dropped(catalog, ids, generation=1)


def _orders() -> GatewayTable:
    return GatewayTable(
        "lake", "sales", "orders", "TABLE",
        pa.schema([("id", pa.int64()), ("email", pa.string())]),
    )


@pytest.fixture
def gateway(monkeypatch):
    """What each role's own gateway session lists: ``analyst`` sees lake.sales.orders."""
    state = {"tables": {"ACCOUNTADMIN": [_orders()], "marketing": [_orders()]},
             "unreachable": False, "opened": []}

    class Caller:
        def __init__(self, role: str) -> None:
            self.tables = state["tables"].get(role, [])
            self.unreachable = state["unreachable"]

        async def catalogs(self):
            return [{"name": name} for name in sorted({t.database for t in self.tables})]

        async def databases(self, catalog):
            return sorted({t.schema for t in self.tables if t.database == catalog})

        async def table(self, catalog, database, name):
            return next((t for t in self.tables
                         if (t.database, t.schema, t.name) == (catalog, database, name)), None)

    @asynccontextmanager
    async def caller_metadata(user):
        state["opened"].append((user["username"], user["active_role"]))
        yield Caller(user["active_role"])

    from app.modules.explorer import repository

    monkeypatch.setattr(repository, "caller_metadata", caller_metadata)
    return state


@pytest.fixture
def store(monkeypatch):
    store = Store()

    @asynccontextmanager
    async def transaction(actor, read_only=False):
        yield store

    monkeypatch.setattr(gateway_objects, "catalog_transaction", transaction)
    return store


def _service(store: Store) -> GovernanceService:
    return GovernanceService(store, MemoryMetadata(), MemoryLinks(()))


# ── Reads register nothing ───────────────────────────────────────────────


async def test_resolve_answers_an_unregistered_table_from_the_callers_session(
    gateway, store, engine, audits
):
    detail = await _service(store).resolve(ADMIN, catalog="lake", database="sales",
                                           object_name="orders")

    assert (detail.id, detail.securable_type, detail.status) == (ORDERS.id, "table", "live")
    assert [(c.column_name, c.data_type) for c in detail.columns] == [
        ("id", "int64"), ("email", "string")
    ]
    assert detail.can_edit
    assert store.rows == {} and store.catalogs == {}
    assert gateway["opened"] == [(ADMIN["username"], "ACCOUNTADMIN")]


async def test_resolve_of_what_the_session_does_not_list_is_not_found(
    gateway, store, engine, audits
):
    gateway["tables"]["marketing"] = []
    with pytest.raises(MetadataNotFound):
        await _service(store).resolve(ANALYST, catalog="lake", database="sales",
                                      object_name="orders")


# ── The first write registers ────────────────────────────────────────────


async def test_the_first_tag_registers_the_table_and_its_columns(gateway, store, engine, audits):
    detail = await _service(store).put_tags(
        EMAIL.id, [TagWrite(key="pii", value="email")], ADMIN, EMAIL
    )

    assert [(t.key, t.value) for t in detail.tags] == [("pii", "email")]
    assert set(store.rows) == {
        catalog_id("lake"), database_id("lake", "sales"), relation_id("lake", "sales", "orders"),
        column_id("lake", "sales", "orders", "id"), EMAIL.id,
    }
    assert store.rows[EMAIL.id].parent_id == ORDERS.id
    assert store.catalogs["lake"]["properties"] == {GOVERNED: "true"}
    assert store.catalogs["lake"]["kind"] == "native"
    actions = [(c.kwargs["action"], c.kwargs["status"]) for c in audits.await_args_list]
    assert actions == [("REGISTER", "SUCCESS"), ("SET_TAG", "SUCCESS")]


async def test_a_comment_with_alter_on_the_table_registers_it(
    gateway, store, engine, audits, policy
):
    policy[("marketing", "lake.sales.orders")] = ["SELECT", "ALTER"]
    detail = await _service(store).annotate(
        ORDERS.id, AnnotationWrite(comment="One row per order"), ANALYST, ORDERS
    )
    assert detail.comment == "One row per order"
    assert ORDERS.id in store.rows


async def test_a_role_without_alter_registers_nothing(gateway, store, engine, audits, policy):
    with pytest.raises(MetadataDenied):
        await _service(store).put_tags(ORDERS.id, [TagWrite(key="gold")], ANALYST, ORDERS)
    assert store.rows == {} and store.catalogs == {}
    assert audits.await_args.kwargs["status"] == "DENIED"


@pytest.mark.parametrize("unlisted", ["hidden", "unreachable", "no_session"])
async def test_an_object_the_session_does_not_list_is_not_found(
    gateway, store, engine, audits, monkeypatch, unlisted
):
    if unlisted == "hidden":
        gateway["tables"]["ACCOUNTADMIN"] = []
    elif unlisted == "unreachable":
        gateway["unreachable"] = True
    else:
        from app.modules.explorer import repository

        @asynccontextmanager
        async def refused(user):
            raise ConnectionError("gateway down")
            yield  # pragma: no cover

        monkeypatch.setattr(repository, "caller_metadata", refused)
    with pytest.raises(MetadataNotFound):
        await _service(store).put_tags(ORDERS.id, [TagWrite(key="gold")], ADMIN, ORDERS)
    assert store.rows == {}


async def test_a_name_that_is_not_the_written_id_is_ignored(gateway, store, engine, audits):
    with pytest.raises(MetadataNotFound):
        await _service(store).put_tags(ORDERS.id, [TagWrite(key="gold")], ADMIN, EMAIL)
    assert store.rows == {} and gateway["opened"] == []


async def test_a_column_the_role_does_not_select_is_not_registered(
    gateway, store, engine, audits
):
    hidden = ObjectName("lake", "sales", "orders", "salary")
    with pytest.raises(MetadataNotFound):
        await _service(store).put_tags(hidden.id, [TagWrite(key="pii")], ADMIN, hidden)
    assert store.rows == {}


async def test_a_dropped_table_made_again_is_registered_again(gateway, store, engine, audits):
    service = _service(store)
    await service.put_tags(ORDERS.id, [TagWrite(key="gold")], ADMIN, ORDERS)
    await store.mark_securables_dropped("lake", None, generation=1)

    detail = await service.put_tags(ORDERS.id, [TagWrite(key="silver")], ADMIN, ORDERS)

    assert store.rows[ORDERS.id].dropped_at is None
    assert {t.key for t in detail.tags} == {"gold", "silver"}


# ── The catalog row ──────────────────────────────────────────────────────


async def test_an_earlier_harvests_row_is_retired_and_taken_over(store):
    store.catalogs["lake"] = {"name": "lake", "kind": "external", "catalog_type": "iceberg",
                              "properties": {}, "metadata_revision": 3, "dropped_at": NOW}
    stale = relation_id("lake", "sales", "old_orders")
    from app.modules.catalog.securables import Securable

    store.rows[stale] = Securable(id=stale, securable_type="table", catalog_name="lake",
                                  database_name="sales", object_name="old_orders")
    rows = gateway_objects._chain(ORDERS, _orders())

    await gateway_objects.register(ADMIN_ACTOR, rows)

    assert store.retired == ["lake"]
    assert store.rows[stale].dropped_at is not None
    assert store.rows[ORDERS.id].dropped_at is None
    row = store.catalogs["lake"]
    assert (row["kind"], row["catalog_type"], row["dropped_at"]) == ("native", "internal", None)
    assert row["properties"] == {GOVERNED: "true"}


async def test_a_connection_catalog_is_not_registered_on_a_write(store):
    store.catalogs["lake"] = {"name": "lake", "kind": "foreign", "catalog_type": "postgres",
                              "properties": {CONNECTION_PROPERTY: "shop"},
                              "metadata_revision": 1, "dropped_at": None}
    with pytest.raises(CatalogError, match="refresh it"):
        await gateway_objects.register(ADMIN_ACTOR, gateway_objects._chain(ORDERS, _orders()))
    assert store.rows == {}


async def test_reconcile_keeps_a_governed_catalog(monkeypatch, store):
    await gateway_objects.register(ADMIN_ACTOR, gateway_objects._chain(ORDERS, _orders()))
    store.catalogs_with_live_objects = _returning(set())
    store.list_catalogs = lambda include_dropped=False: _value(list(store.catalogs.values()))

    @asynccontextmanager
    async def transaction(actor, read_only=False):
        yield store

    monkeypatch.setattr(sync, "catalog_transaction", transaction)
    store.generation = 1
    runs = await sync.reconcile_catalogs(actor=ADMIN_ACTOR)

    assert runs == [] and store.retired == []
    assert store.rows[ORDERS.id].dropped_at is None


# ── API ──────────────────────────────────────────────────────────────────


def test_the_write_routes_take_the_objects_name(gateway, store, engine, audits, monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from app.core.deps import get_current_user
    from app.modules.catalog import metadata_router

    monkeypatch.setattr(metadata_router, "governance_service", _service(store))
    app = FastAPI()
    app.include_router(metadata_router.router, prefix="/api/v1/catalog")
    app.dependency_overrides[get_current_user] = lambda: ADMIN
    name = {"catalog": "lake", "database": "sales", "object": "orders"}
    with TestClient(app) as client:
        resolved = client.get("/api/v1/catalog/objects/resolve", params=name).json()
        assert resolved["id"] == ORDERS.id and not store.rows
        tagged = client.put(f"/api/v1/catalog/objects/{ORDERS.id}/tags", params=name,
                            json={"tags": [{"key": "gold"}]})
        assert tagged.status_code == 200, tagged.text
        commented = client.patch(f"/api/v1/catalog/objects/{ORDERS.id}/annotations",
                                 params=name, json={"comment": "Orders"})
        assert commented.status_code == 200, commented.text
        assert commented.json()["comment"] == "Orders"
        removed = client.delete(f"/api/v1/catalog/objects/{ORDERS.id}/tags/gold", params=name)
        assert removed.json()["tags"] == []
        partial = client.put(f"/api/v1/catalog/objects/{ORDERS.id}/tags",
                             params={"object": "orders"}, json={"tags": [{"key": "gold"}]})
        assert partial.status_code == 400


def _returning(value):
    async def call(*_args, **_kwargs):
        return value

    return call


async def _value(value):
    return value

