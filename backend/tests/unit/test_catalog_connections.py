"""LakeSpace Catalog phase 2: connections, JDBC foreign catalogs, DDL, catalog grants.

The engine, ``LAKESPACE_SYSTEM``, and audit are faked. What is checked here is what
LakeSpace itself decides: which statements it builds, what it refuses before any
credential is resolved, and that no response, row, or audit entry carries an
endpoint, a reference, or a credential it should not.
"""

from __future__ import annotations

import json
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.common.crypto import decrypt
from app.core.deps import get_current_user
from app.core.metadata_schema import load_migrations
from app.modules.access_control.security_context import SecurityContext
from app.modules.catalog import connections, service
from app.modules.catalog.connections import ConnectionService, validate_secret_ref
from app.modules.catalog.connections_router import router
from app.modules.catalog.errors import CatalogError
from app.modules.catalog.metadata_repository import CatalogMetadataRepository
from app.storage.secrets import SecretValue, _parse_secret_payload

ADMIN = {
    "username": "lakespace_admin",
    "encrypted_password": "enc",
    "session_id": "s1",
    "active_role": "ACCOUNTADMIN",
    "assigned_roles": ["ACCOUNTADMIN", "marketing"],
    "security_context_version": 1,
}
ANALYST = {**ADMIN, "username": "alice", "active_role": "marketing"}
PASSWORD = "Pg-s3cr3t\\'pw"


# ── Secret references ─────────────────────────────────────────────────────


@pytest.mark.parametrize(
    "ref",
    [
        "lakespace://pg_sales",
        "aws://lakespace/pg_sales",
        "arn:aws:secretsmanager:us-east-1:123456789012:secret:lakespace/pg-AbCdEf",
    ],
)
def test_secret_references_are_accepted(ref):
    assert validate_secret_ref(ref) == ref


@pytest.mark.parametrize(
    "ref", ["admin:hunter2", "hunter2", "lakespace://bad name", "vault://x", "aws://", ""]
)
def test_values_that_are_not_references_are_refused(ref):
    with pytest.raises(CatalogError):
        validate_secret_ref(ref)


def test_a_database_secret_payload_is_a_username_password_pair():
    value = _parse_secret_payload(
        json.dumps({"username": "reader", "password": "pw"}), provider="aws", reference="r"
    )
    assert value == SecretValue("reader", "pw")


# ── Store ─────────────────────────────────────────────────────────────────


def test_schema_includes_connections_and_encrypted_credentials():
    schema = "\n".join(migration.statement for migration in load_migrations())
    for table in ("catalog_connections", "catalog_connection_credentials"):
        assert f"lakespace_meta.{table}" in schema
    assert "username_enc" in schema and "password_enc" in schema


async def test_entered_credentials_are_written_encrypted(monkeypatch):
    repo = CatalogMetadataRepository(None, SecurityContext("admin", "ACCOUNTADMIN"))
    monkeypatch.setattr(repo, "_bound", AsyncMock())
    write = AsyncMock(return_value={"metadata_revision": 2})
    monkeypatch.setattr(repo, "_one", write)
    assert await repo.put_credentials("pg", "reader", PASSWORD) == 2
    _, params = write.call_args.args
    assert PASSWORD not in json.dumps(params, default=str)
    assert params[0].startswith("enc:") and params[1].startswith("enc:")
    assert decrypt(params[1]) == PASSWORD


# ── Service ───────────────────────────────────────────────────────────────


class MemoryConnections:
    def __init__(self):
        self.rows: dict[str, dict] = {}
        self.secrets: dict[str, tuple[str, str]] = {}
        self.write_secrets: dict[str, tuple[str, str]] = {}
        self.reads = 0

    async def list(self):
        return [dict(row) for _, row in sorted(self.rows.items())]

    async def get(self, name):
        return dict(self.rows[name]) if name in self.rows else None

    async def upsert(self, row):
        self.rows[row["name"]] = dict(row)

    async def create(self, row, *, credentials=None, by=None, binding=None):
        # One transaction: the row and its credential are stored together or not at all.
        self.rows[row["name"]] = dict(row)
        if credentials is not None:
            self.secrets[row["name"]] = credentials

    async def delete(self, name):
        self.rows.pop(name, None)
        self.secrets.pop(name, None)

    def _store(self, write):
        return self.write_secrets if write else self.secrets

    async def has_credentials(self, name, *, write=False):
        return name in self._store(write)

    async def put_credentials(self, name, username, password, by, *, write=False):
        self._store(write)[name] = (username, password)

    async def delete_write_credentials(self, name):
        self.write_secrets.pop(name, None)

    async def read_credentials(self, name, *, write=False):
        self.reads += 1
        return self._store(write).get(name)



class MemoryCatalogs:
    def __init__(self, rows=None):
        self.rows = {row["name"]: dict(row) for row in rows or []}

    async def get_catalog(self, name):
        return dict(self.rows[name]) if name in self.rows else None

    async def list_catalogs(self, *, include_dropped=False):
        return [dict(r) for r in self.rows.values() if include_dropped or not r.get("dropped_at")]

    async def upsert_catalog(self, row):
        self.rows[row["name"]] = dict(row)


@pytest.fixture
def audits(monkeypatch):
    records: list[dict] = []

    async def write(**kwargs):
        records.append(kwargs)

    monkeypatch.setattr(connections, "write_audit_log", write)
    monkeypatch.setattr(service, "write_audit_log", write)
    return records


@pytest.fixture
def engine(monkeypatch):
    """The caller-side engine call; records the statements LakeSpace sends."""
    run = AsyncMock()
    monkeypatch.setattr(service.catalog_service, "_run_as_caller", run)
    monkeypatch.setattr(service.catalog_service, "_after_change", AsyncMock())
    monkeypatch.setattr(connections, "gateway_connection_exists", AsyncMock(return_value=False))
    return run


def _service(catalogs=None):
    return ConnectionService(MemoryConnections(), MemoryCatalogs(catalogs))


async def _managed(svc):
    return await svc.create(
        name="pg_shop", connector_type="postgres", endpoint="pg:5432/shop",
        secret_ref=None, username="reader", password=PASSWORD, comment="Shop", user=ADMIN,
    )


@pytest.mark.requires_gateway
async def test_non_admin_is_refused_and_audited_before_any_credential_is_read(audits, engine):
    svc = _service()
    await _managed(svc)
    with pytest.raises(service.CatalogAccessDenied):
        await svc.create_foreign_catalog(name="pg_x", connection="pg_shop", user=ANALYST)
    for call in (
        svc.list_connections(ANALYST),
        svc.describe("pg_shop", ANALYST),
        svc.drop("pg_shop", ANALYST),
        svc.set_credentials("pg_shop", "u", "p", ANALYST),
        svc.create(name="other", connector_type="starrocks", endpoint="db", secret_ref="aws://x",
                   user=ANALYST),
    ):
        with pytest.raises(service.CatalogAccessDenied):
            await call
    assert svc.repo.reads == 0
    engine.assert_not_awaited()
    denied = [a for a in audits if a["status"] == "DENIED"]
    assert len(denied) == 6 and all(a["user_name"] == "alice" for a in denied)


@pytest.mark.requires_gateway
async def test_managed_connection_never_shows_endpoint_reference_or_credentials(audits):
    svc = _service()
    summary = await _managed(svc)
    assert summary is not None
    payload = summary.model_dump_json()
    for hidden in ("pg:5432", "5432", "lakespace://", "reader", "s3cr3t", "endpoint"):
        assert hidden not in payload
    assert summary.credential_source == "managed" and summary.has_credentials
    stored = svc.repo.rows["pg_shop"]
    assert stored["secret_ref"] == "lakespace://pg_shop"
    assert "s3cr3t" not in json.dumps(stored, default=str)
    assert all("s3cr3t" not in json.dumps(a, default=str) for a in audits)
    assert audits[-1]["action"] == "CREATE_CONNECTION" and audits[-1]["status"] == "SUCCESS"


async def test_create_needs_exactly_one_credential_source(audits):
    svc = _service()
    for kwargs in (
        {"secret_ref": None},
        {"secret_ref": "aws://x", "username": "u", "password": "p"},
        {"secret_ref": None, "username": "u"},
        {"secret_ref": "lakespace://someone_else"},
    ):
        with pytest.raises(CatalogError):
            await svc.create(name="pg", connector_type="postgres", endpoint="pg/shop",
                             user=ADMIN, **kwargs)
    assert svc.repo.rows == {}
    assert audits[-1]["status"] == "ERROR"


@pytest.mark.requires_gateway
async def test_duplicate_connection_is_an_error_unless_if_not_exists(audits):
    svc = _service()
    await _managed(svc)
    with pytest.raises(CatalogError):
        await _managed(svc)
    again = await svc.create(name="pg_shop", connector_type="postgres", endpoint="pg/other",
                             secret_ref="aws://x", user=ADMIN, if_not_exists=True)
    assert again is not None and svc.repo.rows["pg_shop"]["database_name"] == "shop"


@pytest.mark.requires_gateway
async def test_foreign_catalog_runs_create_as_the_caller_and_records_its_connection(
    audits, engine
):
    svc = _service()
    await _managed(svc)
    await svc.create_foreign_catalog(
        name="pg_x", connection="pg_shop", user=ADMIN, comment="Orders",
    )
    sql, user = engine.await_args.args
    assert user is ADMIN
    assert sql == 'CREATE DATABASE "pg_x" FROM CONNECTION "pg_shop" COMMENT = \'Orders\''
    row = svc.catalogs.rows["pg_x"]
    assert row["kind"] == "foreign" and row["catalog_type"] == "postgres"
    assert row["properties"]["lakespace.connection"] == "pg_shop"
    assert "s3cr3t" not in json.dumps(row, default=str)
    assert all("s3cr3t" not in json.dumps(a, default=str) for a in audits)
    summary = await svc.describe("pg_shop", ADMIN)
    assert summary is not None and summary.catalogs == ["pg_x"]


@pytest.mark.requires_gateway
async def test_foreign_catalog_needs_entered_credentials(audits, engine):
    svc = _service()
    await svc.create(name="pg_shop", connector_type="postgres", endpoint="pg/shop",
                     secret_ref="lakespace://pg_shop", user=ADMIN)
    summary = await svc.describe("pg_shop", ADMIN)
    assert summary is not None and not summary.has_credentials
    with pytest.raises(CatalogError, match="credentials have not been configured"):
        await svc.create_foreign_catalog(name="pg_x", connection="pg_shop", user=ADMIN)
    engine.assert_not_awaited()
    engine.reset_mock()
    await svc.set_credentials("pg_shop", "reader", PASSWORD, ADMIN)
    await svc.create_foreign_catalog(name="pg_x", connection="pg_shop", user=ADMIN)
    engine.assert_awaited_once()


@pytest.fixture
def unbound(monkeypatch):
    """No gateway to verify entered credentials against: the binding is skipped."""
    monkeypatch.setattr(connections, "gateway_binding", AsyncMock(return_value=None))


async def test_external_reference_is_resolved_only_at_create(audits, engine, monkeypatch):
    resolved: list[str] = []

    def resolve(ref):
        resolved.append(ref)
        return SecretValue("reader", PASSWORD)

    monkeypatch.setattr(connections, "resolve_secret_reference", resolve)
    svc = _service()
    await svc.create(name="pg_shop", connector_type="postgres", endpoint="pg:5432/shop",
                     secret_ref="aws://lakespace/pg_shop", user=ADMIN)
    assert resolved == []
    await svc.create_foreign_catalog(name="pg_x", connection="pg_shop", user=ADMIN)
    assert resolved == ["aws://lakespace/pg_shop"]
    sql = engine.await_args.args[0]
    assert sql == 'CREATE DATABASE "pg_x" FROM CONNECTION "pg_shop"'
    assert "reader" not in sql and "s3cr3t" not in sql


async def test_a_postgres_connection_is_made_on_the_gateway_before_it_is_recorded(
    audits, engine, unbound
):
    svc = _service()
    await _managed(svc)
    sql, user = engine.await_args_list[0].args
    assert user is ADMIN
    assert sql == (
        'CREATE CONNECTION IF NOT EXISTS "pg_shop" TYPE = POSTGRES '
        "ENDPOINT = 'pg:5432/shop' SECRET = 'lakespace://pg_shop' COMMENT = 'Shop'"
    )
    assert "reader" not in sql and "s3cr3t" not in sql
    assert svc.repo.secrets["pg_shop"] == ("reader", PASSWORD)


async def test_a_gateway_refusal_records_no_connection(audits, engine, unbound):
    engine.side_effect = CatalogError("You need CREATE CONNECTION on the account")
    svc = _service()
    with pytest.raises(CatalogError, match="CREATE CONNECTION"):
        await _managed(svc)
    assert svc.repo.rows == {} and svc.repo.secrets == {}
    assert audits[-1]["action"] == "CREATE_CONNECTION" and audits[-1]["status"] == "ERROR"


async def test_a_failed_gateway_check_records_nothing_and_undoes_the_gateway_connection(
    audits, engine, monkeypatch
):
    """D2: a create that fails after the gateway step leaves no half-made connection."""
    monkeypatch.setattr(connections, "gateway_binding", AsyncMock(
        side_effect=CatalogError("The gateway could not verify the PostgreSQL connection")
    ))
    svc = _service()
    with pytest.raises(CatalogError, match="could not verify"):
        await _managed(svc)
    assert svc.repo.rows == {} and svc.repo.secrets == {}
    statements = [call.args[0] for call in engine.await_args_list]
    assert statements[0].startswith('CREATE CONNECTION IF NOT EXISTS "pg_shop"')
    assert statements[-1] == 'DROP CONNECTION IF EXISTS "pg_shop"'
    assert audits[-1]["action"] == "CREATE_CONNECTION" and audits[-1]["status"] == "ERROR"


async def test_a_failed_credential_write_records_nothing(audits, engine, unbound, monkeypatch):
    svc = _service()

    async def refuse(row, **_):
        raise RuntimeError("metadata write failed")

    monkeypatch.setattr(svc.repo, "create", refuse)
    with pytest.raises(RuntimeError):
        await _managed(svc)
    assert svc.repo.rows == {} and svc.repo.secrets == {}
    assert engine.await_args_list[-1].args[0] == 'DROP CONNECTION IF EXISTS "pg_shop"'


async def test_a_gateway_connection_that_was_there_before_is_kept(
    audits, engine, monkeypatch
):
    """Only the gateway connection this request made is removed again."""
    monkeypatch.setattr(connections, "gateway_connection_exists", AsyncMock(return_value=True))
    monkeypatch.setattr(connections, "gateway_binding", AsyncMock(
        side_effect=CatalogError("The gateway connection does not match")
    ))
    svc = _service()
    with pytest.raises(CatalogError):
        await _managed(svc)
    assert svc.repo.rows == {}
    assert all("DROP" not in call.args[0] for call in engine.await_args_list)


async def test_an_unknown_gateway_state_keeps_the_gateway_connection(
    audits, engine, monkeypatch
):
    monkeypatch.setattr(connections, "gateway_connection_exists", AsyncMock(return_value=None))
    monkeypatch.setattr(connections, "gateway_binding", AsyncMock(
        side_effect=CatalogError("The gateway could not verify the PostgreSQL connection")
    ))
    svc = _service()
    with pytest.raises(CatalogError):
        await _managed(svc)
    assert svc.repo.rows == {}
    assert all("DROP" not in call.args[0] for call in engine.await_args_list)


async def test_a_connection_recorded_meanwhile_keeps_its_gateway_connection(
    audits, engine, unbound, monkeypatch
):
    svc = _service()

    async def lose_race(row, **_):
        svc.repo.rows[row["name"]] = {**row, "owner": "someone_else"}
        raise RuntimeError("duplicate key")

    monkeypatch.setattr(svc.repo, "create", lose_race)
    with pytest.raises(RuntimeError):
        await _managed(svc)
    assert all("DROP" not in call.args[0] for call in engine.await_args_list)


async def test_an_engine_error_while_binding_is_a_catalog_error(monkeypatch):
    """The binding check answers 400 with the gateway's reason, not an engine error type."""
    from contextlib import asynccontextmanager

    from app.core.exceptions import StarRocksError
    from app.modules.catalog import postgres_binding
    from app.modules.catalog.sources import parse_endpoint

    class Session:
        async def execute(self, sql, *, role):
            raise StarRocksError(
                "SQL error: connection pg_shop does not exist "
                "(LAKESPACE_OBJECT_NOT_FOUND, SQLSTATE 42P01)",
                engine_error={"code": "LAKESPACE_OBJECT_NOT_FOUND"},
            )

    class Engine:
        @asynccontextmanager
        async def connect_as_caller(self, principal, password, *, identity):
            yield Session()

    import app.sql_frontend.engine as engine_port

    monkeypatch.setattr(engine_port, "current_engine", lambda: Engine())
    identity = SecurityContext("lakespace_admin", "ACCOUNTADMIN")
    with pytest.raises(CatalogError, match="does not exist"):
        await postgres_binding.gateway_binding(
            "pg_shop", identity, parse_endpoint("postgres", "pg:5432/shop")
        )
    assert await postgres_binding.gateway_connection_exists("pg_shop", identity) is False


async def test_a_linked_database_names_its_connection_and_no_credential(
    audits, engine, unbound
):
    svc = _service()
    await _managed(svc)
    await svc.create_foreign_catalog(name="pg_x", connection="pg_shop", user=ADMIN,
                                     comment="It's orders")
    sql = engine.await_args.args[0]
    assert sql == (
        'CREATE DATABASE "pg_x" FROM CONNECTION "pg_shop" COMMENT = \'It\'\'s orders\''
    )
    assert "s3cr3t" not in sql and "reader" not in sql
    row = svc.catalogs.rows["pg_x"]
    assert row["kind"] == "foreign" and row["catalog_type"] == "postgres"
    assert row["properties"]["lakespace.connection"] == "pg_shop"


async def test_only_a_postgres_connection_backs_a_catalog(audits, engine, monkeypatch):
    resolved: list[str] = []
    monkeypatch.setattr(
        connections, "resolve_secret_reference",
        lambda ref: resolved.append(ref) or SecretValue("reader", PASSWORD),
    )
    svc = _service()
    await svc.create(name="sr_shop", connector_type="starrocks", endpoint="sr-fe:9031",
                     secret_ref="aws://lakespace/sr_shop", user=ADMIN)
    engine.assert_not_awaited()
    with pytest.raises(CatalogError, match="links only PostgreSQL"):
        await svc.create_foreign_catalog(name="sr_x", connection="sr_shop", user=ADMIN)
    assert resolved == [] and "sr_x" not in svc.catalogs.rows
    engine.assert_not_awaited()


async def test_a_linked_database_takes_no_engine_properties(audits, engine, unbound):
    svc = _service()
    await _managed(svc)
    engine.reset_mock()
    with pytest.raises(CatalogError, match="no engine properties"):
        await svc.create_foreign_catalog(
            name="pg_x", connection="pg_shop", user=ADMIN,
            properties={"jdbc_connection_pool_size": "4"},
        )
    engine.assert_not_awaited()


async def test_dropping_a_postgres_connection_drops_it_on_the_gateway(
    audits, engine, unbound
):
    svc = _service()
    await _managed(svc)
    assert await svc.drop("pg_shop", ADMIN) is True
    assert engine.await_args.args[0] == 'DROP CONNECTION IF EXISTS "pg_shop"'
    assert svc.repo.rows == {}


@pytest.mark.requires_gateway
async def test_a_connection_of_a_retired_type_cannot_back_a_new_catalog(audits, engine):
    svc = _service()
    await svc.create(name="pg_shop", connector_type="postgres", endpoint="pg/shop",
                     secret_ref=None, username="reader", password=PASSWORD, user=ADMIN)
    svc.repo.rows["pg_shop"]["connector_type"] = "mysql"
    with pytest.raises(CatalogError, match="cannot back a catalog"):
        await svc.create_foreign_catalog(name="my_x", connection="pg_shop", user=ADMIN)
    engine.assert_not_awaited()


@pytest.mark.requires_gateway
async def test_engine_refusal_is_audited_and_nothing_is_recorded(audits, engine):
    engine.side_effect = CatalogError("Access denied; you need CREATE EXTERNAL CATALOG")
    svc = _service()
    await _managed(svc)
    with pytest.raises(CatalogError):
        await svc.create_foreign_catalog(name="pg_x", connection="pg_shop", user=ADMIN)
    assert "pg_x" not in svc.catalogs.rows
    assert audits[-1]["action"] == "CREATE_FOREIGN_CATALOG"
    assert audits[-1]["status"] == "ERROR"


@pytest.mark.requires_gateway
async def test_a_connection_in_use_cannot_be_dropped(audits, engine):
    svc = _service()
    await _managed(svc)
    await svc.create_foreign_catalog(name="pg_x", connection="pg_shop", user=ADMIN)
    with pytest.raises(CatalogError, match="pg_x"):
        await svc.drop("pg_shop", ADMIN)
    svc.catalogs.rows["pg_x"]["dropped_at"] = "now"
    assert await svc.drop("pg_shop", ADMIN) is True
    assert svc.repo.rows == {} and svc.repo.secrets == {}
    assert await svc.drop("pg_shop", ADMIN, if_exists=True) is False


async def test_refresh_of_a_table_refreshes_the_engine_cache_then_syncs(
    audits, engine, monkeypatch
):
    refresh = AsyncMock(return_value=[])
    monkeypatch.setattr(service.catalog_service, "refresh", refresh)
    svc = _service([{"name": "pg_x", "kind": "foreign"}])
    await svc.refresh_catalog("pg_x", ADMIN, schema="public", relation="orders")
    assert engine.await_args.args[0] == "REFRESH EXTERNAL TABLE `pg_x`.`public`.`orders`"
    refresh.assert_awaited_once_with("pg_x", ADMIN)
    engine.reset_mock()
    await svc.refresh_catalog("pg_x", ADMIN)
    engine.assert_not_awaited()


# ── REST ──────────────────────────────────────────────────────────────────


@pytest.fixture
def client():
    app = FastAPI()
    app.include_router(router, prefix="/api/v1/catalog")
    app.dependency_overrides[get_current_user] = lambda: ADMIN
    return TestClient(app)


@pytest.mark.requires_gateway
def test_rest_create_takes_write_only_credentials_and_returns_no_secret(client, monkeypatch):
    svc = _service()
    monkeypatch.setattr(connections, "write_audit_log", AsyncMock())
    monkeypatch.setattr(
        "app.modules.catalog.connections_router.connection_service", svc
    )
    response = client.post(
        "/api/v1/catalog/connections",
        json={
            "name": "pg_shop", "connector_type": "postgres", "endpoint": "pg:5432/shop",
            "credentials": {"username": "reader", "password": PASSWORD},
        },
    )
    assert response.status_code == 201, response.text
    body = response.text
    for hidden in ("s3cr3t", "reader", "pg:5432", "lakespace://", "endpoint"):
        assert hidden not in body
    listed = client.get("/api/v1/catalog/connections").json()
    assert listed["count"] == 1 and listed["connections"][0]["credential_source"] == "managed"

    response = client.put(
        "/api/v1/catalog/connections/pg_shop/credentials",
        json={"username": "reader2", "password": "other"},
    )
    assert response.status_code == 200 and "other" not in response.text
    assert client.get("/api/v1/catalog/connections/nope").status_code == 404
    assert client.delete("/api/v1/catalog/connections/pg_shop").status_code == 200


def test_rest_maps_refusals_to_403_and_bad_input_to_400(client, monkeypatch):
    svc = _service()
    monkeypatch.setattr(connections, "write_audit_log", AsyncMock())
    monkeypatch.setattr("app.modules.catalog.connections_router.connection_service", svc)
    bad = client.post(
        "/api/v1/catalog/connections",
        json={"name": "c", "connector_type": "postgres", "endpoint": "u:p@pg/db",
              "secret_ref": "aws://x"},
    )
    assert bad.status_code == 400
    assert client.post(
        "/api/v1/catalog/foreign-catalogs",
        json={"name": "x", "connection": "c", "properties": {"password": "p"}},
    ).status_code == 422
    client.app.dependency_overrides[get_current_user] = lambda: ANALYST
    assert client.get("/api/v1/catalog/connections").status_code == 403
    assert client.post(
        "/api/v1/catalog/foreign-catalogs", json={"name": "x", "connection": "c"}
    ).status_code == 403


@pytest.mark.requires_gateway
async def test_a_write_credential_is_kept_apart_and_never_shown(audits):
    svc = _service()
    await _managed(svc)
    summary = await svc.set_write_credentials("pg_shop", "writer", "w-" + PASSWORD, ADMIN)
    assert summary is not None and summary.writable
    assert "w-" + PASSWORD not in summary.model_dump_json()
    assert svc.repo.write_secrets["pg_shop"] == ("writer", "w-" + PASSWORD)
    assert svc.repo.secrets["pg_shop"][0] != "writer"  # the read credential is untouched
    row = await svc.repo.get("pg_shop")
    assert (await svc.write_credentials(row)).username == "writer"
    cleared = await svc.set_write_credentials("pg_shop", None, None, ADMIN)
    assert cleared is not None and not cleared.writable


@pytest.mark.requires_gateway
async def test_only_an_admin_sets_a_write_credential_and_only_where_writes_exist(audits):
    svc = _service()
    await _managed(svc)
    with pytest.raises(service.CatalogAccessDenied):
        await svc.set_write_credentials("pg_shop", "w", "p", ANALYST)
    await svc.create(name="sr_shop", connector_type="starrocks", endpoint="sr-fe:9031",
                     secret_ref="aws://lakespace/sr_shop", user=ADMIN)
    with pytest.raises(CatalogError, match="do not take a write credential"):
        await svc.set_write_credentials("sr_shop", "w", "p", ADMIN)
    with pytest.raises(CatalogError, match="both"):
        await svc.set_write_credentials("pg_shop", "w", None, ADMIN)
