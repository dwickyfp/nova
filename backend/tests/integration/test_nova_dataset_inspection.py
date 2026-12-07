"""Dataset inspection through HTTP, the signed Flight session and the CI Iceberg catalog."""

from __future__ import annotations

import asyncio
import base64
import os
import secrets
from pathlib import Path
from unittest.mock import AsyncMock
from uuid import UUID, uuid4

import httpx
import pytest
from cryptography.fernet import Fernet
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from fastapi import FastAPI

from app.core.config import settings
from app.core.exceptions import register_exception_handlers
from app.core.redis import session_store
from app.core.security import create_access_token
from app.modules.access_control.security_context import SecurityContext
from app.modules.viz import document_service, router
from app.sql_frontend.engine import selection, starrocks
from app.sql_frontend.engine.assertion import sign_assertion
from app.sql_frontend.engine.gateway import GatewayClient
from app.sql_frontend.engine.lakespace import LakeSpaceEngine, LakeSpaceSession

from .test_nova_gateway_e2e import KEY, _studio_user, running_gateway

pytestmark = pytest.mark.gateway


class RecordingNovaEngine(LakeSpaceEngine):
    """The LakeSpace engine, recording each identity it signs an assertion for."""

    def __init__(self, location: str) -> None:
        self.opened: list[tuple[str, str, int]] = []
        super().__init__(
            GatewayClient(location, timeout_seconds=10), KEY, system=starrocks.StarRocksEngine()
        )

    def _open(self, identity: SecurityContext) -> LakeSpaceSession:
        self.opened.append(
            (identity.principal, identity.active_role, identity.security_context_version)
        )
        return super()._open(identity)


def catalog_config(directory: Path) -> dict:
    values = dict(
        line.split("=", 1)
        for name in (".env", "principals.env")
        for line in (directory / name).read_text().splitlines() if "=" in line
    )

    def credential(role: str) -> str:
        return values[f"NOVA_{role}_CLIENT_ID"] + ":" + values[f"NOVA_{role}_CLIENT_SECRET"]

    return {
        "uri": values["LAKESPACE_CATALOG_POLARIS_URI"],
        "warehouse": values["LAKESPACE_CATALOG_NAME"],
        "credential": credential("PLANNER"), "ddl_credential": credential("WRITER"),
        "lake_root": f"s3://{values['LAKE_BUCKET']}/warehouse",
        "storage": {"s3.region": "us-east-1", "s3.path-style-access": "true"},
        "engine_db": (
            f"host={values['LAKESPACE_ENGINE_DB_HOST']} port={values['LAKESPACE_ENGINE_DB_PORT']} "
            "dbname=nova_engine user=nova_engine_app "
            f"password={values['LAKESPACE_ENGINE_DB_APP_PASSWORD']}"
        ),
    }


@pytest.fixture
def warehouse(tmp_path, monkeypatch, request):
    stack = os.environ.get("LAKESPACE_INSPECT_TEST_CATALOG")
    if not stack:
        pytest.skip("requires the disposable dataset inspection catalog")
    namespace = "inspect_" + uuid4().hex
    schema = "lake." + namespace
    table = schema + ".staff"
    # The engine protects a masked table from replacement. Race cases exercise
    # ordinary SELECT grants on a table the builder can actually replace.
    grant = {"table": table}
    if getattr(request, "param", "masked") == "masked":
        grant["masks"] = {"salary": "NULL"}
    iceberg = catalog_config(Path(stack))
    config = {
        "coordinator": {"db": iceberg["engine_db"], "name": namespace},
        "listen": "127.0.0.1:0",
        "assertion_keys": {KEY.kid: base64.b64encode(
            KEY.private_key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
        ).decode()},
        "databases": [{"name": "lake", "iceberg": iceberg}],
        "users": [{"name": user, "roles": [role]} for user, role in
                  (("alice", "analyst"), ("bob", "reader"), ("owner", "builder"))],
        "roles": [
            {"name": "builder", "grants": [{"table": table}], "privileges": [
                {"privilege": "create", "on": "lake"}, {"privilege": "create", "on": schema},
                {"privilege": "ownership", "on": schema}, {"privilege": "ownership", "on": table},
            ]},
            {"name": "analyst", "grants": [grant]},
            {"name": "reader", "grants": []},
        ],
    }
    with running_gateway(config, tmp_path, tmp_path / "audit.log") as address:
        client = GatewayClient("grpc://" + address)
        engine = RecordingNovaEngine("grpc://" + address)
        monkeypatch.setattr(selection, "_ENGINE", engine)  # what current_engine() returns
        try:
            assertion = sign_assertion(KEY, principal="owner", role="builder",
                                       security_context_version=1, session="setup")
            with client.open_session(assertion) as owner:
                def ddl(sql: str) -> None:
                    list(owner.query(sql).batches)

                ddl(f"CREATE SCHEMA {schema}")
                ddl(f"CREATE TABLE {table} (id BIGINT NOT NULL, salary INT NOT NULL)")
                try:
                    yield namespace, engine, ddl
                finally:
                    ddl(f"DROP TABLE {table}")
                    ddl(f"DROP SCHEMA {schema}")
        finally:
            client.close()
            engine._client.close()


@pytest.fixture
async def api(monkeypatch):
    from app.core import security

    monkeypatch.setattr(settings, "SECRET_KEY", secrets.token_hex(32))
    monkeypatch.setattr(settings, "FERNET_KEY", Fernet.generate_key().decode())
    monkeypatch.setattr(security, "_fernet", None)
    users = [_studio_user(), _studio_user("bob", "reader"), _studio_user("owner", "builder")]
    sessions = {u["session_id"]: u for u in users}
    monkeypatch.setattr(session_store, "get", AsyncMock(side_effect=sessions.get))
    monkeypatch.setattr(session_store, "refresh", AsyncMock())
    # Engine work stays bound to a live sign-in; these sessions stay signed in.
    monkeypatch.setattr(session_store, "owned_by", AsyncMock(
        side_effect=lambda sid, name: (sessions.get(sid) or {}).get("username") == name))
    monkeypatch.setattr(session_store, "console_work_revoked", AsyncMock(return_value=False))
    refusals = AsyncMock()
    monkeypatch.setattr(document_service, "write_audit_log", refusals)
    app = FastAPI()
    app.include_router(router.router, prefix="/api/v1/viz")
    register_exception_handlers(app)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://nova.test"
    ) as client:
        async def inspect(schema: str, user: str = "alice", name: str = "staff"):
            token = create_access_token(user, "sid-" + user)
            return await client.post(
                "/api/v1/viz/datasets/inspect", headers={"Authorization": "Bearer " + token},
                json={"dataset_id": str(uuid4()), "source": {
                    "kind": "table", "database": "lake", "schema_name": schema, "object_name": name,
                    "columns": ["salary", "id"],
                }},
            )

        yield inspect, refusals


async def test_endpoint_returns_the_callers_masked_schema(warehouse, api):
    schema, engine, _ = warehouse
    inspect, _ = api
    masked = await inspect(schema)
    assert masked.status_code == 200, masked.text
    response = masked.json()
    assert UUID(response["source"]["physical_id"]).version is not None
    assert [(c["name"], c["physical_type"], c["nullable"]) for c in response["fields"]] == [
        ("salary", "INT", True), ("id", "BIGINT", False),
    ]
    assert engine.opened == [("alice", "analyst", 3)]
    owner = await inspect(schema, "owner")
    assert owner.status_code == 200, owner.text
    assert owner.json()["fields"][0]["nullable"] is False
    assert owner.json()["source"] == response["source"]
    assert owner.json()["schema_fingerprint"] != response["schema_fingerprint"]


async def test_endpoint_hides_private_tables(warehouse, api):
    schema, engine, _ = warehouse
    inspect, refusals = api
    private = await inspect(schema, "bob")
    missing = await inspect(schema, "bob", "missing")
    assert private.status_code == missing.status_code == 403
    assert private.json() == missing.json()
    assert set(engine.opened) == {("bob", "reader", 3)}
    assert all(call.kwargs["user_name"] == "bob" for call in refusals.await_args_list)
    assert refusals.await_count == 2


@pytest.mark.parametrize("warehouse", ["plain"], indirect=True)
@pytest.mark.parametrize("change", ["replace", "alter"])
async def test_endpoint_rejects_catalog_change_during_projection(
    warehouse, api, monkeypatch, change
):
    schema, engine, ddl = warehouse
    table = f"lake.{schema}.staff"
    inspect, _ = api
    before = await inspect(schema)
    assert before.status_code == 200, before.text
    describe = engine.describe_table_projection

    async def change_after_planning(*args):
        columns = await describe(*args)
        statement = (f"CREATE OR REPLACE TABLE {table} (id BIGINT NOT NULL, salary INT NOT NULL)"
                     if change == "replace" else f"ALTER TABLE {table} ADD COLUMN note VARCHAR")
        await asyncio.to_thread(ddl, statement)
        return columns

    with monkeypatch.context() as m:
        m.setattr(engine, "describe_table_projection", change_after_planning)
        changed = await inspect(schema)
    assert changed.status_code == 409, changed.text
    assert "SCHEMA_STALE" in changed.text
    assert "fields" not in changed.json()
    after = await inspect(schema)
    assert after.status_code == 200, after.text
    old, new = before.json(), after.json()
    assert (old["source"]["physical_id"] != new["source"]["physical_id"]) == (change == "replace")
    assert old["schema_fingerprint"] != new["schema_fingerprint"]


async def test_bound_dataset_values_and_role_masks(warehouse, api):
    from app.sql_frontend.parameters import BoundParameters, ParameterSpec

    schema, engine, ddl = warehouse
    ddl(f"INSERT INTO lake.{schema}.staff VALUES (1, 8900), (2, 7400)")
    specs = (ParameterSpec("ids", "integer", multiple=True),)
    sql = f"SELECT salary FROM lake.{schema}.staff WHERE id IN (:ids) ORDER BY id"
    cases = (("alice", "analyst", [[None]]), ("owner", "builder", [[7400]]))
    for username, role, expected in cases:
        identity = SecurityContext.from_session(_studio_user(username, role))
        async with engine.connect_as_caller(username, "", identity=identity) as connection:
            await connection.select_database("lake")
            description = await connection.prepare_dataset(sql, specs)
            assert description.relations == (("lake", schema, "staff"),)
            result = await connection.execute(sql, role=role, database="lake", max_rows=4,
                parameters=BoundParameters(specs, (("ids", (2, 3)),)))
            assert result.rows == expected
            assert result.engine_query_ids
