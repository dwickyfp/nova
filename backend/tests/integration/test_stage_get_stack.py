"""``GET @stage/path`` and LakeStudio "From a stage" on a gateway that serves
stage files (W5; frames F4 and M3).

The gateway runs on the disposable catalog stack with its stage vendor, so a
stage's files are real objects and ``GET`` is served. The gateway's
``stage_get_max_bytes`` is set low here to reach its limit with small files.
The owner writes two files with ``COPY INTO @stage``. Then, as the caller,
with no StarRocks:

* the Attach menu asks the gateway what it serves and offers the row;
* a role with ``READ`` on the stage attaches a file, byte for byte what
  ``GET`` returns, and runs ``GET`` in a worksheet (the ``/docs`` example);
* a role without a privilege on the stage is told it does not exist;
* a file over the limit is refused by the app before ``GET``, and by the
  gateway itself when ``GET`` asks for it.
"""

from __future__ import annotations

import base64
import os
from pathlib import Path
from uuid import uuid4

import pytest
from cryptography.fernet import Fernet
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from fastapi import HTTPException

from app.core import security
from app.core.config import settings
from app.modules.access_control.security_context import SecurityContext
from app.sql_frontend.engine import selection, starrocks
from app.sql_frontend.engine.assertion import sign_assertion
from app.sql_frontend.engine.gateway import GatewayClient, GatewayFailure
from app.sql_frontend.engine.lakespace import LakeSpaceEngine

from .test_nova_dataset_inspection import catalog_config
from .test_nova_gateway_e2e import KEY, _studio_user, running_gateway

pytestmark = pytest.mark.gateway

#: The gateway's largest ``GET`` file here: the small file fits, the large does not.
LIMIT = 256


def _stack_values(stack: Path) -> dict[str, str]:
    return dict(
        line.split("=", 1) for line in (stack / ".env").read_text().splitlines() if "=" in line
    )


@pytest.fixture
def stage(tmp_path, monkeypatch):
    """A stage in a new schema of ``lake`` with ``docs/<small>.csv`` and
    ``docs/<large>.csv``; analyst may read it, reader may not see it."""
    directory = os.environ.get("LAKESPACE_INSPECT_TEST_CATALOG")
    if not directory:
        pytest.skip("requires the disposable catalog stack")
    stack = Path(directory)
    values = _stack_values(stack)
    # The signed-in sessions carry an encrypted session password.
    monkeypatch.setattr(settings, "FERNET_KEY", Fernet.generate_key().decode())
    monkeypatch.setattr(security, "_fernet", None)
    secret = tmp_path / "stage-vendor-secret"
    secret.touch(mode=0o600)
    secret.write_text(values["LAKESPACE_STAGE_VENDOR_SECRET_KEY"])
    namespace = "attach_" + uuid4().hex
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
                  (("owner", "maker"), ("alice", "analyst"), ("bob", "reader"))],
        "roles": [
            {"name": "maker", "grants": [], "privileges": [
                {"privilege": "create", "on": "lake"}, {"privilege": "create", "on": schema},
                {"privilege": "ownership", "on": schema},
                {"privilege": "create stage", "on": schema},
            ]},
            {"name": "analyst", "grants": [], "privileges": [
                {"kind": "stage", "privilege": "read", "on": name},
            ]},
            {"name": "reader", "grants": []},
        ],
    }
    with running_gateway(config, tmp_path, tmp_path / "audit.log") as address:
        client = GatewayClient("grpc://" + address)
        engine = LakeSpaceEngine(GatewayClient("grpc://" + address, timeout_seconds=30), KEY,
                            system=starrocks.StarRocksEngine())
        monkeypatch.setattr(selection, "_ENGINE", engine)  # what current_engine() returns
        try:
            assertion = sign_assertion(KEY, principal="owner", role="maker",
                                       security_context_version=1, session="setup")
            with client.open_session(assertion) as owner:
                def rows(sql: str) -> list[dict]:
                    return [row for batch in owner.query(sql).batches
                            for row in batch.to_pylist()]

                def unload(select: str) -> str:
                    """One new CSV file below docs/; its path in the stage."""
                    before = {r["name"] for r in rows(f"LIST @{name}")}
                    rows(f"COPY INTO @{name}/docs FROM ({select}) FORMAT = (TYPE = CSV)")
                    [path] = {r["name"] for r in rows(f"LIST @{name}")} - before
                    return str(path)

                rows(f"CREATE SCHEMA {schema}")
                rows(f"CREATE STAGE {name}")
                try:
                    small = unload("SELECT 'ann' AS name, CAST(1 AS BIGINT) AS id")
                    large = unload(f"SELECT repeat('x', {LIMIT * 2}) AS note")
                    yield {"name": name, "small": small, "large": large, "rows": rows}
                finally:
                    rows(f"DROP STAGE {name}")
                    rows(f"DROP SCHEMA {schema}")
        finally:
            client.close()
            engine._client.close()


async def _stage_id(user: dict, name: str) -> str:
    from app.modules.stages import gateway

    [found] = [s for s in await gateway.list_stages(SecurityContext.from_session(user))
               if f"{s['database_name']}.{s['schema_name']}.{s['name']}" == name]
    return str(found["id"])


async def test_a_role_with_read_attaches_a_stage_file_and_gets_it_in_a_worksheet(stage) -> None:
    from app.modules.query.worksheet import run_worksheet
    from app.modules.stages import router

    alice = _studio_user("alice", "analyst")
    assert await router.attach_availability(alice) == {
        "available": True, "max_bytes": LIMIT, "reason": None,
    }
    [got] = stage["rows"](f"GET @{stage['name']}/{stage['small']}")
    assert (got["path"], got["size"]) == (stage["small"], len(got["content"]))
    assert b"ann" in got["content"]

    stage_id = await _stage_id(alice, stage["name"])
    response = await router.read_attachment(stage_id, stage["small"], alice)
    assert (response.media_type, response.body) == ("text/plain", got["content"])

    # The /docs example: GET in a worksheet, as the caller under the role.
    sql = f"GET @{stage['name']}/{stage['small']}"
    [entry] = await run_worksheet(
        sql, SecurityContext.from_session(alice), database="lake", schema=None,
        max_rows=100, confirm=False, allow_stage_export=False,
    )
    result = entry.result
    assert result.success, result.error
    assert result.columns == ["path", "size", "content"]
    assert result.rows == [[stage["small"], len(got["content"]), got["content"].decode()]]


async def test_a_role_without_a_privilege_on_the_stage_is_told_it_does_not_exist(stage) -> None:
    from app.modules.stages import router

    alice, bob = _studio_user("alice", "analyst"), _studio_user("bob", "reader")
    stage_id = await _stage_id(alice, stage["name"])
    with pytest.raises(HTTPException) as refused:
        await router.read_attachment(stage_id, stage["small"], bob)
    assert (refused.value.status_code, refused.value.detail) == (404, "Stage not found")


async def test_a_file_over_the_limit_is_refused_by_the_app_and_by_get(stage) -> None:
    from app.modules.stages import router

    alice = _studio_user("alice", "analyst")
    stage_id = await _stage_id(alice, stage["name"])
    with pytest.raises(HTTPException) as refused:
        await router.read_attachment(stage_id, stage["large"], alice)
    assert refused.value.status_code == 413
    assert "the limit for a chat attachment" in refused.value.detail
    # The gateway refuses it as well, before it is read.
    with pytest.raises(GatewayFailure) as too_large:
        stage["rows"](f"GET @{stage['name']}/{stage['large']}")
    assert too_large.value.code == "LAKESPACE_INVALID_PROPERTY"
