"""``PUT`` and the Database Explorer's Upload on a gateway that stores stage
files (W5).

The gateway runs on the disposable catalog stack with its stage vendor, so a
stage's files are real objects. Its ``stage_get_max_bytes`` is set low here;
``PUT`` takes files up to the same limit. As the caller, with no StarRocks:

* a role with ``WRITE`` on the stage uploads a file from the Explorer; ``LIST
  @stage`` shows it and ``COPY INTO`` loads its rows into a table;
* the same name again is refused (409) and kept, until ``OVERWRITE = TRUE``;
* a role with ``READ`` only is refused by the gateway (403), and a role
  without a privilege on the stage is told it does not exist (404);
* a file over the limit is refused by the app (413) and by the gateway;
* ``PUT`` sent without a file is refused;
* the gateway audits each ``PUT`` without its text, the app as
  ``UPLOAD_STAGE_FILE``.
"""

from __future__ import annotations

import base64
import json
import os
from io import BytesIO
from pathlib import Path
from uuid import uuid4

import pytest
from cryptography.fernet import Fernet
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from fastapi import HTTPException, UploadFile

from app.core import security
from app.core.config import settings
from app.sql_frontend.engine import selection
from app.sql_frontend.engine.assertion import sign_assertion
from app.sql_frontend.engine.gateway import GatewayClient, GatewayFailure
from app.sql_frontend.engine.lakespace import LakeSpaceEngine

from .test_lakespace_dataset_inspection import catalog_config
from .test_lakespace_gateway_e2e import KEY, _studio_user, running_gateway

pytestmark = pytest.mark.gateway

#: The largest file the gateway takes with ``PUT`` (and returns with ``GET``) here.
LIMIT = 256
ORDERS = b'{"id": 1, "name": "ann"}\n{"id": 2, "name": "bo"}\n'
MORE = b'{"id": 3, "name": "cy"}\n'


def _stack_values(stack: Path) -> dict[str, str]:
    return dict(
        line.split("=", 1) for line in (stack / ".env").read_text().splitlines() if "=" in line
    )


@pytest.fixture
def stage(tmp_path, monkeypatch):
    """An empty stage and a table in a new schema of ``lake``: carol may
    write the stage, alice may read it, bob may not see it."""
    directory = os.environ.get("LAKESPACE_INSPECT_TEST_CATALOG")
    if not directory:
        pytest.skip("requires the disposable catalog stack")
    stack = Path(directory)
    values = _stack_values(stack)
    monkeypatch.setattr(settings, "FERNET_KEY", Fernet.generate_key().decode())
    monkeypatch.setattr(security, "_fernet", None)
    audits: list[dict] = []

    async def app_audit(**fields):
        audits.append(fields)

    from app.modules.stages import router as stages_router

    monkeypatch.setattr(stages_router, "write_audit_log", app_audit)
    secret = tmp_path / "stage-vendor-secret"
    secret.touch(mode=0o600)
    secret.write_text(values["LAKESPACE_STAGE_VENDOR_SECRET_KEY"])
    namespace = "upload_" + uuid4().hex
    schema = "lake." + namespace
    name = schema + ".files"
    iceberg = catalog_config(stack)
    iceberg["stage_vendor"] = {
        "sts_endpoint": values["LAKESPACE_CATALOG_S3_ENDPOINT"],
        "s3_endpoint": values["LAKESPACE_CATALOG_S3_ENDPOINT"],
        "access_key_id": values["LAKESPACE_STAGE_VENDOR_ACCESS_KEY"],
        "secret_key": {"file": str(secret)},
    }
    config = {
        "coordinator": {"db": iceberg["engine_db"], "name": namespace},
        "listen": "127.0.0.1:0",
        "stage_get_max_bytes": LIMIT,
        "assertion_keys": {KEY.kid: base64.b64encode(
            KEY.private_key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
        ).decode()},
        "databases": [{"name": "lake", "iceberg": iceberg}],
        "users": [{"name": user, "roles": [role]} for user, role in
                  (("owner", "maker"), ("carol", "loader"), ("alice", "analyst"),
                   ("bob", "reader"))],
        "roles": [
            {"name": "maker", "grants": [{"table": schema + ".orders"}], "privileges": [
                {"privilege": "create", "on": "lake"}, {"privilege": "create", "on": schema},
                {"privilege": "ownership", "on": schema},
                {"privilege": "ownership", "on": schema + ".orders"},
                {"privilege": "create stage", "on": schema},
            ]},
            {"name": "loader", "grants": [], "privileges": [
                {"kind": "stage", "privilege": "read", "on": name},
                {"kind": "stage", "privilege": "write", "on": name},
            ]},
            {"name": "analyst", "grants": [], "privileges": [
                {"kind": "stage", "privilege": "read", "on": name},
            ]},
            {"name": "reader", "grants": []},
        ],
    }
    gateway_audit = tmp_path / "audit.log"
    with running_gateway(config, tmp_path, gateway_audit) as address:
        client = GatewayClient("grpc://" + address)
        engine = LakeSpaceEngine(GatewayClient("grpc://" + address, timeout_seconds=30), KEY)
        monkeypatch.setattr(selection, "_ENGINE", engine)  # what current_engine() returns
        try:
            assertion = sign_assertion(KEY, principal="owner", role="maker",
                                       security_context_version=1, session="setup")
            with client.open_session(assertion) as owner:
                def rows(sql: str) -> list[dict]:
                    return [row for batch in owner.query(sql).batches
                            for row in batch.to_pylist()]

                rows(f"CREATE SCHEMA {schema}")
                rows(f"CREATE STAGE {name}")
                rows(f"CREATE TABLE {schema}.orders (id BIGINT, name VARCHAR)")
                try:
                    yield {
                        "schema": namespace, "name": name, "table": f"{schema}.orders",
                        "rows": rows, "owner": owner, "audits": audits,
                        "gateway_audit": gateway_audit,
                    }
                finally:
                    rows(f"DROP TABLE {schema}.orders")
                    rows(f"DROP STAGE {name}")
                    rows(f"DROP SCHEMA {schema}")
        finally:
            client.close()
            engine._client.close()


async def _upload(stage: dict, user: dict, filename: str, content: bytes, *,
                  overwrite: bool = False) -> dict:
    from app.modules.explorer import router as explorer

    upload = UploadFile(BytesIO(content), filename=filename.rsplit("/", 1)[-1])
    return await explorer.upload_stage_file(
        stage["schema"], "files", upload, user, filename=filename, overwrite=overwrite,
        catalog="lake",
    )


def _gateway_records(stage: dict, principal: str) -> list[dict]:
    prefix = "lakespace-gateway audit: "
    records = [json.loads(line.removeprefix(prefix))
               for line in stage["gateway_audit"].read_text().splitlines()
               if line.startswith(prefix)]
    return [r for r in records if r.get("event") == "statement"
            and r.get("principal") == principal]


async def test_an_uploaded_file_is_listed_and_loaded_with_copy_into(stage) -> None:
    carol = _studio_user("carol", "loader")
    answer = await _upload(stage, carol, "incoming/orders.json", ORDERS)
    assert answer == {"success": True, "filename": "incoming/orders.json", "size": len(ORDERS)}

    listed = {r["name"]: r["size"] for r in stage["rows"](f"LIST @{stage['name']}")}
    assert listed == {"incoming/orders.json": len(ORDERS)}
    [got] = stage["rows"](f"GET @{stage['name']}/incoming/orders.json")
    assert got["content"] == ORDERS

    stage["rows"](f"COPY INTO {stage['table']} FROM @{stage['name']}/incoming "
                  "FORMAT = (TYPE = JSON)")
    loaded = stage["rows"](f"SELECT id, name FROM {stage['table']} ORDER BY id")
    assert loaded == [{"id": 1, "name": "ann"}, {"id": 2, "name": "bo"}]

    # Audited by the app and by the gateway, which does not show the text.
    assert [(a["action"], a["status"]) for a in stage["audits"]] == [
        ("UPLOAD_STAGE_FILE", "ATTEMPTED"), ("UPLOAD_STAGE_FILE", "SUCCESS")]
    puts = [r for r in _gateway_records(stage, "carol") if r.get("role") == "loader"
            and r.get("outcome") == "ok" and "statement_text" not in r]
    assert puts, "the gateway audits carol's PUT"


async def test_a_file_of_the_same_name_is_kept_unless_overwrite(stage) -> None:
    carol = _studio_user("carol", "loader")
    await _upload(stage, carol, "orders.json", ORDERS)
    with pytest.raises(HTTPException) as exists:
        await _upload(stage, carol, "orders.json", MORE)
    assert exists.value.status_code == 409
    assert "already exists" in exists.value.detail
    [kept] = stage["rows"](f"GET @{stage['name']}/orders.json")
    assert kept["content"] == ORDERS

    answer = await _upload(stage, carol, "orders.json", MORE, overwrite=True)
    assert answer["size"] == len(MORE)
    [replaced] = stage["rows"](f"GET @{stage['name']}/orders.json")
    assert replaced["content"] == MORE
    refused = [r for r in _gateway_records(stage, "carol") if r.get("outcome") == "error"]
    assert [r.get("code") for r in refused] == ["LAKESPACE_OBJECT_EXISTS"]


async def test_a_role_without_write_uploads_nothing(stage) -> None:
    alice, bob = _studio_user("alice", "analyst"), _studio_user("bob", "reader")
    with pytest.raises(HTTPException) as denied:
        await _upload(stage, alice, "orders.json", ORDERS)
    assert denied.value.status_code == 403
    denials = [r for r in _gateway_records(stage, "alice") if r.get("outcome") == "error"]
    assert [r.get("code") for r in denials] == ["LAKESPACE_PERMISSION_DENIED"]
    with pytest.raises(HTTPException) as missing:
        await _upload(stage, bob, "orders.json", ORDERS)
    assert missing.value.status_code == 404
    assert stage["rows"](f"LIST @{stage['name']}") == []


async def test_a_file_over_the_limit_is_refused_by_the_app_and_by_the_gateway(stage) -> None:
    carol = _studio_user("carol", "loader")
    large = b"x" * (LIMIT + 1)
    with pytest.raises(HTTPException) as refused:
        await _upload(stage, carol, "large.csv", large)
    assert refused.value.status_code == 413
    assert f"larger than {LIMIT:,} bytes" in refused.value.detail

    sql = f"PUT 'file://large.csv' @{stage['name']} OVERWRITE = FALSE"
    with pytest.raises(GatewayFailure) as too_large:
        stage["owner"].put(sql, large)
    assert f"larger than {LIMIT} bytes" in str(too_large.value)
    assert stage["rows"](f"LIST @{stage['name']}") == []


async def test_put_without_a_file_is_refused(stage) -> None:
    with pytest.raises(GatewayFailure) as refused:
        stage["rows"](f"PUT 'file://orders.json' @{stage['name']}")
    assert "none was sent" in str(refused.value)
    # The owner's session sends the file with the statement.
    sql = f"PUT 'file://orders.json' @{stage['name']}/sql OVERWRITE = FALSE"
    assert stage["owner"].put(sql, ORDERS) >= 0
    listed = [r["name"] for r in stage["rows"](f"LIST @{stage['name']}")]
    assert listed == ["sql/orders.json"]
